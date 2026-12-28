import { createHmac } from 'crypto';

import { getCache, isCacheEnabled } from '../../cache';
import cliState from '../../cliState';
import { getEnvString } from '../../envars';
import logger from '../../logger';
import {
  extractGenAIResponse,
  type GenAISpanContext,
  withGenAISpan,
} from '../../tracing/genaiTracer';
import { fetchWithProxy } from '../../util/fetch/index';
import {
  maybeLoadResponseFormatFromExternalFile,
  maybeLoadToolsFromExternalFile,
} from '../../util/file';
import { normalizeFinishReason } from '../../util/finishReason';
import { loadYaml } from '../../util/yamlLoad';
import {
  applyClaudeRegionalPremium,
  calculateAnthropicCost,
  clampMaxTokensForThinkingBudget,
  claudeThinkingConsumesTokens,
  getClaudeModelWarningName,
  getOutputSettings,
  getRefusalDetails,
  getTokenUsage,
  isClaudeThinkingEnabled,
  isForcedToolChoiceUnsupportedClaudeModel,
  isSamplingParamsDeprecatedClaudeModel,
  normalizeClaudeThinkingConfig,
  outputFromMessage,
  parseMessages,
  resolveClaudeSamplingParams,
} from '../anthropic/util';
import { GEMINI_ROBOTICS_STANDARD_MODEL } from '../constants';
import { getCredentialCacheNamespace } from '../credentialCache';
import { resolveProviderEnv } from '../env';
import { getOpaqueCredentialCacheNamespace } from '../opaqueCredentialCache';
import {
  getRequestTimeoutMs,
  parseChatPrompt,
  shouldBustProviderCache,
  transformToolChoice,
  transformTools,
  waitForPromiseWithAbort,
  withResponseCacheMetadata,
} from '../shared';
import { GoogleAuthManager, usesVertexExpressMode } from './auth';
import { GoogleGenericProvider, type GoogleProviderOptions } from './base';
import { getEmbedding2OptionError, isEmbeddingVector, isGeminiEmbedding2 } from './embedding';
import { getVertexApiHostForRegion, getVertexGatewayUrl } from './shared';
import { GEMINI_FILE_TRANSCRIPTION_MODELS, getTranscriptionRegionError } from './transcription';
import {
  calculateGoogleCost,
  calculateGoogleCostFromUsage,
  collectGroundingMetadata,
  collectThoughtSignatures,
  formatCandidateContents,
  geminiFormatAndSystemInstructions,
  getCandidate,
  getGoogleClient,
  getGoogleResponseServiceTier,
  getVertexServiceTierHeaders,
  hasGoogleSearchTool,
  isNonCandidateStreamChunk,
  loadCredentials,
  mergeGoogleCompletionOptions,
  mergeGoogleRequestTools,
  mergeParts,
  normalizeGeminiAudio,
  normalizeGoogleServiceTier,
  normalizeSafetySettings,
  parseConfigResponseSchema,
  parseConfigSystemInstruction,
  removeDeprecatedGeminiGenerationParams,
  removeGoogleFunctionDeclarations,
  resolveGoogleToolConfig,
  resolveProjectId,
} from './util';
import { getVertexLlamaWireId, isVertexLlama4Model } from './vertexLlama';
import type { gaxios } from 'google-auth-library';

import type { EnvOverrides } from '../../types/env';
import type {
  ApiEmbeddingProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  GuardrailResponse,
  ProviderEmbeddingResponse,
  ProviderResponse,
  TokenUsage,
} from '../../types/index';
import type {
  ClaudeRequest,
  ClaudeResponse,
  ClaudeThinkingConfig,
  GoogleProviderConfig,
} from './types';
import type {
  GeminiApiResponse,
  GeminiErrorResponse,
  GeminiFormat,
  GeminiResponseData,
  Palm2ApiResponse,
} from './util';

// Type for Google API errors - using 'any' to avoid gaxios dependency
type GaxiosError = any;

// Vertex retains the Sonnet 4.5 1M preview and its >200K pricing tier. Native Anthropic and
// Bedrock Sonnet 4.5 requests are capped at 200K, so only this provider opts into these rates.
const VERTEX_CLAUDE_SONNET_4_5_MODELS = new Set([
  'claude-sonnet-4-5',
  'claude-sonnet-4-5-20250929',
  'claude-sonnet-4-5-latest',
]);
const VERTEX_CLAUDE_SONNET_4_5_LONG_CONTEXT_PRICING = {
  threshold: 200_000,
  input: 6 / 1e6,
  output: 22.5 / 1e6,
};

interface VertexLlamaModelSafetySettings {
  enabled: boolean;
  llama_guard_settings: Record<string, unknown>;
}

type VertexLlamaSafetyRequestConfig =
  | {
      bodyFields: {
        extra_body?: {
          google: {
            model_safety_settings: VertexLlamaModelSafetySettings;
          };
        };
      };
      enabled: boolean;
      settingCount: number;
    }
  | { error: string };

function getRequiredVertexLlamaRegion(modelName: string): 'us-central1' | 'us-east5' {
  return isVertexLlama4Model(modelName) ? 'us-east5' : 'us-central1';
}

function getVertexLlamaRegionError(modelName: string, region: string): string | undefined {
  const requiredRegion = getRequiredVertexLlamaRegion(modelName);
  if (region === requiredRegion) {
    return undefined;
  }

  const availabilitySubject = isVertexLlama4Model(modelName)
    ? `Llama model ${modelName} is`
    : 'Llama models are';
  return `${availabilitySubject} only available in the ${requiredRegion} region. Current region: ${region}. Please set region: '${requiredRegion}' in your configuration.`;
}

function getVertexLlamaSafetyRequestConfig(
  modelName: string,
  llamaConfig: GoogleProviderConfig['llamaConfig'],
): VertexLlamaSafetyRequestConfig {
  if (isVertexLlama4Model(modelName)) {
    if (
      llamaConfig?.safetySettings?.enabled === true ||
      llamaConfig?.safetySettings?.llama_guard_settings !== undefined
    ) {
      return {
        error: `Llama model ${modelName} does not support Llama Guard safety settings. Remove llamaConfig.safetySettings or set enabled: false without llama_guard_settings.`,
      };
    }
    return { bodyFields: {}, enabled: false, settingCount: 0 };
  }

  const llamaGuardSettings = llamaConfig?.safetySettings?.llama_guard_settings;
  if (
    llamaGuardSettings !== undefined &&
    (typeof llamaGuardSettings !== 'object' || llamaGuardSettings === null)
  ) {
    return {
      error: `Invalid llama_guard_settings: must be an object, received ${typeof llamaGuardSettings}`,
    };
  }

  const modelSafetySettings: VertexLlamaModelSafetySettings = {
    enabled: llamaConfig?.safetySettings?.enabled !== false,
    llama_guard_settings: llamaGuardSettings || {},
  };
  return {
    bodyFields: {
      extra_body: {
        google: {
          model_safety_settings: modelSafetySettings,
        },
      },
    },
    enabled: modelSafetySettings.enabled,
    settingCount: Object.keys(modelSafetySettings.llama_guard_settings).length,
  };
}

function applyVertexClaudeLongContextPricing(
  modelName: string,
  config: GoogleProviderConfig,
  inputTokens?: number,
  cacheReadTokens?: number,
  cacheCreationTokens?: number,
): GoogleProviderConfig {
  const effectiveInputTokens =
    (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0);
  if (
    !VERTEX_CLAUDE_SONNET_4_5_MODELS.has(modelName) ||
    effectiveInputTokens <= VERTEX_CLAUDE_SONNET_4_5_LONG_CONTEXT_PRICING.threshold
  ) {
    return config;
  }

  // `cost` already supplies both rates and intentionally overrides tier-specific pricing.
  if (config.cost != null) {
    return config;
  }

  return {
    ...config,
    inputCost: config.inputCost ?? VERTEX_CLAUDE_SONNET_4_5_LONG_CONTEXT_PRICING.input,
    outputCost: config.outputCost ?? VERTEX_CLAUDE_SONNET_4_5_LONG_CONTEXT_PRICING.output,
  };
}

type VertexEmbeddingPredictResponse = {
  embedding?: { values?: number[] };
  usageMetadata?: { promptTokenCount?: number; totalTokenCount?: number };
  predictions?: Array<{
    embeddings?: {
      values?: number[];
      statistics?: {
        token_count?: number;
      };
    };
  }>;
};

function getVertexApiHost(
  region: string,
  configApiHost?: string,
  envOverrides?: EnvOverrides,
): string {
  // Callers build `https://${apiHost}/v1/...`, so a trailing slash would double it.
  return (
    configApiHost ||
    resolveProviderEnv(envOverrides, ['VERTEX_API_HOST'])?.value ||
    getVertexApiHostForRegion(region)
  ).replace(/\/+$/, '');
}

/** Claude sampling for one config scope; nested `generationConfig` wins over the aliases. */
function getClaudeScopeSampling(config?: Partial<GoogleProviderConfig>) {
  const generationConfig = config?.generationConfig;
  return {
    // Claude rejects max_tokens: 0, so a 0 means unset here, as it already did at the top level.
    max_tokens:
      generationConfig?.maxOutputTokens ||
      config?.max_tokens ||
      config?.maxOutputTokens ||
      undefined,
    temperature: generationConfig?.temperature ?? config?.temperature,
    top_p: generationConfig?.topP ?? config?.top_p ?? config?.topP,
    top_k: generationConfig?.topK ?? config?.top_k ?? config?.topK,
    stop_sequences:
      generationConfig?.stopSequences ?? config?.stop_sequences ?? config?.stopSequences,
  };
}

/** Claude tools and tool choice, dropping a forced choice where Claude would reject it. */
async function getClaudeToolOptions(
  modelName: string,
  config: Partial<GoogleProviderConfig>,
  thinking: ClaudeThinkingConfig | undefined,
  vars: CallApiContextParams['vars'] | undefined,
): Promise<Pick<ClaudeRequest, 'tools' | 'tool_choice'>> {
  const tools = transformTools(
    await maybeLoadToolsFromExternalFile(config.tools, vars),
    'anthropic',
  ) as ClaudeRequest['tools'];
  const toolChoice = transformToolChoice(config.tool_choice, 'anthropic') as
    | ClaudeRequest['tool_choice']
    | undefined;
  const options = { ...(tools?.length ? { tools } : {}) };
  if (!toolChoice) {
    return options;
  }
  // As on the Anthropic API, manual thinking and some models reject forced tool use.
  const modelRejectsForcedToolChoice = isForcedToolChoiceUnsupportedClaudeModel(modelName);
  if (
    (toolChoice.type === 'any' || toolChoice.type === 'tool') &&
    (modelRejectsForcedToolChoice || thinking?.type === 'enabled')
  ) {
    logger.warn(
      modelRejectsForcedToolChoice
        ? `tool_choice type '${toolChoice.type}' (forced tool use) is not supported on ${getClaudeModelWarningName(modelName) ?? 'this Claude model'} and will be omitted. Use 'auto' or 'none' instead.`
        : `tool_choice type '${toolChoice.type}' (forced tool use) is incompatible with extended thinking and will be omitted. Use 'auto' or remove tool_choice.`,
    );
    return options;
  }
  return { ...options, tool_choice: toolChoice };
}

function getVertexBodyCacheKey(
  prefix: string,
  body: unknown,
  apiHost: string,
  cacheNamespace?: string,
): string {
  const serialized = typeof body === 'string' ? body : JSON.stringify(body);
  return `${prefix}:${createHmac('sha256', 'promptfoo:vertex:cache-key:v2')
    .update(cacheNamespace ?? '')
    .update('\0')
    .update(apiHost)
    .update('\0')
    .update(serialized)
    .digest('hex')}`;
}

function vertexRequestCancellation(
  client: Awaited<ReturnType<typeof getGoogleClient>>['client'],
  abortSignal?: AbortSignal,
) {
  if (!abortSignal) {
    return {};
  }
  return {
    signal: abortSignal,
    adapter: ((requestOptions, defaultAdapter) => {
      // Gaxios can replace the caller signal after OAuth refresh or a timed-out retry.
      abortSignal.throwIfAborted();
      requestOptions.signal = requestOptions.signal
        ? AbortSignal.any([abortSignal, requestOptions.signal])
        : abortSignal;
      const adapter = client.transporter?.defaults.adapter;
      return adapter ? adapter(requestOptions, defaultAdapter) : defaultAdapter(requestOptions);
    }) satisfies NonNullable<gaxios.GaxiosOptions['adapter']>,
  };
}

function getVertexClientOptions(provider: { config: GoogleProviderConfig; env?: EnvOverrides }) {
  const credentials = loadCredentials(provider.config.credentials);

  return {
    credentials,
    googleAuthOptions: provider.config.googleAuthOptions,
    projectId: provider.config.projectId,
    env: provider.env,
    scopes: provider.config.scopes,
    keyFilename: provider.config.keyFilename,
  };
}

/**
 * Vertex AI provider for Gemini, Claude, Llama, and Palm2 models.
 *
 * Extends GoogleGenericProvider for shared functionality like MCP integration,
 * authentication management, and resource cleanup.
 */
export class VertexChatProvider extends GoogleGenericProvider {
  private getResponseCacheNamespace(): string | undefined {
    // Credential objects and injected clients have no reliable public identity.
    // Custom headers can select other tenants, even outside the Gemini path.
    if (
      this.config.credentials ||
      this.config.keyFilename ||
      this.config.googleAuthOptions ||
      Object.keys(this.config.headers ?? {}).some(
        (name) => name.toLowerCase() !== 'x-vertex-ai-llm-shared-request-type',
      )
    ) {
      return undefined;
    }
    const adc = GoogleAuthManager.getAdcFilename(this.env);
    const project =
      this.config.projectId ||
      resolveProviderEnv(this.env, [
        'VERTEX_PROJECT_ID',
        'GOOGLE_PROJECT_ID',
        'GOOGLE_CLOUD_PROJECT',
      ])?.value ||
      // ADC also recognizes these native project aliases.
      process.env.GCLOUD_PROJECT ||
      process.env.gcloud_project ||
      process.env.google_cloud_project;
    const apiKey = this.isExpressMode() ? this.getApiKey() : undefined;
    return getCredentialCacheNamespace(
      [
        project,
        this.getRegion(),
        adc,
        this.env?.GOOGLE_CLOUD_QUOTA_PROJECT ?? getEnvString('GOOGLE_CLOUD_QUOTA_PROJECT'),
        apiKey ? getOpaqueCredentialCacheNamespace(apiKey) : undefined,
      ],
      adc ? [adc] : [],
    );
  }

  getImageInputFormat(): 'google' | 'anthropic' | 'openai' {
    if (this.modelName.includes('claude')) {
      return 'anthropic';
    }
    return this.modelName.includes('gemini') ? 'google' : 'openai';
  }

  hasWebSearchCapability(): boolean {
    return this.modelName.includes('gemini') && hasGoogleSearchTool(this.config);
  }

  constructor(modelName: string, options: GoogleProviderOptions = {}) {
    // Force vertex mode for Vertex AI provider
    super(modelName, {
      ...options,
      config: { ...options.config, vertexai: true },
    });
  }

  private getApiRoot(apiHost: string): string {
    // Robotics used Interactions, where an explicit base URL (including any gateway
    // path) takes priority over apiHost and the environment.
    return this.modelName === GEMINI_ROBOTICS_STANDARD_MODEL
      ? getVertexGatewayUrl(this.config.apiBaseUrl || apiHost, 'baseUrl')
      : `https://${apiHost}`;
  }

  /**
   * Get the Vertex AI API host based on region.
   * Public for use by integrations like Adaline Gateway.
   */
  getApiHost(): string {
    return getVertexApiHost(this.getRegion(), this.config.apiHost, this.env);
  }

  /**
   * Get the API version for Vertex AI.
   */
  private getApiVersion(): string {
    return (
      this.config.apiVersion || resolveProviderEnv(this.env, ['VERTEX_API_VERSION'])?.value || 'v1'
    );
  }

  /**
   * Get the publisher for the model.
   */
  private getPublisher(): string {
    return (
      this.config.publisher || resolveProviderEnv(this.env, ['VERTEX_PUBLISHER'])?.value || 'google'
    );
  }

  /**
   * Get the API endpoint URL for Vertex AI.
   * Note: For Gemini, the actual endpoint is constructed dynamically based on mode.
   */
  getApiEndpoint(action?: string): string {
    // This provides a default endpoint - actual endpoints are model-specific
    const actionSuffix = action ? `:${action}` : '';
    const root = this.getApiRoot(this.getApiHost());
    return `${root}/${this.getApiVersion()}/publishers/${this.getPublisher()}/models/${this.modelName}${actionSuffix}`;
  }

  /**
   * Get authentication headers for Vertex AI.
   * For OAuth mode, this returns minimal headers; the client handles auth.
   * For express mode, the API key is passed via x-goog-api-key header for improved security.
   */
  async getAuthHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...this.config.headers,
    };

    // In express mode, add the API key to headers
    if (this.isExpressMode()) {
      const apiKey = this.getApiKey();
      if (apiKey) {
        headers['x-goog-api-key'] = apiKey;
      }
    }

    return headers;
  }

  /**
   * Helper method to get Google client with credentials support.
   * Public for use by integrations like Adaline Gateway.
   */
  async getClientWithCredentials() {
    const { client } = await getGoogleClient(getVertexClientOptions(this));
    return client;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    // Determine the system based on model name
    const system = this.modelName.includes('claude')
      ? 'vertex:anthropic'
      : this.modelName.includes('gemini')
        ? 'vertex:gemini'
        : this.modelName.includes('llama')
          ? 'vertex:llama'
          : 'vertex:palm2';

    const requestedSampling =
      system === 'vertex:llama'
        ? this.getLlamaSamplingOptions()
        : system === 'vertex:anthropic'
          ? this.getClaudeSamplingOptions(
              context?.prompt?.config as Partial<GoogleProviderConfig> | undefined,
            )
          : undefined;
    const spanContext: GenAISpanContext = {
      system,
      operationName: 'chat',
      model: this.modelName,
      providerId: this.id(),
      temperature: requestedSampling?.temperature ?? this.config.temperature,
      topP: requestedSampling?.top_p ?? this.config.topP,
      topK: requestedSampling?.top_k,
      maxTokens:
        requestedSampling?.max_tokens ?? (this.config.maxOutputTokens || this.config.max_tokens),
      testIndex: context?.testIdx ?? (context?.test?.vars?.__testIdx as number | undefined),
      promptLabel: context?.prompt?.label,
      // W3C Trace Context for linking to evaluation trace
      traceparent: context?.traceparent,
    };

    return withGenAISpan(
      spanContext,
      () => this.callApiInternal(prompt, context, options),
      extractGenAIResponse,
    );
  }

  private async callApiInternal(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    if (this.modelName.includes('claude')) {
      return this.callClaudeApi(prompt, context);
    } else if (this.modelName.includes('gemini')) {
      return this.callGeminiApi(prompt, context, options);
    } else if (this.modelName.includes('llama')) {
      return this.callLlamaApi(prompt, context);
    }
    return this.callPalm2Api(prompt, context);
  }

  /** Resolves aliases within each config scope, then lets the prompt override per field. */
  private getClaudeSamplingOptions(promptConfig?: Partial<GoogleProviderConfig>) {
    const provider = getClaudeScopeSampling(this.config);
    const prompt = getClaudeScopeSampling(promptConfig);
    return {
      max_tokens: prompt.max_tokens ?? provider.max_tokens,
      temperature: prompt.temperature ?? provider.temperature,
      top_p: prompt.top_p ?? provider.top_p,
      top_k: prompt.top_k ?? provider.top_k,
      stop_sequences: prompt.stop_sequences ?? provider.stop_sequences,
    };
  }

  async callClaudeApi(prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    // Support YAML chat prompts (legacy format used by parseChatPrompt)
    let normalizedPrompt = prompt;
    if (prompt.trim().startsWith('- role:')) {
      try {
        const parsed = loadYaml(prompt);
        normalizedPrompt = JSON.stringify(parsed);
      } catch (err) {
        return { error: `Chat Completion prompt is not a valid YAML string: ${err}` };
      }
    }

    const { system, extractedMessages, thinking } = parseMessages(normalizedPrompt);

    // Merge config.systemInstruction (if set) with the system instruction extracted from the prompt.
    let mergedSystem = system;
    const promptConfig = context?.prompt?.config as Partial<GoogleProviderConfig> | undefined;
    const effectiveConfig = mergeGoogleCompletionOptions(this.config, promptConfig);
    const promptBasePath = promptConfig?.basePath ?? this.config.basePath;
    const parsedConfigInstruction = parseConfigSystemInstruction(
      effectiveConfig.systemInstruction,
      context?.vars,
      promptConfig?.systemInstruction === undefined ? this.config.basePath : promptBasePath,
    );
    if (parsedConfigInstruction) {
      const configSystemBlocks: Array<{ type: 'text'; text: string }> = [];
      for (const part of parsedConfigInstruction.parts) {
        if (part.text) {
          configSystemBlocks.push({ type: 'text', text: part.text });
        }
      }
      if (configSystemBlocks.length > 0) {
        mergedSystem = [...configSystemBlocks, ...(mergedSystem || [])];
      }
    }

    const apiHost = this.getApiHost();
    const apiHostUrl = `https://${apiHost}`;
    const normalizedApiHostname = URL.canParse(apiHostUrl) ? new URL(apiHostUrl).hostname : '';
    const allowGenerationFallback =
      /^(?:[a-z0-9-]+-)?aiplatform(?:\.mtls)?\.googleapis\.com$/i.test(normalizedApiHostname);
    const samplingParamsDeprecated = isSamplingParamsDeprecatedClaudeModel(this.modelName, {
      allowGenerationFallback,
    });
    const requestedThinkingConfig: ClaudeThinkingConfig | undefined =
      effectiveConfig.thinking || (thinking as ClaudeThinkingConfig | undefined);
    // Resolve aliases per scope so prompt settings still override provider settings.
    const providerOutput = getOutputSettings(this.config);
    const promptOutput = getOutputSettings(promptConfig);
    const effort = promptOutput.effort ?? providerOutput.effort;
    const outputFormat = maybeLoadResponseFormatFromExternalFile(
      promptOutput.format ?? providerOutput.format,
      context?.vars,
    );
    const thinkingConfig: ClaudeThinkingConfig | undefined = normalizeClaudeThinkingConfig(
      this.modelName,
      requestedThinkingConfig,
      effort,
      { allowGenerationFallback },
    );
    // Thinking shares the max_tokens budget with the answer, and Opus 5 thinks even with no
    // `thinking` field — so the 512 default would truncate ordinary replies.
    const thinkingConsumesTokens = claudeThinkingConsumesTokens(this.modelName, thinkingConfig);

    const requestedSampling = this.getClaudeSamplingOptions(promptConfig);
    let maxTokens = requestedSampling.max_tokens || 0;
    if (!maxTokens) {
      maxTokens = thinkingConsumesTokens ? 2048 : 512;
    }
    maxTokens = clampMaxTokensForThinkingBudget(maxTokens, thinkingConfig);

    // Newer Claude models deprecate manual sampling controls at the model
    // level — the underlying Anthropic API returns 400 for any request that
    // pins `temperature`, `top_p`, or `top_k`. Vertex forwards the request body
    // verbatim to rawPredict, so suppress all three here too.
    const resolvedTemperature = samplingParamsDeprecated
      ? undefined
      : requestedSampling.temperature;
    const resolvedTopP = samplingParamsDeprecated ? undefined : requestedSampling.top_p;
    const resolvedTopK = samplingParamsDeprecated ? undefined : requestedSampling.top_k;

    // Vertex forwards the body verbatim, so apply the same combination rules the Anthropic
    // API enforces (temperature vs top_p, and the limits extended thinking imposes).
    const { sampling, warnings: samplingWarnings } = resolveClaudeSamplingParams(
      { temperature: resolvedTemperature, top_p: resolvedTopP, top_k: resolvedTopK },
      { thinkingEnabled: isClaudeThinkingEnabled(thinkingConfig), samplingParamsDeprecated },
    );
    for (const warning of samplingWarnings) {
      logger.warn(warning);
    }

    const body: ClaudeRequest = {
      anthropic_version:
        this.config.anthropicVersion || this.config.anthropic_version || 'vertex-2023-10-16',
      stream: false,
      max_tokens: maxTokens,
      ...sampling,
      ...(requestedSampling.stop_sequences?.length
        ? { stop_sequences: requestedSampling.stop_sequences }
        : {}),
      ...(mergedSystem ? { system: mergedSystem } : {}),
      ...(thinkingConfig ? { thinking: thinkingConfig } : {}),
      ...(await getClaudeToolOptions(
        this.modelName,
        effectiveConfig,
        thinkingConfig,
        context?.vars,
      )),
      // Claude on Vertex accepts output_config the same way the Anthropic API does;
      // without this an `effort` in config was silently dropped and every request ran at the
      // service default, quietly invalidating effort sweeps.
      ...(outputFormat || effort
        ? {
            output_config: {
              ...(outputFormat ? { format: outputFormat } : {}),
              ...(effort ? { effort } : {}),
            },
          }
        : {}),
      messages: extractedMessages as ClaudeRequest['messages'],
    };

    // Between-tool progress is visible even though it needs no up-front thinking budget.
    const showThinking =
      effectiveConfig.showThinking ??
      (thinkingConsumesTokens || thinkingConfig?.type === 'between_tools');

    const cacheNamespace =
      isCacheEnabled() && !shouldBustProviderCache(context)
        ? this.getResponseCacheNamespace()
        : undefined;
    const cache = cacheNamespace ? await getCache() : undefined;
    // The cached response carries its computed cost, so custom pricing is part of its identity.
    const { cost, inputCost, outputCost } = effectiveConfig;
    const hasCustomPricing = cost != null || inputCost != null || outputCost != null;
    const cacheKey = cache
      ? getVertexBodyCacheKey(
          `vertex:claude:${this.modelName}:showThinking=${showThinking}`,
          hasCustomPricing ? { body, pricing: { cost, inputCost, outputCost } } : body,
          apiHost,
          cacheNamespace,
        )
      : undefined;

    if (cache && cacheKey) {
      const cachedResponse = await cache.get(cacheKey);
      if (cachedResponse) {
        logger.debug('Returning cached Vertex Claude response', {
          model: this.modelName,
          cacheKey,
        });
        return withResponseCacheMetadata(
          JSON.parse(cachedResponse as string) as ProviderResponse,
          true,
        );
      }
    }

    let data: ClaudeResponse;
    try {
      const client = await this.getClientWithCredentials();
      const projectId = await this.getProjectId();
      const url = `https://${apiHost}/v1/projects/${projectId}/locations/${this.getRegion()}/publishers/anthropic/models/${this.modelName}:rawPredict`;

      const res = await client.request({
        url,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
        },
        data: body,
        timeout: getRequestTimeoutMs(),
      });

      data = res.data as ClaudeResponse;
    } catch (err) {
      const error = err as GaxiosError;
      if (error.response && error.response.data) {
        logger.debug(`Claude API error:\n${JSON.stringify(error.response.data)}`);
        return {
          error: `API call error: ${JSON.stringify(error.response.data)}`,
        };
      }
      logger.debug(`Claude API error:\n${JSON.stringify(err)}`);
      return {
        error: `API call error: ${String(err)}`,
      };
    }

    try {
      // An empty completion is a valid answer that assertions can grade;
      // only a response without a content array is malformed.
      if (!Array.isArray(data?.content)) {
        return {
          error: `No output found in Claude API response: ${JSON.stringify(data)}`,
        };
      }

      const output = outputFromMessage(data as any, showThinking);
      // Says why an empty completion is empty (e.g. `length` when thinking used up max_tokens).
      const finishReason = normalizeFinishReason(data.stop_reason);

      const tokenUsage: TokenUsage = {
        ...getTokenUsage(data, false),
        numRequests: 1,
      };

      // Normalize Vertex model names (e.g. claude-3-5-sonnet-v2@20241022 → claude-3-5-sonnet-20241022)
      const normalizedModelName = this.modelName.replace(/-v\d+@/, '-').replace('@', '-');
      // `-latest` is a published Vertex alias, but not a valid first-party Anthropic model ID.
      // Keep the alias for request routing while using the canonical Vertex-equivalent ID for billing.
      const pricingModelName =
        normalizedModelName === 'claude-sonnet-4-5-latest'
          ? 'claude-sonnet-4-5'
          : normalizedModelName;

      // Regional and multi-region Vertex endpoints bill Claude 4.5+ models at a premium
      // over the global endpoint (see isClaudeRegionalPremiumModel).
      const pricingConfig =
        this.getRegion() === 'global'
          ? effectiveConfig
          : applyClaudeRegionalPremium(pricingModelName, effectiveConfig);
      const effectivePricingConfig = applyVertexClaudeLongContextPricing(
        pricingModelName,
        pricingConfig,
        data.usage?.input_tokens,
        data.usage?.cache_read_input_tokens,
        data.usage?.cache_creation_input_tokens,
      );
      const response = {
        cached: false,
        output,
        tokenUsage,
        ...(finishReason && { finishReason }),
        ...getRefusalDetails(data),
        cost: calculateAnthropicCost(
          pricingModelName,
          effectivePricingConfig,
          data.usage?.input_tokens,
          data.usage?.output_tokens,
          data.usage?.cache_read_input_tokens,
          data.usage?.cache_creation_input_tokens,
          data.usage?.cache_creation?.ephemeral_1h_input_tokens,
        ),
      };

      if (cache && cacheKey) {
        await cache.set(cacheKey, JSON.stringify(response));
      }

      return response;
    } catch (err) {
      return {
        error: `Claude API response error: ${String(err)}. Response data: ${JSON.stringify(data)}`,
      };
    }
  }

  /**
   * Check if express mode should be used (API key without OAuth).
   * Express mode uses a simplified endpoint format without project/location.
   *
   * Express mode is automatic when an API key is available - users don't need
   * to think about it. Just provide an API key and it works.
   *
   * Express mode is used when:
   * 1. API key is available (VERTEX_API_KEY, GOOGLE_API_KEY, or config.apiKey)
   * 2. User hasn't explicitly disabled it with `expressMode: false`
   * 3. No OAuth/ADC credentials are configured (OAuth takes priority)
   */
  private isExpressMode(): boolean {
    if (this.modelName === GEMINI_ROBOTICS_STANDARD_MODEL) {
      return usesVertexExpressMode(this.config, this.env, this.getApiKey());
    }
    const hasApiKey = Boolean(this.getApiKey());
    const explicitlyDisabled = this.config.expressMode === false;

    // Check if OAuth/ADC credentials are explicitly configured - they take priority
    const hasOAuthConfig = Boolean(
      this.config.credentials ||
        this.config.keyFilename ||
        this.config.googleAuthOptions?.keyFilename ||
        this.config.googleAuthOptions?.credentials,
    );

    // Auto-enable express mode when API key is available AND no OAuth config
    // OAuth credentials take priority over express mode
    return hasApiKey && !explicitlyDisabled && !hasOAuthConfig;
  }

  /** The cache lookup and the POST on a miss share the same connection. */
  private async getGeminiConnection(signal?: AbortSignal) {
    const headers = await this.getAuthHeaders();
    if (this.isExpressMode()) {
      return { headers, scope: this.getInteractionCacheNamespace(headers) };
    }
    const client = await waitForPromiseWithAbort(this.getClientWithCredentials(), signal);
    const project = await waitForPromiseWithAbort(this.getProjectId(), signal);
    const account =
      typeof client.email === 'string' && client.email.includes('@') ? client.email : undefined;
    // An ADC or injected client without an account can change identities between calls.
    const scope =
      !account && this.modelName === GEMINI_ROBOTICS_STANDARD_MODEL
        ? undefined
        : {
            project,
            account: account ?? this.getInteractionCacheNamespace(),
            subject: client.subject,
            quotaProject: client.quotaProjectId,
          };
    return { headers, oauth: { client, project }, scope };
  }

  async callGeminiApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    signal?.throwIfAborted();
    await this.initializeMCP(signal);

    // Merge configs from the provider and the prompt
    const promptConfig = context?.prompt?.config as Partial<GoogleProviderConfig> | undefined;
    const config = mergeGoogleCompletionOptions(this.config, promptConfig);
    const promptBasePath = promptConfig?.basePath ?? this.config.basePath;

    // https://cloud.google.com/vertex-ai/docs/generative-ai/model-reference/gemini#gemini-pro
    const { contents, systemInstruction } = geminiFormatAndSystemInstructions(
      prompt,
      context?.vars,
      config.systemInstruction,
      {
        basePath:
          promptConfig?.systemInstruction === undefined ? this.config.basePath : promptBasePath,
        useAssistantRole: config.useAssistantRole,
      },
    );

    const { toolConfig, toolsDisabled } = resolveGoogleToolConfig(config);
    // Get all tools (MCP + config tools) using base class method
    const allTools = await this.getAllTools(context, {
      skipExecutableToolFiles: toolsDisabled,
    });
    const requestTools = toolsDisabled ? removeGoogleFunctionDeclarations(allTools) : allTools;
    const {
      service_tier: passthroughServiceTier,
      serviceTier: camelCasePassthroughServiceTier,
      tools: passthroughTools,
      // resolveGoogleToolConfig already folds these in; keeping them in the raw spread would
      // let a conflicting passthrough mode overwrite a resolved NONE, so the request would
      // carry mode ANY with the declarations already stripped.
      toolConfig: _passthroughToolConfig,
      tool_config: _passthroughToolConfigSnakeCase,
      ...passthrough
    } = config.passthrough || {};
    const serviceTier = normalizeGoogleServiceTier(
      passthroughServiceTier ?? camelCasePassthroughServiceTier ?? config.service_tier,
    );
    const tierHeaders = getVertexServiceTierHeaders(serviceTier, this.config.headers);
    const opaqueServiceTier =
      serviceTier && !['standard', 'priority', 'flex'].includes(serviceTier)
        ? serviceTier
        : undefined;
    const requestPassthroughTools =
      toolsDisabled && passthroughTools !== undefined
        ? removeGoogleFunctionDeclarations(passthroughTools)
        : passthroughTools;
    const mergedTools = mergeGoogleRequestTools(requestTools, requestPassthroughTools);
    // https://ai.google.dev/api/rest/v1/models/streamGenerateContent
    const body = {
      contents: contents as GeminiFormat,
      generationConfig: {
        context: config.context,
        examples: config.examples,
        stopSequences: config.stopSequences,
        temperature: config.temperature,
        maxOutputTokens: config.maxOutputTokens,
        topP: config.topP,
        topK: config.topK,
        ...config.generationConfig,
        ...(this.modelName.includes('-tts') && {
          response_modalities: undefined,
          responseModalities: config.generationConfig?.responseModalities ??
            config.generationConfig?.response_modalities?.map((modality) =>
              modality.toUpperCase(),
            ) ?? ['AUDIO'],
          speechConfig: config.generationConfig?.speechConfig ?? {
            voiceConfig: this.modelName.startsWith('gemini-3.8-')
              ? { voice: 'Kore' }
              : { prebuiltVoiceConfig: { voiceName: 'Kore' } },
          },
        }),
      },
      ...(config.safetySettings
        ? { safetySettings: normalizeSafetySettings(config.safetySettings) }
        : {}),
      ...(toolConfig ? { toolConfig } : {}),
      ...(mergedTools ? { tools: mergedTools } : {}),
      ...(systemInstruction ? { systemInstruction } : {}),
      ...(opaqueServiceTier ? { serviceTier: opaqueServiceTier } : {}),
      ...passthrough,
      // Model Armor integration: inject template configuration for prompt/response screening
      // See: https://cloud.google.com/security-command-center/docs/model-armor-vertex-integration
      ...(config.modelArmor &&
        (config.modelArmor.promptTemplate || config.modelArmor.responseTemplate) && {
          model_armor_config: {
            ...(config.modelArmor.promptTemplate && {
              prompt_template_name: config.modelArmor.promptTemplate,
            }),
            ...(config.modelArmor.responseTemplate && {
              response_template_name: config.modelArmor.responseTemplate,
            }),
          },
        }),
    };
    if (
      ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'].includes(this.modelName) &&
      (body.systemInstruction || ('system_instruction' in body && body.system_instruction))
    ) {
      return {
        error: `${this.modelName} on Vertex does not support system instructions. Put delivery instructions in speechMetadata.style.`,
      };
    }

    body.generationConfig = removeDeprecatedGeminiGenerationParams(
      this.modelName,
      body.generationConfig,
    );

    if (config.responseSchema) {
      if (body.generationConfig.response_schema) {
        throw new Error(
          '`responseSchema` provided but `generationConfig.response_schema` already set.',
        );
      }

      const schema = parseConfigResponseSchema(
        config.responseSchema,
        context?.vars,
        promptConfig?.responseSchema === undefined ? this.config.basePath : promptBasePath,
      );

      body.generationConfig.response_schema = schema as any;
      body.generationConfig.response_mime_type = 'application/json';
    }

    const apiHost = this.getApiHost();
    const root = this.getApiRoot(apiHost);
    const region = this.getRegion();
    const regionError = getTranscriptionRegionError(this.modelName, region);
    if (regionError) {
      return { error: regionError };
    }
    const interaction = await this.prepareTextInteraction(
      body,
      config,
      ['global', 'us', 'eu'].includes(region) &&
        (region === 'global' || !this.isExpressMode()) &&
        apiHost === getVertexApiHostForRegion(region) &&
        this.getPublisher() === 'google' &&
        !this.config.apiBaseUrl &&
        !this.config.apiVersion &&
        !resolveProviderEnv(this.env, ['VERTEX_API_VERSION'])?.value,
      context,
    );
    if (interaction && 'error' in interaction) {
      return interaction;
    }
    const requestBody = interaction?.body ?? body;
    const useCache =
      isCacheEnabled() && !shouldBustProviderCache(context) && !interaction?.stateful;
    const tierHeader = Object.entries(tierHeaders).find(
      ([name]) => name.toLowerCase() === 'x-vertex-ai-llm-shared-request-type',
    )?.[1];
    // Tier selection moved to a header; retain it in the local cache identity only.
    const cacheBody =
      tierHeader === undefined ? requestBody : { requestBody, serviceTierHeader: tierHeader };
    const cacheNamespace = useCache ? this.getResponseCacheNamespace() : undefined;
    const cache = cacheNamespace ? await getCache() : undefined;
    // Model Armor floor settings require non-streaming GenerateContent by default.
    const endpoint = config.streaming === true ? 'streamGenerateContent' : 'generateContent';
    const operation = interaction
      ? 'interactions'
      : `publishers/${this.getPublisher()}/models/${this.modelName}:${endpoint}`;
    const baseUrl = `${root}/${interaction ? 'v1beta1' : this.getApiVersion()}`;

    // Robotics moved from Interactions to GenerateContent. Scope its cache by the
    // same connection used for dispatch. Never fall back to a body-only cache key.
    const robotics = this.modelName === GEMINI_ROBOTICS_STANDARD_MODEL;
    const needsConnection = interaction || robotics;
    const connection =
      cache && needsConnection
        ? await this.getGeminiConnection(signal).catch(() => undefined)
        : undefined;
    signal?.throwIfAborted();
    const cacheKey =
      cache && (!needsConnection || connection?.scope)
        ? getVertexBodyCacheKey(
            `vertex:${this.modelName}`,
            connection
              ? {
                  cacheBody,
                  scope: connection.scope,
                  ...(robotics && { baseUrl, region, operation }),
                  cost: config.cost,
                  inputCost: config.inputCost,
                  outputCost: config.outputCost,
                  audioCost: config.audioCost,
                  audioInputCost: config.audioInputCost,
                  audioOutputCost: config.audioOutputCost,
                  imageInputCost: config.imageInputCost,
                  videoOutputCost: config.videoOutputCost,
                }
              : cacheBody,
            apiHost,
            cacheNamespace,
          )
        : undefined;

    let response;
    let cachedResponse;
    if (cache && cacheKey) {
      cachedResponse = await cache.get(cacheKey);
      if (cachedResponse) {
        const parsedCachedResponse = JSON.parse(cachedResponse as string);
        logger.debug('Returning cached Vertex Gemini response', {
          model: this.modelName,
          cacheKey,
        });
        response = withResponseCacheMetadata(parsedCachedResponse as ProviderResponse, true);
      }
    }
    if (response === undefined) {
      let data;
      let responseHeaders: unknown;
      let requestedServiceTier: string | undefined;
      try {
        const { headers, oauth } = connection ?? (await this.getGeminiConnection(signal));
        const requestHeaders = { ...tierHeaders, ...headers, ...interaction?.headers };
        requestedServiceTier = Object.entries(requestHeaders).find(
          ([name]) => name.toLowerCase() === 'x-vertex-ai-llm-shared-request-type',
        )?.[1];

        signal?.throwIfAborted();
        if (oauth) {
          // Standard mode: use OAuth and full endpoint
          const { client, project } = oauth;
          const url = `${baseUrl}/projects/${project}/locations/${region}/${operation}`;
          const res = await waitForPromiseWithAbort<{ data: GeminiApiResponse; headers: unknown }>(
            client.request({
              url,
              method: 'POST',
              data: requestBody,
              headers: requestHeaders,
              timeout: getRequestTimeoutMs(),
              ...vertexRequestCancellation(client, signal),
            }),
            signal,
          );
          data = res.data;
          responseHeaders = res.headers;
        } else {
          // Express mode: use simplified endpoint with API key in header
          const url = `${baseUrl}/${operation}`;
          const timeout = AbortSignal.timeout(getRequestTimeoutMs());

          const res = await fetchWithProxy(url, {
            method: 'POST',
            headers: requestHeaders,
            body: JSON.stringify(requestBody),
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          });

          if (!res.ok) {
            const errorData = await res.json().catch(() => null);
            logger.debug(`Gemini API express mode error:\n${JSON.stringify(errorData)}`);
            return {
              error: `API call error: ${res.status} ${res.statusText}${errorData ? `: ${JSON.stringify(errorData)}` : ''}`,
              metadata: { http: { status: res.status, statusText: res.statusText } },
            };
          }

          data = (await res.json()) as GeminiApiResponse;
          responseHeaders = res.headers;
        }
      } catch (err) {
        signal?.throwIfAborted();
        const geminiError = err as GaxiosError;
        if (
          geminiError.response &&
          geminiError.response.data &&
          geminiError.response.data[0] &&
          geminiError.response.data[0].error
        ) {
          const errorDetails = geminiError.response.data[0].error;
          const code = errorDetails.code;
          const message = errorDetails.message;
          const status = errorDetails.status;
          logger.error(`Gemini API error:\n${JSON.stringify(errorDetails)}`);
          return {
            error: `API call error: Status ${status}, Code ${code}, Message:\n\n${message}`,
          };
        }
        logger.debug(`Gemini API error:\n${JSON.stringify(err)}`);
        return {
          error: `API call error: ${String(err)}`,
        };
      }

      signal?.throwIfAborted();
      if (interaction) {
        const result = await interaction.read(data, responseHeaders);
        signal?.throwIfAborted();
        if (!result.error && cache && cacheKey) {
          await cache.set(cacheKey, JSON.stringify(result));
        }
        return result;
      }
      try {
        // Normalize response: non-streaming returns single object, streaming returns array
        const normalizedData = Array.isArray(data) ? data : [data];

        const dataWithError = normalizedData as GeminiErrorResponse[];
        const error = dataWithError[0]?.error;
        if (error) {
          return {
            error: `Error ${error.code}: ${error.message}`,
          };
        }
        const dataWithResponse = normalizedData as GeminiResponseData[];
        let output;
        for (const datum of dataWithResponse) {
          // Check for blockReason first (before getCandidate) since blocked responses have no candidates
          if (datum.promptFeedback?.blockReason) {
            // Handle Model Armor blocks with detailed guardrails information
            const isModelArmor = datum.promptFeedback.blockReason === 'MODEL_ARMOR';
            const blockReasonMessage =
              datum.promptFeedback.blockReasonMessage ||
              `Content was blocked due to ${isModelArmor ? 'Model Armor' : 'safety settings'}: ${datum.promptFeedback.blockReason}`;

            const tokenUsage = {
              total: datum.usageMetadata?.totalTokenCount || 0,
              prompt: datum.usageMetadata?.promptTokenCount || 0,
              completion: datum.usageMetadata?.candidatesTokenCount || 0,
            };

            // Build guardrails response with Model Armor details
            const guardrails: GuardrailResponse = {
              flagged: true,
              flaggedInput: true,
              flaggedOutput: false,
              reason: blockReasonMessage,
            };

            // Return as output (not error) so guardrails assertions can evaluate the block:
            // - In redteam mode: refusals are successes (model correctly refused harmful content)
            // - In non-redteam mode: allows guardrails/not-guardrails assertions to run
            // The guardrails object (flagged=true) indicates the block, metadata has details
            return {
              output: blockReasonMessage,
              tokenUsage,
              guardrails,
              metadata: {
                modelArmor: isModelArmor
                  ? {
                      blockReason: datum.promptFeedback.blockReason,
                      ...(datum.promptFeedback.blockReasonMessage && {
                        blockReasonMessage: datum.promptFeedback.blockReasonMessage,
                      }),
                    }
                  : undefined,
              },
            };
          }

          if (Array.isArray(data) && isNonCandidateStreamChunk(datum)) {
            continue;
          }

          const candidate = getCandidate(datum);
          const safetyFinishReasons = [
            'SAFETY',
            'PROHIBITED_CONTENT',
            'RECITATION',
            'BLOCKLIST',
            'SPII',
            'IMAGE_SAFETY',
          ];
          if (candidate.finishReason && safetyFinishReasons.includes(candidate.finishReason)) {
            const finishReason = `Content was blocked due to safety settings with finish reason: ${candidate.finishReason}.`;
            const tokenUsage = {
              total: datum.usageMetadata?.totalTokenCount || 0,
              prompt: datum.usageMetadata?.promptTokenCount || 0,
              completion: datum.usageMetadata?.candidatesTokenCount || 0,
            };
            // Build guardrails response for safety blocks
            const guardrails: GuardrailResponse = {
              flagged: true,
              flaggedInput: false,
              flaggedOutput: true,
              reason: finishReason,
            };
            if (cliState.config?.redteam) {
              // Refusals are not errors during redteams, they're actually successes.
              return { output: finishReason, tokenUsage, guardrails };
            }
            return { error: finishReason, guardrails };
          } else if (candidate.finishReason && candidate.finishReason === 'MAX_TOKENS') {
            // MAX_TOKENS is treated as a successful completion with the generated output
            if (candidate.content?.parts) {
              output = mergeParts(output, formatCandidateContents(candidate));
            }
            const outputTokens = datum.usageMetadata?.candidatesTokenCount || 0;
            logger.debug(`Gemini API: MAX_TOKENS reached`, {
              finishReason: candidate.finishReason,
              outputTokens,
              totalTokens: datum.usageMetadata?.totalTokenCount || 0,
            });
            // Continue processing - do not return error
          } else if (candidate.finishReason && candidate.finishReason !== 'STOP') {
            logger.error(`Gemini API error due to finish reason: ${candidate.finishReason}.`);
            // e.g. MALFORMED_FUNCTION_CALL
            return {
              error: `Finish reason ${candidate.finishReason}: ${JSON.stringify(data)}`,
            };
          } else if (candidate.content?.parts) {
            output = mergeParts(output, formatCandidateContents(candidate));
          } else if (candidate.finishReason !== 'STOP') {
            return {
              error: `No output found in response: ${JSON.stringify(data)}`,
            };
          }
        }

        if (output === undefined || output === '') {
          return {
            error: `No output found in response: ${JSON.stringify(data)}`,
          };
        }

        // Vertex may return the text and timing/speaker data in an audioTranscription part.
        const transcriptionParts = GEMINI_FILE_TRANSCRIPTION_MODELS.has(this.modelName)
          ? dataWithResponse.flatMap((datum) => datum.candidates?.[0]?.content?.parts ?? [])
          : [];
        const audioTranscriptions = transcriptionParts.flatMap(
          (part) => part.audioTranscription ?? [],
        );
        if (audioTranscriptions.length) {
          const transcript = transcriptionParts
            .map((part) => part.text || part.audioTranscription?.text || '')
            .filter(Boolean);
          if (transcript.length) {
            output = transcript.join('\n');
          }
        }
        const lastData = dataWithResponse[dataWithResponse.length - 1];
        const promptTokenCount = lastData.usageMetadata?.promptTokenCount;
        const completionTokenCount = lastData.usageMetadata?.candidatesTokenCount;
        const thoughtsTokenCount = lastData.usageMetadata?.thoughtsTokenCount;
        const tokenUsage = {
          total: lastData.usageMetadata?.totalTokenCount || 0,
          prompt: (promptTokenCount || 0) + (lastData.usageMetadata?.toolUsePromptTokenCount ?? 0),
          completion: completionTokenCount || 0,
          ...(lastData.usageMetadata?.cachedContentTokenCount !== undefined && {
            cached: lastData.usageMetadata.cachedContentTokenCount,
          }),
          ...(thoughtsTokenCount !== undefined && {
            completionDetails: {
              reasoning: thoughtsTokenCount,
              acceptedPrediction: 0,
              rejectedPrediction: 0,
            },
          }),
        };
        // Include thinking tokens in output cost - Google bills them as output tokens
        const completionForCost =
          completionTokenCount == null
            ? undefined
            : completionTokenCount + (thoughtsTokenCount ?? 0);
        const actualServiceTier = getGoogleResponseServiceTier(
          responseHeaders,
          lastData.usageMetadata,
          true,
        );
        const cost = calculateGoogleCostFromUsage(
          this.modelName,
          config,
          promptTokenCount,
          completionForCost,
          true,
          lastData.usageMetadata,
          actualServiceTier,
          this.getRegion(),
          requestedServiceTier,
        );
        const audio = normalizeGeminiAudio(output);
        const thoughtSignatures = collectThoughtSignatures(dataWithResponse);

        response = {
          cached: false,
          output,
          ...(audio && { audio }),
          tokenUsage,
          cost,
          metadata: {
            ...(thoughtSignatures.length > 0 && { thoughtSignatures }),
            ...(actualServiceTier && { serviceTier: actualServiceTier }),
            ...(audioTranscriptions.length > 0 && { audioTranscriptions }),
            ...(typeof lastData.usageMetadata?.trafficType === 'string' && {
              trafficType: lastData.usageMetadata.trafficType,
            }),
          },
        };

        const grounding = collectGroundingMetadata(dataWithResponse);
        if (Object.keys(grounding).length > 0) {
          response.metadata = { ...response.metadata, ...grounding };
        }

        if (cache && cacheKey) {
          await cache.set(cacheKey, JSON.stringify(response));
        }
      } catch (err) {
        return {
          error: `Gemini API response error: ${String(err)}. Response data: ${JSON.stringify(data)}`,
        };
      }
    }
    signal?.throwIfAborted();
    try {
      response.output = await this.executeFunctionToolCallbacks(
        response.output,
        {
          ...config,
          basePath:
            promptConfig?.functionToolCallbacks === undefined
              ? this.config.basePath
              : promptBasePath,
        },
        toolsDisabled,
      );
    } catch (error) {
      return { ...response, output: undefined, error: String(error) };
    }
    return response;
  }

  async callPalm2Api(prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    const instances = parseChatPrompt(prompt, [
      {
        messages: [
          {
            author: 'user',
            content: prompt,
          },
        ],
      },
    ]);

    const body = {
      instances,
      parameters: {
        context: this.config.context,
        examples: this.config.examples,
        safetySettings: normalizeSafetySettings(this.config.safetySettings),
        stopSequences: this.config.stopSequences,
        temperature: this.config.temperature,
        maxOutputTokens: this.config.maxOutputTokens,
        topP: this.config.topP,
        topK: this.config.topK,
      },
    };

    const apiHost = this.getApiHost();
    const cacheNamespace =
      isCacheEnabled() && !shouldBustProviderCache(context)
        ? this.getResponseCacheNamespace()
        : undefined;
    const cache = cacheNamespace ? await getCache() : undefined;
    const cacheKey = cache
      ? getVertexBodyCacheKey(`vertex:palm2:${this.modelName}`, body, apiHost, cacheNamespace)
      : undefined;

    if (cache && cacheKey) {
      const cachedResponse = await cache.get(cacheKey);
      if (cachedResponse) {
        logger.debug('Returning cached Vertex Palm2 response', {
          model: this.modelName,
          cacheKey,
        });
        return withResponseCacheMetadata(
          JSON.parse(cachedResponse as string) as ProviderResponse,
          true,
        );
      }
    }

    let data: Palm2ApiResponse;
    try {
      const client = await this.getClientWithCredentials();
      const projectId = await this.getProjectId();
      const url = `https://${apiHost}/${this.getApiVersion()}/projects/${projectId}/locations/${this.getRegion()}/publishers/${this.getPublisher()}/models/${
        this.modelName
      }:predict`;
      const res = await client.request({
        url,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        data: body,
        timeout: getRequestTimeoutMs(),
      });
      data = res.data as Palm2ApiResponse;
    } catch (err) {
      return {
        error: `API call error: ${JSON.stringify(err)}`,
      };
    }

    try {
      if (data.error) {
        return {
          error: `Error ${data.error.code}: ${data.error.message}`,
        };
      }
      const prediction = data.predictions?.[0];
      if (!prediction?.candidates?.length) {
        return {
          error: `No valid predictions returned from API: ${JSON.stringify(data)}`,
        };
      }
      const output = prediction.candidates[0].content;

      const response = {
        output,
        cached: false,
      };

      if (cache && cacheKey) {
        await cache.set(cacheKey, JSON.stringify(response));
      }

      return response;
    } catch (err) {
      return {
        error: `API response error: ${String(err)}: ${JSON.stringify(data)}`,
      };
    }
  }

  private getLlamaSamplingOptions() {
    const generationConfig = this.config.generationConfig;
    return {
      max_tokens: generationConfig?.maxOutputTokens ?? this.config.maxOutputTokens ?? 1024,
      temperature: generationConfig?.temperature ?? this.config.temperature,
      top_p: generationConfig?.topP ?? this.config.topP,
      top_k: generationConfig?.topK ?? this.config.topK,
    };
  }

  async callLlamaApi(prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    const region = this.getRegion();
    const regionError = getVertexLlamaRegionError(this.modelName, region);
    if (regionError) {
      return { error: regionError };
    }

    // Parse the chat prompt into Llama format
    const messages = parseChatPrompt(prompt, [
      {
        role: 'user',
        content: prompt,
      },
    ]);

    const safetyRequestConfig = getVertexLlamaSafetyRequestConfig(
      this.modelName,
      this.config.llamaConfig,
    );
    if ('error' in safetyRequestConfig) {
      return { error: safetyRequestConfig.error };
    }

    const body = {
      model: getVertexLlamaWireId(this.modelName),
      messages,
      stream: false,
      ...this.getLlamaSamplingOptions(),
      ...safetyRequestConfig.bodyFields,
    };

    const apiHost = this.getApiHost();
    const cacheNamespace =
      isCacheEnabled() && !shouldBustProviderCache(context)
        ? this.getResponseCacheNamespace()
        : undefined;
    const cache = cacheNamespace ? await getCache() : undefined;
    const cacheKey = cache
      ? getVertexBodyCacheKey(`vertex:llama:${this.modelName}`, body, apiHost, cacheNamespace)
      : undefined;
    logger.debug('Preparing to call Llama API', {
      model: this.modelName,
      region,
      messageCount: messages.length,
      maxTokens: body.max_tokens,
      temperature: body.temperature,
      topP: body.top_p,
      topK: body.top_k,
      safetySettingsEnabled: safetyRequestConfig.enabled,
      llamaGuardSettingCount: safetyRequestConfig.settingCount,
      cacheKey,
    });

    if (cache && cacheKey) {
      const cachedResponse = await cache.get(cacheKey);
      if (cachedResponse) {
        logger.debug('Returning cached Vertex Llama response', {
          model: this.modelName,
          cacheKey,
        });
        return withResponseCacheMetadata(
          JSON.parse(cachedResponse as string) as ProviderResponse,
          true,
        );
      }
    }

    // Define the expected response structure
    interface LlamaResponse {
      choices?: Array<{
        message: {
          content: string;
        };
        finish_reason?: string | null;
      }>;
      usage?: {
        total_tokens: number;
        prompt_tokens: number;
        completion_tokens: number;
      };
    }

    let data: LlamaResponse;
    try {
      const client = await this.getClientWithCredentials();
      const projectId = await this.getProjectId();
      // Llama models use a different endpoint format
      const url = `https://${apiHost}/v1beta1/projects/${projectId}/locations/${region}/endpoints/openapi/chat/completions`;

      const res = await client.request({
        url,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
        },
        data: body,
        timeout: getRequestTimeoutMs(),
      });

      data = res.data as LlamaResponse;
      logger.debug('Llama API response', {
        choiceCount: data.choices?.length ?? 0,
        hasUsage: data.usage !== undefined,
        totalTokens: data.usage?.total_tokens,
        promptTokens: data.usage?.prompt_tokens,
        completionTokens: data.usage?.completion_tokens,
      });
    } catch (err) {
      const error = err as GaxiosError;
      if (error.response && error.response.data) {
        logger.debug('Llama API error', {
          status: error.response.status,
          statusText: error.response.statusText,
          hasResponseData: error.response.data !== undefined,
        });
        return {
          error: `API call error: ${JSON.stringify(error.response.data)}`,
        };
      }
      logger.debug('Llama API error', {
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        error: `API call error: ${String(err)}`,
      };
    }

    try {
      // Extract the completion text; an empty string is a valid completion.
      const output = data?.choices?.[0]?.message?.content;

      if (typeof output !== 'string') {
        return {
          error: `No output found in Llama API response: ${JSON.stringify(data)}`,
        };
      }

      // Extract token usage information if available
      const tokenUsage: TokenUsage = {
        total: data.usage?.total_tokens || 0,
        prompt: data.usage?.prompt_tokens || 0,
        completion: data.usage?.completion_tokens || 0,
        numRequests: 1,
      };

      const finishReason = normalizeFinishReason(data.choices?.[0]?.finish_reason);
      const response = {
        cached: false,
        output,
        tokenUsage,
        ...(finishReason && { finishReason }),
      };

      if (cache && cacheKey) {
        await cache.set(cacheKey, JSON.stringify(response));
      }

      return response;
    } catch (err) {
      return {
        error: `Llama API response error: ${String(err)}. Response data: ${JSON.stringify(data)}`,
      };
    }
  }

  // cleanup() is inherited from GoogleGenericProvider
}

export class VertexEmbeddingProvider implements ApiEmbeddingProvider {
  readonly supportsEmbeddingCancellation = true;

  modelName: string;
  config: GoogleProviderConfig;
  env?: EnvOverrides;

  constructor(modelName: string, options: GoogleProviderOptions = {}) {
    this.modelName = modelName;
    this.config = options.config || {};
    this.env = options.env;
  }

  /**
   * Helper method to get Google client with credentials support
   */
  async getClientWithCredentials() {
    const { client } = await getGoogleClient(getVertexClientOptions(this));
    return client;
  }

  id() {
    return `vertex:${this.modelName}`;
  }

  getRegion(): string {
    if (isGeminiEmbedding2(this.modelName)) {
      return GoogleAuthManager.resolveRegion(this.config, this.env, undefined, 'global');
    }
    return GoogleAuthManager.resolveRegion(this.config, this.env);
  }

  getApiVersion(): string {
    return this.config.apiVersion || 'v1';
  }

  getApiHost(): string {
    return getVertexApiHost(this.getRegion(), this.config.apiHost, this.env);
  }

  async getProjectId(): Promise<string> {
    return await resolveProjectId(this.config, this.env);
  }

  async callApi(): Promise<ProviderResponse> {
    throw new Error('Vertex API does not provide text inference.');
  }

  async callEmbeddingApi(
    input: string,
    _context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderEmbeddingResponse> {
    const abortSignal = options?.abortSignal;
    abortSignal?.throwIfAborted();
    const embedContent = isGeminiEmbedding2(this.modelName);
    if (embedContent) {
      const error = getEmbedding2OptionError(this.config, this.modelName);
      if (error) {
        throw new Error(error);
      }
    }
    const dimensions = this.config.outputDimensionality;
    const body = embedContent
      ? {
          content: { parts: [{ text: input }] },
          ...(dimensions !== undefined && {
            embedContentConfig: { outputDimensionality: dimensions },
          }),
        }
      : {
          instances: [
            {
              content: input,
              ...(this.config.taskType !== undefined && { task_type: this.config.taskType }),
              ...(this.config.title !== undefined && { title: this.config.title }),
            },
          ],
          parameters: {
            autoTruncate: this.config.autoTruncate ?? false,
            ...(dimensions !== undefined && { outputDimensionality: dimensions }),
          },
        };

    let data: VertexEmbeddingPredictResponse = {};
    try {
      const client = await waitForPromiseWithAbort(this.getClientWithCredentials(), abortSignal);
      const projectId = await waitForPromiseWithAbort(this.getProjectId(), abortSignal);
      const url = `https://${this.getApiHost()}/${this.getApiVersion()}/projects/${projectId}/locations/${this.getRegion()}/publishers/google/models/${
        this.modelName
      }:${embedContent ? 'embedContent' : 'predict'}`;
      const res = await waitForPromiseWithAbort<{ data: VertexEmbeddingPredictResponse }>(
        client.request({
          url,
          method: 'POST',
          data: body,
          timeout: client.transporter.defaults.timeout ?? getRequestTimeoutMs(),
          ...vertexRequestCancellation(client, abortSignal),
        }),
        abortSignal,
      );
      data = res.data;
    } catch (err) {
      abortSignal?.throwIfAborted();
      logger.error(`Vertex API call error: ${err}`);
      throw err;
    }

    const prediction = data.predictions?.[0];
    const embeddingData = prediction?.embeddings;
    const values = embedContent ? data.embedding?.values : embeddingData?.values;
    if (!isEmbeddingVector(values)) {
      throw new Error('No valid embeddings returned from Vertex API.');
    }

    const promptTokens = embedContent ? data.usageMetadata?.promptTokenCount : undefined;
    return {
      embedding: values,
      ...(embedContent && {
        cost:
          promptTokens === undefined
            ? undefined
            : calculateGoogleCost(this.modelName, this.config, promptTokens, 0, true),
      }),
      tokenUsage: {
        ...(embedContent && { prompt: promptTokens }),
        total: embedContent
          ? (data.usageMetadata?.totalTokenCount ?? data.usageMetadata?.promptTokenCount)
          : (embeddingData?.statistics?.token_count ?? 0),
        numRequests: 1,
      },
    };
  }
}

const DEFAULT_VERTEX_MODEL = 'gemini-3.8-flash';
const DEFAULT_VERTEX_REGION = 'global';
const DEFAULT_VERTEX_EMBEDDING_MODEL = 'gemini-embedding-001';

export function getGoogleVertexEmbeddingProvider(env?: EnvOverrides) {
  return new VertexEmbeddingProvider(DEFAULT_VERTEX_EMBEDDING_MODEL, {
    env,
    config: { keyFilename: GoogleAuthManager.getAdcFilename(env) },
  });
}

export function getGoogleVertexProviders(env?: EnvOverrides) {
  const keyFilename = GoogleAuthManager.getApiKey({}, env, true).apiKey
    ? undefined
    : GoogleAuthManager.getAdcFilename(env);
  const gradingProvider = new VertexChatProvider(DEFAULT_VERTEX_MODEL, {
    preferInteractions: true,
    env,
    config: { region: DEFAULT_VERTEX_REGION, keyFilename },
  });
  return {
    embeddingProvider: getGoogleVertexEmbeddingProvider(env),
    gradingJsonProvider: gradingProvider,
    gradingProvider,
    suggestionsProvider: gradingProvider,
    synthesizeProvider: gradingProvider,
    webSearchProvider: new VertexChatProvider(DEFAULT_VERTEX_MODEL, {
      env,
      config: { region: DEFAULT_VERTEX_REGION, keyFilename, tools: [{ googleSearch: {} }] },
    }),
  };
}

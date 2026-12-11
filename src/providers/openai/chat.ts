import { fetchWithCache } from '../../cache';
import { getEnvFloat, getEnvInt, getEnvString } from '../../envars';
import logger from '../../logger';
import { getProviderCallExecutionContext } from '../../scheduler/providerCallExecutionContext';
import {
  DEFINITIVE_BILLING_ERROR_CODES,
  formatRateLimitErrorMessage,
  HttpRateLimitError,
} from '../../util/fetch/errors';
import { isCallerAbortError } from '../../util/fetch/requestSignal';
import {
  isResponseHeadersObserverError,
  preserveResponseHeadersObserverError,
} from '../../util/fetch/responseHeadersObserver';
import { FINISH_REASON_MAP, normalizeFinishReason } from '../../util/finishReason';
import { renderVarsInObject } from '../../util/index';
import { getChatFinishFields } from '../finishReason';
import {
  executeProviderFunctionCallback,
  loadProviderCallbackFromFileUrl,
} from '../functionCallbackUtils';
import { MCPClient } from '../mcp/client';
import { transformMCPToolsToOpenAi } from '../mcp/transform';
import { getMcpErrorMessage, isMcpErrorResult, normalizeMcpToolContent } from '../mcp/util';
import { isChatSearchModel } from '../nativeSearch';
import {
  calculateOpenRouterResponseCost,
  getOpenRouterBillingMetadata,
  isOpenRouterEndpoint,
} from '../openrouterBilling';
import {
  getOpenAIDefaultMaxTokens,
  getOpenAIDefaultTemperature,
  getRequestTimeoutMs,
  parseChatPrompt,
  throwIfAborted,
  transformToolChoice,
  waitForPromiseWithAbort,
} from '../shared';
import {
  extractProviderResponseAttributes,
  type GenAISpanContext,
  withGenAISpan,
} from '../tracing';
import { OpenAiGenericProvider } from './';
import { calculateOpenAIUsageCost, usesAzureOpenAiBilling } from './billing';
import {
  applyGpt6RequestRules,
  getGpt6ChatReasoningEffort,
  getShorthandReasoning,
  isGpt6Model,
  resolveGpt6ChatOutputCap,
} from './gpt6';
import { OPENAI_SHORTHAND_TOKEN_LIMIT_FIELDS, resolveShorthandOutputLimit } from './outputLimit';
import {
  getChatRequestAttributes,
  isOpenAiJsonSchemaFormat,
  prepareOpenAiFunctions,
  prepareOpenAiReasoning,
  prepareOpenAiResponseFormat,
  prepareOpenAiTools,
} from './prepare';
import { assertChatHasNoResponseHistory } from './routing';
import {
  appendOpenAiApiPath,
  assertOpenAiApiModel,
  formatOpenAiError,
  getOpenAiChatChoiceError,
  getOpenAiEffectiveServiceTier,
  getOpenAiGatewayErrorType,
  getOpenAiGatewayProviderCode,
  getOpenAiPartialOutput,
  getOpenAiPolicyRefusal,
  getTokenUsage,
  isCustomOpenAiEndpoint,
  isOpenAiErrorOnlyResponse,
  isOpenAiFirstPartyApiUrl,
  normalizeOpenAiBillingModelName,
  normalizeOpenAiServiceTierForWire,
  OPENAI_CHAT_MODELS,
  omitDeprecatedClaudeSamplingParams,
  validateFunctionCall,
} from './util';
import type OpenAI from 'openai';

import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';
import type { ProviderOptions } from '../../types/providers';
import type { MCPToolResult, McpToolCallEntry } from '../mcp/types';
import type { OpenAiBillingConfig, OpenAiChatConfig, OpenAiRequestBody } from './config';

export type OpenAiChatCompletionCostData = Partial<
  Pick<OpenAI.Chat.Completions.ChatCompletion, 'created' | 'service_tier' | 'usage'>
>;

export function getOpenAiGatewayRateLimitKind(data: unknown): 'quota' | 'rate_limit' | undefined {
  const providerCode = getOpenAiGatewayProviderCode(data);
  if (providerCode && DEFINITIVE_BILLING_ERROR_CODES.has(providerCode.toLowerCase())) {
    return 'quota';
  }
  return getOpenAiGatewayErrorType(data) === 'rate_limit_exceeded' ? 'rate_limit' : undefined;
}

export function getOpenAiRateLimitResponse(
  error: unknown,
  responseHeaders?: Record<string, string>,
): ProviderResponse | undefined {
  if (!(error instanceof HttpRateLimitError)) {
    return undefined;
  }
  return {
    error: formatRateLimitErrorMessage(error),
    metadata: {
      rateLimitKind: error.kind,
      http: {
        status: error.status,
        statusText: error.statusText,
        headers: error.headers ?? responseHeaders ?? {},
      },
    },
  };
}

function getChatSearchCitations(
  annotations: unknown,
  output: unknown,
): Array<{ url: string; content: string }> {
  if (!Array.isArray(annotations)) {
    return [];
  }

  return annotations.flatMap((annotation) => {
    const citation = annotation?.type === 'url_citation' ? annotation.url_citation : undefined;
    if (typeof citation?.url !== 'string' || !/^https?:\/\//i.test(citation.url)) {
      return [];
    }

    const excerpt =
      typeof output === 'string' &&
      Number.isInteger(citation.start_index) &&
      Number.isInteger(citation.end_index)
        ? output.slice(citation.start_index, citation.end_index + 1).trim()
        : '';
    const title = typeof citation.title === 'string' ? citation.title.trim() : '';

    return [
      { url: citation.url, content: [title, excerpt].filter(Boolean).join(': ') || citation.url },
    ];
  });
}

function getChatSearchSurcharge(modelName: string): number {
  const billingModelName = normalizeOpenAiBillingModelName(modelName);
  if (billingModelName.includes('/')) {
    return 0;
  }
  if (/^gpt-5-search-api(?:-|$)/.test(billingModelName)) {
    return 0.01;
  }
  if (/^gpt-4o(?:-mini)?-search-preview(?:-|$)/.test(billingModelName)) {
    return 0.025;
  }
  return 0;
}

type OpenRouterReasoning = {
  effort?: unknown;
  enabled?: unknown;
  max_tokens?: unknown;
  [key: string]: unknown;
};
type OpenRouterPassthrough = {
  reasoning_effort?: unknown;
  reasoning?: OpenRouterReasoning | null;
  max_tokens?: number | null;
  max_completion_tokens?: number | null;
};

function getOpenRouterPassthrough(config?: OpenAiChatConfig): OpenRouterPassthrough {
  const passthrough = config?.passthrough;
  return passthrough && typeof passthrough === 'object' && !Array.isArray(passthrough)
    ? (passthrough as OpenRouterPassthrough)
    : {};
}

function getOpenRouterReasoningControl(
  config?: OpenAiChatConfig,
  vars: CallApiContextParams['vars'] = {},
) {
  const passthrough = getOpenRouterPassthrough(config);
  const efforts = [
    ['flat', config?.reasoning_effort],
    ['flat', passthrough.reasoning_effort],
    ['nested', passthrough.reasoning === null ? null : passthrough.reasoning?.effort],
  ] as const;
  for (const [kind, configured] of efforts) {
    if (configured === undefined) {
      continue;
    }
    const value = renderVarsInObject(configured, vars);
    if (value === null || value === '') {
      return { kind: 'reset' as const };
    }
    if (value !== undefined) {
      return { kind, value };
    }
  }
  const budget = renderVarsInObject(passthrough.reasoning?.max_tokens, vars);
  if (budget === null) {
    return { kind: 'reset' as const };
  }
  if (budget !== undefined) {
    return { kind: 'budget' as const, value: budget };
  }
  const enabled = renderVarsInObject(passthrough.reasoning?.enabled, vars);
  if (typeof enabled === 'boolean') {
    return { kind: 'enabled' as const, value: enabled };
  }
  return undefined;
}

function reconcileOpenRouterReasoning(
  body: Record<string, unknown>,
  providerConfig: OpenAiChatConfig,
  promptConfig?: OpenAiChatConfig,
  vars?: CallApiContextParams['vars'],
): void {
  const providerReasoning = getOpenRouterPassthrough(providerConfig).reasoning;
  const promptReasoning = getOpenRouterPassthrough(promptConfig).reasoning;
  const hasReasoning =
    promptReasoning !== null && (providerReasoning != null || promptReasoning != null);
  const reasoning = hasReasoning ? { ...providerReasoning, ...promptReasoning } : undefined;
  const control =
    getOpenRouterReasoningControl(promptConfig, vars) ??
    getOpenRouterReasoningControl(providerConfig, vars);
  if (!control) {
    if (typeof body.reasoning_effort === 'function') {
      delete body.reasoning_effort;
    }
    if (reasoning) {
      if (typeof reasoning.effort === 'function') {
        delete reasoning.effort;
      }
      if (typeof reasoning.max_tokens === 'function') {
        delete reasoning.max_tokens;
      }
      body.reasoning = reasoning;
    }
    return;
  }

  if (control.kind === 'reset') {
    delete body.reasoning_effort;
    if (reasoning) {
      delete reasoning.effort;
      delete reasoning.enabled;
      delete reasoning.max_tokens;
    }
    if (reasoning && Object.keys(reasoning).length) {
      body.reasoning = reasoning;
    } else {
      delete body.reasoning;
    }
    return;
  }

  if (control.kind === 'enabled') {
    const normalizedReasoning = { ...reasoning, enabled: control.value };
    delete normalizedReasoning.effort;
    delete normalizedReasoning.max_tokens;
    body.reasoning = normalizedReasoning;
    delete body.reasoning_effort;
    return;
  }

  if (control.kind === 'budget') {
    const normalizedReasoning = {
      ...reasoning,
      max_tokens: control.value,
    };
    delete normalizedReasoning.effort;
    if (normalizedReasoning.enabled === false) {
      delete normalizedReasoning.enabled;
    }
    body.reasoning = normalizedReasoning;
    delete body.reasoning_effort;
    return;
  }

  const effort = control.value;
  delete reasoning?.max_tokens;
  if (
    reasoning &&
    typeof reasoning.enabled === 'boolean' &&
    reasoning.enabled === (effort === 'none')
  ) {
    delete reasoning.enabled;
  }
  // OpenRouter rejects conflicting aliases; retain nested options when canonicalizing an effort.
  if (
    reasoning &&
    (control.kind === 'nested' || Object.prototype.hasOwnProperty.call(reasoning, 'effort'))
  ) {
    body.reasoning = { ...reasoning, effort };
    delete body.reasoning_effort;
  } else {
    body.reasoning_effort = effort;
    if (reasoning && Object.keys(reasoning).length) {
      body.reasoning = reasoning;
    } else if (reasoning || promptReasoning === null) {
      delete body.reasoning;
    }
  }
}

export class OpenAiChatCompletionProvider extends OpenAiGenericProvider {
  getImageInputFormat(): 'openai' {
    return 'openai';
  }

  hasWebSearchCapability(): boolean {
    return isChatSearchModel(this.modelName, this.config.passthrough);
  }

  private usesOpenRouter(): boolean {
    const system = this.getGenAISystem();
    return (
      system === 'openrouter' || (system === 'openai' && isOpenRouterEndpoint(this.getApiUrl()))
    );
  }

  private usesGatewayErrorFormat(): boolean {
    const system = this.getGenAISystem();
    return (
      system === 'openrouter' || (system === 'openai' && isCustomOpenAiEndpoint(this.getApiUrl()))
    );
  }

  getAudioInputFormat(): 'openai' | undefined {
    const model =
      (this.config.passthrough as { model?: unknown } | undefined)?.model ?? this.modelName;
    return typeof model === 'string' && /^gpt-(?:audio|4o(?:-mini)?-audio)(?:-|$)/.test(model)
      ? 'openai'
      : undefined;
  }

  static OPENAI_CHAT_MODELS = OPENAI_CHAT_MODELS;

  static OPENAI_CHAT_MODEL_NAMES = OPENAI_CHAT_MODELS.map((model) => model.id);

  config: OpenAiChatConfig;
  private readonly bridgesGpt62ChatTools: boolean;
  private readonly shorthand: boolean;
  private mcpClient: MCPClient | null = null;
  private initializationPromise: Promise<void> | null = null;
  private initializationPending = false;
  private initializationWaiters = 0;
  private lastInitializationWaitCancelled = false;
  private loadedFunctionCallbacks: Record<string, Function> = {};

  constructor(
    modelName: string,
    options: Pick<ProviderOptions<OpenAiChatConfig>, 'config' | 'id' | 'env'> & {
      bridgesGpt62ChatTools?: boolean;
      shorthand?: boolean;
    } = {},
  ) {
    if (!OpenAiChatCompletionProvider.OPENAI_CHAT_MODEL_NAMES.includes(modelName)) {
      logger.debug(`Using unknown chat model: ${modelName}`);
    }
    super(modelName, options);
    this.bridgesGpt62ChatTools = options.bridgesGpt62ChatTools ?? false;
    this.shorthand = options.shorthand ?? false;
    this.config = options.config ? { ...options.config } : {};

    if (this.config.mcp?.enabled) {
      this.startMCPInitialization();
    }
  }

  validateFunctionToolCall(output: string | object, vars?: CallApiContextParams['vars']): void {
    validateFunctionCall(output, this.config.functions, vars);
  }

  private startMCPInitialization(): void {
    this.initializationPending = true;
    this.lastInitializationWaitCancelled = false;
    const initialization = this.initializeMCP().finally(() => {
      if (this.initializationPromise === initialization) {
        this.initializationPending = false;
      }
    });
    this.initializationPromise = initialization;
    void initialization.catch(() => undefined);
  }

  private async initializeMCP(): Promise<void> {
    this.mcpClient = new MCPClient(this.config.mcp!);
    await this.mcpClient.initialize();
  }

  async cleanup(): Promise<void> {
    if (this.mcpClient) {
      const mcpClient = this.mcpClient;
      const initialization = this.initializationPromise;
      const cleanup = (async () => {
        try {
          await initialization;
        } finally {
          try {
            await mcpClient.cleanup();
          } finally {
            if (this.mcpClient === mcpClient) {
              this.mcpClient = null;
              this.initializationPromise = null;
            }
          }
        }
      })();
      if (
        this.initializationPending &&
        this.lastInitializationWaitCancelled &&
        this.initializationWaiters === 0
      ) {
        // Teardown must not rejoin startup abandoned by its last caller. The
        // shared work still owns eventual resource cleanup, including late failure.
        this.mcpClient = null;
        this.initializationPromise = null;
        void cleanup.catch((error) => {
          logger.debug('MCP cleanup after cancelled initialization failed', { error });
        });
        return;
      }
      await cleanup;
    }
  }

  protected isReasoningCapabilityModel(modelName: string): boolean {
    return super.isReasoningModel(modelName);
  }

  protected supportsTemperatureForCapabilityModel(modelName: string): boolean {
    return !this.isReasoningCapabilityModel(modelName);
  }

  /**
   * Loads a function from an external file
   * @param fileRef The file reference in the format 'file://path/to/file:functionName'
   * @returns The loaded function
   */
  private async loadExternalFunction(fileRef: string): Promise<Function> {
    return loadProviderCallbackFromFileUrl(fileRef);
  }

  /**
   * Executes a function callback with proper error handling
   */
  private async executeFunctionCallback(
    functionName: string,
    args: string,
    config: Pick<OpenAiChatConfig, 'functionToolCallbacks'>,
    callId?: string,
    abortSignal?: AbortSignal,
    onCompleted?: (result: string) => void,
  ): Promise<string> {
    return executeProviderFunctionCallback({
      functionName,
      args,
      callId,
      abortSignal,
      onCompleted,
      callbacks: config.functionToolCallbacks,
      cache: this.loadedFunctionCallbacks,
    });
  }

  async getOpenAiBody(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ) {
    // Merge configs from the provider and the prompt
    const promptConfig = context?.prompt?.config;
    const mergedConfig: OpenAiChatConfig = { ...this.config, ...promptConfig };
    const passthrough: Record<string, unknown> | undefined = mergedConfig.passthrough
      ? { ...mergedConfig.passthrough }
      : undefined;
    const config = { ...mergedConfig, passthrough };
    const overrides = { ...passthrough };
    const effectiveServiceTier = getOpenAiEffectiveServiceTier(this.config, promptConfig);

    const messages = parseChatPrompt(prompt, [{ role: 'user', content: prompt }]);

    const passthroughModel = typeof overrides.model === 'string' ? overrides.model : undefined;
    const capabilityModelName = this.normalizeCapabilityModelName(
      passthroughModel ?? this.getCapabilityModelName(),
    ).replace(/(^|\/)ft:/, '$1');
    // Repeating the configured model must preserve subclass capabilities, such as
    // Mantle Grok's completion cap and temperature support.
    const usesConfiguredCapabilities =
      capabilityModelName ===
      this.normalizeCapabilityModelName(this.getCapabilityModelName()).replace(/(^|\/)ft:/, '$1');
    const isGPT5Model = this.isGPT5Model(capabilityModelName);
    const isOSeriesModel =
      capabilityModelName.startsWith('o1') ||
      capabilityModelName.startsWith('o3') ||
      capabilityModelName.startsWith('o4') ||
      capabilityModelName.includes('/o1') ||
      capabilityModelName.includes('/o3') ||
      capabilityModelName.includes('/o4');
    const isGPT6Model = isGpt6Model(capabilityModelName);
    const isOpenRouterGpt6 = isGPT6Model && this.usesOpenRouter();
    const isReasoningModel = usesConfiguredCapabilities
      ? this.isReasoningModel()
      : this.isReasoningCapabilityModel(capabilityModelName);
    const nativeShorthand = this.shorthand && isOpenAiFirstPartyApiUrl(this.getApiUrl());
    if (nativeShorthand) {
      assertChatHasNoResponseHistory(config, 'openai');
    }
    const translateShorthand = nativeShorthand && !isGPT6Model;
    const limitField = isReasoningModel || isGPT5Model ? 'max_completion_tokens' : 'max_tokens';
    let outputLimit = translateShorthand
      ? resolveShorthandOutputLimit(this.config, promptConfig)
      : undefined;
    if (outputLimit === undefined) {
      if (isReasoningModel) {
        outputLimit = config.max_completion_tokens ?? getEnvInt('OPENAI_MAX_COMPLETION_TOKENS');
      } else if (!isGPT5Model) {
        outputLimit = config.max_tokens ?? getOpenAIDefaultMaxTokens(config.omitDefaults);
      }
    }
    if (translateShorthand) {
      for (const key of OPENAI_SHORTHAND_TOKEN_LIMIT_FIELDS) {
        delete overrides[key];
      }
    }

    const supportsTemperature =
      isGPT6Model ||
      (usesConfiguredCapabilities
        ? this.supportsTemperature()
        : this.supportsTemperatureForCapabilityModel(capabilityModelName));
    const temperature = supportsTemperature
      ? (config.temperature ?? getOpenAIDefaultTemperature(config.omitDefaults))
      : undefined;
    if (translateShorthand && isReasoningModel) {
      const reasoning = getShorthandReasoning(this.config, promptConfig, (value) =>
        renderVarsInObject(value, context?.vars ?? {}),
      );
      delete overrides.reasoning;
      if (reasoning?.effort) {
        overrides.reasoning_effort = reasoning.effort;
      } else {
        delete overrides.reasoning_effort;
      }
    } else if (
      !isGPT6Model &&
      config.reasoning_effort &&
      (isReasoningModel || capabilityModelName.includes('gpt-oss'))
    ) {
      overrides.reasoning_effort = renderVarsInObject(config.reasoning_effort, context?.vars ?? {});
    }
    if (!translateShorthand && config.reasoning && isOSeriesModel) {
      overrides.reasoning = prepareOpenAiReasoning(config.reasoning, context?.vars);
    }

    // --- MCP tool injection logic ---
    const mcpTools = this.mcpClient ? transformMCPToolsToOpenAi(this.mcpClient.getAllTools()) : [];
    const loadedTools =
      (await prepareOpenAiTools(config.tools, context?.vars, callApiOptions?.abortSignal)) ?? [];
    const functions = prepareOpenAiFunctions(config.functions, context?.vars);
    const responseFormat = prepareOpenAiResponseFormat(config.response_format, context?.vars);
    // Transform tools to OpenAI format if needed
    const fileTools = loadedTools;
    const allTools = [...mcpTools, ...fileTools];
    // --- End MCP tool injection logic ---

    const bodyFields = {
      model: this.modelName,
      messages,
      seed: config.seed,
      ...(outputLimit == null ? {} : { [limitField]: outputLimit }),
      ...(temperature === undefined ? {} : { temperature }),
      ...(config.top_p !== undefined || getEnvString('OPENAI_TOP_P')
        ? { top_p: config.top_p ?? getEnvFloat('OPENAI_TOP_P', 1) }
        : {}),
      ...(config.presence_penalty !== undefined || getEnvString('OPENAI_PRESENCE_PENALTY')
        ? {
            presence_penalty: config.presence_penalty ?? getEnvFloat('OPENAI_PRESENCE_PENALTY', 0),
          }
        : {}),
      ...(config.frequency_penalty !== undefined || getEnvString('OPENAI_FREQUENCY_PENALTY')
        ? {
            frequency_penalty:
              config.frequency_penalty ?? getEnvFloat('OPENAI_FREQUENCY_PENALTY', 0),
          }
        : {}),
      ...(config.functions
        ? {
            functions,
          }
        : {}),
      ...(config.function_call ? { function_call: config.function_call } : {}),
      ...(allTools.length > 0 ? { tools: allTools } : {}),
      ...(config.tool_choice
        ? { tool_choice: transformToolChoice(config.tool_choice, 'openai') }
        : {}),
      ...(config.tool_resources ? { tool_resources: config.tool_resources } : {}),
      ...(config.response_format
        ? {
            response_format: responseFormat,
          }
        : {}),
      ...(callApiOptions?.includeLogProbs ? { logprobs: callApiOptions.includeLogProbs } : {}),
      ...(config.stop ? { stop: config.stop } : {}),
      ...(config.safety_identifier === undefined
        ? {}
        : { safety_identifier: config.safety_identifier }),
      ...(config.prompt_cache_key === undefined
        ? {}
        : { prompt_cache_key: config.prompt_cache_key }),
      ...(config.prompt_cache_options === undefined
        ? {}
        : { prompt_cache_options: config.prompt_cache_options }),
      ...(config.prompt_cache_retention === undefined
        ? {}
        : { prompt_cache_retention: config.prompt_cache_retention }),
      ...overrides,
      ...(effectiveServiceTier === undefined
        ? {}
        : {
            service_tier: normalizeOpenAiServiceTierForWire(effectiveServiceTier, this.getApiUrl()),
          }),
      ...(capabilityModelName.includes('audio')
        ? {
            modalities: config.modalities || ['text', 'audio'],
            audio: config.audio || { voice: 'alloy', format: 'wav' },
          }
        : {}),
      ...((isGPT5Model || isGPT6Model) && config.verbosity ? { verbosity: config.verbosity } : {}),
    };
    const body: OpenAiRequestBody<typeof bodyFields> = bodyFields;
    assertOpenAiApiModel(body.model, this.getApiUrl());

    Object.assign(body, getChatRequestAttributes(config));

    // Sanitize body for models that reject max_tokens (e.g. GPT-5, reasoning models).
    // This catches max_tokens introduced via passthrough or YAML anchors that bypass
    // the normal token-limit selection above.
    if ((isReasoningModel || isGPT5Model) && 'max_tokens' in body) {
      delete body.max_tokens;
    }

    // Whether a native GPT-6 request reasons decides which environment limit applies to it.
    const gpt6Effort =
      isGPT6Model && !isOpenRouterGpt6
        ? getGpt6ChatReasoningEffort(this.config, context?.prompt?.config, (value) =>
            renderVarsInObject(value, context?.vars ?? {}),
          )
        : undefined;
    if (isGPT6Model) {
      const outputCap = resolveGpt6ChatOutputCap(
        this.config,
        context?.prompt?.config,
        isOpenRouterGpt6,
        {
          maxCompletionTokens: getEnvInt('OPENAI_MAX_COMPLETION_TOKENS'),
          // OPENAI_MAX_TOKENS limits the visible output of non-reasoning requests. As a GPT-6
          // cap it would also limit reasoning, as it never has for o-series or GPT-5 Chat
          // requests, so it applies only when reasoning is turned off. OpenRouter requests,
          // which have always honored it, keep falling back to it.
          maxTokens:
            isOpenRouterGpt6 || gpt6Effort === 'none' ? getEnvInt('OPENAI_MAX_TOKENS') : undefined,
        },
      );
      if (outputCap === undefined) {
        delete body.max_completion_tokens;
      } else {
        body.max_completion_tokens = outputCap;
      }
    }
    if (isOpenRouterGpt6) {
      reconcileOpenRouterReasoning(body, this.config, context?.prompt?.config, context?.vars);
    } else if (isGPT6Model) {
      if (config.reasoning != null) {
        throw new Error(
          'GPT-6 Chat Completions requests use reasoning_effort. Configure reasoning_effort, or use the Responses API for config.reasoning.',
        );
      }
      if (gpt6Effort === undefined) {
        delete body.reasoning_effort;
      } else {
        body.reasoning_effort = gpt6Effort;
      }
    }
    applyGpt6RequestRules(body, capabilityModelName, 'chat', {
      isOpenRouter: isOpenRouterGpt6,
      isAzure:
        isGPT6Model && usesAzureOpenAiBilling(config, this.getApiUrl(), this.getGenAISystem()),
      bridgesGpt62ChatTools: this.bridgesGpt62ChatTools,
    });

    omitDeprecatedClaudeSamplingParams(body);

    return {
      body,
      config: {
        ...config,
        functions,
        response_format: responseFormat,
        service_tier: effectiveServiceTier,
      },
    };
  }

  protected override getBillingModelName(config: OpenAiBillingConfig): string {
    const passthroughModel = (config.passthrough as { model?: unknown } | undefined)?.model;
    return typeof passthroughModel === 'string'
      ? passthroughModel
      : super.getBillingModelName(config);
  }

  protected getBillingRegion(): string | undefined {
    return undefined;
  }

  /**
   * Calculate the response cost from the provider's raw usage payload.
   *
   * OpenAI-compatible providers can override this hook when their API exposes
   * authoritative billing data or uses provider-specific token accounting.
   */
  protected calculateResponseCost(
    data: OpenAiChatCompletionCostData,
    config: OpenAiBillingConfig,
    cached: boolean,
  ): number | undefined {
    if (this.usesOpenRouter()) {
      return calculateOpenRouterResponseCost(data, config);
    }
    const modelName = this.getBillingModelName(config);
    const billingModelName = normalizeOpenAiBillingModelName(modelName);
    const tokenCost = calculateOpenAIUsageCost(billingModelName, config, data.usage, {
      apiUrl: this.getApiUrl(),
      cachedResponse: cached,
      createdAt: data.created,
      provider: this.getGenAISystem(),
      region: this.getBillingRegion(),
      regionalProcessing: this.getGenAISystem() === 'bedrock',
      serviceTier: data.service_tier ?? config.service_tier,
    });
    const searchCost = cached ? 0 : getChatSearchSurcharge(modelName);

    return tokenCost === undefined ? searchCost || undefined : tokenCost + searchCost;
  }

  /** Include billing headers without changing existing provider hook arguments. */
  protected calculateResponseCostWithHeaders(
    data: OpenAiChatCompletionCostData,
    config: OpenAiBillingConfig,
    cached: boolean,
    _responseHeaders?: Record<string, string>,
  ): number | undefined {
    return this.calculateResponseCost(data, config, cached);
  }

  /**
   * Extract provider-specific fields while the raw OpenAI-compatible response is still available.
   */
  protected getProviderResponseMetadata(data: unknown): Record<string, unknown> {
    return this.usesOpenRouter() && data && typeof data === 'object'
      ? (getOpenRouterBillingMetadata(data as OpenAiChatCompletionCostData) ?? {})
      : {};
  }

  protected getChatTracingRequest(
    body: Record<string, unknown>,
  ): Pick<GenAISpanContext, 'maxTokens' | 'temperature' | 'topP' | 'stopSequences'> {
    const asNumber = (value: unknown) => (typeof value === 'number' ? value : undefined);
    return {
      maxTokens: asNumber(body.max_completion_tokens) ?? asNumber(body.max_tokens),
      temperature: asNumber(body.temperature),
      topP: asNumber(body.top_p),
      stopSequences: Array.isArray(body.stop)
        ? body.stop
        : typeof body.stop === 'string'
          ? [body.stop]
          : undefined,
    };
  }

  // Adapters can collect a wire-format stream before the shared response/tool parser runs.
  protected getChatResponseFormat(_body: Record<string, any>): 'json' | 'text' {
    return 'json';
  }

  protected parseChatResponse(data: any, _body: Record<string, any>): any {
    return data;
  }

  // Adapters can recover usage from a thrown stream error or a parsed error envelope.
  protected getChatResponseErrorAccounting(
    _error: unknown,
    _config: OpenAiBillingConfig,
    _response?: OpenAiChatCompletionCostData,
  ): Pick<ProviderResponse, 'tokenUsage' | 'cost' | 'cached'> | undefined {
    return undefined;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    if (this.config.mcp?.enabled && !this.mcpClient) {
      throwIfAborted(callApiOptions?.abortSignal);
      this.startMCPInitialization();
    }
    if (this.initializationPromise == null) {
      throwIfAborted(callApiOptions?.abortSignal);
    } else {
      this.initializationWaiters++;
      let cancelled = false;
      try {
        await waitForPromiseWithAbort(this.initializationPromise, callApiOptions?.abortSignal);
      } catch (error) {
        cancelled = isCallerAbortError(error, callApiOptions?.abortSignal, {
          requireReasonMatch: true,
        });
        throw error;
      } finally {
        this.initializationWaiters--;
        if (this.initializationWaiters === 0) {
          this.lastInitializationWaitCancelled = cancelled;
        }
      }
    }
    throwIfAborted(callApiOptions?.abortSignal);
    const apiKey = this.getApiKey();
    if (this.requiresApiKey() && !apiKey) {
      throw new Error(this.getMissingApiKeyErrorMessage());
    }

    // Set up tracing context
    const spanContext: GenAISpanContext = {
      system: this.getGenAISystem(),
      operationName: 'chat',
      openaiApiType: 'chat_completions',
      model: this.modelName,
      providerId: this.id(),
      // Promptfoo context from test case if available
      evalId: context?.evaluationId || context?.test?.metadata?.evaluationId,
      testIndex: context?.testIdx ?? (context?.test?.vars?.__testIdx as number | undefined),
      promptLabel: context?.prompt?.label,
      // W3C Trace Context for linking to evaluation trace
      traceparent: context?.traceparent,
      // Request body for debugging/observability
      requestBody: prompt,
    };

    let prepared: Awaited<ReturnType<OpenAiChatCompletionProvider['getOpenAiBody']>>;
    try {
      prepared = await this.getOpenAiBody(prompt, context, callApiOptions);
    } catch (error) {
      return withGenAISpan(
        spanContext,
        async () => {
          throw error;
        },
        extractProviderResponseAttributes,
      );
    }
    const executionContext = getProviderCallExecutionContext();
    const onTargetResponse =
      executionContext?.targetProvider === this ? executionContext.onTargetResponse : undefined;
    // Wrap the API call in a span
    return withGenAISpan(
      { ...spanContext, ...this.getChatTracingRequest(prepared.body) },
      () =>
        this.callApiInternal(
          prepared,
          context,
          callApiOptions,
          apiKey,
          onTargetResponse ? (response) => onTargetResponse(prompt, response) : undefined,
        ),
      extractProviderResponseAttributes,
    );
  }

  /**
   * Internal implementation of callApi without tracing wrapper.
   * This is called by callApi after setting up the tracing span.
   */
  private async callApiInternal(
    prepared: Awaited<ReturnType<OpenAiChatCompletionProvider['getOpenAiBody']>>,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
    apiKey?: string,
    onCompletedTarget?: (response: ProviderResponse) => void,
  ): Promise<ProviderResponse> {
    const { body, config } = prepared;
    const getAuthHeaders = this.getRequestAuthentication();
    throwIfAborted(callApiOptions?.abortSignal);

    type OpenAIChatCompletionResponse = OpenAI.ChatCompletion & {
      choices: Array<
        OpenAI.ChatCompletion.Choice & {
          message: OpenAI.ChatCompletion.Choice['message'] & {
            reasoning?: string;
            reasoning_content?: string;
            audio?: {
              id: string;
              expires_at: number;
              data: string;
              transcript: string;
              format?: string;
            };
          };
        }
      >;
      usage?: OpenAI.ChatCompletion['usage'] & {
        audio_prompt_tokens?: number;
        audio_completion_tokens?: number;
      };
      error?: {
        code?: string;
        message?: string;
      };
    };

    let data: OpenAIChatCompletionResponse;
    let status = 0;
    let statusText = 'Error';
    let cached = false;
    let latencyMs: number | undefined;
    let deleteFromCache: (() => Promise<void>) | undefined;
    let responseHeaders: Record<string, string> | undefined;
    let preparedCompletion:
      | { data: OpenAIChatCompletionResponse; refusal?: ProviderResponse }
      | undefined;
    const getChoiceError = (
      data: OpenAIChatCompletionResponse,
      gatewayErrorFormat = this.usesGatewayErrorFormat(),
    ) =>
      (this.usesOpenRouter() ||
        (gatewayErrorFormat && getOpenAiGatewayErrorType(data) !== undefined)) &&
      !data?.error
        ? getOpenAiChatChoiceError(data)
        : undefined;
    const getChoiceErrorResponse = (
      data: OpenAIChatCompletionResponse,
      choiceError: NonNullable<ReturnType<typeof getOpenAiChatChoiceError>>,
    ): ProviderResponse => {
      const cost = this.calculateResponseCostWithHeaders(data, config, cached, responseHeaders);
      const rateLimitKind = getOpenAiGatewayRateLimitKind(data);
      return {
        error: `API error: ${choiceError.error.message}`,
        tokenUsage: data?.usage ? getTokenUsage(data, cached) : undefined,
        cached,
        latencyMs,
        ...(cost === undefined ? {} : { cost }),
        raw: data,
        metadata: {
          ...this.getProviderResponseMetadata(data),
          ...(rateLimitKind ? { rateLimitKind } : {}),
          http: { status, statusText, headers: responseHeaders ?? {} },
        },
      };
    };
    const getRefusalResponse = (
      data: OpenAIChatCompletionResponse,
      cached: boolean,
      latencyMs: number | undefined,
    ): ProviderResponse | undefined => {
      const choice = data?.choices?.[0];
      const message = choice?.message;
      const finishReason = normalizeFinishReason(choice?.finish_reason);
      if (!message || (!message.refusal && finishReason !== FINISH_REASON_MAP.content_filter)) {
        return undefined;
      }
      const cost = this.calculateResponseCostWithHeaders(data, config, cached, responseHeaders);
      return {
        output: message.refusal || message.content || 'Content filtered by provider',
        tokenUsage: getTokenUsage(data, cached),
        cached,
        latencyMs,
        ...(cost === undefined ? {} : { cost }),
        isRefusal: true,
        ...(finishReason && { finishReason }),
        guardrails: { flagged: true },
        metadata: {
          ...this.getProviderResponseMetadata(data),
          http: { status, statusText, headers: responseHeaders ?? {} },
        },
      };
    };
    try {
      // Streaming deadlines and latency include body consumption, not just headers.
      const responseFormat = this.getChatResponseFormat(body);
      const bustCache = this.shouldBustCache(context);
      let streamFailure: { error: unknown } | undefined;
      const prepareCompletion = (raw: unknown) => {
        if (streamFailure) {
          throw streamFailure.error;
        }
        preparedCompletion ??= { data: this.parseChatResponse(raw, body) };
        return preparedCompletion;
      };
      const canCacheStream = (raw: unknown) => {
        try {
          return !prepareCompletion(raw).data?.error;
        } catch (error) {
          // Report the failure once the caller has the HTTP metadata.
          streamFailure = { error };
          return false;
        }
      };
      const streamStartTime = responseFormat === 'text' ? Date.now() : undefined;
      const streamController = responseFormat === 'text' ? new AbortController() : undefined;
      const timeout = getRequestTimeoutMs();
      const streamTimeout = streamController
        ? setTimeout(
            () =>
              streamController.abort(new Error(`OpenAI chat stream timed out after ${timeout}ms`)),
            timeout,
          )
        : undefined;
      const requestSignal = streamController
        ? callApiOptions?.abortSignal
          ? AbortSignal.any([callApiOptions.abortSignal, streamController.signal])
          : streamController.signal
        : callApiOptions?.abortSignal;
      try {
        ({
          data,
          cached,
          status,
          statusText,
          latencyMs,
          deleteFromCache,
          headers: responseHeaders,
        } = await fetchWithCache<OpenAIChatCompletionResponse>(
          appendOpenAiApiPath(this.getApiUrl(), 'chat/completions'),
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(apiKey && !getAuthHeaders ? { Authorization: `Bearer ${apiKey}` } : {}),
              ...this.getOpenAiRequestHeaders(config.headers),
            },
            body: JSON.stringify(body),
            ...(getAuthHeaders ? { getAuthHeaders } : {}),
            ...(requestSignal ? { signal: requestSignal } : {}),
          },
          timeout,
          responseFormat,
          responseFormat === 'text' && !bustCache
            ? { canCacheResponse: canCacheStream }
            : bustCache,
          this.config.maxRetries,
          (response) => {
            status = response.status;
            statusText = response.statusText;
            responseHeaders = response.headers;
            if (response.status >= 200 && response.status < 300) {
              cached = response.cached;
              latencyMs =
                streamStartTime !== undefined && !response.cached
                  ? Date.now() - streamStartTime
                  : response.latencyMs;
              if (response.headers && getOpenAiGatewayRateLimitKind(response.data) !== 'quota') {
                callApiOptions?.onResponseHeaders?.(response.headers);
              }
              const completion = prepareCompletion(response.data);
              completion.refusal = getRefusalResponse(completion.data, cached, latencyMs);
            }
          },
          callApiOptions?.onResponseHeaders
            ? (backoff) => callApiOptions.onResponseHeaders?.(backoff.headers, backoff)
            : undefined,
        ));
      } finally {
        clearTimeout(streamTimeout);
      }
      if (streamStartTime !== undefined && !cached) {
        latencyMs = Date.now() - streamStartTime;
      }

      if (status >= 200 && status < 300) {
        // Fresh responses were parsed in the transport path. Cache hits skip that callback.
        data = preparedCompletion ? preparedCompletion.data : this.parseChatResponse(data, body);
      } else if (typeof data === 'string') {
        try {
          data = JSON.parse(data);
        } catch {
          // Preserve non-JSON error bodies and their HTTP status, including streaming requests.
        }
      }

      const gatewayErrorFormat = this.usesGatewayErrorFormat();
      const policy = getOpenAiPolicyRefusal(data, gatewayErrorFormat);
      if (policy) {
        const cost = this.calculateResponseCostWithHeaders(data, config, cached, responseHeaders);
        return {
          output:
            policy.partialOutput === undefined
              ? policy.message
              : getOpenAiPartialOutput(
                  policy.partialOutput,
                  isOpenAiJsonSchemaFormat(body.response_format),
                ),
          tokenUsage: data?.usage ? getTokenUsage(data, cached) : undefined,
          cached,
          latencyMs,
          ...(cost === undefined ? {} : { cost }),
          isRefusal: true,
          guardrails: {
            flagged: true,
            ...(policy.flaggedInput ? { flaggedInput: true } : {}),
            reason: policy.message,
          },
          raw: data,
          metadata: {
            ...this.getProviderResponseMetadata(data),
            ...(policy.code ? { providerPolicy: { code: policy.code } } : {}),
            http: { status, statusText, headers: responseHeaders ?? {} },
          },
        };
      }
      const choiceError = getChoiceError(data, gatewayErrorFormat);
      if (choiceError) {
        await deleteFromCache?.();
        return getChoiceErrorResponse(data, choiceError);
      }

      if (status < 200 || status >= 300) {
        const errorMessage = `API error: ${status} ${statusText}\n${typeof data === 'string' ? data : JSON.stringify(data)}`;
        const rateLimitKind = getOpenAiGatewayRateLimitKind(data);

        // OpenRouter also uses invalid_prompt for request errors; refusals have an explicit marker.
        if (
          typeof data === 'object' &&
          data?.error?.code === 'invalid_prompt' &&
          !this.usesOpenRouter() &&
          (!gatewayErrorFormat || getOpenAiGatewayErrorType(data) === undefined)
        ) {
          const cost = this.calculateResponseCostWithHeaders(data, config, cached, responseHeaders);

          return {
            output: errorMessage,
            tokenUsage: data?.usage ? getTokenUsage(data, cached) : undefined,
            cached,
            latencyMs,
            ...(cost === undefined ? {} : { cost }),
            isRefusal: true,
            guardrails: {
              flagged: true,
              flaggedInput: true, // This error specifically indicates input was rejected
            },
            metadata: {
              ...this.getProviderResponseMetadata(data),
              http: {
                status,
                statusText,
                headers: responseHeaders ?? {},
              },
            },
          };
        }

        return {
          error: errorMessage,
          metadata: {
            ...(rateLimitKind ? { rateLimitKind } : {}),
            http: {
              status,
              statusText,
              headers: responseHeaders ?? {},
            },
          },
        };
      }
    } catch (err) {
      const signal = callApiOptions?.abortSignal;
      const callerCancelled =
        !isResponseHeadersObserverError(callApiOptions?.onResponseHeaders, err) &&
        isCallerAbortError(err, signal);
      if (callerCancelled) {
        // Publication can still be pending after a complete refusal. Preserve
        // that provider diagnostic while its owned cache write settles later.
        if (preparedCompletion?.refusal) {
          return preparedCompletion.refusal;
        }
        if (
          onCompletedTarget &&
          isCallerAbortError(err, signal, { requireReasonMatch: true }) &&
          status >= 200 &&
          status < 300 &&
          preparedCompletion
        ) {
          const choiceError = getChoiceError(preparedCompletion.data);
          if (choiceError) {
            const completed = getChoiceErrorResponse(preparedCompletion.data, choiceError);
            const usage = completed.tokenUsage;
            // An empty retry must not become a completed target from its request count.
            const hasCompletedAccounting = [
              completed.cost,
              usage?.total,
              usage?.prompt,
              usage?.completion,
              usage?.cached,
              ...Object.values(usage?.completionDetails ?? {}),
            ].some((value) => (value ?? 0) > 0);
            if (hasCompletedAccounting) {
              onCompletedTarget(completed);
            }
            throwIfAborted(signal);
          }
        }
      }
      if (
        callerCancelled &&
        onCompletedTarget &&
        isCallerAbortError(err, signal, { requireReasonMatch: true }) &&
        status >= 200 &&
        status < 300 &&
        preparedCompletion?.data?.choices?.[0]?.message &&
        !preparedCompletion.data.error &&
        !getOpenAiChatChoiceError(preparedCompletion.data)
      ) {
        // The model response is complete even if its cache write is still pending.
        // Normalize it below; tool dispatch still checks the cancelled signal.
        data = preparedCompletion.data;
      } else {
        if (callerCancelled) {
          throwIfAborted(signal);
        }
        logger.error(`API call error: ${String(err)}`);
        await deleteFromCache?.();
        // Preserve the structured rate-limit signal so the scheduler honors
        // the transport-layer fail-fast contract (no retry on hard quotas)
        // and so the user-facing message stays the canonical
        // "Rate limit exceeded:" / "Quota exceeded:" form rather than being
        // wrapped in "API call error: HttpRateLimitError: ...".
        const rateLimitResponse = getOpenAiRateLimitResponse(err, responseHeaders);
        if (rateLimitResponse) {
          return preserveResponseHeadersObserverError(
            callApiOptions?.onResponseHeaders,
            err,
            rateLimitResponse,
          );
        }
        return preserveResponseHeadersObserverError(callApiOptions?.onResponseHeaders, err, {
          error: `API call error: ${String(err)}`,
          ...this.getChatResponseErrorAccounting(err, config),
          metadata: {
            http: {
              status,
              statusText,
              headers: responseHeaders ?? {},
            },
          },
        });
      }
    }

    let errorOrigin: 'tool' | undefined;
    let completedTargetResponse: (() => ProviderResponse) | undefined;
    let completedModelAccounting:
      | Pick<ProviderResponse, 'tokenUsage' | 'cost' | 'cached' | 'latencyMs'>
      | undefined;
    const completeResponse = (response: ProviderResponse): ProviderResponse => {
      if (callApiOptions?.abortSignal?.aborted) {
        completedTargetResponse = () => response;
        throwIfAborted(callApiOptions.abortSignal);
      }
      return response;
    };
    try {
      const refusal = preparedCompletion
        ? preparedCompletion.refusal
        : getRefusalResponse(data, cached, latencyMs);
      if (refusal) {
        return refusal;
      }
      // A completed error-only envelope is independent of caller cancellation.
      // Nonempty choices retain their existing success/refusal precedence.
      if (isOpenAiErrorOnlyResponse(data)) {
        return {
          error: formatOpenAiError({
            ...data,
            error: { ...data.error, message: data.error.message },
          }),
          ...this.getChatResponseErrorAccounting(data.error, config, data),
          metadata: {
            http: { status, statusText, headers: responseHeaders ?? {} },
          },
        };
      }
      // An observed target can retain a fully received plain response before
      // propagating cancellation. Tool execution keeps its own abort checks.
      if (!onCompletedTarget || !data?.choices?.[0]?.message) {
        throwIfAborted(callApiOptions?.abortSignal);
      }
      const message = data.choices[0].message;
      const { emptyLengthError } = this.getResponseProcessingOptions(body.model, data);
      const finishFields = getChatFinishFields(data.choices[0], emptyLengthError);
      const { finishReason } = finishFields;
      const cost = this.calculateResponseCostWithHeaders(data, config, cached, responseHeaders);
      const providerMetadata = this.getProviderResponseMetadata(data);
      completedModelAccounting = {
        tokenUsage: getTokenUsage(data, cached),
        cost,
        cached,
        latencyMs,
      };

      // Track content filtering for guardrails
      const contentFiltered = finishReason === FINISH_REASON_MAP.content_filter;

      let reasoning = '';
      let output: any = '';
      if (message.reasoning) {
        reasoning = message.reasoning;
        output = message.content;
      } else if (message.content && (message.function_call || message.tool_calls)) {
        if (Array.isArray(message.tool_calls) && message.tool_calls.length === 0) {
          output = message.content;
        } else {
          output = message;
        }
      } else if (
        message.content === null ||
        message.content === undefined ||
        (message.content === '' && (message.function_call || message.tool_calls))
      ) {
        output = message.function_call || message.tool_calls;
      } else {
        output = message.content;
      }
      const logProbs = data.choices[0].logprobs?.content?.map(
        (logProbObj: { token: string; logprob: number }) => logProbObj.logprob,
      );

      // Handle structured output
      if (isOpenAiJsonSchemaFormat(body.response_format) && typeof output === 'string') {
        try {
          output = JSON.parse(output);
        } catch (error) {
          logger.error(`Failed to parse JSON output: ${error}`);
        }
      }
      // Handle reasoning as thinking content if present and showThinking is enabled
      if (reasoning && typeof output === 'string' && (this.config.showThinking ?? true)) {
        output = `Thinking: ${reasoning}\n\n${output}`;
      }

      // Executed MCP tool calls, published as `metadata.toolCalls` so assertions can
      // check tool routing and arguments without wrapping the provider.
      const mcpToolCalls: McpToolCallEntry[] = [];

      // Handle function tool callbacks
      const functionCalls: any = message.function_call
        ? [message.function_call]
        : message.tool_calls;
      if (
        functionCalls &&
        finishReason !== FINISH_REASON_MAP.length &&
        (config.functionToolCallbacks || this.mcpClient)
      ) {
        const results: string[] = [];
        const callbackResponse = (
          outputs: string[],
          toolCalls: McpToolCallEntry[] = mcpToolCalls,
        ): ProviderResponse => ({
          output: outputs.join('\n'),
          tokenUsage: getTokenUsage(data, cached),
          cached,
          latencyMs,
          logProbs,
          ...(finishReason && { finishReason }),
          cost,
          guardrails: { flagged: contentFiltered },
          metadata: {
            ...providerMetadata,
            http: { status, statusText, headers: responseHeaders ?? {} },
            ...(toolCalls.length > 0 && { toolCalls }),
          },
        });
        let hasSuccessfulCallback = false;
        for (const functionCall of functionCalls) {
          throwIfAborted(callApiOptions?.abortSignal);
          const functionName = functionCall.name || functionCall.function?.name;

          // Try MCP first if available
          if (this.mcpClient) {
            const mcpTools = this.mcpClient.getAllTools();
            const mcpTool = mcpTools.find((tool) => tool.name === functionName);
            if (mcpTool) {
              const rawArgs = functionCall.arguments || functionCall.function?.arguments || '{}';
              const toolCallId = functionCall.id ?? functionCall.call_id;
              // Declared outside the try so the catch below can still report the
              // arguments; parsing stays inside it, so malformed JSON keeps failing
              // the call exactly as before.
              let parsedArgs: any;
              try {
                parsedArgs = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
                throwIfAborted(callApiOptions?.abortSignal);
                const mcpResult = await this.mcpClient.callTool(
                  functionName,
                  parsedArgs,
                  callApiOptions?.abortSignal,
                  ...(onCompletedTarget
                    ? [
                        (result: MCPToolResult) => {
                          const completedCount = results.length;
                          const completedToolCount = mcpToolCalls.length;
                          const isError = isMcpErrorResult(result);
                          const content = isError
                            ? getMcpErrorMessage(result)
                            : normalizeMcpToolContent(result.content);
                          completedTargetResponse = () =>
                            callbackResponse(
                              [
                                ...results.slice(0, completedCount),
                                `MCP Tool ${isError ? 'Error' : 'Result'} (${functionName}): ${content}`,
                              ],
                              [
                                ...mcpToolCalls.slice(0, completedToolCount),
                                {
                                  id: toolCallId,
                                  name: functionName,
                                  input: parsedArgs,
                                  output: content,
                                  is_error: isError,
                                },
                              ],
                            );
                        },
                      ]
                    : []),
                );

                if (isMcpErrorResult(mcpResult)) {
                  const errorMessage = getMcpErrorMessage(mcpResult);
                  results.push(`MCP Tool Error (${functionName}): ${errorMessage}`);
                  mcpToolCalls.push({
                    id: toolCallId,
                    name: functionName,
                    input: parsedArgs,
                    output: errorMessage,
                    is_error: true,
                  });
                  if (callApiOptions?.abortSignal?.aborted) {
                    return {
                      error: `MCP Tool Error (${functionName}): ${errorMessage}`,
                      tokenUsage: getTokenUsage(data, cached),
                      cached,
                      latencyMs,
                      logProbs,
                      ...(finishReason && { finishReason }),
                      cost,
                      guardrails: { flagged: contentFiltered },
                      metadata: {
                        ...providerMetadata,
                        errorOrigin: 'tool',
                        http: {
                          status,
                          statusText,
                          headers: responseHeaders ?? {},
                        },
                        toolCalls: mcpToolCalls,
                      },
                    };
                  }
                } else {
                  throwIfAborted(callApiOptions?.abortSignal);
                  const content = normalizeMcpToolContent(mcpResult?.content);
                  results.push(`MCP Tool Result (${functionName}): ${content}`);
                  mcpToolCalls.push({
                    id: toolCallId,
                    name: functionName,
                    input: parsedArgs,
                    output: content,
                    is_error: false,
                  });
                }
                hasSuccessfulCallback = true;
                continue; // Skip to next function call
              } catch (error) {
                if (
                  isCallerAbortError(error, callApiOptions?.abortSignal, {
                    requireReasonMatch: true,
                  })
                ) {
                  throwIfAborted(callApiOptions?.abortSignal);
                }
                if (callApiOptions?.abortSignal?.aborted) {
                  errorOrigin = 'tool';
                  throw error;
                }
                logger.debug(`MCP tool execution failed for ${functionName}: ${error}`);
                results.push(`MCP Tool Error (${functionName}): ${error}`);
                mcpToolCalls.push({
                  id: toolCallId,
                  name: functionName,
                  // `parsedArgs` is undefined when the argument JSON itself failed to
                  // parse; fall back to the raw payload so the call is still legible.
                  input: parsedArgs ?? rawArgs,
                  output: String(error),
                  is_error: true,
                });
                hasSuccessfulCallback = true;
                continue; // Skip to next function call
              }
            }
          }

          // Fall back to regular function callbacks
          if (config.functionToolCallbacks && config.functionToolCallbacks[functionName]) {
            try {
              throwIfAborted(callApiOptions?.abortSignal);
              const functionResult = await this.executeFunctionCallback(
                functionName,
                functionCall.arguments || functionCall.function?.arguments,
                config,
                functionCall.call_id ?? functionCall.id,
                callApiOptions?.abortSignal,
                onCompletedTarget
                  ? (result) => {
                      const completedCount = results.length;
                      completedTargetResponse = () =>
                        callbackResponse([...results.slice(0, completedCount), result]);
                    }
                  : undefined,
              );
              throwIfAborted(callApiOptions?.abortSignal);
              results.push(functionResult);
              hasSuccessfulCallback = true;
            } catch (error) {
              if (
                isCallerAbortError(error, callApiOptions?.abortSignal, {
                  requireReasonMatch: true,
                })
              ) {
                throwIfAborted(callApiOptions?.abortSignal);
              }
              if (callApiOptions?.abortSignal?.aborted) {
                errorOrigin = 'tool';
                throw error;
              }
              // If callback fails, fall back to original behavior (return the function call)
              logger.debug(
                `Function callback failed for ${functionName} with error ${error}, falling back to original output`,
              );
              hasSuccessfulCallback = false;
              break;
            }
          }
        }
        throwIfAborted(callApiOptions?.abortSignal);
        if (hasSuccessfulCallback && results.length > 0) {
          return callbackResponse(results);
        }
      }

      // Handle DeepSeek reasoning model's reasoning_content by prepending it to the output
      if (
        message.reasoning_content &&
        typeof message.reasoning_content === 'string' &&
        typeof output === 'string' &&
        (this.config.showThinking ?? true)
      ) {
        output = `Thinking: ${message.reasoning_content}\n\n${output}`;
      }
      if (message.audio) {
        return completeResponse({
          output: message.audio.transcript || '',
          audio: {
            id: message.audio.id,
            expiresAt: message.audio.expires_at,
            data: message.audio.data,
            transcript: message.audio.transcript,
            format: message.audio.format || body.audio?.format || 'wav',
          },
          tokenUsage: getTokenUsage(data, cached),
          cached,
          latencyMs,
          logProbs,
          ...(finishReason && { finishReason }),
          cost,
          guardrails: { flagged: contentFiltered },
          metadata: {
            ...providerMetadata,
            http: {
              status,
              statusText,
              headers: responseHeaders ?? {},
            },
            ...(mcpToolCalls.length > 0 && { toolCalls: mcpToolCalls }),
          },
        });
      }

      const citations = getChatSearchCitations(message.annotations, output);

      return completeResponse({
        output,
        tokenUsage: getTokenUsage(data, cached),
        cached,
        latencyMs,
        logProbs,
        ...finishFields,
        cost,
        guardrails: { flagged: contentFiltered },
        metadata: {
          ...providerMetadata,
          http: {
            status,
            statusText,
            headers: responseHeaders ?? {},
          },
          // Include all choices for multi-response requests (n > 1)
          ...(data.choices.length > 1 && { choices: data.choices }),
          ...(Array.isArray(message.annotations) &&
            message.annotations.length > 0 && { annotations: message.annotations }),
          ...(citations.length > 0 && { citations }),
          ...(mcpToolCalls.length > 0 && { toolCalls: mcpToolCalls }),
        },
      });
    } catch (err) {
      if (isCallerAbortError(err, callApiOptions?.abortSignal, { requireReasonMatch: true })) {
        if (completedTargetResponse) {
          onCompletedTarget?.(completedTargetResponse());
        }
        throwIfAborted(callApiOptions?.abortSignal);
      }
      if (errorOrigin !== 'tool') {
        await deleteFromCache?.();
      }
      return {
        error: `API error: ${String(err)}: ${JSON.stringify(data)}`,
        ...(errorOrigin === 'tool' && completedModelAccounting),
        metadata: {
          ...(errorOrigin && { errorOrigin }),
          http: {
            status,
            statusText,
            headers: responseHeaders ?? {},
          },
        },
      };
    }
  }
}

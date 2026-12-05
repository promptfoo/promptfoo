import { fetchWithCache } from '../../cache';
import { getEnvFloat, getEnvInt, getEnvString } from '../../envars';
import logger from '../../logger';
import {
  maybeLoadResponseFormatFromExternalFile,
  maybeLoadToolsFromExternalFile,
  renderVarsInObject,
} from '../../util/index';
import invariant from '../../util/invariant';
import { FunctionCallbackHandler } from '../functionCallbackUtils';
import { hasUnpricedAzureResponsesToolUsage } from '../openai/billing';
import {
  applyGpt6RequestRules,
  getGpt6ResponsesReasoning,
  getGpt6Variant,
  isGpt6Model,
} from '../openai/gpt6';
import { flattenResponseTool } from '../openai/util';
import { ResponsesProcessor } from '../responses/index';
import { normalizeResponsesInput } from '../responses/input';
import { getRequestTimeoutMs, LONG_RUNNING_MODEL_TIMEOUT_MS, parseChatPrompt } from '../shared';
import { buildChatSpanContext, withGenAISpan } from '../tracing';
import { formatRateLimitResponse } from './errors';
import { AzureGenericProvider } from './generic';
import { calculateAzureCost } from './util';

import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';
import type { ReasoningEffort } from '../openai/types';
import type { AzureProviderOptions, AzureResponsesOptions } from './types';

// Azure Responses API uses the v1 preview API version
const AZURE_RESPONSES_API_VERSION = 'preview';

function parseResponsesInput(prompt: string, isDefaultTextProvider: boolean) {
  let parsed: unknown;
  if (isDefaultTextProvider) {
    parsed = parseChatPrompt(prompt, prompt);
  } else {
    try {
      parsed = JSON.parse(prompt);
    } catch {
      return prompt;
    }
  }
  return Array.isArray(parsed) ? normalizeResponsesInput(parsed) : prompt;
}

function formatAzureResult(
  result: ProviderResponse,
  isDefaultTextProvider: boolean,
  format?: string,
): ProviderResponse {
  const flaggedOutput = result.finishReason === 'content_filter';
  // Azure can omit output entirely when its content filter blocks the response.
  const items = (result.raw as { output?: unknown[] } | undefined)?.output;
  if (flaggedOutput && !items?.length) {
    result.output = '';
    delete result.error;
  }
  if (result.error) {
    return result;
  }
  const flagged = flaggedOutput || !!result.isRefusal;
  if (flagged || isDefaultTextProvider) {
    result.guardrails = { flagged, flaggedInput: false, flaggedOutput };
  }
  if (!isDefaultTextProvider) {
    return result;
  }
  if (result.metadata?.responseStatus === 'completed') {
    result.finishReason = 'stop';
  }
  if (
    !flagged &&
    typeof result.output === 'string' &&
    (format === 'json_schema' || format === 'json_object')
  ) {
    try {
      result.output = JSON.parse(result.output);
    } catch {
      // Preserve partial or invalid JSON for the grader to inspect.
    }
  }
  return result;
}

export class AzureResponsesProvider extends AzureGenericProvider<AzureResponsesOptions> {
  declare config: AzureResponsesOptions;

  private functionCallbackHandler = new FunctionCallbackHandler();
  private processor: ResponsesProcessor;
  private readonly isDefaultTextProvider: boolean;

  constructor(
    deploymentName: string,
    options: AzureProviderOptions<AzureResponsesOptions> & { isDefaultTextProvider?: boolean } = {},
  ) {
    super(deploymentName, options);
    this.isDefaultTextProvider = options.isDefaultTextProvider ?? false;

    // Initialize the shared response processor
    this.processor = new ResponsesProcessor({
      modelName: this.deploymentName,
      providerType: 'azure',
      functionCallbackHandler: this.functionCallbackHandler,
      // calculateAzureCost expects (modelName, config, promptTokens, completionTokens). Extract
      // token counts from Responses usage and map the tier Azure actually served into its
      // passthrough-based cost contract, falling back to the effective requested tier.
      costCalculator: (modelName: string, usage: any, config?: any, responseData?: any) => {
        const { service_tier: requestedServiceTier, ...costConfig } = config ?? {};
        const serviceTier = responseData?.service_tier ?? requestedServiceTier;
        const billingModel = typeof config?.model === 'string' ? config.model : modelName;
        if (
          getGpt6Variant(billingModel)?.startsWith('6.2-') &&
          hasUnpricedAzureResponsesToolUsage(responseData)
        ) {
          return undefined;
        }
        return calculateAzureCost(
          billingModel,
          {
            ...costConfig,
            passthrough: {
              ...costConfig.passthrough,
              ...(serviceTier === undefined || serviceTier === null
                ? {}
                : { service_tier: serviceTier }),
            },
          },
          usage?.prompt_tokens ?? usage?.input_tokens,
          usage?.completion_tokens ?? usage?.output_tokens,
          usage?.prompt_tokens_details?.cached_tokens ?? usage?.input_tokens_details?.cached_tokens,
          usage?.prompt_tokens_details?.audio_tokens ?? usage?.input_tokens_details?.audio_tokens,
          usage?.completion_tokens_details?.audio_tokens ??
            usage?.output_tokens_details?.audio_tokens,
          usage?.prompt_tokens_details?.image_tokens ?? usage?.input_tokens_details?.image_tokens,
          usage?.prompt_tokens_details?.cached_tokens_details?.audio_tokens ??
            usage?.input_tokens_details?.cached_tokens_details?.audio_tokens,
          usage?.prompt_tokens_details?.cached_tokens_details?.image_tokens ??
            usage?.input_tokens_details?.cached_tokens_details?.image_tokens,
          usage?.completion_tokens_details?.image_tokens ??
            usage?.output_tokens_details?.image_tokens,
        );
      },
    });
  }

  /**
   * Check if the current deployment is a reasoning model.
   * Reasoning models use max_completion_tokens instead of max_tokens,
   * don't support temperature, and may support configurable reasoning effort.
   */
  isReasoningModel(modelName = this.config.modelName ?? this.deploymentName): boolean {
    // Check explicit config flags first (match chat.ts behavior)
    if (this.config.isReasoningModel || this.config.o1) {
      return true;
    }

    const lowerName = modelName.toLowerCase();
    return (
      // OpenAI reasoning models
      lowerName.startsWith('o1') ||
      lowerName.includes('-o1') ||
      lowerName.startsWith('o3') ||
      lowerName.includes('-o3') ||
      lowerName.startsWith('o4') ||
      lowerName.includes('-o4') ||
      // GPT-5 series (reasoning by default)
      lowerName.startsWith('gpt-5') ||
      lowerName.includes('-gpt-5') ||
      lowerName === 'gpt-chat-latest' ||
      lowerName.startsWith('gpt-chat-latest-') ||
      isGpt6Model(lowerName) ||
      // DeepSeek reasoning models
      lowerName.includes('deepseek-r1') ||
      lowerName.includes('deepseek_r1') ||
      // Microsoft Phi reasoning models
      lowerName.includes('phi-4-reasoning') ||
      lowerName.includes('phi-4-mini-reasoning') ||
      // xAI Grok reasoning models
      (lowerName.includes('grok') && lowerName.includes('reasoning'))
    );
  }

  supportsTemperature(modelName = this.config.modelName ?? this.deploymentName): boolean {
    return !this.isReasoningModel(modelName);
  }

  async getAzureResponsesBody(
    prompt: string,
    context?: CallApiContextParams,
    _callApiOptions?: CallApiOptionsParams,
  ): Promise<Record<string, any>> {
    const config = {
      ...this.config,
      ...context?.prompt?.config,
    };

    const input = parseResponsesInput(prompt, this.isDefaultTextProvider);

    const passthroughModel = (config.passthrough as { model?: unknown } | undefined)?.model;
    const capabilityModelName = (
      typeof passthroughModel === 'string'
        ? passthroughModel
        : (config.modelName ?? this.deploymentName)
    ).toLowerCase();
    const isReasoningModel = this.isReasoningModel(capabilityModelName);
    const isFixedReasoningModel = /^gpt-chat-latest(?:-|$)/.test(capabilityModelName);
    const isGPT6Model = isGpt6Model(capabilityModelName);
    // Built-in graders used Chat's 1,024-token cap and medium effort on
    // reasoning models that accept those defaults.
    const variant = getGpt6Variant(capabilityModelName);
    const useChatDefaults =
      this.isDefaultTextProvider && !config.omitDefaults && (!variant || variant === 'astra');
    const needsDefaultCap = !isReasoningModel || useChatDefaults;
    const defaultEffort =
      useChatDefaults && !/^gpt-5-(?:chat|pro)(?:-|$)/.test(capabilityModelName)
        ? 'medium'
        : undefined;
    const legacyOutputLimit = this.isDefaultTextProvider
      ? (config.max_completion_tokens ?? config.max_tokens)
      : undefined;
    const maxOutputTokens =
      config.max_output_tokens ??
      legacyOutputLimit ??
      (isReasoningModel ? getEnvInt('OPENAI_MAX_COMPLETION_TOKENS') : undefined) ??
      getEnvInt('OPENAI_MAX_TOKENS') ??
      (!config.omitDefaults && needsDefaultCap ? 1024 : undefined);

    const temperatureDefault =
      config.omitDefaults || isGPT6Model
        ? getEnvString('OPENAI_TEMPERATURE') === undefined
          ? undefined
          : getEnvFloat('OPENAI_TEMPERATURE')
        : getEnvFloat('OPENAI_TEMPERATURE', 0);
    const temperature =
      isGPT6Model || this.supportsTemperature(capabilityModelName)
        ? (config.temperature ?? temperatureDefault)
        : undefined;
    const gpt6Reasoning = isGPT6Model
      ? getGpt6ResponsesReasoning(
          { reasoning_effort: defaultEffort, ...this.config },
          context?.prompt?.config,
          (value) => renderVarsInObject(value, context?.vars),
        )
      : undefined;
    const reasoningEffort =
      isReasoningModel && !isGPT6Model && !isFixedReasoningModel
        ? (renderVarsInObject(
            config.reasoning_effort ?? defaultEffort,
            context?.vars,
          ) as ReasoningEffort)
        : undefined;

    const instructions = config.instructions;

    // Load response_format from external file if needed (handles nested schema loading)
    let responseFormat;
    try {
      responseFormat = maybeLoadResponseFormatFromExternalFile(
        config.response_format,
        context?.vars,
      );
    } catch (error) {
      const file =
        typeof config.response_format === 'string' ? ` file: ${config.response_format}` : '';
      throw new Error(
        `Failed to load response_format${file}\n` +
          `Error: ${error instanceof Error ? error.message : String(error)}\n` +
          'Make sure the file exists and contains valid JSON schema format.',
      );
    }

    let textFormat;
    if (responseFormat) {
      if (responseFormat.type === 'json_object') {
        textFormat = {
          format: {
            type: 'json_object',
          },
        };
      } else if (responseFormat.type === 'json_schema') {
        // Schema is already loaded by maybeLoadResponseFormatFromExternalFile
        const schema = responseFormat.schema || responseFormat.json_schema?.schema;
        const schemaName =
          responseFormat.json_schema?.name || responseFormat.name || 'response_schema';

        textFormat = {
          format: {
            type: 'json_schema',
            name: schemaName,
            schema,
            strict: true,
          },
        };
      } else {
        textFormat = { format: { type: 'text' } };
      }
    } else {
      textFormat = { format: { type: 'text' } };
    }

    // Add verbosity for reasoning models if configured
    if (isReasoningModel && config.verbosity) {
      textFormat = { ...textFormat, verbosity: config.verbosity };
    }

    const loadedTools = config.tools
      ? await maybeLoadToolsFromExternalFile(config.tools, context?.vars)
      : undefined;
    const tools = Array.isArray(loadedTools) ? loadedTools.map(flattenResponseTool) : loadedTools;
    const toolChoice =
      typeof config.tool_choice === 'object' &&
      config.tool_choice?.type === 'function' &&
      'function' in config.tool_choice &&
      config.tool_choice.function?.name
        ? { type: 'function', name: config.tool_choice.function.name }
        : config.tool_choice;

    // Azure Responses API uses 'model' field for deployment name
    const body = {
      model: this.deploymentName,
      input,
      ...(maxOutputTokens === undefined ? {} : { max_output_tokens: maxOutputTokens }),
      ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
      ...(temperature === undefined ? {} : { temperature }),
      ...(instructions ? { instructions } : {}),
      ...(config.top_p !== undefined || getEnvString('OPENAI_TOP_P')
        ? { top_p: config.top_p ?? getEnvFloat('OPENAI_TOP_P', 1) }
        : {}),
      ...(tools ? { tools } : {}),
      ...(toolChoice ? { tool_choice: toolChoice } : {}),
      ...(config.max_tool_calls ? { max_tool_calls: config.max_tool_calls } : {}),
      ...(config.previous_response_id ? { previous_response_id: config.previous_response_id } : {}),
      text: textFormat,
      ...(config.truncation ? { truncation: config.truncation } : {}),
      ...(config.metadata ? { metadata: config.metadata } : {}),
      ...(config.prompt_cache_key === undefined
        ? {}
        : { prompt_cache_key: config.prompt_cache_key }),
      ...(config.prompt_cache_options ? { prompt_cache_options: config.prompt_cache_options } : {}),
      ...('parallel_tool_calls' in config
        ? { parallel_tool_calls: Boolean(config.parallel_tool_calls) }
        : {}),
      ...(config.stream ? { stream: config.stream } : {}),
      ...('store' in config ? { store: Boolean(config.store) } : {}),
      ...(config.service_tier === undefined || config.service_tier === null
        ? {}
        : { service_tier: config.service_tier }),
      ...(config.passthrough || {}),
    };

    if (isFixedReasoningModel && body.reasoning && typeof body.reasoning === 'object') {
      body.reasoning = { ...body.reasoning };
      delete body.reasoning.effort;
      if (Object.keys(body.reasoning).length === 0) {
        delete body.reasoning;
      }
    }

    if (isGPT6Model) {
      if (gpt6Reasoning) {
        Object.assign(body, { reasoning: gpt6Reasoning });
      } else {
        delete body.reasoning;
      }
    }
    applyGpt6RequestRules(body, capabilityModelName, 'responses', {
      defaultResponsesTemperature: config.omitDefaults ? undefined : 0,
    });

    logger.debug('Azure Responses API request body', { body });
    return body;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    await this.ensureInitialized();
    invariant(this.authHeaders, 'auth headers are not initialized');

    // Improved error messages for common configuration issues
    if (!this.getApiBaseUrl()) {
      throw new Error(
        'Azure API configuration missing. Set AZURE_API_HOST environment variable or configure apiHost in provider config.\n' +
          'Example: AZURE_API_HOST=your-resource.openai.azure.com',
      );
    }
    if (!this.authHeaders['api-key'] && !this.authHeaders.Authorization) {
      throw new Error(
        'Azure API authentication failed. Set AZURE_API_KEY environment variable or configure apiKey in provider config.\n' +
          'You can also use Microsoft Entra ID authentication.',
      );
    }

    const body = await this.getAzureResponsesBody(prompt, context, callApiOptions);

    const spanContext = buildChatSpanContext({
      system: 'azure',
      model: this.deploymentName,
      providerId: this.id(),
      // Azure Chat spans record request settings and token usage without message bodies.
      prompt: '',
      context,
      request: {
        maxTokens: body.max_output_tokens,
        temperature: body.temperature,
        topP: body.top_p,
      },
    });
    return withGenAISpan(
      { ...spanContext, openaiApiType: 'responses' },
      () => this.fetchResponse(body, context, callApiOptions?.abortSignal),
      (response) => ({
        tokenUsage: response.tokenUsage,
        finishReasons: response.finishReason ? [response.finishReason] : undefined,
        cacheHit: response.cached,
      }),
    );
  }

  private async fetchResponse(
    body: Record<string, any>,
    context?: CallApiContextParams,
    signal?: AbortSignal,
  ): Promise<ProviderResponse> {
    // Calculate timeout for deep research models
    const isDeepResearchModel = this.deploymentName.includes('deep-research');
    let timeout = getRequestTimeoutMs();
    if (isDeepResearchModel) {
      const evalTimeout = getEnvInt('PROMPTFOO_EVAL_TIMEOUT_MS', 0);
      timeout = evalTimeout > 0 ? evalTimeout : LONG_RUNNING_MODEL_TIMEOUT_MS;
      logger.debug(`Using timeout of ${timeout}ms for deep research model ${this.deploymentName}`);
    }

    logger.debug('Calling Azure Responses API', { body });

    let data, status, statusText;
    let latencyMs: number | undefined;
    let cached = false;
    try {
      const version = this.config.apiVersion || AZURE_RESPONSES_API_VERSION;
      const base = `${this.getApiBaseUrl()}/openai/v1/responses`;
      const url = version === 'v1' ? base : `${base}?api-version=${version}`;

      ({ data, cached, status, statusText, latencyMs } = await fetchWithCache(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...this.authHeaders,
            ...this.config.headers,
          },
          body: JSON.stringify(body),
          ...(signal && { signal }),
        },
        timeout,
        'json',
        context?.bustCache ?? context?.debug,
      ));

      if (status < 200 || status >= 300) {
        const error = (data as { error?: { code?: string; message?: string } })?.error;
        if (status === 400 && error?.code === 'content_filter') {
          return {
            output: error.message || 'Content filtered by Azure',
            finishReason: 'content_filter',
            guardrails: { flagged: true, flaggedInput: true, flaggedOutput: false },
          };
        }
        return {
          error: `API error: ${status} ${statusText}\n${
            typeof data === 'string' ? data : JSON.stringify(data)
          }`,
        };
      }
    } catch (err) {
      signal?.throwIfAborted();
      const rateLimitResponse = formatRateLimitResponse(err);
      if (rateLimitResponse) {
        return rateLimitResponse;
      }
      logger.error(`API call error: ${String(err)}`);
      return {
        error: `API call error: ${String(err)}`,
      };
    }

    logger.debug('\tAzure Responses API response', { data });

    // Use the shared response processor for all response processing
    // Deployment aliases and local token prices belong to accounting, outside the API request.
    const config = { ...this.config, ...context?.prompt?.config };
    const model =
      (config.passthrough as { model?: string } | undefined)?.model ??
      config.modelName ??
      body.model;
    const { cost, inputCost, outputCost } = config;
    const result = await this.processor.processResponseOutput(
      data,
      { ...body, model, cost, inputCost, outputCost },
      cached,
      {
        multiAgent: body.multi_agent?.enabled === true,
        suppressReasoningOutput: this.isDefaultTextProvider,
      },
    );
    if (latencyMs !== undefined) {
      result.latencyMs = latencyMs;
    }
    const responseUsage = (data as any)?.usage;
    const cachedInputTokens =
      responseUsage?.prompt_tokens_details?.cached_tokens ??
      responseUsage?.input_tokens_details?.cached_tokens;
    if (!cached && result.tokenUsage && cachedInputTokens !== undefined) {
      result.tokenUsage.cached = cachedInputTokens;
    }
    return formatAzureResult(result, this.isDefaultTextProvider, body.text?.format?.type);
  }
}

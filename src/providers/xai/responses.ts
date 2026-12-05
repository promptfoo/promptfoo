import { type FetchWithCacheResult, fetchWithCache } from '../../cache';
import logger from '../../logger';
import { fetchWithProxy } from '../../util/fetch/index';
import {
  isResponseHeadersObserverError,
  preserveResponseHeadersObserverError,
} from '../../util/fetch/responseHeadersObserver';
import {
  maybeLoadResponseFormatFromExternalFile,
  maybeLoadToolsFromExternalFile,
  renderVarsInObject,
} from '../../util/index';
import { resolveProviderApiKey } from '../credentials';
import { resolveProviderEnv } from '../env';
import { FunctionCallbackHandler } from '../functionCallbackUtils';
import { getOpenAiRateLimitResponse } from '../openai/chat';
import { prepareOpenAiResponseFormat, prepareOpenAiTools } from '../openai/prepare';
import { getOpenAiEffectiveServiceTier, validateFunctionCall } from '../openai/util';
import { providerRegistry } from '../providerRegistry';
import { ResponsesProcessor } from '../responses/index';
import { getResponsesTokenUsage } from '../responses/processor';
import { getResponsesOutputText, readResponsesStream } from '../responses/stream';
import { getRequestTimeoutMs, throwIfAborted, throwIfCallerAborted } from '../shared';
import { buildChatSpanContext, extractProviderResponseAttributes, withGenAISpan } from '../tracing';
import {
  assertXAIServiceTier,
  calculateXAICost,
  createXAIProvider,
  GROK_4_MODELS,
  getXAIChatApiUrl,
  getXAICostInUsd,
  getXAIRequestModel,
  getXAIRequestOption,
  hasXAICostOverrides,
  resolveGrok47ReasoningEffort,
  validateXAIReasoningEffort,
  type XAICostConfig,
  XAIRequestConfigError,
  type XAIServiceTier,
} from './chat';
import {
  applyXAIShorthandSettings,
  canUseXAIResponses,
  getXAIInput,
  XAIChatRequired,
} from './shorthand';

import type { EnvOverrides } from '../../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
  TokenUsage,
} from '../../types/index';

/**
 * xAI Agent Tools - Server-side tools for autonomous agent workflows
 * These tools run on xAI's infrastructure and enable the model to:
 * - Search the web (web_search) and X (x_search) in real-time
 * - Execute Python code (code_interpreter)
 * - Search uploaded collections (collections_search)
 * - Connect to MCP servers (mcp)
 */
export interface XAIWebSearchTool {
  type: 'web_search';
  /** Domain filters for web search */
  filters?: {
    allowed_domains?: string[];
    excluded_domains?: string[];
  };
  /** Enable image understanding during web browsing */
  enable_image_understanding?: boolean;
}

export interface XAIXSearchTool {
  type: 'x_search';
  /** X handle filters */
  allowed_x_handles?: string[];
  excluded_x_handles?: string[];
  /** Date range for search (ISO8601 format: YYYY-MM-DD) */
  from_date?: string;
  to_date?: string;
  /** Enable multimodal understanding */
  enable_image_understanding?: boolean;
  enable_video_understanding?: boolean;
}

export interface XAICodeInterpreterTool {
  type: 'code_execution' | 'code_interpreter';
  /** Container configuration */
  container?: {
    /** Pre-installed pip packages */
    pip_packages?: string[];
  };
}

export interface XAICollectionsSearchTool {
  type: 'collections_search' | 'file_search';
  /** Collection IDs to search when using `collections_search`. */
  collection_ids?: string[];
  /** Collection IDs to search when using OpenAI-compatible `file_search`. */
  vector_store_ids?: string[];
  /** Maximum results for OpenAI-compatible `file_search`. */
  max_num_results?: number;
}

export interface XAIMCPTool {
  type: 'mcp';
  /** MCP server URL */
  server_url: string;
  /** Optional label used for tool-call prefixing */
  server_label?: string;
  /** Optional description of the server capabilities */
  server_description?: string;
  /** Optional bearer token for MCP server requests */
  authorization?: string;
  /** Headers for MCP requests */
  headers?: Record<string, string>;
  /** Allowed tools from this server */
  allowed_tools?: string[];
}

export type XAIAgentTool =
  | XAIWebSearchTool
  | XAIXSearchTool
  | XAICodeInterpreterTool
  | XAICollectionsSearchTool
  | XAIMCPTool;

function buildTextFormat(responseFormat: any, shorthand: boolean) {
  if (!responseFormat) {
    return { format: { type: 'text' } };
  }

  if (responseFormat.type === 'json_object') {
    return { format: { type: 'json_object' } };
  }

  if (responseFormat.type === 'json_schema') {
    const schema = responseFormat.schema || responseFormat.json_schema?.schema;
    const schemaName = responseFormat.json_schema?.name || responseFormat.name || 'response_schema';
    const nested = shorthand && responseFormat.json_schema;
    return {
      format: {
        type: 'json_schema',
        name: schemaName,
        schema,
        strict: nested ? (nested.strict ?? false) : true,
        ...(nested?.description && { description: nested.description }),
      },
    };
  }

  return { format: { type: 'text' } };
}

export interface XAIResponsesConfig extends XAICostConfig {
  /** API key (defaults to XAI_API_KEY env var) */
  apiKey?: string;
  /** API base URL (defaults to https://api.x.ai/v1) */
  apiBaseUrl?: string;
  /** Region for regional endpoints (e.g., 'eu-west-1') */
  region?: string;
  /** Temperature (0-2) */
  temperature?: number;
  /** Top P sampling */
  top_p?: number;
  /** Maximum output tokens */
  max_output_tokens?: number;
  /** Maximum number of tool calls allowed for the request */
  max_tool_calls?: number;
  /** System instructions */
  instructions?: string;
  /** Response format (json_object, json_schema, or text) */
  response_format?: any;
  /** xAI Agent Tools (server-side tools) */
  tools?: (XAIAgentTool | any)[];
  /** Tool choice configuration */
  tool_choice?: 'auto' | 'required' | 'none' | { type: 'function'; function: { name: string } };
  /** Enable parallel tool calls */
  parallel_tool_calls?: boolean;
  /** Stream partial response deltas from the API */
  stream?: boolean;
  /** Store response for later retrieval */
  store?: boolean;
  /** Processing tier. Omitted and 'default' use standard processing; 'priority' requests priority processing. */
  service_tier?: XAIServiceTier;
  /** Additional response data to include, such as encrypted reasoning content */
  include?: string[];
  /** Reasoning configuration for Grok 4.7, Grok 4.6, Grok 4.5, Grok 4.3, or multi-agent models */
  reasoning?: {
    effort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh';
  };
  /** Previous response ID for multi-turn conversations */
  previous_response_id?: string;
  /** User identifier */
  user?: string;
  /** Custom headers */
  headers?: Record<string, string>;
  /** Maximum retries */
  maxRetries?: number;
  /** Function callbacks for client-side function tools */
  functionToolCallbacks?: Record<string, (args: string) => Promise<string>>;
  /** Passthrough parameters */
  passthrough?: Record<string, any>;
}

function resolveGrok47Reasoning(reasoning: unknown, vars?: Record<string, unknown>): unknown {
  if (typeof reasoning !== 'object' || Array.isArray(reasoning)) {
    throw new XAIRequestConfigError('xAI Grok 4.7 reasoning must be an object');
  }
  if (!Object.prototype.hasOwnProperty.call(reasoning, 'effort')) {
    return reasoning;
  }
  const config = reasoning as Record<string, unknown>;
  return { ...config, effort: resolveGrok47ReasoningEffort(config.effort, vars) };
}

/**
 * xAI Responses API Provider
 *
 * Supports xAI's Responses API with Agent Tools for autonomous agent workflows.
 * This enables Grok models to autonomously search the web, X, execute code,
 * and interact with MCP servers.
 *
 * Usage:
 *   xai:responses:grok-4.7
 *   xai:responses:grok-4.5
 *   xai:responses:grok-4.3
 *   xai:responses:grok-4.20-0309-reasoning
 */
export class XAIResponsesProvider implements ApiProvider {
  modelName: string;
  config: XAIResponsesConfig;
  env?: EnvOverrides;
  private functionCallbackHandler = new FunctionCallbackHandler();
  private processor: ResponsesProcessor;
  private readonly shorthand: boolean;
  private readonly shorthandApiUrl?: string;
  private chatFallback?: ApiProvider;
  readonly validateFunctionToolCall?: (
    output: string | object,
    vars?: CallApiContextParams['vars'],
  ) => void;

  constructor(
    modelName: string,
    options: {
      config?: XAIResponsesConfig;
      id?: string;
      env?: EnvOverrides;
      preserveChatDefaults?: boolean;
    } = {},
  ) {
    this.modelName = modelName;
    this.config = options.config || {};
    this.env = options.env;
    this.shorthand = options.preserveChatDefaults ?? false;
    if (this.shorthand) {
      this.shorthandApiUrl = getXAIChatApiUrl(this.config).replace(/\/$/, '');
      this.id = () => options.id ?? `xai:${this.modelName}`;
      this.validateFunctionToolCall = (output, vars) =>
        validateFunctionCall(output, undefined, vars);
    }

    // Initialize the shared response processor
    this.processor = new ResponsesProcessor({
      modelName: this.modelName,
      providerType: 'xai',
      functionCallbackHandler: this.functionCallbackHandler,
      costCalculator: (_modelName, usage, config, responseData) =>
        this.calculateCost(usage, config, responseData),
    });
  }

  private calculateCost(
    usage: any,
    config: XAIResponsesConfig = {},
    responseData?: { service_tier?: string },
  ): number | undefined {
    const reportedCost = hasXAICostOverrides(config) ? undefined : getXAICostInUsd(usage);
    return (
      reportedCost ??
      calculateXAICost(
        getXAIRequestModel(this.modelName, config),
        config,
        usage?.input_tokens ?? usage?.prompt_tokens,
        usage?.output_tokens ?? usage?.completion_tokens,
        usage?.output_tokens_details?.reasoning_tokens ??
          usage?.completion_tokens_details?.reasoning_tokens,
        usage?.input_tokens_details?.cached_tokens ?? usage?.prompt_tokens_details?.cached_tokens,
        {
          apiUrl: this.getApiUrl(),
          serviceTier: responseData?.service_tier === 'priority' ? 'priority' : undefined,
        },
      )
    );
  }

  id(): string {
    return `xai:responses:${this.modelName}`;
  }

  toString(): string {
    return `[xAI Responses Provider ${this.modelName}]`;
  }

  toJSON() {
    return {
      provider: this.shorthand ? 'xai' : 'xai:responses',
      model: this.modelName,
      config: {
        ...this.config,
        apiKey: undefined, // Don't expose API key
      },
    };
  }

  protected getApiKey(): string | undefined {
    return resolveProviderApiKey(this.config, this.env, ['XAI_API_KEY']);
  }

  protected getApiUrl(): string {
    if (this.config.apiBaseUrl) {
      return this.config.apiBaseUrl;
    }
    if (this.shorthandApiUrl) {
      return this.shorthandApiUrl;
    }
    const envApiBaseUrl = resolveProviderEnv(this.env, ['XAI_API_BASE_URL'])?.value;
    if (envApiBaseUrl) {
      return envApiBaseUrl;
    }
    if (this.config.region) {
      return `https://${this.config.region}.api.x.ai/v1`;
    }
    return 'https://api.x.ai/v1';
  }

  async getRequestBody(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ) {
    const promptConfig = context?.prompt?.config;
    const config = {
      ...this.config,
      ...promptConfig,
    };
    const effectiveServiceTier = getOpenAiEffectiveServiceTier(this.config, promptConfig);
    const model = getXAIRequestModel(this.modelName, config);
    const usesGrok47 = model === 'grok-4.7';

    if (
      this.shorthand &&
      (callApiOptions?.includeLogProbs || !canUseXAIResponses(this.modelName, config))
    ) {
      throw new XAIChatRequired();
    }
    const input = getXAIInput(prompt, this.shorthand);

    // Handle max_output_tokens
    const maxOutputTokens = config.max_output_tokens ?? 4096;

    // Handle temperature
    const temperature = config.temperature ?? 0.7;

    // Load response_format from external file if needed (handles nested schema loading)
    const responseFormat = this.shorthand
      ? prepareOpenAiResponseFormat(config.response_format, context?.vars)
      : maybeLoadResponseFormatFromExternalFile(config.response_format, context?.vars);

    const textFormat = buildTextFormat(responseFormat, this.shorthand);

    // Load tools from external file if needed
    const loadedTools = this.shorthand
      ? await prepareOpenAiTools(config.tools, context?.vars, callApiOptions?.abortSignal)
      : config.tools
        ? await maybeLoadToolsFromExternalFile(config.tools, context?.vars)
        : undefined;

    // Build request body
    const body: Record<string, any> = {
      model: this.modelName,
      input,
      ...(maxOutputTokens === undefined ? {} : { max_output_tokens: maxOutputTokens }),
      ...(temperature === undefined ? {} : { temperature }),
      ...(config.instructions ? { instructions: config.instructions } : {}),
      ...(config.top_p === undefined ? {} : { top_p: config.top_p }),
      ...(loadedTools && loadedTools.length > 0 ? { tools: loadedTools } : {}),
      ...(config.tool_choice ? { tool_choice: config.tool_choice } : {}),
      ...(config.max_tool_calls ? { max_tool_calls: config.max_tool_calls } : {}),
      ...(config.previous_response_id ? { previous_response_id: config.previous_response_id } : {}),
      text: textFormat,
      ...(config.include?.length ? { include: config.include } : {}),
      ...(config.reasoning ? { reasoning: config.reasoning } : {}),
      ...('parallel_tool_calls' in config
        ? { parallel_tool_calls: Boolean(config.parallel_tool_calls) }
        : {}),
      ...(config.stream ? { stream: config.stream } : {}),
      ...('store' in config ? { store: Boolean(config.store) } : {}),
      ...(config.user ? { user: config.user } : {}),
      ...(config.service_tier === undefined ? {} : { service_tier: config.service_tier }),
      ...(config.passthrough || {}),
      ...(effectiveServiceTier === undefined ? {} : { service_tier: effectiveServiceTier }),
    };

    assertXAIServiceTier(body.service_tier);
    if (this.shorthand) {
      applyXAIShorthandSettings(body, this.config, context?.prompt?.config, context?.test?.options);
    }
    if (usesGrok47) {
      const reasoning = this.shorthand
        ? body.reasoning
        : getXAIRequestOption(
            'reasoning',
            context?.test?.options,
            context?.prompt?.config,
            this.config,
          );
      if (reasoning == null) {
        delete body.reasoning;
      } else {
        body.reasoning = resolveGrok47Reasoning(reasoning, context?.vars);
      }
    } else if (body.reasoning !== undefined) {
      body.reasoning = renderVarsInObject(body.reasoning, context?.vars);
    }

    // Filter unsupported parameters for Grok 4-family models
    if (GROK_4_MODELS.includes(model)) {
      delete body.presence_penalty;
      delete body.frequency_penalty;
      delete body.stop;
    }

    validateXAIReasoningEffort(model, body.reasoning?.effort, 'reasoning.effort');

    return {
      body,
      config: {
        ...config,
        service_tier: effectiveServiceTier,
        tools: loadedTools,
        response_format: responseFormat,
      },
    };
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = callApiOptions?.abortSignal;
    throwIfAborted(signal);
    const apiKey = this.getApiKey();
    if (!apiKey) {
      return {
        error:
          'xAI API key is not set. Set the XAI_API_KEY environment variable or add `apiKey` to the provider config.',
      };
    }

    let request: Awaited<ReturnType<XAIResponsesProvider['getRequestBody']>>;
    try {
      request = await this.getRequestBody(prompt, context, callApiOptions);
    } catch (error) {
      if (this.shorthand && error instanceof XAIChatRequired) {
        const config: ProviderOptions['config'] = this.config;
        const chat = (this.chatFallback ??= createXAIProvider(`xai:${this.modelName}`, {
          id: this.id(),
          env: this.env,
          config: { config },
        }));
        return providerRegistry.withProvider(
          chat,
          () => chat.callApi(prompt, context, callApiOptions),
          signal,
        );
      }
      throwIfCallerAborted(error, signal);
      if (error instanceof XAIRequestConfigError || this.shorthand) {
        return {
          error: `xAI request error: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      throw error;
    }
    throwIfAborted(signal);
    const { body } = request;
    const span = buildChatSpanContext({
      system: 'xai',
      providerId: this.id(),
      model: body.model,
      prompt,
      context,
      request: {
        maxTokens: body.max_output_tokens,
        temperature: body.temperature,
        topP: body.top_p,
      },
    });
    return withGenAISpan(
      { ...span, openaiApiType: 'responses' },
      () => this.callResponses(apiKey, request, context, callApiOptions),
      extractProviderResponseAttributes,
    );
  }

  private async callResponses(
    apiKey: string,
    request: Awaited<ReturnType<XAIResponsesProvider['getRequestBody']>>,
    context?: CallApiContextParams,
    { abortSignal, onResponseHeaders }: CallApiOptionsParams = {},
  ): Promise<ProviderResponse> {
    const { body, config } = request;

    logger.debug(`[xAI Responses] Calling ${this.getApiUrl()}/responses`, {
      model: this.modelName,
      hasTools: !!body.tools?.length,
      toolTypes: body.tools?.map((t: any) => t.type),
    });

    let data: any;
    let cached = false;
    let status: number;
    let statusText: string;
    let headers: Record<string, string> | undefined;
    let latencyMs: number | undefined;
    const observers: [
      Parameters<typeof fetchWithCache>[6]?,
      Parameters<typeof fetchWithCache>[7]?,
    ] = onResponseHeaders
      ? [
          (response: FetchWithCacheResult<unknown>) => {
            headers = response.headers;
            if (response.status >= 200 && response.status < 300 && headers) {
              onResponseHeaders(headers);
            }
          },
          (backoff) => onResponseHeaders(backoff.headers, backoff),
        ]
      : [];

    try {
      if (body.stream) {
        const timeoutMs = getRequestTimeoutMs();
        const controller = new AbortController();
        const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const response = await fetchWithProxy(`${this.getApiUrl()}/responses`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
              ...config.headers,
            },
            body: JSON.stringify(body),
            signal: abortSignal
              ? AbortSignal.any([abortSignal, controller.signal])
              : controller.signal,
          });

          status = response.status;
          statusText = response.statusText;
          headers = response.headers ? Object.fromEntries(response.headers) : undefined;
          // Streaming bypasses fetchWithCache, so cache-hit telemetry is always false.
          cached = false;
          if (status < 200 || status >= 300) {
            const text = await response.text();
            try {
              data = JSON.parse(text);
            } catch {
              data = text;
            }
          } else {
            data = await readResponsesStream(response, 'xAI', logger);
            if (headers) {
              onResponseHeaders?.(headers);
            }
          }
        } catch (err) {
          if (err instanceof Error && err.name === 'AbortError' && !abortSignal?.aborted) {
            throw new Error(`xAI streaming response timed out after ${timeoutMs}ms`);
          }
          throw err;
        } finally {
          clearTimeout(timeoutHandle);
        }
      } else {
        const response = await fetchWithCache(
          `${this.getApiUrl()}/responses`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
              ...config.headers,
            },
            body: JSON.stringify(body),
            ...(abortSignal && { signal: abortSignal }),
          },
          getRequestTimeoutMs(),
          'json',
          context?.bustCache ?? context?.debug,
          this.config.maxRetries,
          ...observers,
        );

        data = response.data;
        cached = response.cached;
        status = response.status;
        statusText = response.statusText;
        headers = response.headers;
        latencyMs = response.latencyMs;
      }

      if (status < 200 || status >= 300) {
        const result = this.handleUnsuccessfulResponse(data, status, statusText, cached, config);
        if (this.shorthand) {
          result.metadata = { http: { status, statusText, headers: headers ?? {} } };
          if (result.isRefusal) {
            result.guardrails = { flagged: true, flaggedInput: true };
            result.tokenUsage = getResponsesTokenUsage(data, cached);
            result.latencyMs = latencyMs;
          }
        }
        return result;
      }
    } catch (err) {
      if (!isResponseHeadersObserverError(onResponseHeaders, err)) {
        throwIfCallerAborted(err, abortSignal);
      }
      const rateLimit = getOpenAiRateLimitResponse(err, headers);
      if (rateLimit) {
        return preserveResponseHeadersObserverError(onResponseHeaders, err, rateLimit);
      }
      const errorMessage = err instanceof Error ? err.message : String(err);

      // Handle common xAI errors
      if (errorMessage.includes('502') || errorMessage.includes('Bad Gateway')) {
        return preserveResponseHeadersObserverError(onResponseHeaders, err, {
          error: `xAI API error: 502 Bad Gateway - This often indicates an invalid API key.\n\nTip: Ensure your XAI_API_KEY environment variable is set correctly. You can get an API key from https://x.ai/`,
        });
      }

      return preserveResponseHeadersObserverError(onResponseHeaders, err, {
        error: `xAI API error: ${errorMessage}\n\nIf this persists, verify your API key at https://x.ai/`,
      });
    }

    if (data == null) {
      return { error: 'xAI API error: missing response body' };
    }
    if (data.error) {
      return {
        error: `xAI API error: ${typeof data.error === 'string' ? data.error : JSON.stringify(data.error)}`,
      };
    }

    // Use shared processor for consistent response handling
    // Keep tool activity in raw; text and JSON assertions consume the final assistant message.
    const messages =
      this.shorthand && Array.isArray(data?.output)
        ? data.output.filter((item: any) => item?.type === 'message')
        : [];
    const answer = messages.length ? { ...data, output: messages } : data;
    const result = await this.processor.processResponseOutput(answer, config, cached, {
      suppressReasoningOutput: this.shorthand || Boolean(body.stream),
    });
    if (this.shorthand) {
      if (!messages.length && !result.isRefusal && !result.error) {
        result.output = '';
      }
      applyXAIShorthandOutput(result, data);
      result.raw = data;
      result.metadata = {
        ...result.metadata,
        http: { status, statusText, headers: headers ?? {} },
      };
      result.latencyMs = latencyMs;
    }
    if (!result.isRefusal && !result.error) {
      throwIfAborted(abortSignal);
    }
    if (cached) {
      result.cost = 0;
    }
    return result;
  }

  private handleUnsuccessfulResponse(
    data: any,
    status: number,
    statusText: string,
    cached: boolean,
    config: XAIResponsesConfig,
  ): ProviderResponse {
    const errorMessage = `xAI API error: ${status} ${statusText}\n${
      typeof data === 'string' ? data : JSON.stringify(data)
    }`;
    if (data?.error?.code === 'invalid_prompt') {
      return {
        output: errorMessage,
        tokenUsage: this.getTokenUsage(data, cached),
        cached,
        cost: cached ? 0 : this.calculateCost(data.usage, config, data),
        isRefusal: true,
      };
    }
    return { error: errorMessage };
  }

  private getTokenUsage(data: any, cached: boolean): Partial<TokenUsage> {
    if (!data.usage) {
      return {};
    }

    if (cached) {
      const totalTokens =
        data.usage.total_tokens || (data.usage.input_tokens || 0) + (data.usage.output_tokens || 0);
      return { cached: totalTokens, total: totalTokens };
    }

    const promptTokens = data.usage.prompt_tokens || data.usage.input_tokens || 0;
    const completionTokens = data.usage.completion_tokens || data.usage.output_tokens || 0;
    const totalTokens = data.usage.total_tokens || promptTokens + completionTokens;

    return {
      total: totalTokens,
      prompt: promptTokens,
      completion: completionTokens,
      ...(data.usage.completion_tokens_details
        ? {
            completionDetails: {
              reasoning: data.usage.completion_tokens_details.reasoning_tokens,
            },
          }
        : {}),
    };
  }
}

/**
 * Create an xAI Responses provider
 *
 * @param providerPath - Provider path in format xai:responses:<model>
 * @param options - Provider options
 * @returns XAIResponsesProvider instance
 */
export function createXAIResponsesProvider(
  providerPath: string,
  options: ProviderOptions = {},
): ApiProvider {
  // Parse model name from path: xai:responses:<model>
  const parts = providerPath.split(':');
  const modelName = parts.slice(2).join(':');

  if (!modelName) {
    throw new Error(
      'Model name is required for xAI Responses provider. Use format: xai:responses:<model>',
    );
  }

  return new XAIResponsesProvider(modelName, {
    config: options.config as XAIResponsesConfig,
    id: options.id,
    env: options.env,
  });
}

export function createXAITextProvider(
  modelName: string,
  options: ProviderOptions = {},
): ApiProvider {
  // XAI_API_BASE_URL is a setting of the explicit Responses provider. Preserve
  // the original endpoint and credential namespace of shorthand IDs and graders.
  const config = {
    ...options.config,
    apiKeyEnvar: 'XAI_API_KEY',
    apiBaseUrl: getXAIChatApiUrl(options.config),
  };
  if (modelName && canUseXAIResponses(modelName, config)) {
    return new XAIResponsesProvider(modelName, {
      ...options,
      config: { ...config, apiBaseUrl: config.apiBaseUrl.replace(/\/$/, '') },
      preserveChatDefaults: true,
    });
  }
  return createXAIProvider(`xai:${modelName}`, {
    ...options,
    config: { config: options.config },
  });
}

/** Expose the function calls, finish reason, and guardrail flags that existing evals assert. */
function applyXAIShorthandOutput(result: ProviderResponse, data: any) {
  const filtered = result.finishReason === 'content_filter';
  if (filtered) {
    result.isRefusal = true;
    result.output ||= 'Content filtered by provider';
    delete result.error;
  }
  if (result.error) {
    return;
  }
  result.guardrails = { flagged: !!result.isRefusal };
  const output = Array.isArray(data.output) ? data.output : [];
  const calls = output
    .filter((item: any) => item?.type === 'function_call')
    .map((item: any) => ({
      type: 'function',
      id: item.call_id,
      function: { name: item.name, arguments: item.arguments },
    }));
  if (data.status === 'completed') {
    result.finishReason = calls?.length ? 'tool_calls' : 'stop';
  }
  if (calls?.length && !result.isRefusal) {
    const content = getResponsesOutputText(data);
    result.output = content ? { role: 'assistant', content, tool_calls: calls } : calls;
  }
}

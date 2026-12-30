import { createHmac } from 'crypto';

import { context as otelContext, propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { getCache, isCacheEnabled } from '../cache';
import { getEnvOverrides, getEnvString, getProviderEnvString } from '../envars';
import { getExplicitProviderEnv } from '../envOverrides';
import logger from '../logger';
import { sha256 } from '../util/createHash';
import { normalizeFinishReason } from '../util/finishReason';
import { loadOptionalPackage } from '../util/optionalPackage';
import { getGatewayClaudeCapabilities } from './anthropic/util';
import {
  getCallerAbortError,
  getRequestTimeoutMs,
  isCallerAbortError,
  parseChatPrompt,
} from './shared';
import { isRecordingTargets } from './targetResponse';
import { hasActiveTracingSpan } from './tracing';
import type { LanguageModelUsage, ProviderMetadata } from 'ai';

import type { EnvOverrides } from '../types/env';
import type {
  ApiEmbeddingProvider,
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderEmbeddingResponse,
  ProviderOptions,
  ProviderResponse,
} from '../types/providers';
import type { TokenUsage } from '../types/shared';
import type { ClaudeEffort } from './anthropic/types';
import type { OpenAiCompletionOptions } from './openai/types';

/**
 * Message format for chat completions.
 */
interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/**
 * Configuration options for the Vercel AI Gateway provider.
 */
export interface VercelAiConfig {
  // Authentication
  apiKey?: string;
  apiKeyEnvar?: string;

  // Model settings
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  topK?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  stopSequences?: string[];
  providerOptions?: {
    anthropic?: { effort?: ClaudeEffort };
    openai?: {
      reasoningEffort?: OpenAiCompletionOptions['reasoning_effort'];
      serviceTier?: NonNullable<OpenAiCompletionOptions['service_tier']>;
    };
  };

  // Request settings
  maxRetries?: number;
  timeout?: number;
  headers?: Record<string, string>;

  // Base URL override
  baseUrl?: string;

  // Streaming support
  streaming?: boolean;

  // Structured output - JSON schema for response format
  responseSchema?: Record<string, unknown>;
}

interface VercelProviderOptions extends ProviderOptions {
  config?: VercelAiConfig;
  env?: EnvOverrides;
}

/**
 * Resolves the API key from config, environment variables, or defaults.
 */
function resolveApiKey(config: VercelAiConfig, env?: EnvOverrides): string | undefined {
  if (config.apiKey) {
    return config.apiKey;
  }
  // Check the registered fallback alias before retained suite values in default lookup.
  const apiKey = config.apiKeyEnvar
    ? (getProviderEnvString(env, config.apiKeyEnvar) ?? getEnvString(config.apiKeyEnvar))
    : (getProviderEnvString(getExplicitProviderEnv(env), 'VERCEL_AI_GATEWAY_API_KEY') ??
      getEnvOverrides('provider')?.AI_GATEWAY_API_KEY ??
      getProviderEnvString(env, 'VERCEL_AI_GATEWAY_API_KEY') ??
      getEnvString('VERCEL_AI_GATEWAY_API_KEY'));
  return apiKey ?? getEnvString('AI_GATEWAY_API_KEY');
}

/**
 * Resolves the base URL from config or environment variables.
 */
function resolveBaseUrl(config: VercelAiConfig, env?: EnvOverrides): string | undefined {
  return (
    config.baseUrl ??
    getProviderEnvString(env, 'VERCEL_AI_GATEWAY_BASE_URL') ??
    getEnvString('VERCEL_AI_GATEWAY_BASE_URL')
  );
}

function createGatewayInstance(config: VercelAiConfig, env?: EnvOverrides) {
  const sdk = loadOptionalPackage<typeof import('ai')>('ai', '^6.0.286');
  const gateway = sdk.createGateway({
    apiKey: config.apiKey,
    baseURL: resolveBaseUrl(config, env),
    headers: config.headers,
  });
  return { sdk, gateway };
}

/**
 * Maps Vercel AI SDK usage to promptfoo TokenUsage format.
 */
function mapTokenUsage(
  usage?: Partial<Pick<LanguageModelUsage, 'inputTokens' | 'outputTokens' | 'totalTokens'>>,
): TokenUsage {
  return {
    prompt: usage?.inputTokens,
    completion: usage?.outputTokens,
    total: usage?.totalTokens ?? (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0),
    numRequests: 1,
  };
}

function getGatewayCost(metadata: ProviderMetadata | undefined): number | undefined {
  const value = metadata?.gateway?.cost;
  const cost =
    typeof value === 'string' && /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)
      ? Number(value)
      : value;
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

/** Normalize fresh and cached responses to the same provider contract. */
function normalizeResponse(response: ProviderResponse): ProviderResponse {
  const normalized = {
    ...response,
    finishReason: normalizeFinishReason(response.finishReason),
  };
  if (normalized.finishReason === 'content_filter') {
    normalized.output ||= 'Content filtered by provider';
    normalized.isRefusal = true;
    normalized.guardrails = { ...normalized.guardrails, flagged: true };
  }
  return normalized;
}

/** Let the AI SDK create its own model, tool, and embedding spans for traced evaluations. */
function getSdkTelemetryOptions(providerId: string, context?: CallApiContextParams) {
  if (!context?.traceparent && !hasActiveTracingSpan()) {
    return {};
  }

  return {
    experimental_telemetry: {
      isEnabled: true,
      functionId: providerId,
      recordInputs: false,
      recordOutputs: false,
    },
  };
}

/** Preserve the evaluation parent when SDK calls are invoked without an active matching span. */
function withSdkTraceContext<T>(context: CallApiContextParams | undefined, fn: () => T): T {
  const traceparent = context?.traceparent;
  if (!traceparent) {
    return fn();
  }

  const [, traceId] = traceparent.split('-');
  const activeSpanContext = trace.getActiveSpan()?.spanContext();
  if (activeSpanContext?.traceId.toLowerCase() === traceId?.toLowerCase()) {
    return fn();
  }

  const parentContext = propagation.extract(ROOT_CONTEXT, { traceparent });
  return otelContext.with(parentContext, fn);
}

// Allowlist the options forwarded to the SDK and included in the generation cache key.
function getSdkProviderOptions(config: VercelAiConfig) {
  const { reasoningEffort, serviceTier } = config.providerOptions?.openai ?? {};
  const effort = config.providerOptions?.anthropic?.effort;
  const hasOpenAiOptions = reasoningEffort !== undefined || serviceTier !== undefined;
  if (!hasOpenAiOptions && effort === undefined) {
    return undefined;
  }
  return {
    ...(hasOpenAiOptions && { openai: { reasoningEffort, serviceTier } }),
    ...(effort !== undefined && { anthropic: { effort } }),
  };
}

/** Picks defined generation options from config. */
function pickGenerateOptions(config: VercelAiConfig) {
  const {
    temperature,
    maxTokens,
    topP,
    topK,
    frequencyPenalty,
    presencePenalty,
    stopSequences,
    maxRetries,
  } = config;
  return Object.fromEntries(
    Object.entries({
      temperature,
      maxOutputTokens: maxTokens,
      topP,
      topK,
      frequencyPenalty,
      presencePenalty,
      stopSequences,
      maxRetries,
      providerOptions: getSdkProviderOptions(config),
    }).filter(([, v]) => v !== undefined),
  );
}

function fingerprintGatewayIdentity(value: string) {
  return createHmac('sha256', value)
    .update('promptfoo:vercel-gateway-cache-identity')
    .digest('hex');
}

function getGatewayCacheConfig(config: VercelAiConfig, env?: EnvOverrides) {
  const headers = config.headers
    ? Object.fromEntries(
        Object.entries(config.headers)
          .map(([key, value]) => [key.toLowerCase(), fingerprintGatewayIdentity(value)] as const)
          .sort(([left], [right]) => left.localeCompare(right)),
      )
    : undefined;
  const apiKey = config.apiKey;
  const baseUrl = resolveBaseUrl(config, env);

  return {
    apiKeyFingerprint: apiKey ? fingerprintGatewayIdentity(apiKey) : undefined,
    baseUrlFingerprint: baseUrl === undefined ? undefined : fingerprintGatewayIdentity(baseUrl),
    headers,
  };
}

/**
 * Creates an AbortController with timeout and returns cleanup function.
 */
function createTimeoutController(
  timeoutMs: number,
  abortSignal?: AbortSignal,
): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: abortSignal ? AbortSignal.any([controller.signal, abortSignal]) : controller.signal,
    cleanup: () => {
      clearTimeout(timeoutId);
      controller.abort();
    },
  };
}

function isRequestAbortError(error: unknown, signal?: AbortSignal): boolean {
  // The Gateway adapter wraps transport aborts in its error's cause.
  return (
    isCallerAbortError(error, signal) ||
    (error instanceof Error &&
      isCallerAbortError((error as Error & { cause?: unknown }).cause, signal))
  );
}

/** Handles common errors while preserving evaluation cancellation reasons. */
function handleApiError(
  error: unknown,
  timeoutMs: number,
  context: string,
  abortSignal?: AbortSignal,
  requestSignal?: AbortSignal,
): ProviderResponse {
  const errorMessage = error instanceof Error ? error.message : String(error);

  if (isRequestAbortError(error, requestSignal)) {
    // AbortSignal.any keeps the first reason. A later caller abort must not turn
    // an owned request timeout, or an unrelated provider failure, into a pause.
    if (abortSignal?.aborted && requestSignal?.reason === abortSignal.reason) {
      if (isRecordingTargets()) {
        throw getCallerAbortError(abortSignal);
      }
      return { error: 'Request aborted' };
    }
    return { error: `Request timed out after ${timeoutMs}ms` };
  }

  if (error instanceof Error && error.name === 'AbortError') {
    return { error: `Request timed out after ${timeoutMs}ms` };
  }

  logger.error(`Vercel AI Gateway ${context} error: ${errorMessage}`);
  return { error: `API call error: ${errorMessage}` };
}

/**
 * Vercel AI Gateway provider using the official Vercel AI SDK.
 *
 * Provider format: vercel:<provider>/<model>
 * Example: vercel:openai/gpt-6-luna, vercel:anthropic/claude-sonnet-5
 */
export class VercelAiProvider implements ApiProvider {
  public modelName: string;
  public config: VercelAiConfig;
  public env?: EnvOverrides;
  public label?: string;

  private providerId: string;

  constructor(modelName: string, options: VercelProviderOptions = {}) {
    this.modelName = modelName;
    this.config = options.config || {};
    this.env = options.env;
    this.label = options.label;
    this.providerId = options.id ?? `vercel:${modelName}`;
  }

  id(): string {
    return this.providerId;
  }

  toString(): string {
    return `[Vercel AI Gateway Provider ${this.modelName}]`;
  }

  private getCacheKey(prompt: string, config: VercelAiConfig): string {
    // Version generation responses because AI SDK 6 caps and usage changed.
    return `vercel:v2:${this.modelName}:${sha256(
      JSON.stringify({
        prompt,
        gateway: getGatewayCacheConfig(config, this.env),
        config: {
          temperature: config.temperature,
          maxTokens: config.maxTokens,
          topP: config.topP,
          topK: config.topK,
          frequencyPenalty: config.frequencyPenalty,
          presencePenalty: config.presencePenalty,
          stopSequences: config.stopSequences,
          streaming: config.streaming,
          responseSchema: config.responseSchema,
          providerOptions: getSdkProviderOptions(config),
        },
      }),
    )}`;
  }

  /**
   * Handles streaming API calls using streamText().
   */
  private async callApiStreaming(
    messages: ChatMessage[],
    config: VercelAiConfig,
    context?: CallApiContextParams,
    abortSignal?: AbortSignal,
  ): Promise<ProviderResponse> {
    const timeout = config.timeout ?? getRequestTimeoutMs();
    const { signal, cleanup } = createTimeoutController(timeout, abortSignal);
    let streamError: { error: unknown } | undefined;

    try {
      const { gateway, sdk } = createGatewayInstance(config, this.env);

      logger.debug('Calling Vercel AI Gateway (streaming)', {
        model: this.modelName,
        temperature: config.temperature,
        maxTokens: config.maxTokens,
      });

      const result = sdk.streamText({
        model: gateway(this.modelName),
        messages,
        ...pickGenerateOptions(config),
        ...getSdkTelemetryOptions(this.id(), context),
        abortSignal: signal,
      });

      let output = '';
      let finished = false;
      for await (const part of result.fullStream) {
        if (part.type === 'text-delta') {
          output += part.text;
        } else if (part.type === 'error') {
          // Drain under the request deadline so the SDK can finish its telemetry spans.
          streamError ??= part;
        } else if (part.type === 'finish') {
          finished = true;
        }
      }
      if (streamError) {
        throw streamError.error;
      }
      const [usage, finishReason, providerMetadata] = await Promise.all([
        result.usage,
        result.finishReason,
        result.providerMetadata,
      ]);
      if (!finished) {
        signal.throwIfAborted();
      }

      logger.debug('Vercel AI Gateway streaming response received', {
        model: this.modelName,
        usage,
        finishReason,
      });

      return {
        output,
        cost: getGatewayCost(providerMetadata),
        tokenUsage: mapTokenUsage(usage),
        finishReason,
      };
    } catch (error) {
      return handleApiError(
        streamError ? streamError.error : error,
        timeout,
        'streaming API call',
        abortSignal,
        signal,
      );
    } finally {
      cleanup();
    }
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    if (options?.abortSignal?.aborted) {
      if (isRecordingTargets()) {
        throw getCallerAbortError(options.abortSignal);
      }
      return { error: 'Request aborted' };
    }
    const config = { ...this.config, apiKey: resolveApiKey(this.config, this.env) };
    if (getGatewayClaudeCapabilities(this.modelName)?.samplingParamsDeprecated) {
      delete config.temperature;
      delete config.topP;
      delete config.topK;
    }
    // The SDK can resolve a request-scoped OIDC token when no API key is configured.
    const cacheEnabled = isCacheEnabled() && Boolean(config.apiKey);
    const cache = await getCache();
    const cacheKey = this.getCacheKey(prompt, config);

    // Check cache first
    if (cacheEnabled && !(context?.bustCache ?? context?.debug)) {
      const cachedResponse = await cache.get<string>(cacheKey);
      if (cachedResponse) {
        logger.debug(`Returning cached response for Vercel AI Gateway: ${this.modelName}`);
        try {
          const parsed = normalizeResponse(JSON.parse(cachedResponse) as ProviderResponse);
          // Older streaming responses could cache partial output after an SDK error.
          if (!parsed.error && parsed.finishReason !== 'error') {
            return { ...parsed, cached: true };
          }
        } catch {
          // If parsing fails, return as raw output
          return { output: cachedResponse, cached: true };
        }
      }
    }

    // Parse prompt as chat messages if it's in JSON/YAML format
    const messages = parseChatPrompt<ChatMessage[]>(prompt, [{ role: 'user', content: prompt }]);

    // Dispatch to appropriate method based on config
    const response = normalizeResponse(
      await withSdkTraceContext(context, () =>
        config.streaming && !config.responseSchema
          ? this.callApiStreaming(messages, config, context, options?.abortSignal)
          : this.callApiNonStreaming(messages, config, context, options?.abortSignal),
      ),
    );

    // Cache the response if successful
    if (cacheEnabled && !response.error && response.finishReason !== 'error') {
      try {
        await cache.set(cacheKey, JSON.stringify(response));
      } catch (err) {
        logger.error(`Failed to cache Vercel AI Gateway response: ${String(err)}`);
      }
    }

    return response;
  }

  /**
   * Generates text or structured output using generateText().
   */
  private async callApiNonStreaming(
    messages: ChatMessage[],
    config: VercelAiConfig,
    context?: CallApiContextParams,
    abortSignal?: AbortSignal,
  ): Promise<ProviderResponse> {
    const timeout = config.timeout ?? getRequestTimeoutMs();
    const { signal, cleanup } = createTimeoutController(timeout, abortSignal);
    let sdk: typeof import('ai') | undefined;
    let response: ProviderResponse = {};

    try {
      const instance = createGatewayInstance(config, this.env);
      sdk = instance.sdk;
      const { generateText, Output, jsonSchema } = sdk;

      logger.debug('Calling Vercel AI Gateway', {
        model: this.modelName,
        temperature: config.temperature,
        maxTokens: config.maxTokens,
      });

      const result = await generateText({
        model: instance.gateway(this.modelName),
        messages,
        ...pickGenerateOptions(config),
        ...getSdkTelemetryOptions(this.id(), context),
        abortSignal: signal,
        ...(config.responseSchema
          ? {
              // The SDK reports billing before parsing structured output, which can still fail.
              onFinish: ({ providerMetadata }) => {
                response.cost = getGatewayCost(providerMetadata);
              },
              output: Output.object({
                schema: jsonSchema<Record<string, unknown>>({
                  ...config.responseSchema,
                  // OpenAI requires additionalProperties: false for strict mode.
                  additionalProperties: config.responseSchema.additionalProperties ?? false,
                } as Parameters<typeof jsonSchema>[0]),
              }),
            }
          : {}),
      });

      // A fulfilled SDK request has completed; preserve it if a pause races with settlement.
      logger.debug('Vercel AI Gateway response received', {
        model: this.modelName,
        usage: result.usage,
        finishReason: result.finishReason,
      });

      // Reading structured output can throw even though the SDK returned usage and a finish reason.
      response = {
        cost: getGatewayCost(result.providerMetadata),
        tokenUsage: mapTokenUsage(result.usage),
        finishReason: result.finishReason,
      };
      return { ...response, output: config.responseSchema ? result.output : result.text };
    } catch (error) {
      if (isRequestAbortError(error, signal)) {
        return { ...response, ...handleApiError(error, timeout, 'API call', abortSignal, signal) };
      }
      if (sdk?.NoObjectGeneratedError.isInstance(error)) {
        response = {
          ...response,
          tokenUsage: error.usage ? mapTokenUsage(error.usage) : undefined,
          finishReason: error.finishReason,
        };
        if (error.finishReason === 'content-filter') {
          return { ...response, output: error.text };
        }
      } else if (
        sdk?.NoOutputGeneratedError.isInstance(error) &&
        response.finishReason === 'content-filter'
      ) {
        return response;
      }
      return { ...response, ...handleApiError(error, timeout, 'API call', abortSignal, signal) };
    } finally {
      cleanup();
    }
  }
}

/**
 * Vercel AI Gateway embedding provider.
 */
export class VercelAiEmbeddingProvider implements ApiEmbeddingProvider {
  readonly supportsEmbeddingCancellation = true;

  public modelName: string;
  public config: VercelAiConfig;
  public env?: EnvOverrides;
  public label?: string;

  private providerId: string;

  constructor(modelName: string, options: VercelProviderOptions = {}) {
    this.modelName = modelName;
    this.config = options.config || {};
    this.env = options.env;
    this.label = options.label;
    this.providerId = options.id ?? `vercel:embedding:${modelName}`;
  }

  id(): string {
    return this.providerId;
  }

  toString(): string {
    return `[Vercel AI Gateway Embedding Provider ${this.modelName}]`;
  }

  async callApi(_prompt: string): Promise<ProviderResponse> {
    return {
      error: 'Use callEmbeddingApi for embedding models',
    };
  }

  async callEmbeddingApi(
    input: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderEmbeddingResponse> {
    const config = { ...this.config, apiKey: resolveApiKey(this.config, this.env) };
    const cacheEnabled = isCacheEnabled() && Boolean(config.apiKey);
    const cache = await getCache();
    const cacheKey = `vercel:embedding:${this.modelName}:${sha256(
      JSON.stringify({
        input,
        gateway: getGatewayCacheConfig(config, this.env),
      }),
    )}`;

    // Check cache first
    if (cacheEnabled && !(context?.bustCache ?? context?.debug)) {
      const cachedResponse = await cache.get<string>(cacheKey);
      if (cachedResponse) {
        logger.debug(`Returning cached embedding for Vercel AI Gateway: ${this.modelName}`);
        try {
          const parsed = JSON.parse(cachedResponse) as ProviderEmbeddingResponse;
          return { ...parsed, cached: true };
        } catch {
          return { error: 'Failed to parse cached embedding response' };
        }
      }
    }

    const timeout = config.timeout ?? getRequestTimeoutMs();
    const { signal, cleanup } = createTimeoutController(timeout, options?.abortSignal);

    try {
      const { gateway, sdk } = createGatewayInstance(config, this.env);

      logger.debug('Calling Vercel AI Gateway for embedding', { model: this.modelName });

      const result = await withSdkTraceContext(context, () =>
        sdk.embed({
          model: gateway.textEmbeddingModel(this.modelName),
          value: input,
          ...getSdkTelemetryOptions(this.id(), context),
          abortSignal: signal,
        }),
      );

      cleanup();

      logger.debug('Vercel AI Gateway embedding response received', {
        model: this.modelName,
        embeddingLength: result.embedding?.length,
      });

      const response: ProviderEmbeddingResponse = {
        embedding: result.embedding,
        tokenUsage: { total: result.usage?.tokens },
      };

      if (cacheEnabled) {
        try {
          await cache.set(cacheKey, JSON.stringify(response));
        } catch (err) {
          logger.error(`Failed to cache Vercel AI Gateway embedding: ${String(err)}`);
        }
      }

      return response;
    } catch (error) {
      cleanup();
      options?.abortSignal?.throwIfAborted();
      return handleApiError(error, timeout, 'embedding');
    }
  }
}

/**
 * Factory function for creating Vercel AI Gateway providers.
 * Parses the provider path and returns the appropriate provider instance.
 *
 * Format: vercel:<provider>/<model>
 * Example: vercel:openai/gpt-6-luna
 * Example: vercel:embedding:openai/text-embedding-3-small
 */
export function createVercelProvider(
  providerPath: string,
  options: VercelProviderOptions = {},
): ApiProvider {
  // Remove 'vercel:' prefix
  const pathWithoutPrefix = providerPath.substring('vercel:'.length);

  // Check if it's an embedding model
  if (pathWithoutPrefix.startsWith('embedding:')) {
    const modelName = pathWithoutPrefix.substring('embedding:'.length);
    return new VercelAiEmbeddingProvider(modelName, options);
  }

  // Default to text generation provider
  return new VercelAiProvider(pathWithoutPrefix, options);
}

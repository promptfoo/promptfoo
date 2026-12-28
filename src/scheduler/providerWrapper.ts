/**
 * Provider wrapper that adds rate limiting to any ApiProvider.
 *
 * Use this to wrap providers before passing them to redteam/assertion
 * code paths that bypass the main evaluator.
 */

import { hasFunctionToolCallValidator } from '../contracts/providers';
import { providerRegistry } from '../providers/providerRegistry';
import {
  type ApiProvider,
  type CallApiContextParams,
  type CallApiOptionsParams,
  type CancellableEmbeddingProvider,
  hasProviderCapability,
  type ProviderResponse,
  type TokenUsage,
} from '../types/providers';
import { composeResponseHeadersObservers } from '../util/fetch/responseHeadersObserver';
import { isSafeCost, isSafeTokenCount } from '../util/numeric';
import { parseRetryAfter } from './headerParser';
import { getProviderCallExecutionContext } from './providerCallExecutionContext';
import {
  getProviderResponseHeaders,
  isProviderResponseRateLimited,
  type RateLimitExecuteOptions,
} from './types';

import type { RateLimitRegistry } from './rateLimitRegistry';

/**
 * Symbol to mark providers that have already been wrapped.
 * Prevents double-wrapping which could cause issues.
 */
const WRAPPED_SYMBOL = Symbol.for('promptfoo.rateLimitWrapped');

/**
 * Type to represent a provider with the rate limit wrapper symbol.
 * Uses the specific WRAPPED_SYMBOL for type safety.
 */
type WrappedApiProvider = ApiProvider & { [WRAPPED_SYMBOL]: boolean };

const TOKEN_USAGE_FIELDS = ['prompt', 'completion', 'cached', 'total'] as const;
const COMPLETION_DETAIL_FIELDS = [
  'reasoning',
  'acceptedPrediction',
  'rejectedPrediction',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
] as const;

function addSafeTokenMetric(current: number | undefined, value: unknown): number | undefined {
  if (!isSafeTokenCount(value)) {
    return undefined;
  }
  const total = (current ?? 0) + value;
  return Number.isSafeInteger(total) ? total : undefined;
}

function accumulateRetryTokenUsage(target: Partial<TokenUsage>, response: ProviderResponse): void {
  const usage = response.tokenUsage;
  for (const field of TOKEN_USAGE_FIELDS) {
    const total = addSafeTokenMetric(target[field], usage?.[field]);
    if (total !== undefined) {
      target[field] = total;
    }
  }

  for (const field of COMPLETION_DETAIL_FIELDS) {
    const value = usage?.completionDetails?.[field];
    const total = addSafeTokenMetric(target.completionDetails?.[field], value);
    if (total !== undefined) {
      target.completionDetails ??= {};
      target.completionDetails[field] = total;
    }
  }

  const requests = response.cached
    ? 0
    : isSafeTokenCount(usage?.numRequests)
      ? usage.numRequests
      : 1;
  const totalRequests = addSafeTokenMetric(target.numRequests, requests);
  if (totalRequests !== undefined) {
    target.numRequests = totalRequests;
  }
}

/**
 * Check if a provider is already wrapped with rate limiting.
 */
export function isRateLimitWrapped(provider: ApiProvider): boolean {
  return (provider as WrappedApiProvider)[WRAPPED_SYMBOL] === true;
}

/**
 * Create rate limit detection options for ProviderResponse.
 * Shared between providerWrapper and evaluator for consistency.
 */
export function createProviderRateLimitOptions<Result extends ProviderResponse = ProviderResponse>(
  abortSignal?: AbortSignal,
): RateLimitExecuteOptions<Result> {
  return {
    ...(abortSignal && { abortSignal }),
    // Provider errors are values carrying output, usage and HTTP metadata.
    // Keep that evidence when the scheduler has no retries left.
    onRateLimitExhausted: (result, error) =>
      result.error ? result : { ...result, error: error.message },
    // Non-retryable rate limits must not feed the shared
    // rate-limit state either: a billing 429 that also carries
    // `x-ratelimit-remaining-*: 0` and a reset timestamp would otherwise
    // park every queued and subsequent call until that reset instead of
    // letting them fail fast.
    getHeaders: (result: ProviderResponse | undefined) =>
      result?.metadata?.rateLimitRetryable === false || result?.metadata?.rateLimitKind === 'quota'
        ? undefined
        : getProviderResponseHeaders(result),
    isRateLimited: isProviderResponseRateLimited,
    getRetryAfter: (result: ProviderResponse | undefined, error: Error | undefined) => {
      if (result?.metadata?.rateLimitRetryable === false) {
        return undefined;
      }
      const rawHeaders = getProviderResponseHeaders(result);
      if (rawHeaders) {
        // Normalize header keys to lowercase for consistent access
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(rawHeaders)) {
          headers[key.toLowerCase()] = value;
        }
        // Check retry-after-ms first (milliseconds)
        if (headers['retry-after-ms']) {
          const ms = Number.parseInt(headers['retry-after-ms'], 10);
          if (Number.isFinite(ms) && ms >= 0) {
            return ms;
          }
        }
        // Check retry-after (uses robust parsing for seconds/HTTP-date)
        if (headers['retry-after']) {
          const parsed = parseRetryAfter(headers['retry-after']);
          if (parsed !== null) {
            return parsed;
          }
        }
      }
      // Providers with transport-specific recovery guidance can attach a
      // finite delay directly to the error instead of encoding it in text.
      const errorRetryAfterMs = (error as (Error & { retryAfterMs?: unknown }) | undefined)
        ?.retryAfterMs;
      if (
        typeof errorRetryAfterMs === 'number' &&
        Number.isFinite(errorRetryAfterMs) &&
        errorRetryAfterMs >= 0
      ) {
        return errorRetryAfterMs;
      }
      // Try to extract from error message (some providers include it)
      const match = error?.message?.match(/\bretry after (\d+)\b/i);
      if (match) {
        const retryAfterMs = Number.parseInt(match[1], 10) * 1000;
        return Number.isFinite(retryAfterMs) ? retryAfterMs : undefined;
      }
      return undefined;
    },
    isRetryableResult: (result) => {
      return result.metadata?.retryableErrorKind === 'transient_availability';
    },
    finalizeResult: (result, retryResults) => {
      if (retryResults.length === 0) {
        return result;
      }
      const tokenUsage: Partial<TokenUsage> = {};
      let combinedCost = 0;
      let hasCost = false;
      for (const response of [...retryResults, result]) {
        accumulateRetryTokenUsage(tokenUsage, response);
        if (isSafeCost(response.cost)) {
          combinedCost += response.cost;
          hasCost = true;
        }
      }
      const resultWithoutCost = { ...result };
      delete resultWithoutCost.cost;
      return {
        ...resultWithoutCost,
        tokenUsage,
        ...(hasCost && Number.isFinite(combinedCost) && { cost: combinedCost }),
      };
    },
  };
}

/**
 * Wrap a provider with rate limiting.
 *
 * The wrapped provider uses the registry for every supported operation,
 * automatically handling rate limits, retries, and adaptive concurrency.
 *
 * @param provider - The provider to wrap
 * @param registry - The rate limit registry to use
 * @returns A wrapped provider that applies rate limiting
 */
export function wrapProviderWithRateLimiting(
  provider: ApiProvider,
  registry: RateLimitRegistry,
): ApiProvider {
  // Don't double-wrap
  if (isRateLimitWrapped(provider)) {
    return provider;
  }

  const wrapOperation = <Args extends unknown[], Result extends ProviderResponse>(
    operation: (...args: Args) => Promise<Result>,
    signalFor?: (...args: Args) => AbortSignal | undefined,
  ) => {
    return (...args: Args): Promise<Result> => {
      // Legacy operations still need evaluation cancellation for queued requests and retries.
      const abortSignal = signalFor?.(...args) ?? getProviderCallExecutionContext()?.abortSignal;
      return registry.execute<Result>(
        provider,
        // Keep resources owned by the wrapper active until the actual attempt settles.
        () =>
          providerRegistry.withProvider(
            wrappedProvider,
            () => operation.apply(provider, args),
            abortSignal,
          ),
        createProviderRateLimitOptions<Result>(abortSignal),
      );
    };
  };

  const wrappedProvider: ApiProvider = {
    promptfooCapabilities: provider.promptfooCapabilities,
    // Explicitly delegate id() since prototype methods aren't copied by spread
    id: () => provider.id(),
    config: provider.config,
    handlesOwnDelay: provider.handlesOwnDelay,
    handlesOwnRetries: provider.handlesOwnRetries,
    supportsEmbeddingCancellation: provider.supportsEmbeddingCancellation,
    cleanup: provider.cleanup?.bind(provider),
    cleanupAfterEvaluation: provider.cleanupAfterEvaluation?.bind(provider),
    getSessionId: provider.getSessionId?.bind(provider),
    getAudioInputFormat: provider.getAudioInputFormat?.bind(provider),
    toJSON: provider.toJSON?.bind(provider),
    ...(hasFunctionToolCallValidator(provider) && {
      validateFunctionToolCall: provider.validateFunctionToolCall.bind(provider),
    }),
    callClassificationApi: hasProviderCapability(provider, 'callClassificationApi')
      ? wrapOperation(provider.callClassificationApi, (_input, options) => options?.abortSignal)
      : undefined,
    callEmbeddingApi: hasProviderCapability(provider, 'callEmbeddingApi')
      ? provider.supportsEmbeddingCancellation
        ? wrapOperation(
            (provider as CancellableEmbeddingProvider).callEmbeddingApi,
            (_input: string, _context?: CallApiContextParams, options?: CallApiOptionsParams) =>
              options?.abortSignal,
          )
        : wrapOperation(provider.callEmbeddingApi)
      : undefined,
    callSimilarityApi: hasProviderCapability(provider, 'callSimilarityApi')
      ? wrapOperation(
          provider.callSimilarityApi,
          (_first, _second, _context, options) => options?.abortSignal,
        )
      : undefined,
    callModerationApi: hasProviderCapability(provider, 'callModerationApi')
      ? wrapOperation(
          provider.callModerationApi,
          (_first, _second, _context, options) => options?.abortSignal,
        )
      : undefined,
    callApi: async (
      prompt: string,
      context?: CallApiContextParams,
      options?: CallApiOptionsParams,
    ): Promise<ProviderResponse> => {
      const signal = options?.abortSignal ?? getProviderCallExecutionContext()?.abortSignal;
      return registry.execute(
        provider,
        (onResponseHeaders) =>
          providerRegistry.withProvider(
            wrappedProvider,
            () =>
              provider.callApi(
                prompt,
                context,
                onResponseHeaders
                  ? {
                      ...options,
                      onResponseHeaders: composeResponseHeadersObservers(
                        onResponseHeaders,
                        options?.onResponseHeaders,
                      ),
                    }
                  : options,
              ),
            signal,
          ),
        createProviderRateLimitOptions(signal),
      );
    },
  };

  // Copy remaining own properties without reading accessors for excluded operations.
  for (const key of Reflect.ownKeys(provider)) {
    const descriptor = Object.getOwnPropertyDescriptor(provider, key);
    if (descriptor?.enumerable && !Object.prototype.hasOwnProperty.call(wrappedProvider, key)) {
      Object.defineProperty(wrappedProvider, key, descriptor);
    }
  }
  Object.defineProperty(wrappedProvider, Symbol.for('promptfoo.capabilityDelegate'), {
    value: provider,
  });
  // Mark as wrapped to prevent double-wrapping
  (wrappedProvider as WrappedApiProvider)[WRAPPED_SYMBOL] = true;

  return wrappedProvider;
}

/**
 * Wrap multiple providers with rate limiting.
 *
 * @param providers - The providers to wrap
 * @param registry - The rate limit registry to use
 * @returns Array of wrapped providers
 */
export function wrapProvidersWithRateLimiting(
  providers: ApiProvider[],
  registry: RateLimitRegistry,
): ApiProvider[] {
  return providers.map((provider) => wrapProviderWithRateLimiting(provider, registry));
}

/**
 * Provider wrapper that adds rate limiting to any ApiProvider.
 *
 * Use this to wrap providers before passing them to redteam/assertion
 * code paths that bypass the main evaluator.
 */

import {
  composeResponseHeadersObservers,
  preserveResponseHeadersObserverErrorResponse,
} from '../util/fetch/responseHeadersObserver';
import { isSafeCost, isSafeTokenCount } from '../util/numeric';
import { parseProviderRetryAfter } from './headerParser';
import {
  getProviderResponseHeaders,
  isProviderResponseRateLimited,
  type RateLimitExecuteOptions,
} from './types';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
  TokenUsage,
} from '../types/providers';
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
  let usage = response.tokenUsage;
  if (response.cached) {
    const count = (value?: number) => (isSafeTokenCount(value) ? value : 0);
    const cached = count(usage?.cached);
    const total = count(usage?.total) || count(usage?.prompt) + count(usage?.completion) || cached;
    usage = { ...usage, total, cached: Math.max(cached, total) };
  }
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

  const requests = isSafeTokenCount(usage?.numRequests) ? usage.numRequests : 1;
  const totalRequests = addSafeTokenMetric(
    target.numRequests,
    response.cached ? Math.max(requests, 1) : requests,
  );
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
export function createProviderRateLimitOptions(
  abortSignal?: AbortSignal,
): RateLimitExecuteOptions<ProviderResponse> {
  return {
    ...(abortSignal && { abortSignal }),
    // Provider errors are values carrying output, usage and HTTP metadata.
    // Keep that evidence when the scheduler has no retries left.
    onRateLimitExhausted: (result, error) =>
      result.error ? result : { ...result, error: error.message },
    // Cached headers describe a past window. Billing failures are terminal,
    // not a reason to put other calls in the pool on hold.
    getHeaders: (result: ProviderResponse | undefined) =>
      result?.cached ||
      result?.metadata?.rateLimitRetryable === false ||
      result?.metadata?.rateLimitKind === 'quota'
        ? undefined
        : getProviderResponseHeaders(result),
    isRateLimited: isProviderResponseRateLimited,
    getRetryAfter: (result: ProviderResponse | undefined, error: Error | undefined) => {
      if (result?.metadata?.rateLimitRetryable === false) {
        return undefined;
      }
      const rawHeaders = getProviderResponseHeaders(result);
      if (rawHeaders) {
        const retryAfterMs = parseProviderRetryAfter(rawHeaders);
        if (retryAfterMs !== null) {
          return retryAfterMs;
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
      // A replayed failure incurred nothing and was never delivered. A cached
      // completion still counts toward logical usage, including cost thresholds.
      const attempts = [...retryResults.filter((response) => !response.cached), result];
      const trackIncurred = attempts.some(
        (r) => r.cached || r.incurredCost !== undefined || r.tokenUsage?.incurredTokenUsage,
      );
      const incurred: Partial<TokenUsage> = { numRequests: 0 };
      let cost: number | undefined;
      let incurredCost: number | undefined;
      for (const response of attempts) {
        accumulateRetryTokenUsage(tokenUsage, response);
        if (isSafeCost(response.cost)) {
          cost = (cost ?? 0) + response.cost;
        }
        if (trackIncurred) {
          const actual = isSafeCost(response.incurredCost)
            ? response.incurredCost
            : response.cached
              ? 0
              : response.cost;
          if (isSafeCost(actual)) {
            incurredCost = (incurredCost ?? 0) + actual;
          }
          const usage = response.tokenUsage?.incurredTokenUsage;
          if (usage || !response.cached) {
            accumulateRetryTokenUsage(incurred, usage ? { tokenUsage: usage } : response);
          }
        }
      }
      if (trackIncurred) {
        tokenUsage.incurredTokenUsage = incurred;
      }
      const { cost: _cost, incurredCost: _incurredCost, ...completion } = result;
      return preserveResponseHeadersObserverErrorResponse(result, {
        ...completion,
        ...(result.cached && attempts.length > 1 && { cached: false }),
        tokenUsage,
        ...(Number.isFinite(cost) && { cost }),
        ...(Number.isFinite(incurredCost) && { incurredCost }),
      });
    },
  };
}

/**
 * Wrap a provider with rate limiting.
 *
 * The wrapped provider will use the registry for all callApi calls,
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

  const originalCallApi = provider.callApi.bind(provider);

  const wrappedProvider: ApiProvider = {
    ...provider,
    // Explicitly delegate id() since prototype methods aren't copied by spread
    id: () => provider.id(),
    callApi: async (
      prompt: string,
      context?: CallApiContextParams,
      options?: CallApiOptionsParams,
    ): Promise<ProviderResponse> => {
      return registry.execute(
        provider,
        (onResponseHeaders) =>
          originalCallApi(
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
        createProviderRateLimitOptions(options?.abortSignal),
      );
    },
  };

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

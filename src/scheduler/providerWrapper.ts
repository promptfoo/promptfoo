/**
 * Provider wrapper that adds rate limiting to any ApiProvider.
 *
 * Use this to wrap providers before passing them to redteam/assertion
 * code paths that bypass the main evaluator.
 */

import {
  composeResponseHeadersObservers,
  preserveResponseHeaderState,
} from '../util/fetch/responseHeadersObserver';
import { isSafeTokenCount } from '../util/numeric';
import { ProviderCosts } from '../util/providerCosts';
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

// Resolve omitted totals per attempt, before adding any other attempt's explicit total.
function retryTokenTotal({ tokenUsage: usage, cached }: ProviderResponse): number | undefined {
  if (!cached && isSafeTokenCount(usage?.total)) {
    return usage.total;
  }
  const count = (value?: number) => (isSafeTokenCount(value) ? value : 0);
  const total =
    count(usage?.total) ||
    count(usage?.prompt) + count(usage?.completion) ||
    (cached ? count(usage?.cached) : 0);
  return total && isSafeTokenCount(total) ? total : undefined;
}

function accumulateRetryTokenUsage(target: Partial<TokenUsage>, response: ProviderResponse): void {
  const reported = retryTokenTotal(response);
  const usage = reported
    ? { ...response.tokenUsage, total: reported, ...(response.cached && { cached: reported }) }
    : response.tokenUsage;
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

  // Aggregates with separate incurred usage already report logical requests.
  const requests =
    response.cached && !usage?.incurredTokenUsage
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
      const costs = new ProviderCosts();
      const attempts = [...retryResults, result];
      if (
        attempts.some(
          (attempt) =>
            attempt.tokenUsage?.incurredTokenUsage || (attempt.cached && retryTokenTotal(attempt)),
        )
      ) {
        tokenUsage.incurredTokenUsage = {};
      }
      for (const response of attempts) {
        accumulateRetryTokenUsage(tokenUsage, response);
        if (tokenUsage.incurredTokenUsage && !response.cached) {
          accumulateRetryTokenUsage(tokenUsage.incurredTokenUsage, {
            tokenUsage: response.tokenUsage?.incurredTokenUsage ?? response.tokenUsage,
          });
        }
        costs.add(response);
      }
      const combined = costs.apply({ ...result, tokenUsage });
      // A cached final attempt does not turn earlier live requests into replays.
      if (combined.cached && retryResults.some((attempt) => !attempt.cached)) {
        combined.cached = false;
      }
      // Ordinary uncached providers omit the redundant incurred-cost field.
      if (!combined.cached && combined.incurredCost === combined.cost) {
        delete combined.incurredCost;
      }
      return preserveResponseHeaderState(result, combined);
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

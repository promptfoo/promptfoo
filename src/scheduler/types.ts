import { isResponseHeadersObserverErrorResponse } from '../util/fetch/responseHeadersObserver';
/**
 * Shared types for the scheduler module.
 */

import {
  hasHttp429Status,
  isHttpRateLimitError,
  isPaymentRequiredErrorMessage,
} from '../util/fetch/errors';

import type { ProviderResponse } from '../types/providers';

/**
 * Options for rate-limited execution.
 * Used by RateLimitRegistry.execute() and provider wrappers.
 */
export interface RateLimitExecuteOptions<T> {
  /** Cancel queue and retry waits for this caller. */
  abortSignal?: AbortSignal;
  /** Extract rate limit headers from the result */
  getHeaders?: (result: T) => Record<string, string> | undefined;
  /** Detect if the result indicates a rate limit */
  isRateLimited?: (result: T | undefined, error?: Error) => boolean;
  /** Extract retry-after delay from result or error */
  getRetryAfter?: (result: T | undefined, error?: Error) => number | undefined;
  /** Detect retryable result-level transient failures that are not rate limits. */
  isRetryableResult?: (result: T) => boolean;
  /** Merge bounded prior retry results into the terminal result. */
  finalizeResult?: (result: T, retryResults: readonly T[]) => T;
  /** Preserve a structured failure result when retries are exhausted. Defaults to throwing. */
  onRateLimitExhausted?: (result: T, error: Error) => T;
  /** Returning false vetoes another attempt, e.g. a nested call that already retried. */
  canRetry?: () => boolean;
}

function hasHttp402ErrorStatus(error: Error | undefined): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  return (
    ('status' in error && error.status === 402) ||
    ('statusCode' in error && error.statusCode === 402)
  );
}

function isRateLimitMessage(message = ''): boolean {
  const lower = message.toLowerCase();
  return (
    hasHttp429Status(lower) || lower.includes('rate limit') || lower.includes('too many requests')
  );
}

export function isRateLimitError(error: Error | undefined): boolean {
  return (
    !hasHttp402ErrorStatus(error) &&
    !isPaymentRequiredErrorMessage(error?.message) &&
    isRateLimitMessage(error?.message)
  );
}

/**
 * Default rate limit detection for ProviderResponse.
 *
 * Returns true when a result/error indicates a *retryable* rate limit. Hard
 * quota failures (billing exhaustion, daily limits) match the same `429` /
 * `too many requests` substrings but must NOT be classified as retryable —
 * doing so amplifies load against an exhausted account, which is the exact
 * regression PR 8896 closes at the transport layer. The result-path check
 * here mirrors that fail-fast contract for providers that fold the
 * structured error into `ProviderResponse.error`.
 */
export function isProviderResponseRateLimited(
  result: ProviderResponse | undefined,
  error: Error | undefined,
): boolean {
  if (isResponseHeadersObserverErrorResponse(result)) {
    return false;
  }
  // Tool diagnostics may mention their own quota without describing the model request.
  const responseError = result?.metadata?.errorOrigin === 'tool' ? undefined : result?.error;
  // Structured signal — never retry a hard quota or HTTP 402 billing failure.
  if (
    result?.metadata?.rateLimitRetryable === false ||
    result?.metadata?.rateLimitKind === 'quota' ||
    result?.metadata?.http?.status === 402 ||
    hasHttp402ErrorStatus(error)
  ) {
    return false;
  }
  if (result?.metadata?.rateLimitKind === 'rate_limit') {
    return true;
  }
  if (isHttpRateLimitError(error) && error.kind === 'quota') {
    return false;
  }
  // String fallback for providers that fold the structured error into
  // `error: formatRateLimitErrorMessage(...)`. The "Quota exceeded:"
  // substring is part of that formatter's contract; some providers also
  // wrap it in a prefix (e.g. `"API call error: HttpRateLimitError: Quota
  // exceeded: ..."`), so this is a substring match rather than a
  // startsWith. The substring is specific enough that false positives are
  // implausible in normal API error envelopes. Also fail fast on HTTP 402
  // billing errors whose upgrade copy may mention "higher rate limits".
  if (responseError?.includes('Quota exceeded:') || isPaymentRequiredErrorMessage(responseError)) {
    return false;
  }
  if (
    error?.message?.includes('Quota exceeded:') ||
    isPaymentRequiredErrorMessage(error?.message)
  ) {
    return false;
  }

  return Boolean(
    // Check HTTP status code (most reliable)
    result?.metadata?.http?.status === 429 ||
      // Check error field in response
      hasHttp429Status(responseError) ||
      responseError?.toLowerCase?.().includes?.('rate limit') ||
      // Check thrown error message
      isRateLimitMessage(error?.message),
  );
}

export { isTransientConnectionError } from '../util/fetch/errors';

/**
 * Extract rate limit headers from ProviderResponse.
 * Headers can be at metadata.http.headers or metadata.headers.
 */
export function getProviderResponseHeaders(
  result: ProviderResponse | undefined,
): Record<string, string> | undefined {
  return (result?.metadata?.http?.headers || result?.metadata?.headers) as
    | Record<string, string>
    | undefined;
}

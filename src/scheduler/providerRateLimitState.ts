import { EventEmitter } from 'events';

import {
  createResponseHeadersObserver,
  headerReceiptTimes,
  isResponseHeadersObserverError,
  isResponseHeadersObserverErrorResponse,
  type ResponseHeadersObserver,
} from '../util/fetch/responseHeadersObserver';
import {
  AdaptiveConcurrency,
  type ConcurrencyChangeResult,
  WARNING_THRESHOLD,
} from './adaptiveConcurrency';
import { sleepWithAbort, throwIfAborted } from './cancellation';
import {
  getQuotaResetAt,
  type ParsedRateLimitHeaders,
  parseRateLimitHeaders,
} from './headerParser';
import { DEFAULT_RETRY_POLICY, getRetryDelay, type RetryPolicy, shouldRetry } from './retryPolicy';
import { SlotQueue } from './slotQueue';
import { isRateLimitError, type RateLimitExecuteOptions } from './types';

interface ObservedHeaders {
  headers: Record<string, string>;
  receivedAt: number;
}

// An explicit zero extra wait prevents a fallback after a quota has already
// expired or recovered. Only a standalone clock is a response-wide hold.
function getResponseBackoff(parsed: ParsedRateLimitHeaders, now: number): number | undefined {
  if (parsed.resetAtRequests !== undefined || parsed.resetAtTokens !== undefined) {
    return getQuotaResetAt(parsed) === undefined ? undefined : now;
  }
  if (
    parsed.resetAt !== undefined &&
    (parsed.remainingRequests === 0 || parsed.remainingTokens === 0)
  ) {
    return now;
  }
  return parsed.resetAt;
}

export class RateLimitExhaustedError extends Error {
  constructor(
    message: string,
    readonly result: unknown,
  ) {
    super(message);
    this.name = 'RateLimitExhaustedError';
  }
}

export interface ProviderStateOptions {
  rateLimitKey: string;
  maxConcurrency: number;
  minConcurrency: number;
  queueTimeoutMs?: number;
  retryPolicy?: RetryPolicy;
}

export interface ProviderMetrics {
  rateLimitKey: string;
  activeRequests: number;
  maxConcurrency: number;
  queueDepth: number;
  totalRequests: number;
  completedRequests: number;
  failedRequests: number;
  rateLimitHits: number;
  retriedRequests: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p99LatencyMs: number;
}

type ProviderExecuteOptions<T> = RateLimitExecuteOptions<T> & {
  /**
   * Per-call override for `maxRetries` only. Preserves the state's other
   * policy fields (backoff, jitter) so provider config cannot silently
   * reset them.
   */
  maxRetriesOverride?: number;
};

/**
 * Manages rate limit state and retry logic for a single rate limit key.
 */
export class ProviderRateLimitState extends EventEmitter {
  readonly rateLimitKey: string;
  private slotQueue: SlotQueue;
  private adaptiveConcurrency: AdaptiveConcurrency;
  private retryPolicy: RetryPolicy;

  // Metrics
  private totalRequests = 0;
  private completedRequests = 0;
  private failedRequests = 0;
  private rateLimitHits = 0;
  private retriedRequests = 0;
  /** Keep the latest 100 latency measurements for bounded metric sorting and storage. */
  private latencies: number[] = [];

  // Track if we've emitted ratelimit:learned for this provider
  private hasLearnedLimits = false;

  constructor(options: ProviderStateOptions) {
    super();
    this.rateLimitKey = options.rateLimitKey;
    this.retryPolicy = options.retryPolicy ?? DEFAULT_RETRY_POLICY;

    this.adaptiveConcurrency = new AdaptiveConcurrency(
      options.maxConcurrency,
      options.minConcurrency,
    );

    this.slotQueue = new SlotQueue({
      maxConcurrency: options.maxConcurrency,
      minConcurrency: options.minConcurrency,
      queueTimeoutMs: options.queueTimeoutMs,
      onSlotAcquired: (queueDepth) => {
        this.emit('slot:acquired', { rateLimitKey: this.rateLimitKey, queueDepth });
      },
      onQuotaUpdated: () => this.applyProactiveThrottling(),
      onSlotReleased: (queueDepth) => {
        this.emit('slot:released', { rateLimitKey: this.rateLimitKey, queueDepth });
      },
    });
  }

  /**
   * Execute a call with rate limiting and retry logic.
   */
  async executeWithRetry<T>(
    requestId: string,
    callFn: (onResponseHeaders?: ResponseHeadersObserver) => Promise<T>,
    options: ProviderExecuteOptions<T>,
  ): Promise<T> {
    this.totalRequests++;
    let attempt = 0;
    const retryResults: T[] = [];
    const retryPolicy =
      options.maxRetriesOverride === undefined
        ? this.retryPolicy
        : { ...this.retryPolicy, maxRetries: options.maxRetriesOverride };

    try {
      while (true) {
        try {
          await this.slotQueue.acquire(`${requestId}-${attempt}`, options.abortSignal);
        } catch (acquireError) {
          this.emit(options.abortSignal?.aborted ? 'queue:cancelled' : 'queue:timeout', {
            rateLimitKey: this.rateLimitKey,
            requestId,
            error: String(acquireError),
          });
          throw acquireError;
        }

        // A result can release its slot before retry backoff. Only this owner may
        // release it, including aborts between the grant and callFn invocation.
        let ownsSlot = true;
        let observed: ObservedHeaders | undefined;
        const onResponseHeaders = createResponseHeadersObserver(
          this,
          ([headers, backoff], alreadyObserved) => {
            if (ownsSlot) {
              if (backoff) {
                observed = undefined;
                if (!alreadyObserved) {
                  // The lower target fetch selected this deadline before its wait.
                  // Replaying relative headers when a consumer joins would extend it.
                  this.updateFromHeaders(headers, false, backoff.resetAt);
                  this.handleRateLimit(undefined, backoff.resetAt);
                }
              } else {
                observed = { headers, receivedAt: headerReceiptTimes.get(headers) ?? Date.now() };
                if (!alreadyObserved) {
                  this.updateFromHeaders(headers, false, undefined, observed.receivedAt);
                }
              }
              return true;
            }
            return alreadyObserved;
          },
        );
        const releaseSlot = () => {
          if (ownsSlot) {
            ownsSlot = false;
            this.slotQueue.release();
          }
        };
        const startTime = Date.now();
        let retryError: Error | undefined;
        let retryResult: T | undefined;
        let isRateLimited: boolean;
        let isRetryableResult = false;
        let retryAfterMs: number | undefined;

        try {
          throwIfAborted(options.abortSignal);
          const result = await callFn(onResponseHeaders);
          retryResult = result;
          const hasErrorResponse =
            result !== null &&
            typeof result === 'object' &&
            'error' in result &&
            typeof result.error === 'string' &&
            result.error.length > 0;
          const hasRefusalResponse =
            result !== null &&
            typeof result === 'object' &&
            'isRefusal' in result &&
            result.isRefusal === true;
          const headers = options.getHeaders?.(result);
          const isObserverError = isResponseHeadersObserverErrorResponse(result);
          // Nested work forbids replay and ambiguous parent quota attribution,
          // but a terminal 429 still needs to surface as an error.
          const ownsRetry = options.canRetry?.() !== false;
          isRateLimited = !isObserverError && (options.isRateLimited?.(result, undefined) ?? false);
          isRetryableResult =
            ownsRetry && !isObserverError && (options.isRetryableResult?.(result) ?? false);
          retryAfterMs = options.getRetryAfter?.(result, undefined);
          if (retryAfterMs !== undefined && (!Number.isFinite(retryAfterMs) || retryAfterMs < 0)) {
            retryAfterMs = undefined;
          }

          // Observer diagnostics may carry another service's headers. Keep the
          // actual wire quota already learned by onResponseHeaders instead.
          if (isRateLimited && ownsRetry) {
            this.handleResponseLimit(retryAfterMs, observed, headers);
          } else if (!isObserverError && headers && headers !== observed?.headers) {
            this.updateFromHeaders(headers, false);
          }
          // Completed calls retain their result and quota even if cancellation arrived
          // during completion. Cancellation still prevents another attempt.
          if (this.latencies.push(Date.now() - startTime) > 100) {
            this.latencies.shift();
          }
          releaseSlot();

          // Keep an independent failure's diagnostic and metadata intact, but
          // never retry it once the caller has cancelled.
          if (options.abortSignal?.aborted && hasErrorResponse) {
            this.failedRequests++;
            return result;
          }

          if (
            (!isRateLimited && !isRetryableResult) ||
            (options.abortSignal?.aborted && hasRefusalResponse)
          ) {
            const finalizedResult = options.finalizeResult?.(result, retryResults) ?? result;
            this.applyConcurrencyChange(this.adaptiveConcurrency.recordSuccess());
            this.completedRequests++;
            return finalizedResult;
          }
        } catch (error) {
          // After release the provider is done. Retrying a listener or finalizer
          // failure here would repeat the provider call.
          if (!ownsSlot) {
            throw error;
          }
          if (this.latencies.push(Date.now() - startTime) > 100) {
            this.latencies.shift();
          }
          if (isResponseHeadersObserverError(onResponseHeaders, error)) {
            throw error;
          }

          // Cancellation is final, even for a custom reason or a message that
          // resembles a retryable error. Preserve unrelated provider errors.
          if (
            (options.abortSignal?.aborted &&
              (error === options.abortSignal.reason || !(error instanceof Error))) ||
            (error instanceof Error &&
              (error.name === 'AbortError' || error.name === 'AbortException'))
          ) {
            throw error;
          }

          retryError = error as Error;
          isRateLimited =
            options.canRetry?.() !== false &&
            (options.isRateLimited?.(undefined, retryError) ?? isRateLimitError(retryError));
          retryAfterMs = options.getRetryAfter?.(undefined, retryError);
          if (retryAfterMs !== undefined && (!Number.isFinite(retryAfterMs) || retryAfterMs < 0)) {
            retryAfterMs = undefined;
          }
          if (isRateLimited) {
            this.handleResponseLimit(retryAfterMs, observed);
          }
          if (options.abortSignal?.aborted) {
            throw error;
          }
        } finally {
          releaseSlot();
        }

        if (
          options.canRetry?.() === false ||
          !shouldRetry(attempt, retryError, isRateLimited || isRetryableResult, retryPolicy)
        ) {
          if (retryError) {
            throw retryError;
          }
          if (isRetryableResult) {
            // Transient-availability exhaustion returns the terminal result with
            // bounded retry usage merged, not the rate-limit sentinel.
            const finalizedResult =
              options.finalizeResult?.(retryResult as T, retryResults) ?? (retryResult as T);
            this.failedRequests++;
            return finalizedResult;
          }
          if (!options.onRateLimitExhausted && options.finalizeResult) {
            // A bare finalizeResult keeps the older structured-return behavior;
            // the registry's onRateLimitExhausted contract throws to convert.
            const finalizedResult = options.finalizeResult(retryResult as T, retryResults);
            this.failedRequests++;
            return finalizedResult;
          }
          throw new RateLimitExhaustedError(
            `Rate limit exceeded for ${this.rateLimitKey} after ${attempt + 1} attempts`,
            retryResult,
          );
        }

        // Only transient-availability retries feed the terminal merge; a
        // rate-limited retry must surface the last raw result as-is.
        if (isRetryableResult && retryResult !== undefined) {
          retryResults.push(retryResult);
        }

        attempt++;
        const delay = this.recordRetry(
          attempt,
          retryPolicy,
          retryAfterMs,
          isRateLimited ? 'ratelimit' : 'error',
        );

        // Both result and exception retries wait after their slot is released.
        await sleepWithAbort(delay, options.abortSignal);
      }
    } catch (error) {
      this.failedRequests++;
      throw error;
    }
  }

  private recordRetry(
    attempt: number,
    retryPolicy: RetryPolicy,
    retryAfterMs: number | undefined,
    reason: 'ratelimit' | 'error',
  ): number {
    this.retriedRequests++;
    const delayMs = getRetryDelay(attempt, retryPolicy, retryAfterMs);
    this.emit('request:retrying', {
      rateLimitKey: this.rateLimitKey,
      attempt,
      delayMs,
      reason,
    });
    return delayMs;
  }

  /**
   * Update state from response headers.
   * @param headers - Response headers
   * @param isRateLimited - Whether the response indicates a rate limit (e.g., HTTP 429).
   *   When false, retry-after headers are ignored to prevent incorrectly blocking the
   *   queue on successful responses from providers/proxies that include these headers.
   */
  private updateFromHeaders(
    headers: Record<string, string>,
    isRateLimited: boolean,
    selectedResetAt?: number,
    receivedAt = headerReceiptTimes.get(headers),
  ): number | undefined {
    const parsed = parseRateLimitHeaders(headers, receivedAt);
    const now = Date.now();
    if (!isRateLimited && selectedResetAt === undefined && parsed.resetAt !== undefined) {
      // A slow response can span one budget's reset but not the other's.
      // Do not replace fresher balances with an expired observation.
      if (Math.max(parsed.resetAt, parsed.resetAtRequests ?? 0, parsed.resetAtTokens ?? 0) <= now) {
        return undefined;
      }
      if (parsed.resetAtRequests !== undefined && parsed.resetAtRequests <= now) {
        delete parsed.remainingRequests;
        delete parsed.limitRequests;
        delete parsed.resetAtRequests;
      }
      if (parsed.resetAtTokens !== undefined && parsed.resetAtTokens <= now) {
        delete parsed.remainingTokens;
        delete parsed.limitTokens;
        delete parsed.resetAtTokens;
      }
    }
    // The selected wait applies to the whole response. The queue enforces it
    // separately from each budget's own receipt-anchored clock.
    if (selectedResetAt !== undefined && Number.isFinite(selectedResetAt)) {
      parsed.resetAt = selectedResetAt;
      // Without the original receipt time, a late observer may have reparsed
      // a relative delay. It cannot extend the transport's absolute deadline.
      if (receivedAt === undefined && parsed.resetAtRequests !== undefined) {
        parsed.resetAtRequests = Math.min(parsed.resetAtRequests, selectedResetAt);
      }
      if (receivedAt === undefined && parsed.resetAtTokens !== undefined) {
        parsed.resetAtTokens = Math.min(parsed.resetAtTokens, selectedResetAt);
      }
    }

    // Emit ratelimit:learned only once per provider when we first see limit headers
    if (
      !this.hasLearnedLimits &&
      (parsed.limitRequests !== undefined || parsed.limitTokens !== undefined)
    ) {
      this.hasLearnedLimits = true;
      this.emit('ratelimit:learned', {
        rateLimitKey: this.rateLimitKey,
        requestLimit: parsed.limitRequests,
        tokenLimit: parsed.limitTokens,
      });
    }

    // Update slot queue with new state (remaining counts, limits, reset times)
    this.slotQueue.updateRateLimitState(
      parsed,
      isRateLimited || selectedResetAt !== undefined,
      receivedAt ?? now,
    );

    if (!isRateLimited) {
      return undefined;
    }
    const backoff = getResponseBackoff(parsed, now);
    return parsed.retryAfterMs === undefined
      ? backoff
      : Math.max(backoff ?? 0, now + parsed.retryAfterMs);
  }

  // Some providers report a clock through the observer and then throw or
  // return an error without headers. Reclassify only this attempt's headers,
  // preserving their original receipt time for relative resets.
  private handleResponseLimit(
    retryAfterMs: number | undefined,
    observed: ObservedHeaders | undefined,
    headers = observed?.headers,
  ): void {
    const resetAt =
      headers &&
      this.updateFromHeaders(
        headers,
        true,
        undefined,
        headers === observed?.headers ? observed.receivedAt : undefined,
      );
    this.handleRateLimit(
      retryAfterMs,
      resetAt === undefined ? undefined : Math.max(resetAt, Date.now() + (retryAfterMs ?? 0)),
    );
  }

  private applyProactiveThrottling(): void {
    const ratios = this.slotQueue.getRemainingRatio();
    const minRatio = Math.min(ratios.requests ?? 1, ratios.tokens ?? 1);

    if (minRatio < WARNING_THRESHOLD) {
      this.emit('ratelimit:warning', {
        rateLimitKey: this.rateLimitKey,
        requestRatio: ratios.requests,
        tokenRatio: ratios.tokens,
      });

      // Proactive concurrency reduction
      this.applyConcurrencyChange(this.adaptiveConcurrency.recordApproachingLimit(minRatio));
    }
  }

  /**
   * Handle rate limit hit.
   * Delegates to SlotQueue which preserves existing resetAt from headers.
   */
  private handleRateLimit(retryAfterMs?: number, selectedResetAt?: number): void {
    this.rateLimitHits++;

    // Proactive queue processing may already have cleared an elapsed deadline.
    // Keep the selected timestamp explicit so it cannot become unknown quota.
    this.slotQueue.markRateLimited(retryAfterMs, selectedResetAt);

    const change = this.adaptiveConcurrency.recordRateLimit();
    this.applyConcurrencyChange(change);

    this.emit('ratelimit:hit', {
      rateLimitKey: this.rateLimitKey,
      retryAfterMs,
      resetAt: this.slotQueue.getResetAt(),
      concurrencyChange: change,
    });
  }

  /**
   * Apply concurrency change and emit appropriate event.
   */
  private applyConcurrencyChange(change: ConcurrencyChangeResult): void {
    if (change.changed) {
      this.slotQueue.setMaxConcurrency(change.current);
      this.emit(change.reason === 'recovery' ? 'concurrency:increased' : 'concurrency:decreased', {
        rateLimitKey: this.rateLimitKey,
        ...change,
      });
    }
  }

  /**
   * Get current queue depth without sorting latencies.
   * Use this for frequent checks instead of getMetrics().
   */
  getQueueDepth(): number {
    return this.slotQueue.getQueueDepth();
  }

  getMetrics(): ProviderMetrics {
    const sorted = [...this.latencies].sort((a, b) => a - b);

    return {
      rateLimitKey: this.rateLimitKey,
      activeRequests: this.slotQueue.getActiveCount(),
      maxConcurrency: this.slotQueue.getMaxConcurrency(),
      queueDepth: this.slotQueue.getQueueDepth(),
      totalRequests: this.totalRequests,
      completedRequests: this.completedRequests,
      failedRequests: this.failedRequests,
      rateLimitHits: this.rateLimitHits,
      retriedRequests: this.retriedRequests,
      avgLatencyMs: sorted.length > 0 ? sorted.reduce((a, b) => a + b, 0) / sorted.length : 0,
      // Percentiles: for n elements, pX is at index floor((n-1) * X/100)
      p50LatencyMs: sorted[Math.floor((sorted.length - 1) * 0.5)] ?? 0,
      p99LatencyMs: sorted[Math.floor((sorted.length - 1) * 0.99)] ?? 0,
    };
  }

  dispose(): void {
    this.slotQueue.dispose();
    this.removeAllListeners();
  }
}

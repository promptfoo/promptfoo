import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'events';

import { getEnvBool, getEnvInt } from '../envars';
import logger from '../logger';
import { withFetchRetryContext } from '../util/fetch/retryContext';
import { sanitizeProviderIdForLog } from '../util/provider';
import {
  getProviderCallExecutionContext,
  runProviderCallWithAbort,
  withProviderCallExecutionContext,
} from './providerCallExecutionContext';
import {
  type ProviderMetrics,
  ProviderRateLimitState,
  RateLimitExhaustedError,
} from './providerRateLimitState';
import { getRateLimitKey } from './rateLimitKey';

import type { ApiProvider, CallApiOptionsParams } from '../types/providers';
import type { RateLimitExecuteOptions } from './types';

// A custom provider can call evaluate() through a separate CLI or library
// bundle. Share the retry notification across bundles and evaluator scopes.
type NestedCallHandler = (registry: RateLimitRegistry, rateLimitKey: string) => void;
const RETRY_OWNERSHIP_CONTEXT = Symbol.for('promptfoo.scheduler.retryOwnershipContext.v1');
const schedulerGlobal = globalThis as typeof globalThis & {
  [RETRY_OWNERSHIP_CONTEXT]?: AsyncLocalStorage<NestedCallHandler>;
};
const retryOwnershipContext = (schedulerGlobal[RETRY_OWNERSHIP_CONTEXT] ??=
  new AsyncLocalStorage<NestedCallHandler>());

export interface RateLimitRegistryOptions {
  maxConcurrency: number;
  minConcurrency?: number;
  queueTimeoutMs?: number; // Timeout for queued requests (default: 5 minutes)
}

/**
 * Per-eval registry that manages rate limit state for all providers.
 * NOT a singleton - create one per evaluation context.
 */
export class RateLimitRegistry extends EventEmitter {
  private states: Map<string, ProviderRateLimitState> = new Map();
  private maxConcurrency: number;
  private minConcurrency: number;
  private queueTimeoutMs: number;
  private enabled: boolean;

  constructor(options: RateLimitRegistryOptions) {
    super();
    this.maxConcurrency = options.maxConcurrency;
    this.minConcurrency = options.minConcurrency ?? getEnvInt('PROMPTFOO_MIN_CONCURRENCY', 1);
    // Queue timeout: 0 means disabled, default is 5 minutes
    this.queueTimeoutMs =
      options.queueTimeoutMs ?? getEnvInt('PROMPTFOO_SCHEDULER_QUEUE_TIMEOUT_MS', 5 * 60 * 1000);
    this.enabled = !getEnvBool('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', false);
  }

  /**
   * Execute a provider call with rate limiting and retries.
   *
   * Note: No idempotency tracking. Each call is independent.
   * The single integration point (evaluator) ensures no double-wrapping.
   */
  async execute<T>(
    provider: ApiProvider,
    callFn: (onResponseHeaders?: CallApiOptionsParams['onResponseHeaders']) => Promise<T>,
    options?: RateLimitExecuteOptions<T>,
  ): Promise<T> {
    const providerMaxRetries = getProviderMaxRetries(provider);

    // Even when the scheduler is disabled, propagate the retry context so
    // `fetchWithRetries` picks up the provider's `maxRetries` as its default
    // and `fetchWithProxy` disables transient retries when `maxRetries: 0`.
    if (!this.enabled || options?.skipRateLimit) {
      return withFetchRetryContext(providerMaxRetries, () =>
        runProviderCallWithAbort(callFn, options?.abortSignal),
      );
    }

    const rateLimitKey = getRateLimitKey(provider);
    const executionContext = getProviderCallExecutionContext();
    retryOwnershipContext.getStore()?.(this, rateLimitKey);
    let nestedCallStarted = false;
    const recordNestedCall: NestedCallHandler = (registry, key) => {
      if (registry !== this || key !== rateLimitKey) {
        nestedCallStarted = true;
      }
    };
    if (!this.states.has(rateLimitKey)) {
      const state = new ProviderRateLimitState({
        rateLimitKey,
        maxConcurrency: this.maxConcurrency,
        minConcurrency: this.minConcurrency,
        queueTimeoutMs: this.queueTimeoutMs,
      });

      // Forward events
      state.on('ratelimit:hit', (data) => this.emit('ratelimit:hit', data));
      state.on('ratelimit:warning', (data) => this.emit('ratelimit:warning', data));
      state.on('ratelimit:learned', (data) => this.emit('ratelimit:learned', data));
      state.on('concurrency:increased', (data) => this.emit('concurrency:increased', data));
      state.on('concurrency:decreased', (data) => this.emit('concurrency:decreased', data));
      state.on('request:retrying', (data) => this.emit('request:retrying', data));

      this.states.set(rateLimitKey, state);
    }

    const state = this.states.get(rateLimitKey)!;

    // Generate unique request ID for metrics/logging
    const requestId = `${rateLimitKey}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    this.emit('request:started', {
      rateLimitKey,
      requestId,
      queueDepth: state.getQueueDepth(),
    });

    const run = () =>
      state.executeWithRetry(
        requestId,
        (onResponseHeaders) =>
          // Update an existing evaluator scope only while this acquired call owns
          // its slot. Direct registry users do not acquire evaluator orchestration.
          executionContext
            ? retryOwnershipContext.run(recordNestedCall, () =>
                withProviderCallExecutionContext(
                  { ...executionContext, rateLimitRegistry: this, rateLimitProvider: provider },
                  () => callFn(onResponseHeaders),
                ),
              )
            : callFn(onResponseHeaders),
        {
          abortSignal: options?.abortSignal,
          // A nested provider already learned its quota and exhausted its own
          // retry budget. Replaying the parent repeats all earlier child work.
          getHeaders: (result) => (nestedCallStarted ? undefined : options?.getHeaders?.(result)),
          isRateLimited: options?.isRateLimited,
          isRetryableResult: options?.isRetryableResult,
          finalizeResult: options?.finalizeResult,
          onRateLimitExhausted: options?.onRateLimitExhausted,
          canRetry: () => !nestedCallStarted,
          getRetryAfter: options?.getRetryAfter,
          shouldRecoverConcurrency: options?.shouldRecoverConcurrency,
          maxRetriesOverride: provider.handlesOwnRetries ? 0 : providerMaxRetries,
        },
      );

    try {
      const result = await withFetchRetryContext(providerMaxRetries, () =>
        runProviderCallWithAbort(run, options?.abortSignal),
      );

      this.emit('request:completed', {
        rateLimitKey,
        requestId,
      });

      return result;
    } catch (error) {
      this.emit('request:failed', {
        rateLimitKey,
        requestId,
        error: String(error),
      });
      if (error instanceof RateLimitExhaustedError && options?.onRateLimitExhausted) {
        return options.onRateLimitExhausted(error.result as T, error);
      }
      throw error;
    }
  }

  /**
   * Get metrics for all tracked providers.
   */
  getMetrics(): Record<string, ProviderMetrics> {
    const metrics: Record<string, ProviderMetrics> = {};
    for (const [key, state] of this.states) {
      metrics[key] = state.getMetrics();
    }
    return metrics;
  }

  /**
   * Cleanup all resources.
   */
  dispose(): void {
    for (const state of this.states.values()) {
      state.dispose();
    }
    this.states.clear();
    this.removeAllListeners();
  }
}

/**
 * Read the provider's configured maxRetries value, tolerating numeric strings
 * (e.g. from environment overrides) and rejecting invalid values.
 *
 * Returning `undefined` means "fall back to defaults" — distinct from `0`, which
 * means "disable retries". Invalid user-supplied values (negatives, floats,
 * non-numeric strings) are logged so config typos aren't silently ignored.
 */
function getProviderMaxRetries(provider: ApiProvider): number | undefined {
  const raw: unknown =
    provider.config && typeof provider.config === 'object'
      ? (provider.config as { maxRetries?: unknown }).maxRetries
      : undefined;

  if (raw === undefined) {
    return undefined;
  }

  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      // Reject digit strings that overflow to Infinity or lose precision past
      // Number.MAX_SAFE_INTEGER — otherwise the retry loops would never
      // terminate (attempt < Infinity is always true).
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed)) {
        return parsed;
      }
    }
  }

  logger.warn(
    '[RateLimit] Ignoring invalid provider.config.maxRetries; expected a non-negative integer.',
    {
      maxRetries: raw,
      providerId: sanitizeProviderIdForLog(provider.id()),
    },
  );
  return undefined;
}

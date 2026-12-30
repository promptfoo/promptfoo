import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderRateLimitState } from '../../src/scheduler/providerRateLimitState';
import { HttpRateLimitError } from '../../src/util/fetch/errors';
import { recordHeaderReceipt } from '../../src/util/fetch/responseHeadersObserver';
import { createDeferred } from '../util/utils';

describe('ProviderRateLimitState', () => {
  let state: ProviderRateLimitState;
  beforeEach(() => {
    vi.useFakeTimers({ now: 10000 });
    state = new ProviderRateLimitState({
      rateLimitKey: 'pool',
      maxConcurrency: 5,
      minConcurrency: 1,
      retryPolicy: { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 100, jitterFactor: 0 },
    });
  });
  afterEach(() => {
    state.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function listen(event: string) {
    const listener = vi.fn();
    state.on(event, listener);
    return listener;
  }

  it.each([
    { elapsed: 200, expected: 1 },
    { elapsed: 2000, expected: 2 },
  ])(
    'only throttles for a still-active request window at $elapsed ms',
    async ({ elapsed, expected }) => {
      const pool = new ProviderRateLimitState({
        rateLimitKey: 'overlapping',
        maxConcurrency: 10,
        minConcurrency: 1,
      });
      const companion = createDeferred<void>();
      try {
        const inFlight = pool.executeWithRetry('tokens', () => companion.promise, {
          getHeaders: () => ({
            'x-ratelimit-remaining-tokens': '900',
            'x-ratelimit-limit-tokens': '1000',
            'x-ratelimit-reset-tokens': '5s',
          }),
        });
        await pool.executeWithRetry('requests', async () => 'ok', {
          getHeaders: () => ({
            'x-ratelimit-remaining-requests': '0',
            'x-ratelimit-limit-requests': '10',
            'x-ratelimit-reset-requests': '1s',
          }),
        });
        expect(pool.getMetrics()).toMatchObject({ maxConcurrency: 2, queueDepth: 0 });
        // No queue timer runs while only the second request is in flight.
        await vi.advanceTimersByTimeAsync(elapsed);
        companion.resolve();
        await inFlight;
        expect(pool.getMetrics().maxConcurrency).toBe(expected);
      } finally {
        pool.dispose();
      }
    },
  );

  it('reports queue depth and drains waiting requests even when a release listener throws', async () => {
    const pool = new ProviderRateLimitState({
      rateLimitKey: 'serial',
      maxConcurrency: 1,
      minConcurrency: 1,
    });
    const events: [string, string, number][] = [];
    for (const event of ['slot:acquired', 'slot:released']) {
      pool.on(event, ({ rateLimitKey, queueDepth }) =>
        events.push([event, rateLimitKey, queueDepth]),
      );
    }
    const failure = new Error('release failed');
    pool.once('slot:released', () => {
      throw failure;
    });
    const waiter = vi.fn(async () => 'second');
    const held = createDeferred<string>();
    const first = pool.executeWithRetry('first', () => held.promise, {});
    const second = pool.executeWithRetry('second', waiter, {});
    const third = pool.executeWithRetry('third', async () => 'third', {});
    try {
      held.resolve('first');
      await Promise.all([
        expect(first).rejects.toBe(failure),
        expect(second).resolves.toBe('second'),
        expect(third).resolves.toBe('third'),
        vi.runAllTimersAsync(),
      ]);
      expect(waiter).toHaveBeenCalledOnce();
      expect(events).toEqual([
        ['slot:acquired', 'serial', 0],
        ['slot:released', 'serial', 2],
        ['slot:acquired', 'serial', 1],
        ['slot:released', 'serial', 1],
        ['slot:acquired', 'serial', 0],
        ['slot:released', 'serial', 0],
      ]);
    } finally {
      pool.dispose();
    }
  });

  it.each(['finalizer', 'slot:released'])(
    'propagates a %s failure without replaying paid work or releasing a sibling slot',
    async (source) => {
      const sibling = createDeferred<string>();
      const other = state.executeWithRetry('other', () => sibling.promise, {});
      const call = vi.fn(async () => 'paid');
      const failure = new Error(`HTTP 503 in ${source}`);
      const fail = () => {
        throw failure;
      };
      if (source === 'slot:released') {
        state.once(source, fail);
      }
      const pending = state.executeWithRetry('paid', call, {
        finalizeResult: source === 'finalizer' ? fail : undefined,
      });
      const rejected = expect(pending).rejects.toBe(failure);
      await vi.runAllTimersAsync();
      await rejected;
      expect(call).toHaveBeenCalledOnce();
      expect(state.getMetrics()).toMatchObject({
        activeRequests: 1,
        failedRequests: 1,
        retriedRequests: 0,
      });
      sibling.resolve('sibling');
      await other;
      expect(state.getMetrics()).toMatchObject({
        activeRequests: 0,
        completedRequests: 1,
        totalRequests: 2,
      });
    },
  );

  it('finalizes the last throttled result without merging prior throttles', async () => {
    const call = vi.fn().mockResolvedValueOnce('first').mockResolvedValue('last');
    const finalize = vi.fn((result: string) => 'throttled: ' + result);
    const pending = state.executeWithRetry('limited', call, {
      isRateLimited: () => true,
      getRetryAfter: () => 0,
      finalizeResult: finalize,
    });
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBe('throttled: last');
    expect(call).toHaveBeenCalledTimes(3);
    expect(finalize).toHaveBeenCalledExactlyOnceWith('last', []);
    expect(state.getMetrics()).toMatchObject({
      rateLimitHits: 3,
      failedRequests: 1,
      retriedRequests: 2,
    });
  });

  it.each([
    new Error('Rate limit exceeded'),
    new Error('Too many requests'),
    new Error('HTTP 429'),
    new HttpRateLimitError({ status: 429, code: 'rate_limit_exceeded' }),
  ])('recovers from a thrown %s using the supplied retry delay', async (cause) => {
    const call = vi.fn().mockRejectedValueOnce(cause).mockResolvedValue('ok');
    const retry = listen('request:retrying');
    const pending = state.executeWithRetry('call', call, { getRetryAfter: () => 30 });
    await vi.advanceTimersByTimeAsync(29);
    expect(retry).toHaveBeenCalledExactlyOnceWith({
      rateLimitKey: 'pool',
      attempt: 1,
      delayMs: 30,
      reason: 'ratelimit',
    });
    expect(call).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe('ok');
    expect(state.getMetrics()).toMatchObject({
      totalRequests: 1,
      completedRequests: 1,
      rateLimitHits: 1,
      retriedRequests: 1,
    });
  });

  it.each([
    ...[
      'HTTP 502',
      'HTTP 503',
      'HTTP 504',
      'Request timeout',
      'ECONNREFUSED',
      'network unavailable',
      'WebSocket request timed out after 30000ms',
      'EConnReset',
      'Socket Hang Up',
      'Bad Record MAC',
      'write EPROTO 00000000:error:0A000126',
    ].map((message) => new Error(message)),
    ...['ECONNRESET', 'EPIPE'].map((code) =>
      Object.assign(new Error(code === 'EPIPE' ? 'write failed' : 'read failed'), { code }),
    ),
    Object.assign(new Error('HTTP 502 from proxy'), { name: 'HttpRateLimitError', kind: 'quota' }),
  ])('recovers from a transient %s', async (failure) => {
    const call = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce('received');
    const recovered = expect(state.executeWithRetry('call', call, {})).resolves.toBe('received');
    await vi.runAllTimersAsync();
    await recovered;
  });

  it.each([
    new Error('HTTP 400: prompt is too long: 429 tokens'),
    new Error('codex app-server turn timed out after 30000ms'),
    ...[
      'self signed',
      'unable to verify',
      'tlsv1 alert unknown ca',
      'certificate verify failed',
      'wrong version number',
    ].map((cause) => new Error('write EPROTO ' + cause)),
  ])('returns the terminal %s after the first attempt', async (failure) => {
    const call = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce('unexpected retry');
    const stopped = expect(state.executeWithRetry('call', call, {})).rejects.toBe(failure);
    await vi.runAllTimersAsync();
    expect(state.getMetrics().rateLimitHits).toBe(0);
    await stopped;
    expect(call).toHaveBeenCalledOnce();
  });

  it.each([
    { source: 'exponential', hints: [], expected: [0, 110, 330, 750] },
    { source: 'server', hints: [0, 300, 400], expected: [0, 0, 330, 750] },
  ])(
    'sends at the jittered, capped $source deadlines and exhausts the budget',
    async ({ hints, expected }) => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const pool = new ProviderRateLimitState({
        rateLimitKey: 'jitter',
        maxConcurrency: 1,
        minConcurrency: 1,
        retryPolicy: { maxRetries: 3, baseDelayMs: 50, maxDelayMs: 420, jitterFactor: 0.2 },
      });
      const start = Date.now();
      const sends: number[] = [];
      const call = async () => {
        sends.push(Date.now() - start);
        throw new Error('socket hang up');
      };
      const failed = expect(
        pool.executeWithRetry('call', call, { getRetryAfter: () => hints[sends.length - 1] }),
      ).rejects.toThrow('socket hang up');
      await vi.runAllTimersAsync();
      await failed;
      expect(sends).toEqual(expected);
      pool.dispose();
    },
  );

  it('counts a thrown hard quota as a hit and propagates it immediately', async () => {
    const cause = new HttpRateLimitError({ status: 429, code: 'insufficient_quota' });
    const call = vi.fn().mockRejectedValue(cause);
    await expect(state.executeWithRetry('quota', call, {})).rejects.toBe(cause);
    expect(call).toHaveBeenCalledOnce();
    expect(state.getMetrics()).toMatchObject({
      failedRequests: 1,
      rateLimitHits: 1,
      retriedRequests: 0,
    });
  });

  it('propagates exceptions lacking a message', async () => {
    const cause = Object.assign(new Error('missing diagnostic'), { message: undefined });
    await expect(state.executeWithRetry('failure', () => Promise.reject(cause), {})).rejects.toBe(
      cause,
    );
    expect(state.getMetrics()).toMatchObject({ failedRequests: 1, rateLimitHits: 0 });
  });

  it('attributes queue cancellation and timeout to their respective waiters', async () => {
    const cancelled = listen('queue:cancelled');
    const expired = listen('queue:timeout');
    const held = createDeferred<void>();
    const active = Array.from({ length: state.getMetrics().maxConcurrency }, (_, i) =>
      state.executeWithRetry(String(i), () => held.promise, {}),
    );
    const send = vi.fn();
    const controller = new AbortController();
    const reason = new Error('caller stopped');
    const aborted = state.executeWithRetry('short', send, { abortSignal: controller.signal });
    const waiting = state.executeWithRetry('long', send, {});
    controller.abort(reason);
    await expect(aborted).rejects.toBe(reason);
    expect(expired).not.toHaveBeenCalled();
    const timeout = expect(waiting).rejects.toThrow('timed out');
    await vi.runAllTimersAsync();
    await timeout;
    expect(cancelled).toHaveBeenCalledExactlyOnceWith({
      rateLimitKey: 'pool',
      requestId: 'short',
      error: String(reason),
    });
    expect(expired).toHaveBeenCalledExactlyOnceWith({
      rateLimitKey: 'pool',
      requestId: 'long',
      error: expect.stringContaining('timed out'),
    });
    expect(send).not.toHaveBeenCalled();
    held.resolve();
    await Promise.all(active);
  });

  it('honors a throttled header delay for other callers after exhausting the first request', async () => {
    const hit = listen('ratelimit:hit');
    await expect(
      state.executeWithRetry('limited', async () => 'busy', {
        isRateLimited: () => true,
        getHeaders: () => ({ 'retry-after-ms': '5000' }),
        maxRetriesOverride: 0,
      }),
    ).rejects.toMatchObject({ name: 'RateLimitExhaustedError', result: 'busy' });
    expect(hit).toHaveBeenCalledWith(
      expect.objectContaining({ rateLimitKey: 'pool', resetAt: 15000 }),
    );
    const call = vi.fn(async () => 'next');
    const next = state.executeWithRetry('next', call, {});
    await vi.advanceTimersByTimeAsync(4999);
    expect(state.getQueueDepth()).toBe(1);
    expect(call).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toBe('next');
  });

  it.each(['success', 'failure'])(
    'reports latency quantiles for the most recent 100 calls on %s',
    async (outcome) => {
      const error = new Error('provider failure');
      for (let duration = 101; duration >= 1; duration--) {
        const pending = state.executeWithRetry(
          String(duration),
          async () => {
            vi.advanceTimersByTime(duration);
            if (outcome === 'failure') {
              throw error;
            }
          },
          {},
        );
        if (outcome === 'failure') {
          await expect(pending).rejects.toBe(error);
        } else {
          await pending;
        }
      }
      expect(state.getMetrics()).toMatchObject({
        activeRequests: 0,
        totalRequests: 101,
        failedRequests: outcome === 'failure' ? 101 : 0,
        completedRequests: outcome === 'success' ? 101 : 0,
        avgLatencyMs: 50.5,
        p50LatencyMs: 50,
        p99LatencyMs: 99,
      });
    },
  );

  it.each(['requests', 'tokens', 'generic'] as const)(
    'honors freshly received elapsed %s reset headers without adding a minute',
    async (dimension) => {
      vi.setSystemTime(new Date('2026-10-09T00:00:00Z'));
      const headers =
        dimension === 'generic'
          ? { 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) - 1) }
          : {
              [`x-ratelimit-reset-${dimension}`]: '0s',
              [`x-ratelimit-remaining-${dimension}`]: '0',
            };
      const limited = state
        .executeWithRetry('elapsed', async () => ({ error: 'HTTP 429' }), {
          getHeaders: () => headers,
          isRateLimited: () => true,
          maxRetriesOverride: 0,
        })
        .catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      await limited;
      const call = vi.fn(async () => 'ready');
      const next = state.executeWithRetry('next', call, {}).catch((error) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(call).toHaveBeenCalledOnce();
      await expect(next).resolves.toBe('ready');
    },
  );

  it.each([NaN, Infinity, -Infinity, -1])(
    'ignores invalid custom retry delay %s while preserving the response reset',
    async (retryAfterMs) => {
      await state
        .executeWithRetry('invalid-delay', async () => ({ error: 'HTTP 429' }), {
          getHeaders: () => ({
            'x-ratelimit-remaining-requests': '0',
            'x-ratelimit-reset-requests': '5s',
          }),
          getRetryAfter: () => retryAfterMs,
          isRateLimited: () => true,
          maxRetriesOverride: 0,
        })
        .catch(() => undefined);
      const call = vi.fn(async () => 'recovered');
      const next = state.executeWithRetry('next', call, {}).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(4999);
      expect(call).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(call).toHaveBeenCalledOnce();
      await expect(next).resolves.toBe('recovered');
      expect(state.getMetrics()).toMatchObject({ activeRequests: 0, queueDepth: 0 });
    },
  );

  it.each(['requests', 'tokens'] as const)(
    'discards only the expired %s observation from a late response',
    async (expired) => {
      const current = expired === 'requests' ? 'tokens' : 'requests';
      const late = {
        [`x-ratelimit-remaining-${expired}`]: '100',
        [`x-ratelimit-reset-${expired}`]: '1s',
        [`x-ratelimit-remaining-${current}`]: '0',
        [`x-ratelimit-reset-${current}`]: '10s',
      };
      recordHeaderReceipt(late, Date.now());
      await state.executeWithRetry(
        'slow',
        async (observe) => {
          await vi.advanceTimersByTimeAsync(2000);
          await state.executeWithRetry('fresh', async () => 'ok', {
            getHeaders: () => ({
              [`x-ratelimit-remaining-${expired}`]: '0',
              [`x-ratelimit-reset-${expired}`]: '30s',
            }),
          });
          observe?.(late);
        },
        {},
      );
      const call = vi.fn(async () => 'ready');
      const next = state.executeWithRetry('next', call, {});
      await vi.advanceTimersByTimeAsync(29999);
      expect(call).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(next).resolves.toBe('ready');
    },
  );

  it.each(['requests', 'tokens'] as const)(
    'keeps the selected transport clock independent of restored %s',
    async (restored) => {
      const depleted = restored === 'requests' ? 'tokens' : 'requests';
      await state.executeWithRetry(
        'in-flight',
        async (observe) => {
          await state.executeWithRetry('companion', async () => 'ok', {
            getHeaders: () => ({
              'x-ratelimit-remaining-requests': '0',
              'x-ratelimit-remaining-tokens': '0',
              [`x-ratelimit-reset-${depleted}`]: '1s',
              [`x-ratelimit-reset-${restored}`]: '60s',
            }),
          });
          const headers = {
            [`x-ratelimit-remaining-${restored}`]: '10',
            [`x-ratelimit-remaining-${depleted}`]: '0',
            [`x-ratelimit-reset-${depleted}`]: '1s',
          };
          observe?.(headers, { headers, status: 429, resetAt: Date.now() + 1000 });
        },
        {},
      );
      const call = vi.fn(async () => 'ready');
      const next = state.executeWithRetry('next', call, {});
      await vi.advanceTimersByTimeAsync(999);
      expect(call).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(call).toHaveBeenCalledOnce();
      await expect(next).resolves.toBe('ready');
    },
  );

  it('preserves the same exhausted budget through a shorter transport retry', async () => {
    await state.executeWithRetry(
      'in-flight',
      async (observe) => {
        await state.executeWithRetry('companion', async () => 'ok', {
          getHeaders: () => ({ 'ratelimit-remaining': '0', 'ratelimit-reset': '60s' }),
        });
        const headers = {
          'x-ratelimit-remaining-requests': '0',
          'x-ratelimit-reset-requests': '1s',
        };
        observe?.(headers, { headers, status: 429, resetAt: Date.now() + 1000 });
      },
      {},
    );
    const call = vi.fn(async () => 'ready');
    const next = state.executeWithRetry('next', call, {});
    await vi.advanceTimersByTimeAsync(59999);
    expect(call).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toBe('ready');
  });

  it.each<{ selected: number; headers: Record<string, string>; delay: number }>([
    { selected: Infinity, headers: {}, delay: 60000 },
    {
      selected: 1000,
      headers: { 'x-ratelimit-remaining-tokens': '0', 'x-ratelimit-reset-tokens': '30s' },
      delay: 1000,
    },
  ])(
    'keeps an observer without receipt metadata bounded by the selected delay ($selected)',
    async ({ selected, headers, delay }) => {
      await state.executeWithRetry(
        'join',
        async (observe) => {
          observe?.(headers, { headers, status: 429, resetAt: Date.now() + selected });
        },
        {},
      );
      const call = vi.fn(async () => 'ready');
      const next = state.executeWithRetry('next', call, {});
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(call).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(call).toHaveBeenCalledOnce();
      await expect(next).resolves.toBe('ready');
    },
  );

  it.each([
    ['requests', '0'],
    ['tokens', '0'],
    ['requests', '10'],
    ['tokens', '10'],
  ])('ignores an older %s balance of %s received before a 429', async (budget, count) => {
    const late = {
      [`x-ratelimit-remaining-${budget}`]: count,
      [`x-ratelimit-reset-${budget}`]: '10s',
    };
    recordHeaderReceipt(late, Date.now());
    await state.executeWithRetry(
      'slow-body',
      async (observe) => {
        await vi.advanceTimersByTimeAsync(1000);
        await state
          .executeWithRetry('companion', async () => ({ error: 'HTTP 429' }), {
            getHeaders: () => ({
              [`x-ratelimit-remaining-${budget}`]: '0',
              [`x-ratelimit-reset-${budget}`]: '60s',
              'retry-after': '1',
            }),
            isRateLimited: () => true,
            maxRetriesOverride: 0,
          })
          .catch(() => undefined);
        await vi.advanceTimersByTimeAsync(1000);
        observe?.(late);
      },
      {},
    );
    const call = vi.fn(async () => 'ready');
    const next = state.executeWithRetry('queued', call, {});
    await vi.advanceTimersByTimeAsync(58999);
    expect(call).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toBe('ready');
  });

  it('uses the still-current token balance from a response with older request data', async () => {
    const late = {
      'x-ratelimit-remaining-requests': '0',
      'x-ratelimit-reset-requests': '60s',
      'x-ratelimit-remaining-tokens': '0',
      'x-ratelimit-reset-tokens': '10s',
    };
    recordHeaderReceipt(late, Date.now());
    await state.executeWithRetry(
      'slow-body',
      async (observe) => {
        await vi.advanceTimersByTimeAsync(1000);
        observe?.({ 'x-ratelimit-remaining-requests': '10' });
        await vi.advanceTimersByTimeAsync(1000);
        observe?.(late);
      },
      {},
    );
    const call = vi.fn(async () => 'ready');
    const next = state.executeWithRetry('queued', call, {});
    await vi.advanceTimersByTimeAsync(7999);
    expect(call).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(call).toHaveBeenCalledOnce();
    await expect(next).resolves.toBe('ready');
  });

  it('keeps a fresh generic deadline despite a cached positive quota clock', async () => {
    await state.executeWithRetry('positive', async () => 'ready', {
      getHeaders: () => ({
        'x-ratelimit-remaining-requests': '1',
        'x-ratelimit-reset-requests': '60s',
      }),
    });
    await state
      .executeWithRetry('limited', async () => ({ error: 'HTTP 429' }), {
        getHeaders: () => ({ 'ratelimit-reset': '3m' }),
        isRateLimited: () => true,
        maxRetriesOverride: 0,
      })
      .catch(() => undefined);
    const call = vi.fn(async () => 'ready');
    const next = state.executeWithRetry('next', call, {});
    await vi.advanceTimersByTimeAsync(179999);
    expect(call).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toBe('ready');
  });

  it.each([
    ['requests', '0'],
    ['tokens', '0'],
    ['generic', '0'],
    ['requests', undefined],
    ['tokens', undefined],
  ] as const)(
    'releases the %s quota hold with count %s after recovery and the retry floor',
    async (budget, count) => {
      const started = createDeferred<void>();
      const restore = createDeferred<void>();
      const active = state.executeWithRetry(
        'active',
        async (observe) => {
          started.resolve();
          await restore.promise;
          observe?.(
            budget === 'generic'
              ? { 'ratelimit-remaining': '1' }
              : { [`x-ratelimit-remaining-${budget}`]: '1' },
          );
        },
        {},
      );
      await started.promise;
      await state
        .executeWithRetry('limited', async () => ({ error: 'HTTP 429' }), {
          getHeaders: () => ({
            ...(budget === 'generic'
              ? { 'ratelimit-remaining': '0', 'ratelimit-reset': '10m' }
              : {
                  ...(count ? { [`x-ratelimit-remaining-${budget}`]: count } : {}),
                  [`x-ratelimit-reset-${budget}`]: '10m',
                }),
            'retry-after-ms': '1000',
          }),
          isRateLimited: () => true,
          maxRetriesOverride: 0,
        })
        .catch(() => undefined);
      const call = vi.fn(async () => 'ready');
      const next = state.executeWithRetry('next', call, {});
      await vi.advanceTimersByTimeAsync(2000);
      expect(call).not.toHaveBeenCalled();
      restore.resolve();
      await active;
      await vi.advanceTimersByTimeAsync(0);
      expect(call).toHaveBeenCalledOnce();
      await expect(next).resolves.toBe('ready');
    },
  );

  it.each(['requests', 'tokens'])(
    'does not invent a new backoff for a superseded %s error',
    async (budget) => {
      const late = {
        [`x-ratelimit-remaining-${budget}`]: '0',
        [`x-ratelimit-reset-${budget}`]: '5s',
      };
      recordHeaderReceipt(late, Date.now());
      const failed = state.executeWithRetry(
        'slow-error',
        async () => {
          await vi.advanceTimersByTimeAsync(1000);
          await state.executeWithRetry('companion', async () => 'ready', {
            getHeaders: () => ({ [`x-ratelimit-remaining-${budget}`]: '10' }),
          });
          await vi.advanceTimersByTimeAsync(1000);
          return { error: 'rate limit' };
        },
        {
          getHeaders: () => late,
          isRateLimited: () => true,
          maxRetriesOverride: 0,
        },
      );
      await expect(failed).rejects.toThrow(/rate limit exceeded/i);
      const call = vi.fn(async () => 'ready');
      const next = state.executeWithRetry('queued', call, {});
      await vi.advanceTimersByTimeAsync(0);
      expect(call).toHaveBeenCalledOnce();
      await expect(next).resolves.toBe('ready');
    },
  );

  it.each(['throw', 'result'])(
    'uses a reset reported only by the header observer before a limited %s',
    async (mode) => {
      const start = Date.now();
      await state.executeWithRetry('unrelated', async () => 'ok', {
        getHeaders: () => ({ 'x-ratelimit-reset-requests': '40s' }),
      });
      const failed = state.executeWithRetry(
        'observer-only',
        async (observe) => {
          observe?.({ 'x-ratelimit-reset-tokens': '2s' });
          await vi.advanceTimersByTimeAsync(500);
          if (mode === 'throw') {
            throw new Error('HTTP 429');
          }
          return { error: 'HTTP 429' };
        },
        { maxRetriesOverride: 0, isRateLimited: () => true },
      );
      await expect(failed).rejects.toThrow();
      const next = state.executeWithRetry('next', async () => Date.now() - start, {});
      await vi.advanceTimersByTimeAsync(60000);
      await expect(next).resolves.toBe(2000);
    },
  );

  it('lowers the cap before restoring quota to waiting callers', async () => {
    const started = createDeferred<void>();
    const restore = createDeferred<void>();
    const finish = createDeferred<void>();
    const active = state.executeWithRetry(
      'active',
      async (observe) => {
        observe?.({ 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '60s' });
        started.resolve();
        await restore.promise;
        observe?.({ 'x-ratelimit-remaining-requests': '1', 'x-ratelimit-limit-requests': '100' });
        expect(state.getMetrics()).toMatchObject({
          maxConcurrency: 1,
          activeRequests: 1,
          queueDepth: 4,
        });
        await finish.promise;
      },
      {},
    );
    await started.promise;
    const queued = Array.from({ length: 4 }, (_, i) =>
      state.executeWithRetry(String(i), async () => 'done', {}),
    );
    restore.resolve();
    finish.resolve();
    await Promise.all([active, ...queued]);
  });
});

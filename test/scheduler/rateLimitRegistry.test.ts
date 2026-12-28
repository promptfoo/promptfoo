import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import logger from '../../src/logger';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import {
  RateLimitRegistry,
  type RateLimitRegistryOptions,
} from '../../src/scheduler/rateLimitRegistry';
import { fetchWithRetries } from '../../src/util/fetch';
import { createMockProvider } from '../factories/provider';
import { createDeferred } from '../util/utils';

import type { ApiProvider } from '../../src/types/providers';

describe('RateLimitRegistry', () => {
  function createRegistry(options: RateLimitRegistryOptions = { maxConcurrency: 1 }) {
    const registry = new RateLimitRegistry(options);
    onTestFinished(() => registry.dispose());
    return registry;
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('isolates queues and request counts for different credential suffixes on the same model', async () => {
    vi.useFakeTimers();
    const registry = createRegistry();
    const first = createMockProvider({ config: { apiKey: 'key-1111' } });
    const samePool = createMockProvider({ config: { apiKey: 'key-1111' } });
    const other = createMockProvider({ config: { apiKey: 'key-2222' } });
    const held = createDeferred<void>();
    const active = registry.execute(first, () => held.promise);
    const queuedCall = vi.fn(async () => 'queued');
    const queued = registry.execute(samePool, queuedCall);
    const independent = registry.execute(other, async () => 'independent');

    try {
      await vi.advanceTimersByTimeAsync(0);
      const pools = Object.values(registry.getMetrics());
      expect(pools).toHaveLength(2);
      expect(pools).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ totalRequests: 2, activeRequests: 1, queueDepth: 1 }),
          expect.objectContaining({ totalRequests: 1, completedRequests: 1, queueDepth: 0 }),
        ]),
      );
      await expect(independent).resolves.toBe('independent');
      expect(queuedCall).not.toHaveBeenCalled();
    } finally {
      held.resolve();
      await active;
    }
    await expect(queued).resolves.toBe('queued');
  });

  it('rejects waiters in every pool and clears metrics and listeners on disposal', async () => {
    vi.useFakeTimers();
    const registry = createRegistry();
    const held = createDeferred<void>();
    const providers = ['first', 'second'].map((id) => createMockProvider({ id }));
    const active = providers.map((provider) =>
      registry.execute(provider, (onHeaders) => {
        onHeaders?.({
          'x-ratelimit-remaining-requests': '0',
          'x-ratelimit-reset-requests': '2s',
        });
        return held.promise;
      }),
    );
    const queuedCall = vi.fn();
    const waiting = [...providers, providers[0]].map((provider) =>
      registry.execute(provider, queuedCall),
    );
    registry.on('request:completed', vi.fn());

    await vi.advanceTimersByTimeAsync(0);
    registry.dispose();
    held.resolve();
    await Promise.all(active);
    for (const pending of waiting) {
      await expect(pending).rejects.toThrow('Queue disposed');
    }
    expect(queuedCall).not.toHaveBeenCalled();
    expect(registry.getMetrics()).toEqual({});
    expect(registry.listenerCount('request:completed')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [undefined, 300_000],
    ['25', 25],
  ] as const)(
    'expires only the oldest waiter and correlates outcomes with queue timeout %s',
    async (configured, delay) => {
      vi.useFakeTimers();
      vi.stubEnv('PROMPTFOO_SCHEDULER_QUEUE_TIMEOUT_MS', configured);
      const registry = createRegistry();
      const provider = createMockProvider({ id: 'model' });
      const started = vi.fn();
      const completed = vi.fn();
      const failed = vi.fn();
      registry.on('request:started', started);
      registry.on('request:completed', completed);
      registry.on('request:failed', failed);

      const held = createDeferred<void>();
      const active = registry.execute(provider, () => held.promise);
      const call = vi.fn();
      const timeout = `timed out after ${delay}ms in queue`;
      const rejected = expect(registry.execute(provider, call)).rejects.toThrow(timeout);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(registry.getMetrics().model.queueDepth).toBe(1);
      const newer = registry.execute(provider, async () => 'newer');
      await vi.advanceTimersByTimeAsync(1);
      held.resolve();
      await expect(newer).resolves.toBe('newer');
      await Promise.all([active, rejected]);
      expect(call).not.toHaveBeenCalled();
      expect(registry.getMetrics().model).toMatchObject({
        completedRequests: 2,
        failedRequests: 1,
      });

      const [first, second, third] = started.mock.calls.map(([event]) => event.requestId);
      expect(first).toEqual(expect.any(String));
      expect(second).toEqual(expect.any(String));
      expect(first).not.toBe(second);
      expect(completed).toHaveBeenCalledTimes(2);
      for (const requestId of [first, third]) {
        expect(completed).toHaveBeenCalledWith(
          expect.objectContaining({ requestId, rateLimitKey: 'model' }),
        );
      }
      expect(vi.getTimerCount()).toBe(0);
      expect(failed).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          requestId: second,
          rateLimitKey: 'model',
          error: expect.stringContaining(timeout),
        }),
      );
    },
  );

  it('learns limits once and reduces capacity on token or request pressure down to the explicit floor', async () => {
    vi.useFakeTimers();
    vi.stubEnv('PROMPTFOO_MIN_CONCURRENCY', '5');
    const registry = createRegistry({ maxConcurrency: 10, minConcurrency: 3 });
    const provider = createMockProvider({ id: 'model' });
    const wrapped = wrapProviderWithRateLimiting(provider, registry);
    const learned = vi.fn();
    const warning = vi.fn();
    const decreased = vi.fn();
    registry.on('ratelimit:learned', learned);
    registry.on('ratelimit:warning', warning);
    registry.on('concurrency:decreased', decreased);

    async function succeed(headers: Record<string, string>) {
      provider.callApi.mockResolvedValueOnce({ output: 'ok', metadata: { headers } });
      const pending = wrapped.callApi('prompt');
      await vi.advanceTimersByTimeAsync(0);
      // A Retry-After on success must not park the next caller.
      expect(registry.getMetrics().model.queueDepth).toBe(0);
      await pending;
    }
    await succeed({
      'x-ratelimit-limit-requests': '100',
      'x-ratelimit-remaining-requests': '50',
      'x-ratelimit-limit-tokens': '200',
      'x-ratelimit-remaining-tokens': '20',
      'retry-after-ms': '5000',
    });
    expect(warning).not.toHaveBeenCalled();
    await succeed({ 'x-ratelimit-remaining-tokens': '10' });
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ rateLimitKey: 'model', requestRatio: 0.5, tokenRatio: 0.05 }),
    );
    expect(decreased).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        rateLimitKey: 'model',
        reason: 'proactive',
        previous: 10,
        current: 4,
      }),
    );
    expect(registry.getMetrics().model.maxConcurrency).toBe(4);
    await succeed({ 'x-ratelimit-remaining-requests': '1', 'x-ratelimit-limit-tokens': '0' });
    expect(warning).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestRatio: 0.01, tokenRatio: null }),
    );
    expect(registry.getMetrics().model).toMatchObject({
      maxConcurrency: 3,
      completedRequests: 3,
      rateLimitHits: 0,
    });
    await succeed({ 'x-ratelimit-limit-requests': '0', 'x-ratelimit-limit-tokens': '200' });
    expect(warning).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestRatio: null, tokenRatio: 0.05 }),
    );
    expect(learned).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ rateLimitKey: 'model', requestLimit: 100, tokenLimit: 200 }),
    );
  });

  describe('provider maxRetries', () => {
    async function expectAttempts(provider: ApiProvider, attempts: number) {
      vi.useFakeTimers();
      const registry = createRegistry();
      let calls = 0;
      // Stop at a successful fifth call even if a malformed limit is accepted.
      const pending = registry.execute(provider, async () => (++calls <= 4 ? 429 : 200), {
        isRateLimited: (status) => status === 429,
        getRetryAfter: () => 0,
      });
      await Promise.all([
        expect(pending).rejects.toThrow('Rate limit exceeded'),
        vi.runAllTimersAsync(),
      ]);
      expect(calls).toBe(attempts);
    }

    it.each([
      [undefined, 4],
      [0, 1],
      [2, 3],
      [' 2 ', 3],
    ] as const)(
      'makes %j maxRetries yield %s attempts without warning',
      async (maxRetries, attempts) => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        await expectAttempts(createMockProvider({ config: { maxRetries } }), attempts);
        expect(warn).not.toHaveBeenCalled();
      },
    );

    it.each([-1, 2.5, '2.5', '9'.repeat(400), '9007199254740992'])(
      'uses the default retry budget and redacts the warning for invalid limit %j',
      async (maxRetries) => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const provider = createMockProvider({
          id: 'https://example.com/api?api_key=secret',
          config: { maxRetries },
        });
        await expectAttempts(provider, 4);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('invalid provider.config.maxRetries'),
          expect.objectContaining({
            maxRetries,
            providerId: expect.stringContaining('api_key=%5BREDACTED%5D'),
          }),
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
      },
    );

    it.each([false, true])(
      'keeps overlapping calls on their own fetch retry budgets (scheduler disabled=%s)',
      async (disabled) => {
        vi.useFakeTimers();
        vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', String(disabled));
        const registry = createRegistry({ maxConcurrency: 2 });
        const transport = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
        function request(maxRetries: number) {
          const provider = createMockProvider({ config: { maxRetries } });
          return registry.execute(provider, async () => {
            // Both calls enter their provider scope before the transport reads its budget.
            await Promise.resolve();
            return fetchWithRetries('https://provider.test/' + maxRetries, {}, 1000);
          });
        }
        await Promise.all([
          expect(request(0)).rejects.toThrow('offline'),
          expect(request(5)).rejects.toThrow('offline'),
          vi.runAllTimersAsync(),
        ]);
        const paths = transport.mock.calls.map(
          ([input]) => new URL(new Request(input).url).pathname,
        );
        expect(paths.filter((path) => path === '/0')).toHaveLength(1);
        expect(paths.filter((path) => path === '/5')).toHaveLength(6);
      },
    );
  });

  describe('thrown errors', () => {
    it.each([
      ['Error', 'bad input'],
      ['AbortError', '429 rate limit exceeded'],
      ['AbortError', 'request timeout'],
      ['AbortException', 'network disconnected'],
    ])(
      'propagates %s "%s" without replaying the call or throttling the pool',
      async (name, message) => {
        vi.useFakeTimers();
        const registry = createRegistry();
        const reason = Object.assign(new Error(message), { name });
        const provider = createMockProvider({ id: 'model' });
        provider.callApi.mockRejectedValue(reason);
        const pending = wrapProviderWithRateLimiting(provider, registry).callApi('prompt');
        await Promise.all([expect(pending).rejects.toBe(reason), vi.runAllTimersAsync()]);
        expect(provider.callApi).toHaveBeenCalledOnce();
        expect(registry.getMetrics().model).toMatchObject({
          activeRequests: 0,
          failedRequests: 1,
          retriedRequests: 0,
          rateLimitHits: 0,
        });
      },
    );

    it('waits the announced backoff before retrying a transient network failure', async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const registry = createRegistry();
      const call = vi
        .fn()
        .mockRejectedValueOnce(new Error('network temporarily unavailable'))
        .mockResolvedValue('recovered');
      const retrying = vi.fn();
      registry.on('request:retrying', retrying);
      const pending = registry.execute(createMockProvider(), call);
      await vi.advanceTimersByTimeAsync(2199);
      expect(retrying).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ delayMs: 2200, reason: 'error' }),
      );
      expect(call).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(call).toHaveBeenCalledTimes(2);
      await expect(pending).resolves.toBe('recovered');
    });

    it('preserves an ordinary timeout error after the configured retry is exhausted', async () => {
      vi.useFakeTimers();
      const registry = createRegistry();
      const reason = new Error('request timeout');
      const call = vi.fn().mockRejectedValue(reason);
      const provider = createMockProvider({ config: { maxRetries: 1 } });
      const rejected = expect(registry.execute(provider, call)).rejects.toBe(reason);
      await vi.runAllTimersAsync();
      await rejected;
      expect(call).toHaveBeenCalledTimes(2);
    });
  });
});

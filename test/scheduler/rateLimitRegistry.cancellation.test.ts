import { getEventListeners } from 'node:events';

import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { createDeferred } from '../util/utils';

import type { ApiProvider, ProviderResponse } from '../../src/types/providers';

function rateLimited(retryAfterMs: number): ProviderResponse {
  return {
    error: '429 rate limit',
    metadata: {
      http: {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'retry-after-ms': String(retryAfterMs) },
      },
    },
  };
}

function setup(maxConcurrency = 1, queueTimeoutMs?: number) {
  const registry = new RateLimitRegistry({ maxConcurrency, queueTimeoutMs });
  onTestFinished(() => registry.dispose());
  const send = vi.fn<ApiProvider['callApi']>(async (prompt) => ({ output: prompt }));
  const provider = wrapProviderWithRateLimiting({ id: () => 'pool', callApi: send }, registry);
  return {
    registry,
    send,
    call: (prompt: string, abortSignal?: AbortSignal) =>
      provider.callApi(prompt, undefined, { abortSignal }),
    sent: () => send.mock.calls.map(([prompt]) => prompt),
    metrics: () => registry.getMetrics().pool,
  };
}

async function tick(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
}

async function cancel(
  pending: Promise<ProviderResponse>,
  controller: AbortController,
  reason?: Error,
) {
  controller.abort(reason);
  // The caller must settle this turn without waiting for the quota or queue timeout.
  const turn = tick();
  await expect(Promise.race([pending, turn])).rejects.toBe(controller.signal.reason);
  await turn;
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it('distinguishes a pre-aborted caller from a provider abort with the scheduler disabled', async () => {
  vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'true');
  const { send, call } = setup();
  await expect(call('cancelled', AbortSignal.abort('stopped'))).rejects.toBe('stopped');
  expect(send).not.toHaveBeenCalled();
  const cause = Object.assign(new Error('429 rate limit exceeded'), { name: 'AbortException' });
  send.mockRejectedValueOnce(cause);
  await expect(call('live')).rejects.toBe(cause);
  expect(send).toHaveBeenCalledOnce();
});

it('releases a slot granted just before cancellation without invoking the provider', async () => {
  const { call, sent, metrics } = setup();
  const controller = new AbortController();
  const cancelled = call('cancelled', controller.signal);
  expect(metrics().activeRequests).toBe(1);
  const next = call('next');
  await cancel(cancelled, controller);
  expect(sent()).toEqual(['next']);
  await expect(next).resolves.toEqual({ output: 'next' });
  expect(metrics()).toMatchObject({ activeRequests: 0, failedRequests: 1, completedRequests: 1 });
});

it('removes a cancelled caller from a FIFO burst with the queue timeout disabled', async () => {
  // Same pool, clock and random value give each caller the same generated request ID.
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const { send, call, sent, metrics } = setup(2, 0);
  const firstPair = createDeferred<void>();
  const rest = createDeferred<void>();
  send.mockImplementation(async (prompt) => {
    await (prompt === 'a' || prompt === 'b' ? firstPair : rest).promise;
    return { output: prompt };
  });
  const prompts = ['a', 'b', 'c', 'd', 'e'];
  const live = prompts.map((prompt) => call(prompt));
  const controller = new AbortController();
  const cancelled = call('cancelled', controller.signal);
  await tick(300_001);
  expect(metrics()).toMatchObject({ activeRequests: 2, queueDepth: 4 });
  await cancel(cancelled, controller, new Error('network timeout from caller'));
  expect(metrics()).toMatchObject({ activeRequests: 2, queueDepth: 3, failedRequests: 1 });
  expect(sent()).toEqual(['a', 'b']);
  firstPair.resolve();
  await tick();
  expect(sent()).toEqual(['a', 'b', 'c', 'd']);
  rest.resolve();
  await expect(Promise.all(live)).resolves.toEqual(prompts.map((output) => ({ output })));
  expect(sent()).toEqual(prompts);
  expect(metrics()).toMatchObject({ activeRequests: 0, queueDepth: 0 });
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels a retry queued after capped backoff while its companion observes the full quota', async () => {
  const { send, call, sent, metrics } = setup(1, 900_000);
  const controller = new AbortController();
  send.mockResolvedValueOnce(rateLimited(600_000));
  const cancelled = call('throttled', controller.signal);
  await tick(60_000);
  expect(metrics().queueDepth).toBe(1);

  const next = call('next');
  await cancel(cancelled, controller);
  expect(metrics().queueDepth).toBe(1);
  await tick(539_999);
  expect(sent()).toEqual(['throttled']);
  await tick(1);
  expect(sent()).toEqual(['throttled', 'next']);
  await expect(next).resolves.toEqual({ output: 'next' });
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['returned', 'thrown'])(
  'does not release another active caller when backoff for a %s throttle is cancelled',
  async (kind) => {
    const { send, call, sent, metrics } = setup(2);
    const controller = new AbortController();
    const response = createDeferred<ProviderResponse>();
    const held = createDeferred<ProviderResponse>();
    send.mockReturnValueOnce(response.promise).mockReturnValueOnce(held.promise);
    const cancelled = call('throttled', controller.signal);
    const active = call('active');
    const queued = call('queued');
    await tick(7);
    // Jitter puts the retry at 1,100 ms. The shared quota still expires at 1,000 ms.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    if (kind === 'returned') {
      response.resolve(rateLimited(1000));
    } else {
      response.reject(new Error('HTTP 429 retry after 1 second'));
    }
    await tick(17);
    expect(metrics()).toMatchObject({ maxConcurrency: 1, activeRequests: 1, retriedRequests: 1 });
    expect(send.mock.calls[0][2]?.abortSignal).toBe(controller.signal);
    await cancel(cancelled, controller, new Error('stop waiting'));
    expect(metrics()).toMatchObject({ failedRequests: 1, avgLatencyMs: 7 });

    await tick(983);
    expect(sent()).toEqual(['throttled', 'active']);
    expect(metrics()).toMatchObject({ activeRequests: 1, queueDepth: 1 });
    held.resolve({ output: 'held' });
    await tick();
    expect(sent()).toEqual(['throttled', 'active', 'queued']);
    await expect(Promise.all([active, queued])).resolves.toEqual([
      { output: 'held' },
      { output: 'queued' },
    ]);
    // The three attempts took 7 ms, 1,007 ms and 0 ms.
    expect(metrics()).toMatchObject({ activeRequests: 0, avgLatencyMs: 338 });
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('cancels backoff from an ordinary network timeout without retrying', async () => {
  const { send, call, metrics } = setup();
  const response = createDeferred<ProviderResponse>();
  send.mockReturnValueOnce(response.promise);
  const controller = new AbortController();
  const cancelled = call('failed', controller.signal);
  await tick(7);
  response.reject(new Error('network timeout'));
  await tick(17);
  expect(metrics().retriedRequests).toBe(1);
  await cancel(cancelled, controller, new Error('cancel retry wait'));
  expect(metrics()).toMatchObject({ failedRequests: 1, activeRequests: 0, avgLatencyMs: 7 });
  expect(vi.getTimerCount()).toBe(0);
  expect(send).toHaveBeenCalledOnce();
  await call('next');
  expect(metrics().avgLatencyMs).toBe(3.5);
});

it('reports a structured throttle, releases retry listeners and recovers from the environment floor', async () => {
  vi.stubEnv('PROMPTFOO_MIN_CONCURRENCY', '3');
  const { send, call, registry, metrics } = setup(5);
  const hit = vi.fn();
  const decreased = vi.fn();
  const increased = vi.fn();
  registry.on('ratelimit:hit', hit);
  registry.on('concurrency:decreased', decreased);
  registry.on('concurrency:increased', increased);
  const resetAt = Date.now() + 1000;
  const controller = new AbortController();
  send.mockResolvedValueOnce({
    error: 'busy',
    metadata: { rateLimitKind: 'rate_limit', headers: { 'retry-after-ms': '1000' } },
  });
  const pending = call('recover', controller.signal);
  await vi.runAllTimersAsync();
  expect(send).toHaveBeenCalledTimes(2);
  await expect(pending).resolves.toEqual({ output: 'recover' });
  const change = { previous: 5, current: 3, reason: 'ratelimit' };
  expect(hit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      rateLimitKey: 'pool',
      retryAfterMs: 1000,
      resetAt,
      concurrencyChange: expect.objectContaining(change),
    }),
  );
  expect(decreased).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(change));
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);

  await call('second');
  await call('third');
  await call('fourth');
  expect(metrics().maxConcurrency).toBe(3);
  const held = createDeferred<ProviderResponse>();
  send.mockResolvedValueOnce({ output: 'fifth' }).mockReturnValue(held.promise);
  const pendingBurst = ['fifth', 'a', 'b', 'c', 'd', 'e'].map((prompt) => call(prompt));
  await tick();
  expect(metrics()).toMatchObject({ activeRequests: 5, queueDepth: 0 });
  held.resolve({ output: 'done' });
  await Promise.all(pendingBurst);
  expect(increased).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ rateLimitKey: 'pool', previous: 3, current: 5, reason: 'recovery' }),
  );
  expect(metrics().maxConcurrency).toBe(5);
});

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  trackAdditionalGenerationProvider,
  trackGenerationTokenUsage,
} from '../../src/redteam/generationTokenUsage';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { createDeferred } from '../util/utils';

import type { ApiProvider, TokenUsage } from '../../src/types/index';

let registry: RateLimitRegistry;

beforeEach(() => {
  vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
  registry = new RateLimitRegistry({ maxConcurrency: 1 });
});

afterEach(() => {
  registry.dispose();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

const cases = [
  { accounting: 'inside', cached: false },
  { accounting: 'outside', cached: false },
  { accounting: 'inside', cached: true },
  { accounting: 'outside', cached: true },
] as const;

function wrap(callApi: ApiProvider['callApi'], accounting: 'inside' | 'outside') {
  const usage: TokenUsage = {};
  const source = { id: () => 'generation-provider', callApi, config: { maxRetries: 1 } };
  const provider =
    accounting === 'inside'
      ? wrapProviderWithRateLimiting(trackGenerationTokenUsage(source, usage), registry)
      : trackGenerationTokenUsage(wrapProviderWithRateLimiting(source, registry), usage);
  return { provider, usage };
}

const zero = { total: 0, prompt: 0, completion: 0, numRequests: 0 };

it.each(cases)(
  'records one response with accounting $accounting the scheduler and cached=$cached',
  async ({ accounting, cached }) => {
    const response = {
      output: 'Hello',
      cached,
      tokenUsage: { total: 23, prompt: 14, completion: 9, numRequests: 1 },
    };
    const original = structuredClone(response);
    const callApi = vi.fn().mockResolvedValue(response);
    const { provider, usage } = wrap(callApi, accounting);

    expect(await provider.callApi('Say hello')).toBe(response);
    expect(response).toEqual(original);
    expect(callApi).toHaveBeenCalledExactlyOnceWith(
      'Say hello',
      undefined,
      expect.objectContaining({ onResponseHeaders: expect.any(Function) }),
    );
    expect(Object.values(registry.getMetrics())).toMatchObject([
      { totalRequests: 1, retriedRequests: 0 },
    ]);
    expect(usage).toMatchObject(original.tokenUsage);
    expect(usage.cached ?? 0).toBe(cached ? 23 : 0);
    expect(usage.incurredTokenUsage ?? usage).toMatchObject(cached ? zero : original.tokenUsage);
  },
);

it.each(cases)(
  'accounts for a billed 429 followed by cached=$cached success with accounting $accounting the scheduler',
  async ({ accounting, cached }) => {
    vi.useFakeTimers();
    const throttled = {
      error: 'Rate limited',
      metadata: { http: { status: 429, headers: { 'retry-after-ms': '1000' } } },
      tokenUsage: { total: 2, prompt: 2, completion: 0, numRequests: 1 },
    };
    const success = {
      output: 'Hello',
      cached,
      tokenUsage: { total: 3, prompt: 2, completion: 1, numRequests: 1 },
    };
    const callApi = vi.fn().mockResolvedValueOnce(throttled).mockResolvedValueOnce(success);
    const { provider, usage } = wrap(callApi, accounting);

    const pending = provider.callApi('Say hello');
    await vi.runAllTimersAsync();
    expect(await pending).toBe(success);
    expect(callApi).toHaveBeenCalledTimes(2);
    expect(Object.values(registry.getMetrics())).toMatchObject([
      { totalRequests: 1, retriedRequests: 1 },
    ]);

    // The inner tracker sees every attempt. The scheduler returns only the terminal
    // response for a 429 retry, so the outer tracker sees only the success.
    const both = { total: 5, prompt: 4, completion: 1, numRequests: 2 };
    const logical = accounting === 'inside' ? both : success.tokenUsage;
    const billedBeforeCacheHit = accounting === 'inside' ? throttled.tokenUsage : zero;
    expect(usage).toMatchObject(logical);
    expect(usage.cached ?? 0).toBe(cached ? 3 : 0);
    const incurred = usage.incurredTokenUsage ?? usage;
    expect(incurred).toMatchObject(cached ? billedBeforeCacheHit : logical);
    expect(incurred.cached ?? 0).toBe(0);
  },
);

function createProvider(callApi: ApiProvider['callApi']): ApiProvider {
  return { id: () => 'fixture', callApi };
}
it.each(['direct', 'specialized'] as const)(
  'blocks a cancelled %s generation call without recording a request',
  async (source) => {
    const controller = new AbortController();
    const error = new Error('generation cancelled');
    const callApi = vi.fn().mockResolvedValue({ output: 'unused' });
    const usage: TokenUsage = {};
    const parent = trackGenerationTokenUsage(createProvider(callApi), usage, controller.signal);
    const provider =
      source === 'specialized'
        ? trackAdditionalGenerationProvider(createProvider(callApi), parent)
        : parent;
    controller.abort(error);

    await expect(provider.callApi('generate')).rejects.toBe(error);

    expect(callApi).not.toHaveBeenCalled();
    expect(usage).toEqual({});
  },
);

it.each(['generation', 'request'] as const)(
  'forwards cancellation from the %s signal while preserving call options',
  async (source) => {
    const generation = new AbortController();
    const request = new AbortController();
    const callApi = vi.fn().mockResolvedValue({ output: 'generated' });
    const provider = trackGenerationTokenUsage(createProvider(callApi), {}, generation.signal);
    await provider.callApi('generate', undefined, {
      abortSignal: request.signal,
      includeLogProbs: true,
    });
    const forwarded = callApi.mock.calls[0][2];
    expect(forwarded.includeLogProbs).toBe(true);
    expect(forwarded.abortSignal.aborted).toBe(false);

    const error = new Error('cancelled');
    (source === 'generation' ? generation : request).abort(error);
    expect(forwarded.abortSignal.reason).toBe(error);
    await expect(
      provider.callApi('retry', undefined, { abortSignal: request.signal }),
    ).rejects.toBe(error);
    expect(callApi).toHaveBeenCalledOnce();
  },
);

it('isolates simultaneous generation scopes sharing a borrowed provider', async () => {
  const cancelled = new AbortController();
  const active = new AbortController();
  const response = createDeferred<{ output: string }>();
  const callApi = vi.fn<ApiProvider['callApi']>().mockImplementation(() => response.promise);
  const borrowed = createProvider(callApi);
  const first = trackGenerationTokenUsage(borrowed, {}, cancelled.signal);
  const second = trackGenerationTokenUsage(borrowed, {}, active.signal);
  const firstCall = first.callApi('first');
  const secondCall = second.callApi('second');

  const error = new Error('first cancelled');
  cancelled.abort(error);
  expect(callApi.mock.calls[0][2]?.abortSignal?.aborted).toBe(true);
  expect(callApi.mock.calls[1][2]?.abortSignal?.aborted).toBe(false);
  response.resolve({ output: 'completed' });
  await Promise.all([firstCall, secondCall]);

  await expect(first.callApi('retry')).rejects.toBe(error);
  await expect(second.callApi('continue')).resolves.toMatchObject({ output: 'completed' });
  await expect(borrowed.callApi('later run')).resolves.toMatchObject({ output: 'completed' });
  expect(callApi).toHaveBeenCalledTimes(4);
});

it('records incurred usage when an active call completes after cancellation', async () => {
  const controller = new AbortController();
  const response = createDeferred<{ output: string; tokenUsage: TokenUsage }>();
  const usage: TokenUsage = {};
  const provider = trackGenerationTokenUsage(
    createProvider(() => response.promise),
    usage,
    controller.signal,
  );
  const call = provider.callApi('generate');
  controller.abort(new Error('generation cancelled'));
  response.resolve({ output: 'completed', tokenUsage: { total: 5, numRequests: 1 } });

  await expect(call).resolves.toMatchObject({ output: 'completed' });
  expect(usage).toMatchObject({ total: 5, numRequests: 1 });
});

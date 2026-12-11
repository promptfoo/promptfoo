import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { trackGenerationTokenUsage } from '../../src/redteam/generationTokenUsage';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';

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

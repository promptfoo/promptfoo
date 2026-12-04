import { describe, expect, it, vi } from 'vitest';
import {
  recordGenerationTokenUsage,
  trackAdditionalGenerationProvider,
  trackGenerationTokenUsage,
} from '../../src/redteam/generationTokenUsage';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { createEmptyTokenUsage } from '../../src/util/tokenUsageUtils';

import type { ApiProvider, TokenUsage } from '../../src/types/index';

function createProvider(callApi: ApiProvider['callApi']): ApiProvider {
  return { id: () => 'generation-provider', callApi };
}

describe('generation token usage', () => {
  it.each([
    { accountingFirst: false, cached: false },
    { accountingFirst: true, cached: false },
    { accountingFirst: false, cached: true },
    { accountingFirst: true, cached: true },
  ])(
    'records one call with accountingFirst=$accountingFirst and cached=$cached',
    async ({ accountingFirst, cached }) => {
      const usage: TokenUsage = {};
      const response = {
        output: 'Hello, world.',
        cached,
        tokenUsage: { total: 23, prompt: 14, completion: 9, numRequests: 1 },
      };
      const callApi = vi.fn().mockResolvedValue(response);
      const source = createProvider(callApi);
      const registry = new RateLimitRegistry({ maxConcurrency: 1 });
      const provider = accountingFirst
        ? wrapProviderWithRateLimiting(trackGenerationTokenUsage(source, usage), registry)
        : trackGenerationTokenUsage(wrapProviderWithRateLimiting(source, registry), usage);

      try {
        expect(await provider.callApi('Say hello.')).toBe(response);
        expect(callApi).toHaveBeenCalledExactlyOnceWith(
          'Say hello.',
          undefined,
          expect.objectContaining({ onResponseHeaders: expect.any(Function) }),
        );
        expect(Object.values(registry.getMetrics())).toMatchObject([
          { totalRequests: 1, retriedRequests: 0 },
        ]);
        expect(usage).toMatchObject({ total: 23, prompt: 14, completion: 9, numRequests: 1 });
        expect(usage.cached ?? 0).toBe(cached ? 23 : 0);
        expect(usage.incurredTokenUsage ?? usage).toMatchObject({
          total: cached ? 0 : 23,
          prompt: cached ? 0 : 14,
          completion: cached ? 0 : 9,
          numRequests: cached ? 0 : 1,
        });
        expect(response).toEqual({
          output: 'Hello, world.',
          cached,
          tokenUsage: { total: 23, prompt: 14, completion: 9, numRequests: 1 },
        });
      } finally {
        registry.dispose();
      }
    },
  );

  it.each([false, true])(
    'counts both attempts with accounting inside the scheduler and a cached=%s retry',
    async (cached) => {
      const usage: TokenUsage = {};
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
      const registry = new RateLimitRegistry({ maxConcurrency: 1 });
      const source = { ...createProvider(callApi), config: { maxRetries: 1 } };
      // The scheduler returns the final response as-is after a 429 retry.
      const provider = wrapProviderWithRateLimiting(
        trackGenerationTokenUsage(source, usage),
        registry,
      );
      vi.useFakeTimers();
      try {
        const response = provider.callApi('Say hello');
        await vi.runAllTimersAsync();
        expect(await response).toBe(success);
        expect(callApi).toHaveBeenCalledTimes(2);
        expect(Object.values(registry.getMetrics())).toMatchObject([
          { totalRequests: 1, retriedRequests: 1 },
        ]);
        const logical = { total: 5, prompt: 4, completion: 1, numRequests: 2 };
        expect(usage).toMatchObject(logical);
        expect(usage.cached ?? 0).toBe(cached ? 3 : 0);
        const incurred = usage.incurredTokenUsage ?? usage;
        expect(incurred).toMatchObject(cached ? throttled.tokenUsage : logical);
        expect(incurred.cached ?? 0).toBe(0);
      } finally {
        registry.dispose();
        vi.useRealTimers();
      }
    },
  );

  it('preserves cached generation in the logical footprint without incurring usage', async () => {
    const usage: TokenUsage = {};
    const provider = trackGenerationTokenUsage(
      createProvider(
        vi.fn().mockResolvedValue({
          output: 'cached generation',
          cached: true,
          tokenUsage: { total: 30, prompt: 20, completion: 10, numRequests: 1 },
        }),
      ),
      usage,
    );

    await provider.callApi('generate a test');

    expect(usage).toMatchObject({
      total: 30,
      prompt: 20,
      completion: 10,
      cached: 30,
      numRequests: 1,
      incurredTokenUsage: { total: 0, numRequests: 0 },
    });
  });

  it('does not replay historical incurred usage from cached composite generation', async () => {
    const usage: TokenUsage = {};
    const provider = trackGenerationTokenUsage(
      createProvider(
        vi.fn().mockResolvedValue({
          output: 'cached composite generation',
          cached: true,
          tokenUsage: {
            total: 30,
            prompt: 20,
            completion: 10,
            numRequests: 1,
            incurredTokenUsage: {
              total: 30,
              prompt: 20,
              completion: 10,
              numRequests: 1,
              assertions: { total: 7, numRequests: 1 },
            },
          },
        }),
      ),
      usage,
    );

    await provider.callApi('generate a test');

    expect(usage).toMatchObject({
      total: 30,
      prompt: 20,
      completion: 10,
      cached: 30,
      numRequests: 1,
      incurredTokenUsage: {
        total: 0,
        prompt: 0,
        completion: 0,
        numRequests: 0,
        assertions: { total: 0, numRequests: 0 },
      },
    });
  });

  it('retains explicit incurred accounting for fresh composite generation', async () => {
    const usage: TokenUsage = {};
    const provider = trackGenerationTokenUsage(
      createProvider(
        vi.fn().mockResolvedValue({
          output: 'fresh composite generation',
          tokenUsage: {
            total: 30,
            numRequests: 2,
            incurredTokenUsage: { total: 12, numRequests: 1 },
          },
        }),
      ),
      usage,
    );

    await provider.callApi('generate a test');

    expect(usage).toMatchObject({
      total: 30,
      numRequests: 2,
      incurredTokenUsage: { total: 12, numRequests: 1 },
    });
  });

  it.each([false, undefined])(
    'counts reported zero-token generation requests when cached is %s',
    async (cached) => {
      const usage: TokenUsage = {};
      const provider = trackGenerationTokenUsage(
        createProvider(
          vi.fn().mockResolvedValue({
            output: 'unmetered generation',
            cached,
            tokenUsage: { ...createEmptyTokenUsage(), numRequests: 1 },
          }),
        ),
        usage,
      );

      await provider.callApi('generate a test');

      expect(usage).toMatchObject({ total: 0, numRequests: 1 });
    },
  );

  it.each([false, undefined])(
    'preserves explicit zero-request generation usage when cached is %s',
    async (cached) => {
      const usage: TokenUsage = {};
      const provider = trackGenerationTokenUsage(
        createProvider(
          vi.fn().mockResolvedValue({
            output: 'unmetered generation',
            cached,
            tokenUsage: createEmptyTokenUsage(),
          }),
        ),
        usage,
      );

      await provider.callApi('generate a test');

      expect(usage).toMatchObject({
        total: 0,
        prompt: 0,
        completion: 0,
        cached: 0,
        numRequests: 0,
      });
    },
  );

  it('counts actual provider requests that contain prompt-cache token details', async () => {
    const usage: TokenUsage = {};
    const provider = trackGenerationTokenUsage(
      createProvider(
        vi.fn().mockResolvedValue({
          output: 'fresh generation',
          cached: false,
          tokenUsage: { total: 30, prompt: 20, completion: 10, cached: 15 },
        }),
      ),
      usage,
    );

    await provider.callApi('generate a test');

    expect(usage).toMatchObject({
      total: 30,
      prompt: 20,
      completion: 10,
      cached: 15,
      numRequests: 1,
    });
  });

  it('keeps fresh generation incurred when cached responses follow it', async () => {
    const usage: TokenUsage = {};
    const provider = trackGenerationTokenUsage(
      createProvider(
        vi
          .fn()
          .mockResolvedValueOnce({
            output: 'fresh generation',
            tokenUsage: { total: 20, prompt: 12, completion: 8, numRequests: 1 },
          })
          .mockResolvedValueOnce({
            output: 'cached generation',
            cached: true,
            tokenUsage: { total: 30, prompt: 20, completion: 10, numRequests: 1 },
          }),
      ),
      usage,
    );

    await provider.callApi('generate the first test');
    await provider.callApi('generate the second test');

    expect(usage).toMatchObject({
      total: 50,
      prompt: 32,
      completion: 18,
      cached: 30,
      numRequests: 2,
      incurredTokenUsage: { total: 20, prompt: 12, completion: 8, numRequests: 1 },
    });
  });

  it('counts failed provider requests even when token usage is unavailable', async () => {
    const usage: TokenUsage = {};
    const provider = trackGenerationTokenUsage(
      createProvider(vi.fn().mockRejectedValue(new Error('generation timed out'))),
      usage,
    );

    await expect(provider.callApi('generate a test')).rejects.toThrow('generation timed out');

    expect(usage).toMatchObject({ total: 0, numRequests: 1 });
  });

  it('preserves token usage from failed provider requests exactly once', async () => {
    const usage: TokenUsage = {};
    const error = Object.assign(new Error('generation failed'), {
      tokenUsage: { total: 14, prompt: 9, completion: 5 },
    });
    const provider = trackGenerationTokenUsage(
      createProvider(vi.fn().mockRejectedValue(error)),
      usage,
    );

    await expect(provider.callApi('generate a test')).rejects.toThrow('generation failed');

    expect(usage).toMatchObject({ total: 14, prompt: 9, completion: 5, numRequests: 1 });
  });

  it('preserves cached specialized generation without incurring usage', async () => {
    const usage: TokenUsage = {};
    const parent = trackGenerationTokenUsage(
      createProvider(vi.fn().mockResolvedValue({ output: 'unused' })),
      usage,
    );
    const specialized = trackAdditionalGenerationProvider(
      createProvider(
        vi.fn().mockResolvedValue({
          output: 'cached specialized generation',
          cached: true,
          tokenUsage: { total: 45, numRequests: 1 },
        }),
      ),
      parent,
    );

    await specialized.callApi('generate a specialized test');

    expect(usage).toMatchObject({
      total: 45,
      cached: 45,
      numRequests: 1,
      incurredTokenUsage: { total: 0, numRequests: 0 },
    });
  });

  it('preserves cached direct remote generation without incurring usage', () => {
    const usage: TokenUsage = {};
    const provider = trackGenerationTokenUsage(
      createProvider(vi.fn().mockResolvedValue({ output: 'unused' })),
      usage,
    );

    recordGenerationTokenUsage(provider, {
      cached: true,
      tokenUsage: { total: 40, numRequests: 2 },
    });

    expect(usage).toMatchObject({
      total: 40,
      cached: 40,
      numRequests: 2,
      incurredTokenUsage: { total: 0, numRequests: 0 },
    });
  });

  it('discards historical incurred accounting from cached remote generation', () => {
    const usage: TokenUsage = {};
    const provider = trackGenerationTokenUsage(
      createProvider(vi.fn().mockResolvedValue({ output: 'unused' })),
      usage,
    );

    recordGenerationTokenUsage(provider, {
      cached: true,
      tokenUsage: {
        total: 40,
        numRequests: 2,
        incurredTokenUsage: { total: 25, numRequests: 1 },
      },
    });

    expect(usage).toMatchObject({
      total: 40,
      cached: 40,
      numRequests: 2,
      incurredTokenUsage: { total: 0, numRequests: 0 },
    });
  });
});

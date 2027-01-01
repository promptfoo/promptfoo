import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as primaryCache from '../src/cache';
import { runEval } from '../src/evaluator';
import { wrapProviderWithRateLimiting } from '../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../src/scheduler/rateLimitRegistry';
import { mockHttp } from './providers/mockHttp';

import type { ApiProvider } from '../src/types';

async function loadCopies() {
  vi.resetModules();
  const second = await import('../src/cache');
  const agentic = await import('../src/providers/agentic-utils');
  primaryCache.enableCache();
  second.enableCache();
  return { first: primaryCache, second, agentic };
}

describe('cache policy across module copies', () => {
  const send = mockHttp('PROMPTFOO_CACHE_');

  it.each(['global', 'evaluation'])(
    'bypasses HTTP cache reads and writes in a separately imported provider under the %s policy',
    async (policy) => {
      const { first, second } = await loadCopies();
      expect(second.fetchWithCache).not.toBe(first.fetchWithCache);
      send
        .mockResolvedValueOnce(Response.json({ answer: 'warm' }))
        .mockResolvedValueOnce(Response.json({ answer: 'fresh' }));
      const fetch = () =>
        second.fetchWithCache<{ answer: string }>('https://example.test/' + policy, {}, 1000);
      const provider: ApiProvider = {
        id: () => 'external',
        callApi: async (_prompt, context) => {
          const response = await fetch();
          return {
            output: {
              answer: response.data.answer,
              bustCache: context?.bustCache,
              enabled: second.isCacheEnabled(),
              cached: response.cached,
            },
          };
        },
      };
      await fetch();
      if (policy === 'global') {
        first.disableCache();
      }
      try {
        const [row] = await runEval({
          delay: 0,
          promptIdx: 0,
          testIdx: 0,
          repeatIndex: 0,
          isRedteam: false,
          prompt: { raw: 'question', label: 'question' },
          test: {},
          provider,
          evaluateOptions: policy === 'evaluation' ? { cache: false } : {},
        });
        expect(row.response?.output).toEqual({
          answer: 'fresh',
          bustCache: true,
          enabled: false,
          cached: false,
        });
      } finally {
        first.enableCache();
      }
      expect(second.isCacheEnabled()).toBe(true);
      expect(await fetch()).toMatchObject({ cached: true, data: { answer: 'warm' } });
      expect(send).toHaveBeenCalledTimes(2);
    },
  );

  it('does not resend a POST when a separately loaded provider fails to parse a 200 reply', async () => {
    const { first, second } = await loadCopies();
    expect(second.fetchWithCache).not.toBe(first.fetchWithCache);
    const { HttpProvider } = await import('../src/providers/http');
    const provider = new HttpProvider('https://example.test/parse', {
      config: {
        method: 'POST',
        body: { q: '{{prompt}}' },
        sessionParser: 'data.body.missing.timeout',
      },
    });
    send.mockImplementation(async () => Response.json({}));
    vi.useFakeTimers();
    const registry = new RateLimitRegistry({ maxConcurrency: 1 });
    onTestFinished(() => {
      registry.dispose();
      vi.useRealTimers();
    });
    const wrapped = wrapProviderWithRateLimiting(provider, registry);
    const failure = expect(
      first.withCacheEnabled(true, () => wrapped.callApi('q')),
    ).rejects.toThrow(/timeout/);
    await vi.runAllTimersAsync();
    await failure;
    expect(send).toHaveBeenCalledOnce();
  });

  it('disables agentic reads and writes while concurrent cached calls stay enabled', async () => {
    const { first, second, agentic } = await loadCopies();
    const options = { cacheKeyPrefix: 'cross-module-agentic' };
    const keyData = { prompt: 'same prompt' };
    const warm = await agentic.initializeAgenticCache(options, keyData);
    await agentic.cacheResponse(warm, { output: 'original' });
    await Promise.all([
      first.withCacheEnabled(false, async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(second.isCacheEnabled()).toBe(false);
        const disabled = await agentic.initializeAgenticCache(options, keyData);
        expect(disabled).toBeUndefined();
        expect(await agentic.getCachedResponse(disabled)).toBeUndefined();
        await agentic.cacheResponse(disabled, { output: 'must not persist' });
      }),
      second.withCacheEnabled(true, async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(first.isCacheEnabled()).toBe(true);
        const enabled = await agentic.initializeAgenticCache(options, keyData);
        expect((await agentic.getCachedResponse(enabled))?.output).toBe('original');
      }),
    ]);
    expect((await agentic.getCachedResponse(warm))?.output).toBe('original');
    expect(first.isCacheEnabled()).toBe(true);
    expect(second.isCacheEnabled()).toBe(true);
  });

  it('restores the enclosing policy after a nested scope throws', async () => {
    const { first, second } = await loadCopies();
    await first.withCacheEnabled(false, async () => {
      await expect(
        second.withCacheEnabled(true, async () => {
          expect(first.isCacheEnabled()).toBe(true);
          throw new Error('provider failed');
        }),
      ).rejects.toThrow('provider failed');
      expect(first.isCacheEnabled()).toBe(false);
      expect(second.isCacheEnabled()).toBe(false);
    });
    expect(second.isCacheEnabled()).toBe(true);
  });
});

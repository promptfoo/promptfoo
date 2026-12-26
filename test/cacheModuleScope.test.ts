import { describe, expect, it, vi } from 'vitest';
import * as primaryCache from '../src/cache';
import { runEval } from '../src/evaluator';
import { mockHttp } from './providers/mockHttp';
import { createTempDir, mockProcessEnv, removeTempDir } from './util/utils';

import type { ApiProvider } from '../src/types';

async function loadCopies() {
  vi.resetModules();
  const second = await import('../src/cache');
  const agentic = await import('../src/providers/agentic-utils');
  primaryCache.enableCache();
  return { first: primaryCache, second, agentic };
}

describe('cache policy across module copies', () => {
  const send = mockHttp('PROMPTFOO_CACHE_');

  it('shares explicit defaults across module copies while preserving scoped overrides', async () => {
    const { first, second } = await loadCopies();
    first.disableCache();
    try {
      expect(second.isCacheEnabled()).toBe(false);
      await first.withCacheEnabled(true, async () => expect(second.isCacheEnabled()).toBe(true));
      expect(second.isCacheEnabled()).toBe(false);
    } finally {
      second.enableCache();
    }
    expect(first.isCacheEnabled()).toBe(true);
  });

  it.each(['clear', 'namespace', 'peer enable'])(
    'persists responses after %s across copies before the first write',
    async (action) => {
      const directory = createTempDir();
      const restore = mockProcessEnv({
        PROMPTFOO_CACHE_TYPE: 'disk',
        PROMPTFOO_CACHE_PATH: directory,
        PROMPTFOO_CACHE_ENABLED: 'true',
      });
      try {
        const { first, second } = await loadCopies();
        const disablingCopy = action === 'peer enable' ? second : first;
        disablingCopy.disableCache();
        try {
          if (action === 'clear') {
            await second.clearCache();
          } else if (action === 'namespace') {
            await second.withCacheNamespace('run', async () => second.getCache());
          }
        } finally {
          first.enableCache();
        }
        expect(second.isCacheEnabled()).toBe(true);

        await second.withCacheNamespace('run', () => second.getCache().set('result', 'saved'));
        await second.getCache().disconnect();

        const { second: fresh } = await loadCopies();
        await fresh.withCacheNamespace('run', async () => {
          expect(await fresh.getCache().get('result')).toBe('saved');
        });
        await fresh.getCache().disconnect();
      } finally {
        restore();
        removeTempDir(directory);
      }
    },
  );

  it('keeps responses cached by an enabled scope when the default is restored', async () => {
    const directory = createTempDir();
    const restore = mockProcessEnv({
      PROMPTFOO_CACHE_TYPE: 'disk',
      PROMPTFOO_CACHE_PATH: directory,
      PROMPTFOO_CACHE_ENABLED: 'true',
    });
    try {
      const { first, second } = await loadCopies();
      const fetch = () => second.fetchWithCache('https://example.test/enabled');
      send.mockImplementation(async () => Response.json('answer'));
      first.disableCache();
      try {
        expect((await first.withCacheEnabled(true, fetch)).cached).toBe(false);
        expect((await first.withCacheEnabled(true, fetch)).cached).toBe(true);
      } finally {
        first.enableCache();
      }
      expect((await fetch()).cached).toBe(true);
      expect(send).toHaveBeenCalledOnce();
      await second.getCache().disconnect();
    } finally {
      restore();
      removeTempDir(directory);
    }
  });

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
        expect(disabled.shouldReadCache).toBe(false);
        expect(disabled.shouldWriteCache).toBe(false);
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

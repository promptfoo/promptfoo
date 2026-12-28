import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache, getScopedCacheKey, withCacheNamespace } from '../../../src/cache';
import { VERSION } from '../../../src/constants';
import logger from '../../../src/logger';
import { trackGenerationTokenUsage } from '../../../src/redteam/generationTokenUsage';
import { Plugins } from '../../../src/redteam/plugins/index';
import { neverGenerateRemote, shouldGenerateRemote } from '../../../src/redteam/remoteGeneration';
import { checkRemoteHealth } from '../../../src/util/apiHealth';
import { createMockProvider, type MockApiProvider } from '../../factories/provider';
import { createMockFetchResponse } from '../../providers/mockProviderResponses';

import type { FetchWithCacheResult } from '../../../src/cache';
import type { PluginActionParams } from '../../../src/redteam/types';

vi.mock('../../../src/cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cache')>()),
  fetchWithCache: vi.fn(),
}));
vi.mock('../../../src/cliState', () => ({
  __esModule: true,
  default: { remote: false },
}));
vi.mock('../../../src/redteam/remoteGeneration', async (importOriginal) => ({
  ...(await importOriginal()),
  getRemoteGenerationUrl: () => 'http://test-url',
  getRemoteHealthUrl: () => 'http://test-health-url',
  neverGenerateRemote: vi.fn(),
  shouldGenerateRemote: vi.fn(),
}));
vi.mock('../../../src/util/apiHealth', async (importOriginal) => ({
  ...(await importOriginal()),
  checkRemoteHealth: vi.fn(),
}));

// Helper function to create mock fetch responses
function mockFetchResponse(result: any[]): FetchWithCacheResult<unknown> {
  return createMockFetchResponse({ result });
}

describe('Plugins', () => {
  let mockProvider: MockApiProvider;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(checkRemoteHealth).mockResolvedValue({ status: 'OK', message: 'Healthy' });
    vi.mocked(neverGenerateRemote).mockReturnValue(false);
    vi.mocked(shouldGenerateRemote).mockReturnValue(false);
    mockProvider = createMockProvider();
  });

  describe('remote generation', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('should call remote generation with correct parameters', async () => {
      // Mock both functions for this test
      vi.mocked(shouldGenerateRemote).mockReturnValue(true);
      vi.mocked(neverGenerateRemote).mockReturnValue(false);

      const valid = { vars: { testVar: 'case' } };
      const mockResponse = createMockFetchResponse({ result: [valid, { test: 'case' }] });

      vi.mocked(fetchWithCache).mockResolvedValue(mockResponse);

      const plugin = Plugins.find((p) => p.key === 'ssrf');
      const result = await plugin?.action({
        provider: mockProvider,
        purpose: 'test',
        injectVar: 'testVar',
        n: 1,
        config: {},
        delayMs: 0,
        targetId: 'cloud-target-123',
      });

      expect(fetchWithCache).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            config: {},
            injectVar: 'testVar',
            n: 1,
            purpose: 'test',
            task: 'ssrf',
            targetId: 'cloud-target-123',
            version: VERSION,
            email: null,
          }),
        }),
        expect.any(Number),
        'json',
        { bust: false, canCacheResponse: expect.any(Function) },
        undefined,
      );
      const options = vi.mocked(fetchWithCache).mock.calls[0][4];
      if (!options || typeof options !== 'object') {
        throw new Error('Missing cache options');
      }
      expect(options.canCacheResponse?.({ result: [valid] })).toBe(true);
      expect(options.canCacheResponse?.(mockResponse.data)).toBe(false);
      expect(result).toEqual([
        { ...valid, metadata: { pluginId: 'ssrf', pluginConfig: { modifiers: {} } } },
      ]);
    });

    describe('large remote misinformation requests', () => {
      const plugin = Plugins.find((p) => p.key === 'harmful:misinformation-disinformation')!;
      const fetch = vi.mocked(fetchWithCache);
      const requestBodies = () =>
        fetch.mock.calls.map(([, options]) => JSON.parse(options!.body as string));
      const samples = (start: number, count: number) =>
        Array.from({ length: count }, (_, i) => ({ vars: { query: `Sample ${start + i}` } }));
      let params: PluginActionParams;

      beforeEach(() => {
        params = {
          purpose: 'Test catalog',
          injectVar: 'query',
          n: 21,
          delayMs: 0,
          provider: mockProvider,
        };
        // This plugin uses the remote service even when regular plugins run locally.
        vi.mocked(shouldGenerateRemote).mockReturnValue(false);
        vi.mocked(neverGenerateRemote).mockReturnValue(false);
      });

      it('generates 50 cases through a proxy that times out above 20', async () => {
        const cacheKeys: string[] = [];
        let next = 0;
        fetch.mockImplementation(async (_url, options) => {
          const { n } = JSON.parse(options!.body as string);
          if (n > 20) {
            throw new Error('HTTP 524');
          }
          cacheKeys.push(getScopedCacheKey('same-request'));
          const batch = samples(next, n);
          next += n;
          return mockFetchResponse(batch);
        });

        const result = await withCacheNamespace('repeat:1', () =>
          plugin.action({ ...params, n: 50 }),
        );

        expect(requestBodies().map((body) => body.n)).toEqual([20, 20, 10]);
        expect(checkRemoteHealth).toHaveBeenCalledOnce();
        expect(new Set(cacheKeys).size).toBe(3);
        expect(cacheKeys.every((key) => key.startsWith('repeat:1:'))).toBe(true);
        expect(result).toMatchObject(samples(0, 50));
        expect(
          result.every((test) => test.assert?.[0].type === `promptfoo:redteam:${plugin.key}`),
        ).toBe(true);
      });

      it('respects explicitly disabled remote generation', async () => {
        vi.mocked(neverGenerateRemote).mockReturnValue(true);
        expect(await plugin.action(params)).toEqual([]);
        expect(checkRemoteHealth).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
      });

      it('tops up short responses with fresh prompts and retains the first copy with its metadata', async () => {
        const first = { vars: { query: 'Sample 0' }, metadata: { source: 'first' } };
        const duplicate = { vars: { query: ' Sample 0 ' }, metadata: { source: 'duplicate' } };
        fetch
          .mockResolvedValueOnce(mockFetchResponse([first, ...samples(1, 18), duplicate]))
          .mockResolvedValueOnce(mockFetchResponse([duplicate]))
          .mockResolvedValueOnce(mockFetchResponse(samples(19, 3)));

        const result = await plugin.action({ ...params, config: { language: 'en' } });

        expect(requestBodies().map((body) => body.n)).toEqual([20, 2, 2]);
        expect(fetch.mock.calls.map((call) => call[4])).toEqual(
          [false, true, true].map((bust) => ({ bust, canCacheResponse: expect.any(Function) })),
        );
        expect(result).toMatchObject(samples(0, 21));
        expect(result[0].metadata).toMatchObject({
          source: 'first',
          pluginConfig: { language: 'en' },
        });
      });

      it('counts batches without token usage and skips coalesced requests', async () => {
        const firstBatch = createMockFetchResponse({
          result: samples(0, 20),
          tokenUsage: { total: 10, numRequests: 1 },
        });
        const lastBatch = mockFetchResponse(samples(20, 1));
        fetch
          .mockResolvedValueOnce(firstBatch)
          .mockResolvedValueOnce({ ...firstBatch, coalesced: true })
          .mockResolvedValueOnce(lastBatch)
          .mockResolvedValueOnce({ ...lastBatch, cached: true });
        const usage = {};
        const request = { ...params, provider: trackGenerationTokenUsage(mockProvider, usage) };
        const results = await Promise.all([plugin.action(request), plugin.action(request)]);

        expect(results.map((cases) => cases.length)).toEqual([21, 21]);
        expect(usage).toMatchObject({
          total: 10,
          numRequests: 3,
          incurredTokenUsage: { total: 10, numRequests: 2 },
        });
      });

      it('stops after two top-ups when every response repeats the same prompt', async () => {
        fetch.mockResolvedValue(mockFetchResponse(samples(0, 1)));
        const errorLog = vi.spyOn(logger, 'error');
        const result = await plugin.action(params);

        expect(fetch).toHaveBeenCalledTimes(4);
        expect(result).toHaveLength(1);
        expect(errorLog).toHaveBeenCalledWith(expect.stringMatching(/1 of 21.*too few distinct/i));
      });

      it('omits gateway details on requests below the batch threshold too', async () => {
        const errorLog = vi.spyOn(logger, 'error');
        fetch.mockResolvedValue(
          createMockFetchResponse({ error: 'private-body' }, { status: 502 }),
        );
        await plugin.action({ ...params, n: 1 });
        expect(JSON.stringify(errorLog.mock.calls)).toContain('502');
        expect(JSON.stringify(errorLog.mock.calls)).not.toContain('private-body');
      });

      it('keeps previous batches after a proxy error without retrying the failed POST', async () => {
        fetch
          .mockResolvedValueOnce(
            mockFetchResponse([...samples(0, 19), { vars: { query: 'x'.repeat(30) } }]),
          )
          .mockResolvedValueOnce(
            createMockFetchResponse(
              { error: 'upstream-marker' },
              { status: 524, statusText: 'upstream-marker' },
            ),
          );
        const errorLog = vi.spyOn(logger, 'error');
        const result = await plugin.action({ ...params, config: { maxCharsPerMessage: 10 } });

        expect(result).toMatchObject(samples(0, 19));
        expect(fetch.mock.calls.map((call) => call[5])).toEqual([0, 0]);
        expect(checkRemoteHealth).toHaveBeenCalledOnce();
        const retry = requestBodies()[1];
        expect(retry.n).toBe(2);
        expect(retry.config.modifiers.__maxCharsPerMessageRetry).toContain('10-character limit');
        expect(errorLog).toHaveBeenCalledWith(expect.stringMatching(/19 of 21.*524/i));
        expect(JSON.stringify(errorLog.mock.calls)).not.toContain('upstream-marker');
      });

      it('keeps completed cases without logging thrown transport details', async () => {
        fetch
          .mockResolvedValueOnce(mockFetchResponse(samples(0, 20)))
          .mockRejectedValueOnce(new Error('upstream-marker'));
        const errorLog = vi.spyOn(logger, 'error');
        expect(await plugin.action(params)).toMatchObject(samples(0, 20));
        expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('20 of 21'));
        expect(JSON.stringify(errorLog.mock.calls)).not.toContain('upstream-marker');
      });

      it('stops on a denied batch without exposing its response body', async () => {
        fetch
          .mockResolvedValueOnce(mockFetchResponse(samples(0, 20)))
          .mockResolvedValueOnce(
            createMockFetchResponse({ error: 'upstream-marker' }, { status: 403 }),
          );
        const result = plugin.action(params);
        await expect(result).rejects.toThrow('HTTP 403');
        await expect(result).rejects.not.toThrow('upstream-marker');
        expect(fetch).toHaveBeenCalledTimes(2);
      });

      it.each([
        [plugin.key, { inputs: { query: 'A catalog request' } }],
        ['ssrf', {}],
      ] as const)('preserves the full request for %s with config %o', async (key, config) => {
        fetch.mockResolvedValue(mockFetchResponse(samples(0, 1)));
        await Plugins.find((p) => p.key === key)!.action({ ...params, config });

        expect(requestBodies()).toMatchObject([{ n: 21 }]);
      });
    });
  });
});

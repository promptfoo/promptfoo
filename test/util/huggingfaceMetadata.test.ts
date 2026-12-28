import { afterEach, expect, it, vi } from 'vitest';
import { withCacheEnabled, withCacheNamespace } from '../../src/cache';
import { fetchWithRetries } from '../../src/util/fetch/index';
import { getHuggingFaceMetadata } from '../../src/util/huggingfaceMetadata';

vi.mock('../../src/util/fetch/index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/fetch/index')>()),
  fetchWithRetries: vi.fn(),
}));

afterEach(() => vi.resetAllMocks());

it('observes revision changes between metadata reads with caching enabled', async () => {
  vi.mocked(fetchWithRetries)
    .mockResolvedValueOnce(Response.json({ sha: 'before', lastModified: '2026-01-01' }))
    .mockResolvedValueOnce(Response.json({ sha: 'after', lastModified: '2026-01-02' }));

  await withCacheNamespace('huggingface-revision-change', () =>
    withCacheEnabled(true, async () => {
      const before = await getHuggingFaceMetadata('hf://owner/repo');
      const after = await getHuggingFaceMetadata('hf://owner/repo');
      expect(before?.sha).toBe('before');
      expect(after?.sha).toBe('after');
      expect(fetchWithRetries).toHaveBeenCalledTimes(2);
    }),
  );
});

it('does not mask a failed metadata refresh with an earlier cached revision', async () => {
  vi.mocked(fetchWithRetries)
    .mockResolvedValueOnce(Response.json({ sha: 'before' }))
    .mockResolvedValueOnce(new Response('unavailable', { status: 503 }));

  await withCacheNamespace('huggingface-revision-error', () =>
    withCacheEnabled(true, async () => {
      await getHuggingFaceMetadata('hf://owner/repo');
      await expect(getHuggingFaceMetadata('hf://owner/repo')).rejects.toThrow();
      expect(fetchWithRetries).toHaveBeenCalledTimes(2);
    }),
  );
});

import { afterEach, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import { HuggingfaceSentenceSimilarityProvider } from '../../src/providers/huggingface';
import { createMockFetchResponse } from './mockProviderResponses';

vi.mock('../../src/cache', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithCache: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());
it('preserves completed upstream errors when cancellation arrives at completion', async () => {
  for (const provider of [new HuggingfaceSentenceSimilarityProvider('fixture')]) {
    const controller = new AbortController();
    vi.mocked(fetchWithCache).mockImplementation(async () => {
      controller.abort(new Error('pause'));
      return createMockFetchResponse(
        { error: 'Model unavailable' },
        { status: 503, statusText: 'Unavailable' },
      );
    });
    await expect(
      provider.callSimilarityApi('reference', 'prompt', { abortSignal: controller.signal }),
    ).resolves.toMatchObject({ error: expect.stringContaining('Model unavailable') });
  }
});

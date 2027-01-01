import { afterEach, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import { HuggingfaceSentenceSimilarityProvider } from '../../src/providers/huggingface';
import { createMockFetchResponse } from './mockProviderResponses';

vi.mock('../../src/cache', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithCache: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());
it.each(['before', 'during', 'late'])(
  'rejects native similarity cancellation %s transport',
  async (stage) => {
    const controller = new AbortController();
    vi.mocked(fetchWithCache).mockImplementation(async (_url, options) => {
      expect(options?.signal).toBe(controller.signal);
      controller.abort(new Error('stop similarity'));
      if (stage === 'during') {
        throw controller.signal.reason;
      }
      return createMockFetchResponse([0.9]);
    });
    if (stage === 'before') {
      controller.abort(new Error('stop similarity'));
    }
    await expect(
      new HuggingfaceSentenceSimilarityProvider('fixture').callSimilarityApi(
        'reference',
        'output',
        { abortSignal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'stop similarity' });
    expect(fetchWithCache).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
  },
);

it.each(['transport', 'API'])('preserves a concurrent %s error', async (source) => {
  const controller = new AbortController();
  vi.mocked(fetchWithCache).mockImplementation(async () => {
    controller.abort();
    if (source === 'transport') {
      throw new SyntaxError('Invalid response');
    }
    return createMockFetchResponse({ error: 'Invalid response' }, { status: 503 });
  });
  const provider = new HuggingfaceSentenceSimilarityProvider('fixture');
  await expect(
    provider.callSimilarityApi('reference', 'output', { abortSignal: controller.signal }),
  ).resolves.toMatchObject({ error: expect.stringContaining('Invalid response') });
});

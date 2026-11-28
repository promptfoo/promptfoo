import { afterEach, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import { HuggingfaceSentenceSimilarityProvider } from '../../src/providers/huggingface';

vi.mock('../../src/cache', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithCache: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());
it('retains an unrelated transport failure when cancellation happens concurrently', async () => {
  const controller = new AbortController();
  vi.mocked(fetchWithCache).mockImplementation(async () => {
    controller.abort(new Error('pause'));
    throw new SyntaxError('independent JSON parse failure');
  });
  const provider = new HuggingfaceSentenceSimilarityProvider('fixture');
  await expect(
    provider.callSimilarityApi('reference', 'prompt', { abortSignal: controller.signal }),
  ).resolves.toMatchObject({ error: expect.stringContaining('independent JSON parse failure') });
});

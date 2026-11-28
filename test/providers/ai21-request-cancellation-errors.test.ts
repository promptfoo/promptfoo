import { afterEach, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import { AI21ChatCompletionProvider } from '../../src/providers/ai21';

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
  const provider = new AI21ChatCompletionProvider('jamba-mini', {
    config: { apiKey: 'fixture-key' },
  });
  await expect(
    provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
  ).resolves.toMatchObject({ error: expect.stringContaining('independent JSON parse failure') });
});

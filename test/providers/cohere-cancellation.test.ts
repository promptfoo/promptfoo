import { afterEach, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import { CohereChatCompletionProvider } from '../../src/providers/cohere';
import { createMockFetchResponse } from './mockProviderResponses';

vi.mock('../../src/cache', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithCache: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());
it.each(['command-r', 'command-a-plus-05-2026'])(
  '%s propagates cancellation through its chat route',
  async (model) => {
    for (const stage of ['before', 'during', 'late']) {
      vi.mocked(fetchWithCache).mockReset();
      const controller = new AbortController();
      vi.mocked(fetchWithCache).mockImplementation(async (_url, options) => {
        expect(options?.signal).toBe(controller.signal);
        controller.abort(new Error('stop Cohere'));
        if (stage === 'during') {
          throw controller.signal.reason;
        }
        return createMockFetchResponse({
          text: 'late',
          message: { content: [{ type: 'text', text: 'late' }] },
        });
      });
      if (stage === 'before') {
        controller.abort(new Error('stop Cohere'));
      }
      const provider = new CohereChatCompletionProvider(model, {
        config: { apiKey: 'fixture-key' },
      });
      await expect(
        provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError', message: 'stop Cohere' });
      expect(fetchWithCache).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
    }
  },
);

it.each(['command-r', 'command-a-plus-05-2026'])(
  '%s preserves unrelated failures during cancellation',
  async (model) => {
    const controller = new AbortController();
    vi.mocked(fetchWithCache).mockImplementation(async () => {
      controller.abort(new Error('pause'));
      throw new SyntaxError('independent JSON parse failure');
    });
    const provider = new CohereChatCompletionProvider(model, { config: { apiKey: 'fixture-key' } });
    await expect(
      provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
    ).resolves.toMatchObject({ error: expect.stringContaining('independent JSON parse failure') });
  },
);

import { afterEach, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import {
  HuggingfaceTextClassificationProvider,
  HuggingfaceTextGenerationProvider,
  HuggingfaceTokenExtractionProvider,
} from '../../src/providers/huggingface';
import { createMockFetchResponse } from './mockProviderResponses';

vi.mock('../../src/cache', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithCache: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());
const providers = () => [
  new HuggingfaceTextGenerationProvider('fixture', { config: { apiKey: 'fixture-key' } }),
  new HuggingfaceTextGenerationProvider('fixture', {
    config: { apiKey: 'fixture-key', chatCompletion: true },
  }),
  new HuggingfaceTextClassificationProvider('fixture'),
  new HuggingfaceTokenExtractionProvider('fixture'),
];
it.each(['before', 'during'])(
  'cancels generation, delegated chat and classification %s transport',
  async (stage) => {
    for (const provider of providers()) {
      vi.mocked(fetchWithCache).mockReset();
      const controller = new AbortController();
      vi.mocked(fetchWithCache).mockImplementation(async (_url, options) => {
        expect(options?.signal).toBe(controller.signal);
        controller.abort(new Error('stop inference'));
        throw controller.signal.reason;
      });
      if (stage === 'before') {
        controller.abort(new Error('stop inference'));
      }
      await expect(
        provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError', message: 'stop inference' });
      expect(fetchWithCache).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
      if ('cleanup' in provider) {
        await provider.cleanup();
      }
    }
  },
);
it.each([HuggingfaceTextClassificationProvider, HuggingfaceTokenExtractionProvider])(
  'passes grader cancellation directly to %s',
  async (Provider) => {
    const controller = new AbortController();
    vi.mocked(fetchWithCache).mockImplementation(async (_url, options) => {
      expect(options?.signal).toBe(controller.signal);
      controller.abort(new Error('stop grading'));
      return createMockFetchResponse([]);
    });
    await expect(
      new Provider('fixture').callClassificationApi('prompt', { abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'stop grading' });
  },
);

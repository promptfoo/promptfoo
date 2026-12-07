import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import {
  HuggingfaceFeatureExtractionProvider,
  HuggingfaceSentenceSimilarityProvider,
  HuggingfaceTextClassificationProvider,
  HuggingfaceTextGenerationProvider,
  HuggingfaceTokenExtractionProvider,
} from '../../src/providers/huggingface';
import {
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../src/util/tokenUsageUtils';

vi.mock('../../src/cache', () => ({ fetchWithCache: vi.fn() }));
vi.mock('../../src/providers/openai/chat', () => ({ OpenAiChatCompletionProvider: class {} }));

afterEach(() => vi.resetAllMocks());

const cases = [
  {
    name: 'text generation',
    data: [{ generated_text: 'answer' }],
    invoke: () => new HuggingfaceTextGenerationProvider('fixture/model').callApi('hello'),
  },
  {
    name: 'text classification',
    data: [{ label: 'positive', score: 0.9 }],
    invoke: () =>
      new HuggingfaceTextClassificationProvider('fixture/model').callClassificationApi('hello'),
  },
  {
    name: 'text classification adapter',
    data: [{ label: 'positive', score: 0.9 }],
    invoke: () => new HuggingfaceTextClassificationProvider('fixture/model').callApi('hello'),
  },
  {
    name: 'feature extraction',
    data: [0.1, 0.2],
    invoke: () =>
      new HuggingfaceFeatureExtractionProvider('fixture/model').callEmbeddingApi('hello'),
  },
  {
    name: 'sentence similarity',
    data: [0.9],
    invoke: () =>
      new HuggingfaceSentenceSimilarityProvider('fixture/model').callSimilarityApi(
        'hello',
        'hello',
      ),
  },
  {
    name: 'token extraction',
    data: [{ entity: 'B-PER', score: 0.9 }],
    invoke: () =>
      new HuggingfaceTokenExtractionProvider('fixture/model').callClassificationApi('Alice'),
  },
  {
    name: 'token extraction adapter',
    data: [{ entity: 'B-PER', score: 0.9 }],
    invoke: () => new HuggingfaceTokenExtractionProvider('fixture/model').callApi('Alice'),
  },
];

describe.each(cases)('Hugging Face cache provenance: $name', ({ data, invoke }) => {
  it.each([true, false])('preserves cached=%s through response normalization', async (cached) => {
    vi.mocked(fetchWithCache).mockResolvedValue({
      data,
      cached,
      status: 200,
      statusText: 'OK',
      headers: {},
    });

    const response = await invoke();
    expect(response).toMatchObject({ cached });

    const usage = createEmptyTokenUsage();
    accumulateResponseTokenUsage(usage, response);
    const incurredUsage = usage.incurredTokenUsage ?? usage;
    expect(incurredUsage.numRequests ?? 0).toBe(cached ? 0 : 1);
    expect(usage.numRequests).toBe(1);
    expect(response.error).toBeUndefined();
  });
});

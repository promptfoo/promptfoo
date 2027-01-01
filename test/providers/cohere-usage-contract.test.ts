import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import { CohereChatCompletionProvider } from '../../src/providers/cohere';
import { createMockFetchResponse } from './mockProviderResponses';

vi.mock('../../src/cache', () => ({ fetchWithCache: vi.fn() }));
afterEach(() => vi.resetAllMocks());

const tokens = { input_tokens: 71, output_tokens: 198 };
const billed_units = { input_tokens: 5, output_tokens: 198 };
const token_count = { prompt_tokens: 5, response_tokens: 2, total_tokens: 10 };
const billed = { input_tokens: 5, output_tokens: 2 };

describe.each([false, true])('Cohere v1 usage (cached: %s)', (cached) => {
  it.each([
    [{ meta: { tokens, billed_units } }, 71, 198, 269],
    [{ meta: { billed_units } }, 5, 198, 203],
    [{ token_count }, 5, 2, 10],
    [{ token_count, meta: { tokens } }, 5, 2, 10],
    [{ meta: { tokens: { input_tokens: 0, output_tokens: 0 }, billed_units } }, 0, 0, 0],
    [{ meta: { tokens: { input_tokens: 3 }, billed_units } }, 3, 0, 3],
    [{ meta: { tokens: {}, billed_units } }, 0, 0, 0],
    [{ meta: { tokens: null, billed_units: billed } }, 5, 2, 7],
    [{ token_count: {}, meta: { tokens: billed } }, 0, 0, 0],
    [{ token_count: null, meta: { tokens: billed } }, 5, 2, 7],
    [{ meta: null }, 0, 0, 0],
    [{}, 0, 0, 0],
    [{ meta: { tokens: { input_tokens: '7', output_tokens: -1 } } }, 0, 0, 0],
    [{ meta: { billed_units: { input_tokens: 0.5, output_tokens: 2 } } }, 0, 2, 2],
  ] as const)('reads a single source from %j', async (fields, prompt, completion, total) => {
    const data = { text: 'answer', ...fields };
    const original = structuredClone(data);
    vi.mocked(fetchWithCache).mockResolvedValue(createMockFetchResponse(data, { cached }));
    const provider = new CohereChatCompletionProvider('command-a-03-2025', {
      config: { apiKey: 'fixture-only' },
    });
    expect(await provider.callApi('hello')).toEqual({
      output: 'answer',
      cached,
      tokenUsage: { prompt, completion, total, cached: cached ? total : 0, numRequests: 1 },
    });
    expect(data).toEqual(original);
    const [url, , , , bypass] = vi.mocked(fetchWithCache).mock.calls[0];
    expect(url).toBe('https://api.cohere.ai/v1/chat');
    expect(bypass).toBe(true);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache } from '../../src/cache';
import logger from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import { AI21ChatCompletionProvider } from '../../src/providers/ai21';
import { fetchWithRetries } from '../../src/util/fetch/index';
import { createChatCompletion } from '../factories/literalFixtures';
import { mockProcessEnv } from '../util/utils';

vi.mock('../../src/util/fetch/index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/fetch/index')>()),
  fetchWithRetries: vi.fn(),
}));

describe('AI21 chat', () => {
  const fetch = vi.mocked(fetchWithRetries);
  let restoreEnv: () => void;

  beforeEach(() => {
    restoreEnv = mockProcessEnv({ AI21_API_KEY: 'ambient-key', AI21_API_BASE_URL: undefined });
  });

  afterEach(async () => {
    restoreEnv();
    fetch.mockReset();
    vi.restoreAllMocks();
    await clearCache();
  });

  it('warns about unknown model names', () => {
    const warn = vi.spyOn(logger, 'warn');
    new AI21ChatCompletionProvider('unknown-model');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unknown-model'));
  });

  it('rejects requests without a credential', async () => {
    mockProcessEnv({ AI21_API_KEY: undefined });
    const provider = new AI21ChatCompletionProvider('jamba-mini');
    await expect(provider.callApi('prompt')).rejects.toThrow('AI21 API key is not set');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves explicit zero options on authenticated custom gateway requests', async () => {
    fetch.mockResolvedValueOnce(Response.json(createChatCompletion()));
    const provider = await loadApiProvider('ai21:jamba-mini', {
      options: {
        config: {
          apiBaseUrl: 'https://gateway.example',
          apiKey: 'config-key',
          top_p: 0,
          max_tokens: 0,
        },
      },
    });
    await provider.callApi('prompt');
    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe('https://gateway.example/chat/completions');
    expect(new Headers(request?.headers).get('authorization')).toBe('Bearer config-key');
    expect(JSON.parse(request?.body as string)).toMatchObject({
      model: 'jamba-mini',
      messages: [{ role: 'user', content: 'prompt' }],
      top_p: 0,
      max_tokens: 0,
    });
  });

  it.each(['answer', ''])(
    'returns the priced completion %j to both callers of an identical request',
    async (content) => {
      fetch.mockResolvedValueOnce(Response.json(createChatCompletion(content, 10, 3, 7)));
      const call = () => new AI21ChatCompletionProvider('jamba-mini').callApi('prompt');
      const [first, second] = await Promise.all([call(), call()]);
      expect(first).toMatchObject({
        output: content,
        cached: false,
        cost: expect.closeTo(0.0000034, 12),
      });
      expect(first.error).toBeUndefined();
      expect(first.tokenUsage).toEqual({ total: 10, prompt: 3, completion: 7 });
      expect(second.output).toBe(content);
      expect(second.cost).toBe(first.cost);
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, request] = fetch.mock.calls[0];
      expect(url).toBe('https://api.ai21.com/studio/v1/chat/completions');
      expect(new Headers(request?.headers).get('authorization')).toBe('Bearer ambient-key');
    },
  );

  it('reports an upstream model rejection', async () => {
    fetch.mockResolvedValueOnce(Response.json({ error: 'Bad model' }, { status: 400 }));
    const result = await new AI21ChatCompletionProvider('jamba-mini').callApi('prompt');
    expect(result.error).toContain('API call error: Bad model');
  });
  it.each([
    null,
    { choices: [] },
    { choices: [{ message: {} }] },
    { choices: [{ message: { content: null } }] },
    { choices: [{ message: { content: 0 } }] },
    { choices: [{ message: { content: false } }] },
    { choices: [{ message: { content: { text: 'invalid' } } }] },
  ])('rejects malformed response %j', async (data) => {
    fetch.mockResolvedValueOnce(Response.json(data));
    const result = await new AI21ChatCompletionProvider('jamba-mini').callApi('prompt');
    expect(result.error).toContain('Malformed response data');
    expect(result.output).toBeUndefined();
  });
});

it('keeps mutable prices independent across model aliases', () => {
  const costs = AI21ChatCompletionProvider.AI21_CHAT_MODELS.map(({ cost }) => cost);
  expect(new Set(costs).size).toBe(costs.length);
});

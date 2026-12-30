import { aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import logger from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import { AI21ChatCompletionProvider } from '../../src/providers/ai21';
import { createChatCompletion } from '../factories/literalFixtures';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { createMockFetchResponse } from './mockProviderResponses';
import { withCompletedCache } from './openai/shared';

describe('AI21 chat', () => {
  const send = mockHttp('AI21_');
  aroundEach(withCompletedCache);
  beforeEach(() => mockProcessEnv({ AI21_API_KEY: 'ambient-key' }));

  it.each(['transport', 'API'])('preserves a concurrent %s error', async (source) => {
    const controller = new AbortController();
    using fetchWithCache = vi.spyOn(cache, 'fetchWithCache');
    fetchWithCache.mockImplementation(async () => {
      controller.abort();
      if (source === 'transport') {
        throw new SyntaxError('Invalid response');
      }
      return createMockFetchResponse({ error: 'Invalid response' }, { status: 503 });
    });
    const provider = new AI21ChatCompletionProvider('jamba-mini', { config: { apiKey: 'test' } });
    await expect(
      provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
    ).resolves.toMatchObject({ error: expect.stringContaining('Invalid response') });
  });

  it('preserves a malformed completion when cancelled after reading the body', async () => {
    const controller = new AbortController();
    const response = Response.json({ detail: 'Invalid response' });
    const read = response.text.bind(response);
    response.text = async () => {
      const body = await read();
      controller.abort();
      return body;
    };
    send
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(Response.json(createChatCompletion()));
    const provider = new AI21ChatCompletionProvider('jamba-mini');

    await expect(
      provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
    ).resolves.toMatchObject({ error: expect.stringContaining('Invalid response') });
    await expect(provider.callApi('prompt')).resolves.toMatchObject({ cached: false });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each(['before', 'during', 'late'])('rejects cancellation %s transport', async (stage) => {
    const controller = new AbortController();
    using fetchWithCache = vi.spyOn(cache, 'fetchWithCache');
    fetchWithCache.mockImplementation(async (_url, options) => {
      expect(options?.signal).toBe(controller.signal);
      controller.abort(new Error('stop AI21'));
      if (stage === 'during') {
        throw controller.signal.reason;
      }
      return createMockFetchResponse({ choices: [{ message: { content: 'late response' } }] });
    });
    if (stage === 'before') {
      controller.abort(new Error('stop AI21'));
    }
    const provider = new AI21ChatCompletionProvider('jamba-mini', {
      config: { apiKey: 'fixture-key' },
    });
    await expect(
      provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'stop AI21' });
    expect(fetchWithCache).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
  });

  it('warns about unknown model names', () => {
    using warn = vi.spyOn(logger, 'warn');
    new AI21ChatCompletionProvider('unknown-model');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unknown-model'));
  });

  it('rejects requests without a credential', async () => {
    mockProcessEnv({ AI21_API_KEY: undefined });
    const provider = new AI21ChatCompletionProvider('jamba-mini');
    await expect(provider.callApi('prompt')).rejects.toThrow('AI21 API key is not set');
    expect(send).not.toHaveBeenCalled();
  });

  it('preserves explicit zero options on authenticated custom gateway requests', async () => {
    send.mockResolvedValueOnce(Response.json(createChatCompletion()));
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
    const [request] = send.mock.calls[0];
    expect(request.method).toBe('POST');
    expect(request.url).toBe('https://gateway.example/chat/completions');
    expect(request.headers.get('authorization')).toBe('Bearer config-key');
    expect(request.headers.get('content-type')).toBe('application/json');
    expect(await request.json()).toMatchObject({
      model: 'jamba-mini',
      messages: [{ role: 'user', content: 'prompt' }],
      top_p: 0,
      max_tokens: 0,
    });
  });

  it.each(['answer', ''])(
    'returns the priced completion %j to both callers of an identical request',
    async (content) => {
      send.mockResolvedValueOnce(Response.json(createChatCompletion(content, 10, 3, 7)));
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
      expect(send).toHaveBeenCalledOnce();
      const [request] = send.mock.calls[0];
      expect(request.url).toBe('https://api.ai21.com/studio/v1/chat/completions');
      expect(request.headers.get('authorization')).toBe('Bearer ambient-key');
    },
  );

  it('reports an upstream model rejection', async () => {
    send.mockResolvedValueOnce(Response.json({ error: 'Bad model' }, { status: 400 }));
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
    send.mockResolvedValueOnce(Response.json(data));
    const result = await new AI21ChatCompletionProvider('jamba-mini').callApi('prompt');
    expect(result.error).toContain('Malformed response data');
    expect(result.output).toBeUndefined();
  });
});

it('keeps mutable prices independent across model aliases', () => {
  const costs = AI21ChatCompletionProvider.AI21_CHAT_MODELS.map(({ cost }) => cost);
  expect(new Set(costs).size).toBe(costs.length);
});

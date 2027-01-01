import { aroundEach, describe, expect, it } from 'vitest';
import { loadApiProvider } from '../../src/providers';
import { LocalAiChatProvider, LocalAiCompletionProvider } from '../../src/providers/localai';
import { mockHttp } from './mockHttp';
import { holdRequest, withCompletedCache } from './openai/shared';

const http = mockHttp('LOCALAI_');
const request = () => http.mock.lastCall![0];
const host = 'http://localhost:1234/v1';
const model = 'served-model:q4:latest';
const messages = [{ role: 'user', content: 'hi' }];
const chat = { message: { content: 'answer' } };

aroundEach(withCompletedCache);
async function load(prefix: string, temperature?: number, scoped?: string, baseUrl = host) {
  const provider = await loadApiProvider('localai:' + prefix + model, {
    options: {
      id: 'custom-local-id',
      config: { temperature },
      env: { LOCALAI_BASE_URL: baseUrl, LOCALAI_TEMPERATURE: scoped },
    },
  });
  expect(provider.id()).toBe('custom-local-id');
  return provider;
}

describe.each([
  ['chat:', 'chat/completions', { messages }, chat, LocalAiChatProvider],
  ['completion:', 'completions', { prompt: 'hi' }, { text: 'answer' }, LocalAiCompletionProvider],
] as const)('LocalAI %s', (prefix, endpoint, prompt, choice, Provider) => {
  it.each([host, host + '/'])(
    'routes the full model name and favors explicit zero with base URL %s',
    async (baseUrl) => {
      http.mockResolvedValueOnce(Response.json({ choices: [choice] }));
      const provider = await load(prefix, 0, '0.9', baseUrl);
      expect(await provider.callApi('hi')).toMatchObject({ output: 'answer', cached: false });
      expect(await provider.callApi('hi')).toMatchObject({ output: 'answer', cached: true });
      expect(request().url).toBe(host + '/' + endpoint);
      expect(await request().json()).toEqual({ model, ...prompt, temperature: 0 });
    },
  );

  it.each([{ choices: [] }, { choices: [{ message: {} }] }, null])(
    'returns a malformed-response diagnostic for %j',
    async (data) => {
      http.mockResolvedValueOnce(Response.json(data));
      const result = await new Provider(model).callApi('hi');
      expect(request().url).toBe('http://localhost:8080/v1/' + endpoint);
      expect(result.error).toContain('Malformed response data');
    },
  );

  it('propagates cancellation to the active request', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const held = holdRequest(http);
    const call = new Provider(model).callApi('hi', undefined, { abortSignal: controller.signal });
    const signal = await held.started;
    expect(signal.aborted).toBe(false);
    controller.abort(reason);
    await expect(call).rejects.toBe(reason);
    expect(signal.aborted).toBe(true);
    expect(http).toHaveBeenCalledOnce();
  });

  it('rejects a late success when the caller bypasses the cache', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    http.mockImplementationOnce(async () => {
      controller.abort(reason);
      return Response.json({ choices: [choice] });
    });
    await expect(
      new Provider(model).callApi(
        'hi',
        { prompt: { raw: 'hi', label: 'hi' }, vars: {}, bustCache: true },
        { abortSignal: controller.signal },
      ),
    ).rejects.toBe(reason);
    expect(http).toHaveBeenCalledOnce();
  });

  it('checks cancellation before parsing the prompt or sending a request', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    controller.abort(reason);
    await expect(
      new Provider(model).callApi('- role: [', undefined, { abortSignal: controller.signal }),
    ).rejects.toBe(reason);
    expect(http).not.toHaveBeenCalled();
  });
});

it.each([
  ['0.42', 0.42],
  ['0', 0],
  [undefined, 0.7],
] as const)('defaults to chat with scoped LOCALAI_TEMPERATURE=%s', async (value, temperature) => {
  http.mockResolvedValueOnce(Response.json({ choices: [chat] }));
  const provider = await load('', undefined, value);
  expect((await provider.callApi('hi')).output).toBe('answer');
  expect(request().url).toBe(host + '/chat/completions');
  expect(await request().json()).toEqual({ model, messages, temperature });
});

it.each(['embedding:', 'embeddings:'])(
  'routes %s to the scoped vector endpoint',
  async (prefix) => {
    http.mockResolvedValueOnce(Response.json({ data: [{ embedding: [0.1, 0.2] }] }));
    const provider = await load(prefix, undefined, undefined, host + '///');
    expect(await provider.callEmbeddingApi!('hi')).toEqual({ embedding: [0.1, 0.2] });
    expect(request().url).toBe(host + '/embeddings');
    expect(await request().json()).toEqual({ model, input: 'hi' });
  },
);

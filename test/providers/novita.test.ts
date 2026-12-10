import { aroundEach, beforeEach, expect, it } from 'vitest';
import { loadApiProvider } from '../../src/providers';
import { createNovitaProvider } from '../../src/providers/novita';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';

const http = mockHttp('NOVITA_');
aroundEach(withCompletedCache);
beforeEach(() =>
  mockProcessEnv({
    OPENAI_API_KEY: 'unrelated',
    OPENAI_ORGANIZATION: 'unrelated',
    OPENAI_API_HOST: 'unrelated',
    OPENAI_API_BASE_URL: 'unrelated',
    OPENAI_BASE_URL: 'unrelated',
    CUSTOM_NOVITA_KEY: 'proxy-key',
  }),
);

const reply = {
  choices: [
    { message: { content: 'chat reply' }, text: 'completion reply', finish_reason: 'stop' },
  ],
  usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
};
const model = 'org/model:tag';
const base = 'https://api.novita.ai/openai/v1';

async function sent(path: string) {
  expect(http).toHaveBeenCalledOnce();
  const [request] = http.mock.calls[0];
  expect(request.url).toBe(base + path);
  expect(request.headers.get('authorization')).toBe('Bearer novita-key');
  expect(request.headers.has('openai-organization')).toBe(false);
  expect(JSON.stringify(Object.fromEntries(request.headers))).not.toContain('unrelated');
  return request.json();
}

it.each([
  ['', 'novita:chat:org/model:tag', '/chat/completions', 'chat reply'],
  ['chat:', 'novita:chat:org/model:tag', '/chat/completions', 'chat reply'],
  ['completion:', 'novita:completion:org/model:tag', '/completions', 'completion reply'],
])('loads novita:%s with its own key and text defaults', async (prefix, id, path, output) => {
  const provider = await loadApiProvider('novita:' + prefix + model);
  expect(provider.id()).toBe(id);
  await expect(provider.callApi('Hello')).rejects.toThrow('Novita API key is not set');
  expect(http).not.toHaveBeenCalled();

  mockProcessEnv({ NOVITA_API_KEY: 'novita-key' });
  http.mockResolvedValueOnce(Response.json(reply));
  expect(await provider.callApi('Hello')).toMatchObject({
    output,
    tokenUsage: { prompt: 4, completion: 3, total: 7 },
  });
  expect(await sent(path)).toMatchObject({ model, temperature: 1 });
});

it.each(['embedding', 'embeddings'])('loads novita:%s without text defaults', async (prefix) => {
  const provider = await loadApiProvider('novita:' + prefix + ':' + model);
  expect(provider.id()).toBe('novita:embedding:org/model:tag');
  expect((await provider.callEmbeddingApi!('Hello')).error).toContain('Novita API key');
  expect(http).not.toHaveBeenCalled();

  mockProcessEnv({ NOVITA_API_KEY: 'novita-key' });
  http.mockResolvedValueOnce(Response.json({ data: [{ embedding: [0.5] }] }));
  expect((await provider.callEmbeddingApi!('Hello')).embedding).toEqual([0.5]);
  const body = await sent('/embeddings');
  expect(body).toMatchObject({ model, input: 'Hello' });
  expect(body).not.toHaveProperty('temperature');
  expect(provider.config?.temperature).toBeUndefined();
});

it('sends legacy factory settings to a private proxy', async () => {
  const provider = createNovitaProvider('novita:model-name', {
    config: {
      id: 'configured-id',
      config: {
        apiBaseUrl: 'https://proxy.invalid/v1',
        apiKeyEnvar: 'CUSTOM_NOVITA_KEY',
        temperature: 0,
        max_tokens: 64,
      },
    },
  });
  expect(provider.id()).toBe('configured-id');
  http.mockResolvedValueOnce(Response.json(reply));
  expect((await provider.callApi('Hello')).output).toBe('chat reply');
  const [request] = http.mock.calls[0];
  expect(request.url).toBe('https://proxy.invalid/v1/chat/completions');
  expect(request.headers.get('authorization')).toBe('Bearer proxy-key');
  expect(await request.json()).toMatchObject({
    model: 'model-name',
    temperature: 0,
    max_tokens: 64,
  });
});

it.each([
  [401, 'Unauthorized', 'invalid_key', 'API error: 401 Unauthorized'],
  [
    429,
    'Too Many Requests',
    'rate_limit_exceeded',
    'Rate limit exceeded: HTTP 429 Too Many Requests',
  ],
] as const)(
  'reports a Novita HTTP %s without retrying when retries are disabled',
  async (status, statusText, code, error) => {
    http.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'Request rejected', code } },
        { status, statusText, headers: { 'retry-after-ms': '1' } },
      ),
    );
    const provider = await loadApiProvider('novita:model', {
      options: { config: { apiKey: 'key', maxRetries: 0 } },
    });
    expect((await provider.callApi('Hello')).error).toContain(error);
    expect(http).toHaveBeenCalledOnce();
  },
);

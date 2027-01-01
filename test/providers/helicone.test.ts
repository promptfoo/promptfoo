import { aroundEach, expect, it } from 'vitest';
import { loadApiProvider } from '../../src/providers';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';

import type { ApiProvider } from '../../src/types/providers';

const http = mockHttp('HELICONE_');
aroundEach(withCompletedCache);
const model = 'openai/gpt-4o';
async function send(provider: ApiProvider) {
  http.mockResolvedValueOnce(
    Response.json({
      choices: [{ message: { content: 'hello' } }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    }),
  );
  expect(await provider.callApi('Hi')).toMatchObject({
    output: 'hello',
    tokenUsage: { prompt: 5, completion: 2, total: 7 },
  });
  const [request] = http.mock.calls[0];
  return {
    url: request.url,
    authorization: request.headers.get('authorization'),
    body: await request.json(),
  };
}

it('sends a scoped Helicone key to the default gateway without persisting the key in config', async () => {
  mockProcessEnv({ HELICONE_API_KEY: 'ambient-key' });
  const provider = await loadApiProvider('helicone:' + model, {
    options: { env: { HELICONE_API_KEY: 'scoped-key' } },
  });
  expect(provider.id()).toBe('helicone-gateway:openai/gpt-4o');
  expect(provider.toString()).toContain('Helicone AI Gateway');
  expect(await send(provider)).toMatchObject({
    url: 'http://localhost:8080/ai/chat/completions',
    authorization: 'Bearer scoped-key',
    body: { model },
  });
  expect(JSON.stringify(provider.config)).not.toContain('scoped-key');
});

it('sends model, key and generation overrides through the named router', async () => {
  const provider = await loadApiProvider('helicone:other-model', {
    options: {
      config: {
        router: 'production',
        baseUrl: 'https://proxy.example',
        model,
        apiKey: 'config-key',
        temperature: 0.8,
        max_tokens: 500,
      },
      env: { HELICONE_API_KEY: 'scoped-key' },
    },
  });
  expect(provider.id()).toBe('helicone-gateway:production:openai/gpt-4o');
  expect(provider.toString()).toContain('proxy.example');
  expect(await send(provider)).toMatchObject({
    url: 'https://proxy.example/router/production/chat/completions',
    authorization: 'Bearer config-key',
    body: { model, temperature: 0.8, max_tokens: 500 },
  });
});

it.each([
  ['process-key', 'process-key'],
  [undefined, 'placeholder-api-key'],
])('uses %s from the environment for a self-hosted gateway', async (hostKey, expected) => {
  mockProcessEnv({
    HELICONE_API_KEY: hostKey,
    OPENAI_API_KEY: 'unrelated',
    OPENAI_API_BASE_URL: 'https://unrelated.example/v1',
  });
  const provider = await loadApiProvider('helicone:private/model:tag', {
    options: {
      id: 'helicone-fixture',
      config: { baseUrl: 'http://127.0.0.1:9000', router: 'fixture' },
    },
  });
  expect(provider.id()).toBe('helicone-fixture');
  expect(await send(provider)).toMatchObject({
    url: 'http://127.0.0.1:9000/router/fixture/chat/completions',
    authorization: `Bearer ${expected}`,
    body: { model: 'private/model:tag' },
  });
});

it('uses the named key in preference to the default gateway key', async () => {
  mockProcessEnv({ HELICONE_API_KEY: 'default-key', HELICONE_NAMED_KEY: 'named-key' });
  const provider = await loadApiProvider('helicone:' + model, {
    options: { config: { apiKeyEnvar: 'HELICONE_NAMED_KEY' } },
  });
  expect((await send(provider)).authorization).toBe('Bearer named-key');
});

it('rejects a missing named key before sending any default credential', async () => {
  mockProcessEnv({ HELICONE_API_KEY: 'default-key', HELICONE_NAMED_KEY: undefined });
  const provider = await loadApiProvider('helicone:' + model, {
    options: { config: { apiKeyEnvar: 'HELICONE_NAMED_KEY' } },
  });
  await expect(provider.callApi('Hi')).rejects.toThrow('HELICONE_NAMED_KEY');
  expect(http).not.toHaveBeenCalled();
});

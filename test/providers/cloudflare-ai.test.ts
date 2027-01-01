import { afterEach, expect, it } from 'vitest';
import { clearCache } from '../../src/cache';
import { callEmbeddingProvider } from '../../src/matchers/providers';
import { createCloudflareAiProvider } from '../../src/providers/cloudflare-ai';
import { loadApiProvider, loadApiProviders } from '../../src/providers/index';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';

const http = mockHttp('CLOUDFLARE_');
const model = '@cf/meta/llama:tag';
const chat = `cloudflare-ai:chat:${model}`;
const root = 'https://api.cloudflare.com/client/v4/accounts';
const config = { accountId: 'configured-account', apiKey: 'configured-secret' };
const usage = { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 };
const tokenUsage = { prompt: 8, completion: 3, total: 11, numRequests: 1 };
const chatReply = { choices: [{ message: { content: 'Chat reply' } }], usage };
afterEach(() => clearCache());

it('loads a configured chat target and sends model parameters without local settings', async () => {
  mockProcessEnv({ CLOUDFLARE_ACCOUNT_ID: 'ambient', CLOUDFLARE_API_KEY: 'ambient-key' });
  const localOptions = {
    ...config,
    accountIdEnvar: 'CLOUDFLARE_ACCOUNT_ID',
    apiKeyEnvar: 'CLOUDFLARE_API_KEY',
    headers: { 'X-Tenant': 'acme' },
    maxRetries: 0,
  };
  const parameters = {
    temperature: 0,
    max_tokens: 19,
    top_p: 0.9,
    seed: 42,
    repetition_penalty: 1.1,
    custom_param: 'value',
  };
  const [provider] = await loadApiProviders(
    [
      {
        [chat]: {
          config: {
            ...localOptions,
            ...parameters,
            tools: [{ type: 'function', function: { name: '{{tool}}' } }],
            functions: [{ name: '{{tool}}' }],
            response_format: { type: 'json_schema', json_schema: { name: '{{schema}}' } },
            seed: 11,
            passthrough: { seed: 42 },
          },
        },
      },
    ],
    { basePath: '/private/project' },
  );
  http.mockResolvedValueOnce(Response.json(chatReply));
  expect(provider.id()).toBe(chat);
  expect(
    await provider.callApi('Name a city', {
      prompt: { raw: 'Name a city', label: 'test' },
      vars: { tool: 'weather', schema: 'forecast' },
    }),
  ).toMatchObject({ output: 'Chat reply', tokenUsage });
  expect(http).toHaveBeenCalledOnce();
  const request = http.mock.calls[0][0];
  expect(request.url).toBe(`${root}/configured-account/ai/v1/chat/completions`);
  expect(request.method).toBe('POST');
  expect(request.headers.get('content-type')).toBe('application/json');
  expect(request.headers.get('authorization')).toBe('Bearer configured-secret');
  expect(request.headers.get('x-tenant')).toBe('acme');
  const body = await request.json();
  expect(body).toMatchObject({
    ...parameters,
    tools: [{ type: 'function', function: { name: 'weather' } }],
    functions: [{ name: 'weather' }],
    response_format: { type: 'json_schema', json_schema: { name: 'forecast' } },
    model,
    messages: [{ role: 'user', content: 'Name a city' }],
  });
  for (const name of [...Object.keys(localOptions), 'basePath', 'apiBaseUrl', 'passthrough']) {
    expect(body).not.toHaveProperty(name);
  }
});

const named = {
  accountIdEnvar: 'CLOUDFLARE_PROJECT_ACCOUNT',
  apiKeyEnvar: 'CLOUDFLARE_PROJECT_KEY',
};
const env = {
  CLOUDFLARE_ACCOUNT_ID: 'default-account',
  CLOUDFLARE_API_KEY: 'default-key',
  CLOUDFLARE_PROJECT_ACCOUNT: 'project-account',
  CLOUDFLARE_PROJECT_KEY: 'project-key',
};

it('routes legacy text completions with named credentials and additional model parameters', async () => {
  mockProcessEnv(env);
  const provider = await loadApiProvider(`cloudflare-ai:completion:${model}`, {
    options: {
      config: {
        ...named,
        temperature: 0.25,
        max_tokens: 17,
        response_format: { type: 'json_object' },
        custom_completion_param: 'value',
      },
    },
  });
  http.mockResolvedValueOnce(Response.json({ choices: [{ text: 'Completed text' }], usage }));
  expect(await provider.callApi('Continue here')).toMatchObject({
    output: 'Completed text',
    tokenUsage,
  });
  const request = http.mock.calls[0][0];
  expect(request.url).toBe(`${root}/project-account/ai/v1/completions`);
  expect(request.headers.get('authorization')).toBe('Bearer project-key');
  const body = await request.json();
  expect(body).toMatchObject({
    model,
    prompt: 'Continue here',
    temperature: 0.25,
    max_tokens: 17,
    response_format: { type: 'json_object' },
    custom_completion_param: 'value',
  });
  expect(body).not.toHaveProperty('accountIdEnvar');
  expect(body).not.toHaveProperty('apiKeyEnvar');
});

it('routes the plural embeddings alias with its input and model-specific parameters', async () => {
  mockProcessEnv(env);
  const embeddingModel = '@cf/baai/bge-base-en-v1.5';
  const provider = await loadApiProvider(`cloudflare-ai:embeddings:${embeddingModel}`, {
    options: { config: { ...named, pooling: 'mean' } },
  });
  http.mockResolvedValueOnce(
    Response.json({
      data: [{ embedding: [0.25, -0.5] }],
      usage: { prompt_tokens: 8, total_tokens: 8 },
    }),
  );
  expect(await callEmbeddingProvider(provider, 'Text to embed')).toMatchObject({
    embedding: [0.25, -0.5],
    tokenUsage: { prompt: 8, total: 8, numRequests: 1 },
  });
  const request = http.mock.calls[0][0];
  expect(request.url).toBe(`${root}/project-account/ai/v1/embeddings`);
  expect(request.headers.get('authorization')).toBe('Bearer project-key');
  const body = await request.json();
  expect(body).toMatchObject({ model: embeddingModel, input: 'Text to embed', pooling: 'mean' });
  expect(body).not.toHaveProperty('accountIdEnvar');
  expect(body).not.toHaveProperty('apiKeyEnvar');
});

it.each([
  [undefined, 'default-account', 'default-key'],
  [{ config: named }, 'project-account', 'project-key'],
] as const)('uses %s to select the account and token for chat', async (options, account, key) => {
  mockProcessEnv(env);
  const provider = createCloudflareAiProvider(chat, options);
  http.mockResolvedValueOnce(Response.json(chatReply));
  await provider.callApi('Which account?');
  const request = http.mock.calls[0][0];
  expect(request.url).toBe(`${root}/${account}/ai/v1/chat/completions`);
  expect(request.headers.get('authorization')).toBe(`Bearer ${key}`);
});

it('uses a custom endpoint and surfaces an API error in a successful HTTP response', async () => {
  const provider = createCloudflareAiProvider(chat, {
    id: 'selected',
    config: { ...config, apiBaseUrl: 'https://custom.example.test/v1' },
  });
  expect(provider.id()).toBe('selected');
  http.mockResolvedValueOnce(
    Response.json({ error: { type: 'invalid_request_error', message: 'Bad model' } }),
  );
  expect((await provider.callApi('Test')).error).toContain('invalid_request_error');
  const request = http.mock.calls[0][0];
  expect(request.url).toBe('https://custom.example.test/v1/chat/completions');
  expect(request.headers.get('authorization')).toBe('Bearer configured-secret');
  expect(await request.json()).not.toHaveProperty('apiBaseUrl');
});

it.each(['chat', 'completion', 'embedding'])(
  'identifies and serializes %s without the API key',
  (type) => {
    const id = `cloudflare-ai:${type}:${model}`;
    const provider = createCloudflareAiProvider(id, { config });
    expect(provider.id()).toBe(id);
    const json = JSON.stringify(provider);
    expect(json).not.toContain(config.apiKey);
    expect(JSON.parse(json)).toMatchObject({
      provider: 'cloudflare-ai',
      model,
      modelType: type,
      config: { apiKeyEnvar: 'CLOUDFLARE_API_KEY', apiBaseUrl: `${root}/configured-account/ai/v1` },
    });
  },
);

it.each([
  ['cloudflare-ai:chat:', config, 'Model name is required'],
  ['cloudflare-ai:unknown:model', config, 'Unknown Cloudflare AI model type: unknown'],
  [chat, { ...named, accountId: 'supplied' }, 'Cloudflare API token required'],
  [chat, { ...named, apiKey: 'supplied' }, 'Cloudflare account ID required'],
] as const)('rejects %s with %j', (id, options, message) => {
  expect(() => createCloudflareAiProvider(id, { config: options })).toThrow(message);
});

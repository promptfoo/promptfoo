import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { createEnvoyProvider } from '../../src/providers/envoy';
import { loadApiProvider, loadApiProviders } from '../../src/providers/index';
import { getProviderFactories } from '../../src/providers/registry';
import { mockHttp } from './mockHttp';

import type { ApiProvider } from '../../src/types/providers';

const http = mockHttp('OPENAI_');
const id = 'envoy:route:stable';
const selectKey = { apiKeyEnvar: 'ENVOY_TEST_KEY' };
const processUrl = 'https://process.example/v1//';
const processEndpoint = 'https://process.example/v1/chat/completions';
const suite = { ENVOY_API_BASE_URL: 'https://suite.example/v1/', ENVOY_TEST_KEY: 'suite-key' };
const scoped = {
  ENVOY_API_BASE_URL: 'https://provider.example/tenant//?token=x#section',
  ENVOY_TEST_KEY: 'provider-key',
};
const missing = 'requires a gateway URL';

beforeEach(() => {
  vi.stubEnv('ENVOY_API_BASE_URL', processUrl);
  vi.stubEnv('ENVOY_TEST_KEY', 'process-key');
  vi.stubEnv('MISSING_ENVOY_TEST_KEY', undefined);
  vi.stubEnv('OPENAI_API_KEY', 'ambient-openai');
  vi.stubEnv('OPENAI_API_BASE_URL', 'https://openai.example/custom');
  http.mockResolvedValueOnce(
    Response.json({
      choices: [{ message: { role: 'assistant', content: 'Reply' }, finish_reason: 'stop' }],
    }),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await clearCache();
});

async function send(provider: ApiProvider, endpoint: string, key: string | null) {
  expect((await provider.callApi('Hello')).output).toBe('Reply');
  expect(http).toHaveBeenCalledOnce();
  const [request] = http.mock.calls[0];
  const url = new URL(request.url);
  url.hash = '';
  expect(url.href).toBe(endpoint);
  expect(request.headers.get('authorization')).toBe(key === null ? null : 'Bearer ' + key);
  return request;
}

it.each([
  [scoped, suite, 'https://provider.example/tenant/v1/chat/completions?token=x', 'provider-key'],
  [undefined, suite, 'https://suite.example/v1/chat/completions', 'suite-key'],
  [undefined, undefined, processEndpoint, 'process-key'],
] as const)(
  'resolves provider %j and suite %j against the process gateway',
  async (env, suiteEnv, endpoint, key) => {
    const [p] = await loadApiProviders(
      [{ id, env, config: { ...selectKey, apiBaseUrl: undefined } }],
      { env: suiteEnv },
    );
    await send(p, endpoint, key);
  },
);

it('uses the registered native URL from the active suite', async () => {
  await cliState.withConfig(
    { env: { ENVOY_API_BASE_URL: 'https://registered.example' } },
    async () => {
      const [p] = await loadApiProviders([id]);
      await send(p, 'https://registered.example/v1/chat/completions', 'ambient-openai');
    },
  );
});

it('uses the explicit gateway path and key, preserving request options and the full model name', async () => {
  const [p] = await loadApiProviders(
    [
      {
        id,
        env: scoped,
        config: {
          ...selectKey,
          apiKey: 'explicit-key',
          apiBaseUrl: 'https://configured.example/custom/',
          headers: { 'X-Gateway': 'configured' },
          temperature: 0.25,
        },
      },
    ],
    { env: suite, basePath: '/private/project' },
  );
  const request = await send(
    p,
    'https://configured.example/custom/chat/completions',
    'explicit-key',
  );
  expect(request.headers.get('x-gateway')).toBe('configured');
  expect(await request.json()).toEqual({
    model: 'route:stable',
    messages: [{ role: 'user', content: 'Hello' }],
    max_tokens: 1024,
    temperature: 0.25,
  });
});

it('merges nested constructor options with suite credentials', async () => {
  const provider = createEnvoyProvider(id, {
    config: {
      id: 'configured-id',
      env: { ENVOY_API_BASE_URL: 'https://nested.example/', OPENAI_API_KEY: undefined },
    },
    env: { ...suite, OPENAI_API_KEY: 'suite-openai' },
  });
  expect(provider.id()).toBe('configured-id');
  await send(provider, 'https://nested.example/v1/chat/completions', 'suite-openai');
});

it('accepts a direct factory context and respects its empty URL mask', async () => {
  const factory = (await getProviderFactories(id)).find((entry) => entry.test(id))!;
  await expect(factory.create(id, {}, { env: { ENVOY_API_BASE_URL: '' } })).rejects.toThrow(
    missing,
  );
  const provider = await factory.create(
    id,
    {},
    { env: { ENVOY_API_BASE_URL: 'https://context.example', OPENAI_API_KEY: 'context-key' } },
  );
  await send(provider, 'https://context.example/v1/chat/completions', 'context-key');
});

it('rejects a missing named key before dispatch and allows header-only auth on opt-out', async () => {
  const config = { apiKeyEnvar: 'MISSING_ENVOY_TEST_KEY', headers: { 'x-api-key': 'header-key' } };
  const required = await loadApiProvider(id, { options: { config } });
  await expect(required.callApi('Hello')).rejects.toThrow('API key');
  expect(http).not.toHaveBeenCalled();
  const optional = await loadApiProvider(id, {
    options: { config: { ...config, apiKeyRequired: false } },
  });
  const request = await send(optional, processEndpoint, null);
  expect(request.headers.get('x-api-key')).toBe('header-key');
});

it.each([
  ['', null],
  [undefined, 'suite-key'],
] as const)('selects authorization for provider override %j', async (key, expected) => {
  const provider = await loadApiProvider(id, {
    env: { OPENAI_API_KEY: 'suite-key' },
    options: {
      env: { OPENAI_API_KEY: key },
      config: { apiKeyRequired: false, headers: { 'x-api-key': 'header-key' } },
    },
  });
  const request = await cliState.withEnv({ OPENAI_API_KEY: 'ambient-key' }, () =>
    send(provider, processEndpoint, expected),
  );
  expect(request.headers.get('x-api-key')).toBe('header-key');
});

it('rejects empty endpoint masks at each source and a missing native URL before dispatch', async () => {
  await expect(
    loadApiProviders([{ id, env: { ENVOY_API_BASE_URL: '' } }], { env: suite }),
  ).rejects.toThrow(missing);
  await expect(
    cliState.withConfig({ env: { ENVOY_API_BASE_URL: '' } }, () => loadApiProvider(id)),
  ).rejects.toThrow(missing);
  vi.stubEnv('ENVOY_API_BASE_URL', undefined);
  await expect(loadApiProvider(id)).rejects.toThrow(missing);
  expect(http).not.toHaveBeenCalled();
});

it.each([undefined, '', 'not-a-url', processUrl])(
  'rejects a blank configured URL when the native gateway is %j and OpenAI has its own host',
  async (url) => {
    vi.stubEnv('ENVOY_API_BASE_URL', url);
    const config = {
      apiBaseUrl: '',
      apiKeyRequired: false,
      headers: { 'x-api-key': 'header-key' },
    };
    await expect(loadApiProvider(id, { options: { config } })).rejects.toThrow(missing);
    expect(http).not.toHaveBeenCalled();
  },
);

it.each([
  { options: { config: { apiBaseUrl: 'ftp://gateway.example' } } },
  { env: { ENVOY_API_BASE_URL: 'not-a-url' } },
])('rejects an invalid endpoint in %j', async (options) => {
  await expect(loadApiProvider(id, options)).rejects.toThrow(
    /valid gateway URL.*ENVOY_API_BASE_URL/,
  );
});

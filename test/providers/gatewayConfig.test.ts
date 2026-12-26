import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache } from '../../src/cache';
import { loadApiProvider } from '../../src/providers';
import { fetchWithRetries } from '../../src/util/fetch';
import { ProviderOptionsSchema } from '../../src/validators/providers';
import { mockProcessEnv } from '../util/utils';

vi.mock('../../src/util/fetch');
const processUrl = 'https://process.example';
const suiteUrl = 'https://suite.example/';
const scopedUrl = 'https://provider.example/';
const configured = 'https://config.example/v2/';
const fetch = vi.mocked(fetchWithRetries);

let restoreEnv: () => void;
beforeEach(() => {
  restoreEnv = mockProcessEnv({
    F5_API_BASE_URL: processUrl,
    ENVOY_API_BASE_URL: processUrl,
    CDP_DOMAIN: 'process.example',
    CUSTOM_KEY: 'custom-key',
    OPENAI_API_KEY: 'unrelated-key',
  });
  fetch
    .mockReset()
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'ok' } }] }));
});
afterEach(async () => {
  await clearCache();
  vi.unstubAllEnvs();
  restoreEnv();
});

async function request(path: string, options: unknown, suiteEnv?: Record<string, string>) {
  const provider = await loadApiProvider(path, {
    options: ProviderOptionsSchema.parse(options),
    env: suiteEnv,
  });
  await provider.callApi('Hi');
  const [url, init] = fetch.mock.calls[0];
  return { url, authorization: new Headers(init?.headers).get('authorization') };
}

describe('gateway URLs and credentials after validation and loading', () => {
  const f5 = { F5_API_BASE_URL: scopedUrl, F5_API_KEY: 'f5-key' };
  const envoy = { ENVOY_API_BASE_URL: scopedUrl, ENVOY_API_KEY: 'envoy-key' };
  const cdp = { CDP_DOMAIN: 'provider.example', CDP_TOKEN: 'cdp-key' };
  const jfrog = { QWAK_TOKEN: 'jfrog-key' };
  const lite = { LITELLM_API_BASE: scopedUrl, LITELLM_API_KEY: 'lite-key' };
  const suite = { F5_API_BASE_URL: suiteUrl, ENVOY_API_BASE_URL: suiteUrl };

  it.each([
    ['f5:/model', f5, {}, 'https://provider.example/model', 'f5-key'],
    [
      'envoy:model',
      envoy,
      { apiKeyEnvar: 'ENVOY_API_KEY' },
      'https://provider.example/v1',
      'envoy-key',
    ],
    [
      'cloudera:model',
      cdp,
      {},
      'https://provider.example/namespaces/serving-default/endpoints/model/v1',
      'cdp-key',
    ],
    ['jfrog:model', jfrog, { baseUrl: scopedUrl }, 'https://provider.example/model', 'jfrog-key'],
    ['litellm:model', lite, {}, 'https://provider.example', 'lite-key'],
  ] as const)('uses scoped settings for %s', async (path, env, config, base, key) => {
    expect(await request(path, { config, env }, suite)).toEqual({
      url: base + '/chat/completions',
      authorization: 'Bearer ' + key,
    });
  });

  it.each([
    ['f5:model', f5, 'https://config.example/v2/model'],
    ['cloudera:model', cdp, 'https://config.example/v2'],
    ['jfrog:model', jfrog, 'https://config.example/v2'],
    ['envoy:model', envoy, 'https://config.example/v2'],
  ] as const)('uses config overrides for %s', async (path, env, base) => {
    expect(
      await request(
        path,
        { config: { apiBaseUrl: configured, apiKeyEnvar: 'CUSTOM_KEY' }, env },
        suite,
      ),
    ).toEqual({
      url: base + '/chat/completions',
      authorization: 'Bearer custom-key',
    });
  });

  it('assembles a Cloudera endpoint from explicit domain, namespace and endpoint', async () => {
    const result = await request('cloudera:model', {
      config: { domain: 'config.example', namespace: 'team', endpoint: 'deployment' },
      env: cdp,
    });
    expect(result.url).toBe(
      'https://config.example/namespaces/team/endpoints/deployment/v1/chat/completions',
    );
  });

  it.each([
    ['f5:model', undefined, 'https://process.example/model'],
    ['f5:/model', suite, 'https://suite.example/model'],
    ['envoy:model', undefined, 'https://process.example/v1'],
  ] as const)('inherits the gateway URL for %s (%s)', async (path, env, base) => {
    const result = await request(path, { config: { apiKey: 'test' } }, env);
    expect(result.url).toBe(base + '/chat/completions');
  });

  it('rejects F5 without a gateway before dispatch', async () => {
    vi.stubEnv('F5_API_BASE_URL', undefined);
    await expect(
      loadApiProvider('f5:model', { options: { config: { apiKey: 'key' } } }),
    ).rejects.toThrow('F5 provider requires a gateway URL');
  });
});

it('keeps colons in the llama model name', async () => {
  const provider = await loadApiProvider('llama:llama3:8b');
  expect(provider.id()).toContain('llama3:8b');
});

it.each([
  ['cometapi', 'gpt-6.3-astra', 'COMETAPI_KEY'],
  ['aimlapi', 'openai/gpt-6.3-astra', 'AIML_API_KEY'],
])('sends %s Responses to the gateway with its credential', async (gateway, model, key) => {
  vi.stubEnv(key, 'unused-default');
  const id = gateway + ':responses:' + model;
  const provider = await loadApiProvider(id, {
    options: {
      config: {
        apiKeyEnvar: 'CUSTOM_KEY',
        max_output_tokens: 2048,
        reasoning: { effort: 'low' },
        store: false,
      },
    },
  });
  expect(provider.id()).toBe(id);
  fetch.mockReset().mockResolvedValueOnce(
    Response.json({
      status: 'completed',
      output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
      ],
    }),
  );
  expect((await provider.callApi('Hi')).output).toBe('ok');
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe('https://api.' + gateway + '.com/v1/responses');
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer custom-key');
  const body = JSON.parse(String(init?.body));
  expect(body).toMatchObject({
    model,
    store: false,
    max_output_tokens: 2048,
    reasoning: { effort: 'low' },
  });
  expect(body).not.toHaveProperty('temperature');
  await expect(loadApiProvider(gateway + ':responses:')).rejects.toThrow('model ID');
});

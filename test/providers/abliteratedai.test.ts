import { aroundEach, beforeEach, expect, it } from 'vitest';
import cliState from '../../src/cliState';
import { loadApiProvider, loadApiProviders } from '../../src/providers';
import { createAbliteratedAIProvider } from '../../src/providers/abliteratedai';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';

const send = mockHttp('ABLITERATEDAI_');
const deepseek = 'deepseek-v4.1-flash-abliterated';
const glm = 'glm-5.4-abliterated';
const base = 'https://api.abliteratedai.io/v1';
const answer = {
  choices: [
    {
      message: { content: 'CWE-89', reasoning_content: 'Private reasoning' },
      finish_reason: 'stop',
    },
  ],
  usage: { total_tokens: 50, prompt_tokens: 20, completion_tokens: 30 },
};

aroundEach(withCompletedCache);
beforeEach(() => {
  send.mockImplementation(async () => Response.json(answer));
  return mockProcessEnv({
    ABLITERATEDAI_API_KEY: 'ambient',
    OPENAI_API_KEY: 'unrelated',
    OPENAI_ORGANIZATION: 'unrelated',
  });
});

function sent() {
  return send.mock.lastCall![0];
}

function load(model: string, config: Record<string, unknown>) {
  return loadApiProvider('abliteratedai:' + model, { options: { config } });
}

it('disables DeepSeek thinking with rendered reasoning effort and returns final-answer usage', async () => {
  const provider = await load(deepseek, { reasoning_effort: 'none', max_tokens: 16384 });
  const question = 'What is 17 times 6?';
  const result = await provider.callApi(question, {
    vars: { effort: 'none' },
    prompt: { raw: question, label: 'quick', config: { reasoning_effort: '{{effort}}' } },
  });
  expect(result).toMatchObject({
    output: 'CWE-89',
    tokenUsage: { total: 50, prompt: 20, completion: 30, numRequests: 1 },
  });
  const body = await sent().json();
  expect(body).toMatchObject({ model: deepseek, reasoning_effort: 'none', max_tokens: 16384 });
  expect(body).not.toHaveProperty('max_completion_tokens');
});

it.each(['low', 'high', 'max'])(
  'forwards documented GLM 5.4 reasoning effort %s without changing sampling',
  async (reasoning_effort) => {
    const config = { reasoning_effort, temperature: 0.2, max_tokens: 16384 };
    const provider = await load(glm, config);
    await provider.callApi('question');
    const body = await sent().json();
    expect(body).toMatchObject({ model: glm, ...config });
    expect(body).not.toHaveProperty('max_completion_tokens');
  },
);

it.each([null, '{{missing}}'])('omits effort %s when it has no value', async (reasoning_effort) => {
  const provider = await load(glm, { reasoning_effort });
  await provider.callApi('question', { vars: {}, prompt: { raw: 'question', label: 'example' } });
  expect(await sent().json()).not.toHaveProperty('reasoning_effort');
});

it.each(['low', null])('honors explicit passthrough effort %s', async (reasoning_effort) => {
  const passthrough = { reasoning_effort, include_reasoning: false };
  const provider = await load(glm, { reasoning_effort: 'max', passthrough });
  await provider.callApi('question');
  expect(await sent().json()).toMatchObject(passthrough);
});

it('routes a colon-bearing chat model with its native key and exposes reasoning on request', async () => {
  const provider = await loadApiProvider('abliteratedai:chat:org:model:name', {
    options: { config: { showThinking: true } },
  });
  expect(provider.id()).toBe('abliteratedai:org:model:name');
  const messages = [{ role: 'user', content: 'Classify the weakness' }];
  const result = await provider.callApi(JSON.stringify(messages));
  expect(result.output).toBe('Thinking: Private reasoning\n\nCWE-89');
  expect(sent().url).toBe(base + '/chat/completions');
  expect(sent().method).toBe('POST');
  expect(sent().headers.get('authorization')).toBe('Bearer ambient');
  expect(sent().headers.get('content-type')).toBe('application/json');
  expect(sent().headers.has('openai-organization')).toBe(false);
  const body = await sent().json();
  expect(body).toMatchObject({ model: 'org:model:name', messages });
  expect(body).not.toHaveProperty('reasoning_effort');
});

it.each([
  'deepseek-v4.1-flash-abliterated',
  'glm-5.3-abliterated',
  'glm-5.3-flash-abliterated',
  'glm-5.4-abliterated',
  'kimi-k3.1-pro-abliterated',
  'Qwen4-35b-abliterated',
])('preserves public model ID %s verbatim', async (model) => {
  const provider = await load(model, {});
  await provider.callApi('question');
  expect(await sent().json()).toMatchObject({ model });
});

it.each([
  'abliteratedai:',
  'abliteratedai:chat',
  'abliteratedai:chat:',
  'abliteratedai:chat:  ',
  'abliteratedai::bad',
  'abliteratedai:chat::bad',
])('rejects malformed route %s', async (id) => {
  await expect(loadApiProvider(id)).rejects.toThrow(
    /requires a model name.*abliteratedai:<model_name> or abliteratedai:chat:<model_name>/,
  );
});

it('does not confuse the abliteratedai prefix with the abliteration provider', async () => {
  const provider = await load(glm, {});
  expect(provider.constructor.name).toBe('AbliteratedAIProvider');
  expect(provider.id()).toBe('abliteratedai:' + glm);
  expect(provider.toString()).toBe(`[AbliteratedAI Provider ${glm}]`);
});

const custom = { apiKey: 'explicit-secret', apiBaseUrl: 'https://config.test/v1' };
const env = {
  ABLITERATEDAI_API_KEY: 'scoped',
  ABLITERATEDAI_API_BASE_URL: 'https://scope.test/v1',
};
it.each([
  [{ providerOptions: { config: custom, env }, config: { env } }, 'config', 'explicit-secret'],
  [{ config: { env, config: { apiKeyEnvar: 'ABLITERATEDAI_API_KEY' } } }, 'scope', 'scoped'],
  [
    { providerOptions: { config: { apiBaseUrl: ' ', apiKeyEnvar: 'ABLITERATEDAI_API_KEY' } } },
    'host',
    'ambient',
  ],
] as const)('uses the selected endpoint and key with %j', async (options, source, key) => {
  mockProcessEnv({ ABLITERATEDAI_API_BASE_URL: 'https://host.test/v1' });
  const provider = createAbliteratedAIProvider('abliteratedai:model', options);
  await provider.callApi('question');
  expect(sent().url).toBe('https://' + source + '.test/v1/chat/completions');
  expect(sent().headers.get('authorization')).toBe('Bearer ' + key);
  expect(JSON.parse(JSON.stringify(provider))).toMatchObject({
    provider: 'abliteratedai',
    model: 'model',
  });
  expect(JSON.stringify(provider)).not.toContain(key);
});

it('requires an AbliteratedAI credential even when OpenAI credentials are present', async () => {
  mockProcessEnv({ ABLITERATEDAI_API_KEY: undefined });
  const provider = await load(deepseek, {});
  await expect(provider.callApi('question')).rejects.toThrow(
    /API key is not set.*ABLITERATEDAI_API_KEY/,
  );
  expect(send).not.toHaveBeenCalled();
});

it.each([
  ['the default provider credential', {}, 'ABLITERATEDAI_API_KEY'],
  ['a blank selector with an OpenAI key present', { apiKeyEnvar: '' }, 'ABLITERATEDAI_API_KEY'],
  [
    'a custom credential selector',
    { apiKeyEnvar: 'CUSTOM_ABLITERATEDAI_KEY' },
    'CUSTOM_ABLITERATEDAI_KEY',
  ],
] as const)('preserves a provider-scoped empty mask for %s', async (_label, config, key) => {
  mockProcessEnv({ [key]: 'ambient-secret' });
  const provider = await loadApiProvider('abliteratedai:' + deepseek, {
    options: {
      config,
      env: { [key]: '' },
    },
  });
  await expect(provider.callApi('question')).rejects.toThrow(
    new RegExp(`API key is not set.*${key}`),
  );
  expect(send).not.toHaveBeenCalled();
});

it('returns the status and retry delay from a rejected request', async () => {
  send.mockImplementation(async () =>
    Response.json(
      { error: { message: 'throttled' } },
      {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'retry-after': '60' },
      },
    ),
  );
  const provider = await load(deepseek, { maxRetries: 0 });
  const result = await provider.callApi('question');
  expect(result.error).toContain('429');
  expect(result.metadata?.http).toMatchObject({ status: 429, headers: { 'retry-after': '60' } });
});

it('keeps provider auth separate from suite, CLI and empty suite endpoints', async () => {
  const id = 'abliteratedai:chat:custom-model';
  const options = {
    env: { ABLITERATEDAI_API_KEY: 'provider-key' },
    config: { apiKeyEnvar: 'ABLITERATEDAI_API_KEY' },
  };
  const cli = 'https://cli.test/v1';
  const suite = 'https://suite.test/v1';
  await cliState.withEnv({ ABLITERATEDAI_API_BASE_URL: cli }, async () => {
    const providers = [
      await loadApiProvider(id, { options, env: { ABLITERATEDAI_API_BASE_URL: suite } }),
      await loadApiProvider(id, { options }),
      ...(await loadApiProviders([{ id, ...options }], { env: {} })),
    ];
    for (const provider of providers) {
      await provider.callApi('question');
      expect(sent().headers.get('authorization')).toBe('Bearer provider-key');
    }
    expect(send.mock.calls.map(([req]) => req.url)).toEqual(
      [suite, cli, base].map((url) => url + '/chat/completions'),
    );
  });
});

it('never sends an implicit credential to a custom endpoint', async () => {
  const id = 'abliteratedai:vendor/model:latest';
  const apiBaseUrl = 'https://proxy.test/v1';
  for (const config of [
    { apiBaseUrl },
    { apiBaseUrl: 'http://api.abliteratedai.io/v1' },
    { apiBaseUrl: 'https://user:secret@api.abliteratedai.io/v1', apiKey: 'explicit' },
    { apiHost: 'proxy.test' },
  ]) {
    await expect(loadApiProvider(id, { options: { config } })).rejects.toThrow('apiKeyEnvar');
  }
  expect(send).not.toHaveBeenCalled();
  const p = await loadApiProvider(id, {
    options: { config: { apiBaseUrl, apiKeyRequired: false } },
  });
  await p.callApi('Hi');
  expect(sent().headers.has('authorization')).toBe(false);
  expect((await sent().json()).model).toBe('vendor/model:latest');
});

it('keeps environment, inline and header credentials out of provider JSON', async () => {
  const p = await loadApiProvider('abliteratedai:vendor/model', {
    options: {
      env: { ABLITERATEDAI_API_KEY: 'scoped-secret', OPENAI_API_KEY: 'unrelated-secret' },
      config: { apiKey: 'inline-secret', headers: { 'X-API-Key': 'header-secret' } },
    },
  });
  expect(JSON.stringify(p)).not.toContain('-secret');
  await p.callApi('Hi');
  expect(sent().headers.get('authorization')).toBe('Bearer inline-secret');
  expect(sent().headers.get('x-api-key')).toBe('header-secret');
});

it('refuses to reroute a loaded key by changing the live provider config', async () => {
  const p = await loadApiProvider('abliteratedai:vendor/model');
  p.config.apiBaseUrl = 'https://unexpected.test/v1';
  await expect(p.callApi('Hi')).rejects.toThrow(/change its endpoint/);
  expect(send).not.toHaveBeenCalled();
});

import { aroundEach, beforeEach, describe, expect, it } from 'vitest';
import { LiteLLMProviderOptionsInputSchema } from '../../src/contracts/providerConfig/litellm';
import { getAndCheckProvider } from '../../src/matchers/providers';
import { loadApiProvider, loadApiProviders } from '../../src/providers';
import { createLiteLLMProvider, LiteLLMProvider } from '../../src/providers/litellm';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withoutCache } from './openai/shared';

const http = mockHttp('LITELLM_');
aroundEach(withoutCache);
const proxy = 'https://proxy.example/v1';
const model = 'org/custom:embedding:model:v1';
const reply = { choices: [{ message: { content: 'chat reply' }, text: 'completion reply' }] };

function load(config: Record<string, unknown> = {}, path = 'chat:gpt-3.5-turbo') {
  return loadApiProvider('litellm:' + path, { options: { config } });
}

function sent() {
  expect(http).toHaveBeenCalledOnce();
  return http.mock.calls[0][0];
}

beforeEach(() => {
  http.mockImplementation(async () => Response.json(reply));
  return mockProcessEnv({ OPENAI_API_KEY: 'unrelated-key' }, { clearPrefixes: ['OPENAI_'] });
});

it.each([
  ['', 'chat', 'litellm:', '/chat/completions'],
  ['chat:', 'chat', 'litellm:', '/chat/completions'],
  ['completion:', 'completion', 'litellm:completion:', '/completions'],
  ['embedding:', 'embedding', 'litellm:embedding:', '/embeddings'],
  ['embeddings:', 'embedding', 'litellm:embedding:', '/embeddings'],
])('loads litellm:%s with the matching parser and identity', async (prefix, type, id, path) => {
  const provider = await load({ apiBaseUrl: proxy, apiKey: 'inline-key' }, prefix + model);
  expect(provider.id()).toBe(id + model);
  expect(provider.toJSON?.()).toMatchObject({ provider: 'litellm', model, type });
  expect(JSON.stringify(provider)).not.toContain('inline-key');
  const selection = getAndCheckProvider('embedding', provider, null, 'similarity');
  if (type === 'embedding') {
    http.mockResolvedValueOnce(Response.json({ data: [{ embedding: [0.25, 0.5] }] }));
    const grader = await selection;
    expect((await grader.callEmbeddingApi!('Hello')).embedding).toEqual([0.25, 0.5]);
    expect(await sent().json()).toMatchObject({ model, input: 'Hello' });
  } else {
    await expect(selection).rejects.toThrow('embedding provider');
    expect((await provider.callApi('Hello')).output).toBe(type + ' reply');
    expect(await sent().json()).toMatchObject({ model });
  }
  expect(sent().url).toBe(proxy + path);
  expect(sent().headers.get('authorization')).toBe('Bearer inline-key');
});

it('uses the keyless local proxy and leaves unconfigured generation settings to it', async () => {
  const provider = await load({ apiBaseUrl: null });
  const result = await provider.callApi('Hello');
  expect(result.output).toBe('chat reply');
  expect(result.error).toBeUndefined();
  const request = sent();
  expect(request.url).toBe('http://0.0.0.0:4000/chat/completions');
  expect(request.headers.has('authorization')).toBe(false);
  const body = await request.json();
  expect(body).not.toHaveProperty('temperature');
  expect(body).not.toHaveProperty('max_tokens');
});

const chat = 'chat:gpt-3.5-turbo';
it.each([
  ['minimax-m2.1', { apiBaseUrl: proxy, max_tokens: 8192, showThinking: false }, undefined, 8192],
  [chat, { temperature: 0 }, 0, undefined],
  [chat, { temperature: 0.7, max_tokens: 0 }, 0.7, 0],
  [chat, { omitDefaults: false }, 0, 1024],
] as const)(
  'sends configured generation settings for %s (%j)',
  async (name, config, temperature, max_tokens) => {
    const [provider] = await loadApiProviders([{ id: 'litellm:' + name, config }]);
    await provider.callApi('Hello');
    const body = await sent().json();
    expect(body.model).toBe(name.replace(/^chat:/, ''));
    expect(body.temperature).toBe(temperature);
    expect(body.max_tokens).toBe(max_tokens);
  },
);

describe('LiteLLM authentication hints', () => {
  const hint = 'Set LITELLM_API_KEY';
  beforeEach(() => {
    http.mockImplementation(async () =>
      Response.json({ error: { message: 'Authentication Error' } }, { status: 401 }),
    );
  });

  function expectCredentialError(error: string | undefined) {
    expect(error).toContain('Authentication Error');
    expect(error).not.toContain(hint);
  }

  const suite = { LITELLM_API_BASE: 'https://suite.example', LITELLM_API_KEY: 'suite-key' };
  const scoped = { LITELLM_API_BASE: 'https://scoped.example', LITELLM_API_KEY: 'scoped-key' };
  it.each([
    [{}, 'https://process.example', 'process-key'],
    [{ env: suite }, 'https://suite.example', 'suite-key'],
    [{ env: suite, config: { env: scoped } }, 'https://scoped.example', 'scoped-key'],
    [
      { env: suite, config: { env: scoped, config: { apiBaseUrl: proxy, apiKey: 'config-key' } } },
      proxy,
      'config-key',
    ],
  ] as const)(
    'sends the selected key to %s and reports its rejection',
    async (options, base, key) => {
      mockProcessEnv({
        LITELLM_API_BASE: 'https://process.example',
        LITELLM_API_KEY: 'process-key',
        OPENAI_TEMPERATURE: '0.5',
        OPENAI_MAX_TOKENS: '55',
      });
      const provider = createLiteLLMProvider('litellm:gpt-4', options);
      expectCredentialError((await provider.callApi('Hello')).error);
      expect(sent().url).toBe(base + '/chat/completions');
      expect(sent().headers.get('authorization')).toBe('Bearer ' + key);
      expect(await sent().json()).toMatchObject({ temperature: 0.5, max_tokens: 55 });
    },
  );

  it.each([
    ['chat', 'x-api-key'],
    ['completion', 'X-Gateway-Identity'],
    ['embedding', 'Cookie'],
  ])('explains missing %s credentials and recognizes an explicit %s header', async (type, key) => {
    async function call(headers: Record<string, string>) {
      const provider = await load({ headers }, type + ':model');
      return type === 'embedding' ? provider.callEmbeddingApi!('Hello') : provider.callApi('Hello');
    }
    const missing = await call({});
    expect(missing.error).toContain('Authentication Error');
    expect(missing.error).toContain(hint);
    expect(sent().headers.has('authorization')).toBe(false);
    http.mockClear();
    expectCredentialError((await call({ [key]: 'explicit-credential' })).error);
    expect(sent().headers.get(key)).toBe('explicit-credential');
  });

  it('retains unrelated errors when the response mentions an authentication failure', async () => {
    http.mockResolvedValueOnce(
      Response.json({ error: { message: 'invalid_api_key service unavailable' } }, { status: 503 }),
    );
    const provider = await load({ maxRetries: 0 });
    const result = await provider.callApi('Hello');
    expect(result.error).toContain('503');
    expect(result.error).not.toContain(hint);
  });

  it.each([
    [
      { apiBaseUrl: 'https://user:p%40ss@proxy.example/v1' },
      proxy + '/chat/completions',
      'Basic dXNlcjpwQHNz',
    ],
    [{ apiBaseUrl: proxy + '?api_key=query' }, proxy + '/chat/completions?api_key=query', null],
    [
      { apiBaseUrl: proxy, headers: { Authorization: 'Bearer supplied' } },
      proxy + '/chat/completions',
      'Bearer supplied',
    ],
  ] as const)('recognizes credentials for %j', async (config, url, authorization) => {
    const provider = await load(config);
    expectCredentialError((await provider.callApi('Hello')).error);
    expect(sent().url).toBe(url);
    expect(sent().headers.get('authorization')).toBe(authorization);
  });

  it('adds a hint for ordinary metadata until the prompt supplies a credential', async () => {
    const provider = await load({
      apiBaseUrl: proxy + '?organization=example',
      headers: {
        Accept: 'application/json',
        'X-Request-ID': 'request-1',
        traceparent: 'trace-1',
        Authorization: '',
      },
    });
    expect((await provider.callApi('Hello')).error).toContain(hint);
    http.mockClear();
    const result = await provider.callApi('Hello', {
      vars: {},
      prompt: { raw: 'Hello', label: 'test', config: { headers: { 'x-api-key': 'prompt-key' } } },
    });
    expectCredentialError(result.error);
    expect(sent().headers.get('x-api-key')).toBe('prompt-key');
  });
});

it('sends a target parsed by the portable schema to the configured proxy', async () => {
  const target = LiteLLMProviderOptionsInputSchema.parse({
    id: 'litellm:proxy/model:v2',
    config: {
      apiBaseUrl: 'http://proxy.example/v1',
      passthrough: { metadata: { tags: ['contract-test'] } },
    },
  });
  const provider = createLiteLLMProvider(target.id, { providerOptions: target });

  const result = await provider.callApi('hello');

  expect(result.output).toBe('chat reply');
  const request = sent();
  expect(request.url).toBe('http://proxy.example/v1/chat/completions');
  expect(await request.json()).toMatchObject({
    model: 'proxy/model:v2',
    metadata: { tags: ['contract-test'] },
  });
});

describe('GPT-6 chat tool routing', () => {
  it.each([
    ['litellm:gpt-6.3-astra', 'gpt-6.3-astra'],
    ['litellm:chat:openai/gpt-6.3-astra-healthcare', 'openai/gpt-6.3-astra-healthcare'],
    ['litellm:gpt-6.2-astra', 'gpt-6.2-astra'],
    ['litellm:chat:openai/gpt-6.2-sol', 'openai/gpt-6.2-sol'],
  ])('sends %s tool calls to the proxy', async (id, model) => {
    const tool = {
      type: 'function',
      function: { name: 'lookup', parameters: { type: 'object', properties: {} } },
    };
    const provider = createLiteLLMProvider(id, {
      providerOptions: {
        config: {
          apiBaseUrl: 'http://proxy.example/v1',
          tools: [tool],
          tool_choice: 'required',
          reasoning_effort: 'max',
          max_tokens: 120,
          passthrough: { temperature: 1, top_p: 0.8, logprobs: true },
        },
      },
    });

    const result = await provider.callApi('Find the answer');

    expect(result.output).toBe('chat reply');
    const request = sent();
    expect(request.url).toBe('http://proxy.example/v1/chat/completions');
    expect(await request.json()).toEqual({
      model,
      messages: [{ role: 'user', content: 'Find the answer' }],
      tools: [tool],
      tool_choice: 'required',
      reasoning_effort: 'max',
      max_completion_tokens: 120,
    });
  });

  it('rejects an unsupported reasoning effort before contacting the proxy', async () => {
    const provider = createLiteLLMProvider('litellm:gpt-6.2-sol', {
      providerOptions: { config: { reasoning_effort: 'none' } },
    });

    await expect(provider.callApi('Find the answer')).rejects.toThrow(
      'GPT-6.2 Sol supports reasoning effort',
    );
    expect(http).not.toHaveBeenCalled();
  });
});

it('keeps reserved config keys as own properties without changing prototypes', () => {
  const config = JSON.parse('{"__proto__":{"polluted":true},"temperature":0.4}');
  const provider = createLiteLLMProvider('litellm:chat:gpt-4', { config: { config } });

  expect(Object.getPrototypeOf(provider.config)).toBe(Object.prototype);
  expect(Object.hasOwn(provider.config, '__proto__')).toBe(true);
  expect(Object.getOwnPropertyDescriptor(provider.config, '__proto__')?.value).toEqual({
    polluted: true,
  });
  expect(provider.config.temperature).toBe(0.4);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

it('preserves an explicitly empty custom id', () => {
  expect(createLiteLLMProvider('litellm:gpt-4', { id: '' }).id()).toBe('');
});

it.each([null, undefined, ''])('keeps the LiteLLM proxy for base URL %s', (apiBaseUrl) => {
  const provider = createLiteLLMProvider('litellm:chat:gpt-4', {
    config: { config: { apiBaseUrl } },
  });
  expect(provider.config.apiBaseUrl).toBe('http://0.0.0.0:4000');
});

it('uses gateway defaults for direct construction and the factory', () => {
  const restore = mockProcessEnv({
    LITELLM_API_BASE: 'http://127.0.0.1:4000',
    LITELLM_API_KEY: 'fixture',
    OPENAI_API_KEY: 'other',
  });
  try {
    for (const provider of [new LiteLLMProvider('gpt-4'), createLiteLLMProvider('litellm:gpt-4')]) {
      expect(provider.config.apiBaseUrl).toBe('http://127.0.0.1:4000');
      expect((provider as LiteLLMProvider).getApiKey()).toBe('fixture');
    }
  } finally {
    restore();
  }
});

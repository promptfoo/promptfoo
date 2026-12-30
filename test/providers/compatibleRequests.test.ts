import { aroundEach, assert, beforeEach, describe, expect, it } from 'vitest';
import cliState from '../../src/cliState';
import { loadApiProvider } from '../../src/providers';
import { createNscaleProvider } from '../../src/providers/nscale';
import { OpenAiGenericProvider } from '../../src/providers/openai';
import { createTogetherAiProvider } from '../../src/providers/togetherai';
import { ProviderOptionsSchema } from '../../src/validators/providers';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withCompletedCache, withoutCache } from './openai/shared';

import type { ApiProvider } from '../../src/types/providers';

const send = mockHttp('OPENAI_');
aroundEach(withCompletedCache);
beforeEach(() =>
  mockProcessEnv(
    {
      OPENAI_API_KEY: 'host-openai-secret',
      OPENAI_API_BASE_URL: 'https://unrelated.example/v1',
      SELECTED_VENDOR_KEY: 'host-selected-secret',
      MISSING_VENDOR_KEY: undefined,
    },
    {
      clearPrefixes: [
        'FIREWORKS_',
        'NVIDIA_',
        'NSCALE_',
        'COMETAPI_',
        'AIML_',
        'TOGETHER_',
        'ATLASCLOUD_',
      ],
    },
  ),
);

const model = 'constructor:org/model:q4';
const imageUrl = 'https://images.example/cat.png';
const chat = {
  endpoint: 'chat/completions',
  input: { messages: [{ role: 'user', content: 'hello' }] },
  reply: { choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }] },
  result: { output: 'answer' },
};
const completion = {
  endpoint: 'completions',
  input: { prompt: 'hello' },
  reply: { choices: [{ text: 'continuation' }] },
  result: { output: 'continuation' },
};
const embedding = {
  endpoint: 'embeddings',
  input: { input: 'hello' },
  reply: { data: [{ embedding: [0.25, 0.75] }] },
  result: { embedding: [0.25, 0.75] },
};
const image = {
  endpoint: 'images/generations',
  input: { prompt: 'hello', response_format: 'url' },
  reply: { data: [{ url: imageUrl }] },
  result: { output: `![hello](${imageUrl})` },
};
const responses = {
  endpoint: 'responses',
  input: { store: false },
  reply: {
    status: 'completed',
    output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
    ],
  },
  result: { output: 'ok' },
};
const textRoutes = [
  ['chat', chat],
  ['completion', completion],
  ['embedding', embedding],
] as const;
const aliases = [...textRoutes, ['embeddings', embedding], ['default', chat]] as const;
const imageRoutes = [...aliases, ['image', image]] as const;
const imageVendors = [
  ['nscale', 'NSCALE_SERVICE_TOKEN', 'https://inference.api.nscale.com/v1', imageRoutes],
  [
    'cometapi',
    'COMETAPI_KEY',
    'https://api.cometapi.com/v1',
    [...imageRoutes, ['responses', responses]],
  ],
] as const;
const vendors = [
  ...imageVendors,
  ['togetherai', 'TOGETHER_API_KEY', 'https://api.together.xyz/v1', aliases],
  ['aimlapi', 'AIML_API_KEY', 'https://api.aimlapi.com/v1', [...aliases, ['responses', responses]]],
] as const;

function route(vendor: string, mode: string) {
  return mode === 'default' ? `${vendor}:${model}` : `${vendor}:${mode}:${model}`;
}

function invoke(provider: ApiProvider, endpoint: string) {
  return endpoint === 'embeddings'
    ? provider.callEmbeddingApi!('hello')
    : provider.callApi('hello');
}

async function requestFor(key: string | null) {
  expect(send).toHaveBeenCalledOnce();
  const [request] = send.mock.calls[0];
  expect(request.method).toBe('POST');
  expect(request.headers.get('authorization')).toBe(key && `Bearer ${key}`);
  const body = await request.json();
  expect(JSON.stringify(body)).not.toContain('-secret');
  expect(body).not.toHaveProperty('useDefaultApiKey');
  return { url: request.url, headers: request.headers, body };
}

describe.each(vendors)('%s requests', (family, vendorKey, base, modes) => {
  it.each(modes)('routes %s with its scoped credential', async (mode, operation) => {
    mockProcessEnv({ [vendorKey]: 'host-vendor-secret', OPENAI_ORGANIZATION: 'unrelated-org' });
    send.mockResolvedValueOnce(Response.json(operation.reply));
    const providerKey = family === 'nscale' ? 'NSCALE_API_KEY' : vendorKey;
    const options = ProviderOptionsSchema.parse({
      id: mode === 'default' ? undefined : 'custom-id',
      env: { [providerKey]: 'provider-secret' },
      config: {
        useDefaultApiKey: false,
        ...(mode === 'responses' && { store: false }),
        ...(mode === 'image' && { response_format: 'url' }),
      },
    });
    const provider = await cliState.withEnv({ [vendorKey]: 'suite-vendor-secret' }, () =>
      loadApiProvider(route(family, mode), { options }),
    );
    expect(provider.id()).toBe(mode === 'default' ? model : 'custom-id');
    expect(JSON.stringify(provider.config)).not.toContain('-secret');
    expect(await invoke(provider, operation.endpoint)).toMatchObject(operation.result);
    const { url, headers, body } = await requestFor('provider-secret');
    if (family === 'aimlapi' || family === 'cometapi') {
      expect(headers.has('openai-organization')).toBe(false);
    }
    expect(url).toBe(`${base}/${operation.endpoint}`);
    expect(body).toMatchObject({ model, ...operation.input });
  });
});

it.each(['aimlapi', 'cometapi'])('%s Responses requires the selected key', async (gateway) => {
  const path = route(gateway, 'responses');
  const provider = await loadApiProvider(path, {
    options: { config: { apiKeyEnvar: 'MISSING_VENDOR_KEY' } },
  });
  expect(provider.id()).toBe(path);
  await expect(provider.callApi('hello')).rejects.toThrow('MISSING_VENDOR_KEY');
  expect(send).not.toHaveBeenCalled();
});

it.each(['aimlapi', 'cometapi'])('%s keeps ambient keys off custom endpoints', async (gateway) => {
  mockProcessEnv({ COMETAPI_KEY: 'comet-secret', AIML_API_KEY: 'aiml-secret' });
  const path = route(gateway, 'responses');
  const config = { apiBaseUrl: `https://api.${gateway}.com/v1`, apiHost: 'proxy.example' };
  for (const endpoint of [
    config,
    { apiBaseUrl: `http://api.${gateway}.com/v1` },
    { apiBaseUrl: `blob:https://api.${gateway}.com/id`, apiKeyRequired: false },
    { apiBaseUrl: `https://user:secret@api.${gateway}.com/v1`, apiKey: 'supplied' },
  ]) {
    await expect(loadApiProvider(path, { options: { config: endpoint } })).rejects.toThrow(
      'apiKeyEnvar',
    );
  }
  const provider = await loadApiProvider(path, {
    options: { config: { ...config, apiKeyRequired: false } },
  });
  send.mockResolvedValueOnce(Response.json(responses.reply));
  expect(await provider.callApi('hello')).toMatchObject(responses.result);
  expect((await requestFor(null)).url).toBe('https://proxy.example/v1/responses');
});

it.each(['aimlapi', 'cometapi'])(
  '%s sends a proxy credential to the selected URL',
  async (gateway) => {
    const model = gateway === 'aimlapi' ? 'openai/gpt-6.3-astra' : 'gpt-6.3-astra';
    const config = { store: false, max_output_tokens: 2048, reasoning: { effort: 'low' } };
    const provider = await loadApiProvider(`${gateway}:responses:${model}`, {
      options: {
        config: {
          ...config,
          apiBaseUrl: 'https://proxy.example/v2',
          apiKeyEnvar: 'SELECTED_VENDOR_KEY',
        },
      },
    });
    send.mockResolvedValueOnce(Response.json(responses.reply));
    expect(await provider.callApi('hello')).toMatchObject(responses.result);
    const { url, body } = await requestFor('host-selected-secret');
    expect(url).toBe('https://proxy.example/v2/responses');
    expect(body).toMatchObject({ model, ...config });
    expect(body).not.toHaveProperty('temperature');
  },
);

describe.each([
  ['groq', 'GROQ_API_KEY'],
  ['groq:responses', 'GROQ_API_KEY'],
  ['abliteration', 'ABLIT_KEY'],
  ['cometapi:image', 'COMETAPI_KEY'],
] as const)('%s environment precedence', (prefix, nativeKey) => {
  it.each([undefined, '', 'SELECTED_VENDOR_KEY'])(
    'distinguishes a masked override from a missing one for selector %j',
    async (apiKeyEnvar) => {
      mockProcessEnv({ [nativeKey]: 'host-vendor' });
      const selected = apiKeyEnvar || nativeKey;
      async function load(value: string | undefined, apiKey?: string) {
        const provider = await loadApiProvider(prefix + ':fixture-model', {
          options: {
            config: { apiKeyEnvar, apiKey },
            env: { [selected]: value, OPENAI_API_KEY: 'unrelated' },
          },
        });
        assert(provider instanceof OpenAiGenericProvider);
        return provider;
      }

      const masked = await load('');
      expect(masked.getApiKey()).toBeUndefined();
      await expect(masked.callApi('hello')).rejects.toThrow(
        'Set the ' + selected + ' environment variable',
      );
      expect(send).not.toHaveBeenCalled();

      const fallback = await load(undefined);
      expect(fallback.getApiKey()).toBe(apiKeyEnvar ? 'host-selected-secret' : 'host-vendor');
      const explicit = await load('', 'explicit');
      expect(explicit.getApiKey()).toBe('explicit');
    },
  );
});

it('keeps the OpenAI organization default off Comet image requests with a custom ID', async () => {
  mockProcessEnv({ OPENAI_ORGANIZATION: 'other-organization' });
  send.mockResolvedValueOnce(Response.json(image.reply));
  const provider = await loadApiProvider(route('cometapi', 'image'), {
    options: { id: 'custom-id', env: { COMETAPI_KEY: 'comet-fixture' } },
  });
  expect(provider.id()).toBe('custom-id');
  expect(await provider.callApi('hello')).toMatchObject(image.result);
  const { headers } = await requestFor('comet-fixture');
  expect(headers.has('openai-organization')).toBe(false);
});

describe.each(imageVendors)('%s credential selection', (family, vendorKey) => {
  it.each([...textRoutes, ['image', image]] as const)(
    'refuses unrelated OpenAI credentials for %s',
    async (mode, { endpoint }) => {
      const provider = await loadApiProvider(route(family, mode), {
        options: { env: { OPENAI_API_KEY: 'provider-openai-secret' } },
      });
      if (endpoint === 'embeddings') {
        expect((await invoke(provider, endpoint)).error).toContain(vendorKey);
      } else {
        await expect(invoke(provider, endpoint)).rejects.toThrow(vendorKey);
      }
      expect(send).not.toHaveBeenCalled();
    },
  );

  const named = { apiKeyEnvar: 'SELECTED_VENDOR_KEY' };
  const selected = { ...named, useDefaultApiKey: false };
  const explicit = { ...named, apiKey: 'explicit-secret' };
  const providerEnv = {
    [vendorKey]: 'vendor-secret',
    OPENAI_API_KEY: 'provider-openai-secret',
    SELECTED_VENDOR_KEY: 'provider-selected-secret',
  };
  it.each([
    ['chat', selected, providerEnv, 'provider-selected-secret'],
    ['chat', explicit, providerEnv, 'explicit-secret'],
    ['chat', { apiKeyEnvar: 'OPENAI_API_KEY' }, providerEnv, 'provider-openai-secret'],
    ['image', selected, providerEnv, 'provider-selected-secret'],
    ['image', explicit, providerEnv, 'explicit-secret'],
    ['image', {}, {}, 'host-vendor-secret'],
    ['image', named, {}, 'host-selected-secret'],
  ] as const)('selects the %s credential for %j', async (mode, config, env, key) => {
    mockProcessEnv({ [vendorKey]: 'host-vendor-secret' });
    const operation = mode === 'image' ? image : chat;
    send.mockResolvedValueOnce(Response.json(operation.reply));
    const provider = await loadApiProvider(route(family, mode), {
      options: { config: { ...config, ...(mode === 'image' && { response_format: 'url' }) }, env },
    });
    expect(JSON.stringify(provider.config)).not.toMatch(/provider-|vendor-secret|host-.*-secret/);
    expect(await provider.callApi('hello')).toMatchObject(operation.result);
    await requestFor(key);
  });

  it('rejects a missing selected credential with default fallback enabled', async () => {
    const provider = await loadApiProvider(`${family}:chat:${model}`, {
      options: {
        config: { apiKeyEnvar: 'MISSING_VENDOR_KEY', useDefaultApiKey: true },
        env: { [vendorKey]: 'vendor-secret' },
      },
    });
    await expect(provider.callApi('hello')).rejects.toThrow('MISSING_VENDOR_KEY');
    expect(send).not.toHaveBeenCalled();
  });
});

const service = { NSCALE_SERVICE_TOKEN: 'provider-service-secret' };
const selected = { apiKeyEnvar: 'NSCALE_API_KEY' };
const masked = { NSCALE_SERVICE_TOKEN: '', NSCALE_API_KEY: '' };
describe.each([
  ['chat', chat],
  ['image', image],
] as const)('Nscale %s aliases', (mode, operation) => {
  const suiteKey = { NSCALE_API_KEY: 'suite-key-secret' };
  const aliases = { ...service, NSCALE_API_KEY: 'provider-key-secret' };
  const absent = { NSCALE_API_KEY: undefined };
  it.each([
    [{}, {}, {}, 'host-service-secret'],
    [aliases, {}, {}, 'provider-service-secret'],
    [absent, suiteKey, {}, 'suite-key-secret'],
    [{ ...masked, NSCALE_API_KEY: 'provider-key-secret' }, {}, {}, 'provider-key-secret'],
    [masked, {}, {}, null],
    [service, {}, selected, 'host-key-secret'],
    [{ ...service, ...absent }, suiteKey, selected, 'suite-key-secret'],
    [aliases, suiteKey, selected, 'provider-key-secret'],
    [{ ...service, NSCALE_API_KEY: '' }, suiteKey, selected, null],
    [{ OPENAI_API_KEY: '' }, {}, { apiKeyEnvar: 'OPENAI_API_KEY' }, null],
    [{ OPENAI_API_KEY: '' }, {}, { apiKeyEnvar: 'OPENAI_API_KEY', apiKey: 'inline' }, 'inline'],
  ] as const)(
    'selects credentials from provider %j, suite %j and config %j',
    async (env, suite, config, key) => {
      mockProcessEnv({
        NSCALE_SERVICE_TOKEN: 'host-service-secret',
        NSCALE_API_KEY: 'host-key-secret',
      });
      const provider = await loadApiProvider(route('nscale', mode), {
        env: suite,
        options: { env, config },
      });
      expect(JSON.stringify(provider.config)).not.toContain('-secret');
      if (key === null) {
        await expect(provider.callApi('hello')).rejects.toThrow(
          'apiKeyEnvar' in config ? config.apiKeyEnvar : 'NSCALE_SERVICE_TOKEN',
        );
        expect(send).not.toHaveBeenCalled();
      } else {
        send.mockResolvedValueOnce(Response.json(operation.reply));
        await provider.callApi('hello');
        await requestFor(key);
      }
    },
  );

  it('uses the unmasked file key when the provider masks the host service token', async () => {
    mockProcessEnv({ NSCALE_SERVICE_TOKEN: 'host-secret' });
    send.mockResolvedValueOnce(Response.json(operation.reply));
    await cliState.withEnvFileOverrides({ NSCALE_API_KEY: 'file-secret' }, async () => {
      const provider = await loadApiProvider(route('nscale', mode), {
        options: { env: { NSCALE_SERVICE_TOKEN: '' } },
      });
      await provider.callApi('hello');
    });
    await requestFor('file-secret');
  });
});

it.each(textRoutes)(
  'reuses an unbound Nscale %s provider across native credential aliases',
  async (mode, operation) => {
    mockProcessEnv({ NSCALE_SERVICE_TOKEN: 'host-secret' });
    const provider = createNscaleProvider(route('nscale', mode));
    send.mockImplementation(async () => Response.json(operation.reply));
    for (const env of [
      { NSCALE_SERVICE_TOKEN: 'service-secret' },
      { NSCALE_API_KEY: 'legacy-secret' },
      { NSCALE_SERVICE_TOKEN: 'service-secret' },
    ]) {
      await cliState.withEnv(env, () =>
        withoutCache(async () => {
          await invoke(provider, operation.endpoint);
        }),
      );
    }
    expect(send.mock.calls.map(([request]) => request.headers.get('authorization'))).toEqual([
      'Bearer service-secret',
      'Bearer legacy-secret',
      'Bearer service-secret',
    ]);
  },
);

const base = 'https://private.example/v1';
const localSettings = {
  apiKey: 'explicit-secret',
  apiKeyEnvar: 'SELECTED_VENDOR_KEY',
  useDefaultApiKey: false,
  apiKeyRequired: true,
  apiBaseUrl: base,
  apiHost: '',
  organization: 'tenant',
  headers: { 'X-Tenant': 'tenant-secret' },
  maxRetries: 0,
  cost: 0.01,
  inputCost: 0.03,
  outputCost: 0.04,
  linkedTargetId: 'fixture-target',
  mcp: { enabled: false },
  functionToolCallbacks: { example: () => 'result' },
  showThinking: true,
  omitDefaults: true,
};
const modelSettings = {
  max_tokens: 4096,
  top_p: 0.9,
  top_k: 50,
  stop: ['END', 'STOP'],
  stop_sequences: ['STOP'],
  safety_model: 'safety',
  frequency_penalty: 0.1,
  presence_penalty: 0.2,
  repetition_penalty: 1.1,
  seed: 42,
  stream: true,
  custom_param: 'value',
};
describe.each([
  ['nscale', createNscaleProvider],
  ['togetherai', createTogetherAiProvider],
] as const)('%s request settings', (family, create) => {
  it.each(textRoutes)(
    'posts %s model options to the private endpoint without retrying a rate limit',
    async (mode, operation) => {
      send.mockResolvedValueOnce(
        Response.json({ error: 'slow down' }, { status: 429, headers: { 'retry-after-ms': '1' } }),
      );
      const provider = create(route(family, mode), {
        config: {
          id: 'custom-provider',
          config: {
            ...localSettings,
            basePath: '/fixture/private-secret',
            ...modelSettings,
            temperature: 0.25,
            passthrough: { temperature: 0.5, chat_template_kwargs: { thinking: true } },
          },
        },
      });
      expect(provider.id()).toBe('custom-provider');
      expect((await invoke(provider, operation.endpoint)).error).toContain('429');
      const { url, headers, body } = await requestFor('explicit-secret');
      expect(url).toBe(`${base}/${operation.endpoint}`);
      expect(headers.get('x-tenant')).toBe('tenant-secret');
      expect(body).toMatchObject({
        model,
        ...modelSettings,
        temperature: 0.5,
        chat_template_kwargs: { thinking: true },
      });
      for (const key of [...Object.keys(localSettings), 'basePath', 'passthrough']) {
        expect(body).not.toHaveProperty(key);
      }
    },
  );
});

it.each(textRoutes)(
  'sends no credentials to a private Nscale %s endpoint when the selected key is optional',
  async (mode, operation) => {
    send.mockResolvedValueOnce(Response.json(operation.reply));
    const provider = await loadApiProvider(route('nscale', mode), {
      basePath: '/fixture/private-secret',
      options: {
        config: {
          apiKeyEnvar: 'MISSING_VENDOR_KEY',
          apiBaseUrl: base,
          apiKeyRequired: false,
          useDefaultApiKey: false,
        },
        env: { NSCALE_SERVICE_TOKEN: 'provider-secret' },
      },
    });
    expect(await invoke(provider, operation.endpoint)).toMatchObject(operation.result);
    const { url, body } = await requestFor(null);
    expect(url).toBe(`${base}/${operation.endpoint}`);
    expect(body).not.toHaveProperty('basePath');
  },
);

it('forwards an empty Nscale chat model', async () => {
  send.mockResolvedValueOnce(Response.json(chat.reply));
  mockProcessEnv({ NSCALE_API_KEY: 'legacy-secret' });
  const provider = await loadApiProvider('nscale:', { options: { config: { temperature: 0.7 } } });
  expect(JSON.stringify(provider.config)).not.toContain('-secret');
  expect(await provider.callApi('hello')).toMatchObject(chat.result);
  expect(await requestFor('legacy-secret')).toMatchObject({
    body: { model: '', temperature: 0.7 },
  });
});

it('renders validated Together chat options with the provider credential', async () => {
  send.mockResolvedValueOnce(Response.json(chat.reply));
  const id = 'togetherai:chat:deepseek-ai/DeepSeek-R1';
  const provider = createTogetherAiProvider(id, {
    env: { TOGETHER_API_KEY: 'context-secret' },
    config: ProviderOptionsSchema.parse({
      id,
      env: { TOGETHER_API_KEY: 'provider-secret' },
      config: {
        tools: [{ type: 'function', function: { name: '{{ toolName }}' } }],
        response_format: { type: 'json_schema', json_schema: { name: '{{ schemaName }}' } },
        reasoning_effort: 'high',
      },
    }),
  });
  expect(
    await provider.callApi('hello', {
      prompt: { raw: 'hello', label: 'tools' },
      vars: { toolName: 'get_weather', schemaName: 'weather' },
    }),
  ).toMatchObject(chat.result);
  const { body } = await requestFor('provider-secret');
  expect(body).toMatchObject({
    tools: [{ type: 'function', function: { name: 'get_weather' } }],
    response_format: { type: 'json_schema', json_schema: { name: 'weather' } },
    reasoning_effort: 'high',
  });
});

it('forwards the response format for Together completions', async () => {
  send.mockResolvedValueOnce(Response.json(completion.reply));
  const provider = await loadApiProvider('togetherai:completion:org/model', {
    options: { config: { apiKey: 'explicit-secret', response_format: { type: 'json_object' } } },
  });
  expect(await provider.callApi('hello')).toMatchObject(completion.result);
  const { body } = await requestFor('explicit-secret');
  expect(body.response_format).toEqual({ type: 'json_object' });
});

it('requires the selected key for private Nscale images despite a native token', async () => {
  const provider = await loadApiProvider(route('nscale', 'image'), {
    options: {
      env: { NSCALE_SERVICE_TOKEN: 'provider-secret' },
      config: { apiKeyEnvar: 'MISSING_VENDOR_KEY', apiBaseUrl: base },
    },
  });
  await expect(provider.callApi('hello')).rejects.toThrow('MISSING_VENDOR_KEY');
  expect(send).not.toHaveBeenCalled();
});

it('preserves the Nscale image connection passed to the legacy creator', async () => {
  send.mockResolvedValueOnce(Response.json(image.reply));
  const provider = createNscaleProvider(route('nscale', 'image'), {
    id: 'custom-id',
    env: { NSCALE_SERVICE_TOKEN: 'service-secret' },
    config: {
      config: {
        apiBaseUrl: base + '/',
        headers: { 'X-Tenant': 'tenant-secret' },
        size: '512x512',
        response_format: 'url',
      },
    },
  });
  expect(provider.id()).toBe('custom-id');
  expect(JSON.stringify(provider.config)).not.toContain('service-secret');
  expect(await provider.callApi('hello')).toMatchObject({ ...image.result, cached: false });
  const { url, headers, body } = await requestFor('service-secret');
  expect(url).toBe(base + '/images/generations');
  expect(headers.get('x-tenant')).toBe('tenant-secret');
  expect(body).toMatchObject({ model, n: 1, size: '512x512' });
});

it.each([
  ['black-forest-labs/FLUX.1-schnell', 0.0026],
  ['ByteDance/SDXL-Lightning', 0.0016],
  ['stabilityai/stable-diffusion-xl-base-1.0', 0.006],
] as const)('charges the per-image rate for %s with the default format', async (model, cost) => {
  mockProcessEnv({ NSCALE_SERVICE_TOKEN: 'host-service-secret' });
  send.mockResolvedValueOnce(
    Response.json({ data: [{ b64_json: 'iVBORw0KGgo=' }, { b64_json: 'iVBORw0KGgo=' }] }),
  );
  const provider = await loadApiProvider('nscale:image:' + model, {
    options: { config: { n: 2, size: '1024x1024' } },
  });
  expect(await provider.callApi('hello')).toMatchObject({
    cost,
    cached: false,
    format: 'json',
    isBase64: true,
    output: 'data:image/png;base64,iVBORw0KGgo=',
  });
  const { body } = await requestFor('host-service-secret');
  expect(body).toMatchObject({ model, n: 2, size: '1024x1024', response_format: 'b64_json' });
});

describe('Fireworks and NVIDIA NIM requests', () => {
  const fireworks = 'https://api.fireworks.ai/inference/v1';
  const nvidia = 'https://integrate.api.nvidia.com/v1';
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  const rates = { inputCost: 0.001, outputCost: 0.002 };

  it.each([
    ['fireworks', 'default', fireworks, chat],
    ['fireworks', 'embedding', fireworks, embedding],
    ['fireworks', 'embeddings', fireworks, embedding],
    ['nvidia', 'default', nvidia, chat],
  ] as const)(
    'routes %s %s with only its own credential',
    async (family, mode, base, operation) => {
      mockProcessEnv({
        OPENAI_ORGANIZATION: 'unrelated-org',
        OPENAI_API_HOST: 'unrelated.invalid',
        OPENAI_BASE_URL: 'https://unrelated.invalid/v1',
      });
      const provider = await loadApiProvider(route(family, mode), {
        options: {
          config: {
            apiBaseUrl: '',
            apiKeyEnvar: '',
            organization: 'unrelated-config-org',
            ...rates,
          },
        },
      });
      const expectedMode = mode === 'embeddings' ? 'embedding' : mode;
      expect(provider.id()).toBe(route(family, expectedMode));
      const call = () => invoke(provider, operation.endpoint);
      if (mode === 'default') {
        await expect(call()).rejects.toThrow(/API key/);
      } else {
        expect((await call()).error).toMatch(/API key/);
      }
      expect(send).not.toHaveBeenCalled();

      mockProcessEnv({ [family.toUpperCase() + '_API_KEY']: 'vendor-secret' });
      send.mockResolvedValueOnce(Response.json({ ...operation.reply, usage }));
      const result = await call();
      expect(result).toMatchObject(operation.result);
      if (mode === 'default') {
        expect(result.cost).toBe(0.02);
      }
      const { url, headers, body } = await requestFor('vendor-secret');
      expect(url).toBe(base + '/' + operation.endpoint);
      expect(headers.has('openai-organization')).toBe(false);
      expect(body).toMatchObject({ model, ...operation.input });
    },
  );

  it.each([
    ['fireworks:', 'needs a model identifier'],
    ['fireworks:embedding:', 'embedding provider needs a model identifier'],
    ['fireworks:image:some-model', 'fireworks:image:* subtype is reserved'],
  ])('rejects %s in the loader', async (path, expected) => {
    await expect(loadApiProvider(path)).rejects.toThrow(expected);
  });
});

it.each([
  ['nvidia', 'NVIDIA_API_KEY', 'https://integrate.api.nvidia.com/v1'],
  ['atlascloud', 'ATLASCLOUD_API_KEY', 'https://api.atlascloud.ai/v1'],
])('redacts the key when serializing %s configuration', async (family, apiKeyEnvar, apiBaseUrl) => {
  const provider = await loadApiProvider(route(family, 'default'), {
    options: { config: { apiKey: 'hidden-key', temperature: 0.7, max_tokens: 256 } },
  });
  const json = JSON.stringify(provider);
  expect(json).not.toContain('hidden-key');
  expect(JSON.parse(json)).toMatchObject({
    provider: family,
    model,
    config: { temperature: 0.7, max_tokens: 256, apiKeyEnvar, apiBaseUrl },
  });
});

describe('compatible chat endpoint overrides', () => {
  const processBase = 'https://process.invalid/v1';
  const proxy = 'https://proxy.invalid/v1';
  const atlas = 'https://api.atlascloud.ai/v1';
  const selected = { apiKeyEnvar: 'SELECTED_VENDOR_KEY' };
  const scoped = { SELECTED_VENDOR_KEY: 'scoped-secret' };

  it.each([
    ['fireworks', selected, {}, processBase, 'host-selected-secret'],
    ['fireworks', { ...selected, apiHost: 'proxy.invalid' }, {}, proxy, 'host-selected-secret'],
    ['nvidia', selected, scoped, processBase, 'scoped-secret'],
    ['atlascloud', {}, {}, atlas, 'default-secret'],
    ['atlascloud', { ...selected, apiBaseUrl: proxy }, {}, proxy, 'host-selected-secret'],
    ['atlascloud', selected, scoped, atlas, 'scoped-secret'],
  ] as const)('sends %s with %j and %j to %s', async (family, config, env, base, key) => {
    mockProcessEnv({
      FIREWORKS_API_BASE_URL: processBase,
      NVIDIA_API_BASE_URL: processBase,
      [family.toUpperCase() + '_API_KEY']: 'default-secret',
    });
    const id = route(family, 'default');
    const provider = await loadApiProvider(id, {
      options: { config: { temperature: 0.5, inputCost: 0.001, ...config }, env },
    });
    send.mockResolvedValueOnce(
      Response.json({
        ...chat.reply,
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      }),
    );
    expect(provider.id()).toBe(id);
    const result = await provider.callApi('hello');
    expect(result).toMatchObject({
      output: 'answer',
      tokenUsage: { prompt: 5, completion: 5, total: 10, numRequests: 1 },
    });
    expect(result.cost).toBeUndefined();
    const sent = await requestFor(key);
    expect(sent.url).toBe(base + '/chat/completions');
    expect(sent.body).toMatchObject({ temperature: 0.5, model });
  });

  it('reports the AtlasCloud gateway status and diagnostic', async () => {
    const provider = await loadApiProvider('atlascloud:deepseek-v3', {
      env: { ATLASCLOUD_API_KEY: 'key' },
    });
    send.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'Invalid request' } },
        { status: 400, statusText: 'Bad Request' },
      ),
    );
    const result = await provider.callApi('hello');
    expect(result.error).toContain('400 Bad Request');
    expect(result.error).toContain('Invalid request');
  });
});

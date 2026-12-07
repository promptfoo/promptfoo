import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache } from '../../src/cache';
import { AnthropicMessagesProvider } from '../../src/providers/anthropic/messages';
import {
  CloudflareGatewayAnthropicProvider,
  CloudflareGatewayOpenAiProvider,
  createCloudflareGatewayProvider,
} from '../../src/providers/cloudflare-gateway';
import { loadApiProvider, loadApiProviders } from '../../src/providers/index';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';
import { installTracerSpy } from './openai/tracing';

import type { AnthropicMessageOptions } from '../../src/providers/anthropic/types';

const http = mockHttp('CLOUDFLARE_');
const root = 'https://gateway.ai.cloudflare.com/v1';
const gateway = { accountId: 'my-account', gatewayId: 'my-gateway' };
const base = `${root}/my-account/my-gateway`;
const model = 'served-model:tag';
const chat = 'cloudflare-gateway:openai:gpt-4o';
const anthropic = 'cloudflare-gateway:anthropic:claude-haiku-5';
const azure = 'cloudflare-gateway:azure-openai:served-model';
const deployment = { resourceName: 'workspace', deploymentName: 'production' };
const chatReply = {
  choices: [{ message: { content: 'Gateway response' } }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
};
const anthropicReply = {
  id: 'msg_fixture',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-5',
  stop_reason: 'end_turn',
  content: [{ type: 'text', text: 'Anthropic response' }],
  usage: { input_tokens: 5, output_tokens: 2 },
};

beforeEach(() => {
  mockProcessEnv({
    CF_AIG_TOKEN: undefined,
    ANTHROPIC_CUSTOM_HEADERS: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await clearCache();
});

it.each([
  ['openai', 'OPENAI_API_KEY', 'openai'],
  ['groq', 'GROQ_API_KEY', 'groq'],
  ['mistral', 'MISTRAL_API_KEY', 'mistral/v1'],
  ['perplexity-ai', 'PERPLEXITY_API_KEY', 'perplexity-ai'],
  ['grok', 'XAI_API_KEY', 'grok'],
])(
  'routes %s to its native chat path with %s and attributes the span to the upstream vendor',
  async (vendor, key, path) => {
    const spans = installTracerSpy();
    const selector = `cloudflare-gateway:${vendor}:${model}`;
    const provider = await loadApiProvider(selector, {
      options: { id: 'customer:alias', config: gateway, env: { [key]: 'vendor-key' } },
    });
    http.mockResolvedValueOnce(Response.json(chatReply));
    expect(await provider.callApi('Name a city')).toMatchObject({ output: 'Gateway response' });
    const request = http.mock.calls[0][0];
    expect(request.url).toBe(`${base}/${path}/chat/completions`);
    expect(request.headers.get('authorization')).toBe('Bearer vendor-key');
    expect(await request.json()).toMatchObject({ model });
    expect(spans).toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({
          'gen_ai.provider.name': vendor === 'mistral' ? 'mistral_ai' : vendor,
          'promptfoo.provider.id': 'customer:alias',
        }),
      }),
    );
  },
);

// These legacy selectors currently lack native protocol support. Check their
// credential mapping independently of response compatibility (see provider docs).
it.each([
  ['google-ai-studio', 'GOOGLE_API_KEY'],
  ['cohere', 'COHERE_API_KEY'],
  ['huggingface', 'HUGGINGFACE_API_KEY'],
  ['replicate', 'REPLICATE_API_KEY'],
])('recognizes the legacy %s selector and selects its %s credential', async (vendor, key) => {
  const id = `cloudflare-gateway:${vendor}:legacy-model`;
  const provider = await loadApiProvider(id, {
    options: { config: gateway, env: { [key]: 'legacy-key' } },
  });
  expect(provider.id()).toBe(id);
  http.mockResolvedValueOnce(new Response(null, { status: 400 }));
  await provider.callApi('Prompt');
  expect(http.mock.calls[0][0].headers.get('authorization')).toBe('Bearer legacy-key');
});

it('keeps the Workers AI model path in its legacy gateway URL', async () => {
  const workerModel = '@cf/meta/llama-3.1-8b-instruct';
  const id = `cloudflare-gateway:workers-ai:${workerModel}`;
  const provider = await loadApiProvider(id, {
    options: { config: gateway, env: { CLOUDFLARE_API_KEY: 'worker-key' } },
  });
  expect(provider.id()).toBe(id);
  http.mockResolvedValueOnce(new Response(null, { status: 400 }));
  await provider.callApi('Prompt');
  const request = http.mock.calls[0][0];
  expect(request.url).toContain(`${base}/workers-ai/${workerModel}`);
  expect(request.headers.get('authorization')).toBe('Bearer worker-key');
});

it('loads distinct OpenAI and Anthropic gateways with their own settings and credentials', async () => {
  mockProcessEnv({
    CLOUDFLARE_ACCOUNT_ID: 'ambient-account',
    CLOUDFLARE_GATEWAY_ID: 'ambient-gateway',
    CF_AIG_TOKEN: 'ambient-token',
  });
  const [openai, claude] = await loadApiProviders([
    {
      [chat]: {
        config: {
          ...gateway,
          apiKey: 'openai-key',
          cfAigToken: 'openai-gateway-token',
          headers: { 'X-Tenant': 'first' },
          temperature: 0.25,
          max_tokens: 100,
        },
      },
    },
    {
      [anthropic]: {
        config: {
          accountId: 'other-account',
          gatewayId: 'other-gateway',
          apiKey: 'claude-key',
          cfAigToken: 'claude-gateway-token',
          headers: { 'X-Tenant': 'second' },
        },
      },
    },
  ]);
  expect(openai.id()).toBe(chat);
  expect(claude.id()).toBe(anthropic);
  http
    .mockResolvedValueOnce(Response.json(chatReply))
    .mockResolvedValueOnce(Response.json(anthropicReply));

  expect(await openai.callApi('Question')).toMatchObject({
    output: 'Gateway response',
    tokenUsage: { prompt: 5, completion: 2, total: 7, numRequests: 1 },
  });
  expect((await claude.callApi('Question')).output).toBe('Anthropic response');

  const [[first], [second]] = http.mock.calls;
  expect(first.url).toBe(`${base}/openai/chat/completions`);
  expect(first.headers.get('authorization')).toBe('Bearer openai-key');
  expect(first.headers.get('cf-aig-authorization')).toBe('Bearer openai-gateway-token');
  expect(first.headers.get('x-tenant')).toBe('first');
  expect(await first.json()).toMatchObject({ temperature: 0.25, max_tokens: 100 });
  expect(second.url).toBe(`${root}/other-account/other-gateway/anthropic/v1/messages`);
  expect(second.headers.get('x-api-key')).toBe('claude-key');
  expect(second.headers.get('cf-aig-authorization')).toBe('Bearer claude-gateway-token');
  expect(second.headers.get('x-tenant')).toBe('second');
});

it('resolves configured environment names ahead of default variables', async () => {
  mockProcessEnv({
    CLOUDFLARE_ACCOUNT_ID: 'ambient-account',
    CLOUDFLARE_GATEWAY_ID: 'ambient-gateway',
    CF_AIG_TOKEN: 'ambient-token',
    PROJECT_ACCOUNT: 'project',
    PROJECT_GATEWAY: 'custom-gateway',
    PROJECT_TOKEN: 'custom-token',
    PROJECT_KEY: 'custom-key',
  });
  const provider = createCloudflareGatewayProvider(chat, {
    config: {
      accountIdEnvar: 'PROJECT_ACCOUNT',
      gatewayIdEnvar: 'PROJECT_GATEWAY',
      cfAigTokenEnvar: 'PROJECT_TOKEN',
      apiKeyEnvar: 'PROJECT_KEY',
    },
  });
  http.mockResolvedValueOnce(Response.json(chatReply));
  await provider.callApi('Question');
  const request = http.mock.calls[0][0];
  expect(request.url).toBe(`${root}/project/custom-gateway/openai/chat/completions`);
  expect(request.headers.get('authorization')).toBe('Bearer custom-key');
  expect(request.headers.get('cf-aig-authorization')).toBe('Bearer custom-token');
});

it('uses default environment names and returns the gateway error status', async () => {
  mockProcessEnv({
    CLOUDFLARE_ACCOUNT_ID: 'env-account',
    CLOUDFLARE_GATEWAY_ID: 'env-gateway',
    CF_AIG_TOKEN: 'env-token',
    OPENAI_API_KEY: 'vendor-key',
  });
  const provider = createCloudflareGatewayProvider(chat);
  http.mockResolvedValueOnce(Response.json({ error: { message: 'Invalid key' } }, { status: 401 }));
  expect((await provider.callApi('Question')).error).toContain('401');
  const request = http.mock.calls[0][0];
  expect(request.url).toBe(`${root}/env-account/env-gateway/openai/chat/completions`);
  expect(request.headers.get('cf-aig-authorization')).toBe('Bearer env-token');
});

it('reports a transport failure on the Mistral route', async () => {
  const id = `cloudflare-gateway:mistral:${model}`;
  const provider = createCloudflareGatewayProvider(id, {
    config: { ...gateway, apiKey: 'fixture-key', maxRetries: 0 },
  });
  expect(provider.id()).toBe(id);
  http.mockRejectedValueOnce(new Error('Fixture upstream failure'));
  expect((await provider.callApi('Question')).error).toContain('Fixture upstream failure');
});

const credentials = [
  { source: 'config', apiKey: 'configured-key', expectedKey: 'configured-key' },
  { source: 'provider environment', apiKey: undefined, expectedKey: 'scoped-key' },
];

describe.each(credentials)(
  'Cloudflare Gateway credentials for Claude from $source',
  ({ apiKey, expectedKey }) => {
    const id = 'cloudflare-gateway:anthropic:claude-sonnet-4-20250514';
    const options = {
      config: { ...gateway, apiKey },
      env: {
        ANTHROPIC_API_KEY: 'scoped-key',
        ANTHROPIC_CUSTOM_HEADERS:
          'authorization: Bearer scoped-secret\nX-Scoped-Secret: scoped-secret\nx-api-key: scoped-header-key',
      },
    };

    it('serializes the Claude identity without credentials', () => {
      const provider = createCloudflareGatewayProvider(id, options);
      expect(provider.id()).toBe(id);
      const serialized = JSON.stringify(provider);
      expect(serialized).not.toContain(expectedKey);
      const json = JSON.parse(serialized);
      expect(json.provider).toBe('cloudflare-gateway');
      expect(json.underlyingProvider).toBe('anthropic');
      expect(json.model).toBe('claude-sonnet-4-20250514');
    });

    it('does not forward scoped Anthropic gateway credentials to Cloudflare', async () => {
      mockProcessEnv({
        ANTHROPIC_API_KEY: 'ambient-key',
        ANTHROPIC_CUSTOM_HEADERS:
          'Authorization: Bearer host-secret\nX-Host-Secret: host-secret\nX-API-Key: host-header-key',
      });
      const provider = createCloudflareGatewayProvider(id, options);
      http.mockResolvedValueOnce(Response.json(anthropicReply));
      await withCompletedCache(async () => {
        expect((await provider.callApi('Same prompt')).output).toBe('Anthropic response');
        expect(await provider.callApi('Same prompt')).toMatchObject({
          cached: true,
          output: 'Anthropic response',
        });
      });
      expect(http).toHaveBeenCalledOnce();
      const headers = http.mock.calls[0][0].headers;
      expect(headers.has('authorization')).toBe(false);
      expect(headers.has('x-host-secret')).toBe(false);
      expect(headers.has('x-scoped-secret')).toBe(false);
      expect(headers.get('x-api-key')).toBe(expectedKey);
    });
  },
);

it('keeps future Claude thinking and sampling rules through the Anthropic gateway', async () => {
  const spans = installTracerSpy();
  const provider = createCloudflareGatewayProvider(anthropic, {
    id: 'customer:alias',
    config: {
      ...gateway,
      apiKey: 'anthropic-key',
      max_tokens: 10000,
      temperature: 0.5,
      top_p: 0.9,
    },
  });
  http.mockResolvedValueOnce(Response.json(anthropicReply));
  await provider.callApi(
    JSON.stringify([
      { role: 'user', content: 'Think', thinking: { type: 'enabled', budget_tokens: 5000 } },
    ]),
  );
  const request = http.mock.calls[0][0];
  const body = await request.json();
  expect(body).toMatchObject({
    model: 'claude-haiku-5',
    max_tokens: 10000,
    thinking: { type: 'adaptive' },
  });
  expect(body).not.toHaveProperty('temperature');
  expect(body).not.toHaveProperty('top_p');
  expect(spans).toContainEqual(
    expect.objectContaining({
      attributes: expect.objectContaining({
        'gen_ai.provider.name': 'anthropic',
        'promptfoo.provider.id': 'customer:alias',
      }),
    }),
  );
});

it.each([
  [undefined, '2024-12-01-preview'],
  ['2024-06-01', '2024-06-01'],
])('routes Azure to the configured deployment with version %s', async (apiVersion, expected) => {
  const provider = createCloudflareGatewayProvider(azure, {
    config: { ...gateway, ...deployment, apiKey: 'azure-key', apiVersion },
  });
  http.mockResolvedValueOnce(Response.json(chatReply));
  await provider.callApi('Question');
  const request = http.mock.calls[0][0];
  expect(request.url).toBe(
    `${base}/azure-openai/workspace/production/chat/completions?api-version=${expected}`,
  );
  expect(request.headers.get('api-key')).toBe('azure-key');
});

it('serializes the OpenAI identity without its API key', () => {
  const provider = createCloudflareGatewayProvider(chat, {
    config: { ...gateway, apiKey: 'upstream-secret' },
  });
  expect(provider.id()).toBe(chat);
  const json = JSON.stringify(provider);
  expect(json).not.toContain('upstream-secret');
  expect(JSON.parse(json)).toMatchObject({
    provider: 'cloudflare-gateway',
    underlyingProvider: 'openai',
    model: 'gpt-4o',
  });
});

it.each([
  ['cloudflare-gateway:openai', gateway, 'Invalid cloudflare-gateway provider path'],
  ['cloudflare-gateway:openai:', gateway, 'Model name is required'],
  [
    'cloudflare-gateway:bedrock:anthropic.claude-v2',
    gateway,
    'Unsupported Cloudflare AI Gateway provider',
  ],
  [chat, { gatewayId: 'supplied' }, 'Cloudflare account ID required'],
  [chat, { accountId: 'supplied' }, 'Cloudflare AI Gateway ID required'],
  [azure, { ...gateway, deploymentName: 'supplied' }, 'Azure OpenAI requires resourceName'],
  [azure, { ...gateway, resourceName: 'supplied' }, 'Azure OpenAI requires deploymentName'],
  [azure, { ...gateway, ...deployment }, 'Azure OpenAI API key is required'],
] as const)('rejects %s with %j', (id, config, message) => {
  mockProcessEnv({ AZURE_OPENAI_API_KEY: undefined });
  expect(() => createCloudflareGatewayProvider(id, { config })).toThrow(message);
});

it('sends the same Messages body and parses the same structured answer as direct Claude', async () => {
  const schema = {
    type: 'object' as const,
    properties: { answer: { type: 'string' } },
    required: ['answer'],
    additionalProperties: false as const,
  };
  const claudeConfig = {
    apiKey: 'testApiKey',
    tools: [{ name: 'lookup', input_schema: schema }],
    thinking: { type: 'adaptive' },
    effort: 'low',
    stop_sequences: ['END'],
    output_format: { type: 'json_schema', schema },
  } satisfies AnthropicMessageOptions;
  const direct = new AnthropicMessagesProvider('claude-sonnet-5', { config: claudeConfig });
  const proxied = new CloudflareGatewayAnthropicProvider('claude-sonnet-5', {
    config: { ...gateway, ...claudeConfig, cfAigToken: 'gateway-token' },
  });
  for (const provider of [direct, proxied]) {
    http.mockResolvedValueOnce(
      Response.json({
        ...anthropicReply,
        content: [{ type: 'text', text: '{"answer":"Ready"}' }],
      }),
    );
    expect((await provider.callApi('Test prompt')).output).toEqual({ answer: 'Ready' });
  }

  expect(http).toHaveBeenCalledTimes(2);
  const [[directRequest], [gatewayRequest]] = http.mock.calls;
  expect(gatewayRequest.url).toBe(`${base}/anthropic/v1/messages`);
  const gatewayBody = await gatewayRequest.json();
  expect(gatewayBody).toEqual(await directRequest.json());
  expect(gatewayBody).toMatchObject({
    tools: [{ name: 'lookup', input_schema: schema }],
    thinking: { type: 'adaptive' },
    stop_sequences: ['END'],
    output_config: { effort: 'low', format: { type: 'json_schema', schema } },
  });
  const headers = gatewayRequest.headers;
  expect(headers.get('cf-aig-authorization')).toBe('Bearer gateway-token');
  expect(headers.get('x-api-key')).toBe('testApiKey');
});

it('requires an API key before sending a gateway request with a saved Claude Code login', async () => {
  mockProcessEnv({}, { clearPrefixes: ['ANTHROPIC_', 'CLAUDE_'] });
  const claudeConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-cf-claude-'));
  try {
    fs.writeFileSync(
      path.join(claudeConfigDir, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'claude-code-token' } }),
    );
    const provider = new CloudflareGatewayAnthropicProvider('claude-sonnet-5', {
      config: { ...gateway, apiKeyRequired: false },
      env: { ANTHROPIC_API_KEY: '', CLAUDE_CONFIG_DIR: claudeConfigDir },
    });

    expect(provider.usingClaudeCodeOAuth).toBe(false);
    expect(provider.requiresApiKey()).toBe(true);
    await expect(provider.callApi('Hello')).rejects.toThrow('Anthropic API key is not set');
    expect(http).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(claudeConfigDir, { recursive: true, force: true });
  }
});

it.each([
  ['openai', {}, undefined],
  ['groq', {}, undefined],
  ['openai', { apiKeyEnvar: 'FAKE_CUSTOM_KEY' }, 'Bearer fake-custom-key-for-test'],
  ['groq', { useDefaultApiKey: undefined }, 'Bearer fake-groq-key-for-test'],
])(
  'selects the %s route key with useDefaultApiKey: false overridden by %o',
  async (route, keyConfig, expectedAuthorization) => {
    const restoreEnv = mockProcessEnv({
      OPENAI_API_KEY: 'sk-fake-openai-for-test',
      GROQ_API_KEY: 'fake-groq-key-for-test',
      FAKE_CUSTOM_KEY: 'fake-custom-key-for-test',
    });
    try {
      const provider = new CloudflareGatewayOpenAiProvider(route, 'test-model', {
        config: {
          accountId: 'testAccountId',
          gatewayId: 'testGatewayId',
          cfAigToken: 'fake-cf-aig-token-for-test',
          apiKeyRequired: false,
          useDefaultApiKey: false,
          ...keyConfig,
        },
      });
      http.mockResolvedValueOnce(Response.json(chatReply));

      await provider.callApi('Test prompt');

      expect(http).toHaveBeenCalledOnce();
      const headers = Object.fromEntries(http.mock.calls[0][0].headers);
      expect(headers['cf-aig-authorization']).toBe('Bearer fake-cf-aig-token-for-test');
      expect(headers.authorization).toBe(expectedAuthorization);
    } finally {
      restoreEnv();
    }
  },
);

it.each([
  ['openai', 'org-fake-for-test'],
  ['groq', undefined],
  ['azure-openai', undefined],
])('sends OPENAI_ORGANIZATION on the %s route only if it is OpenAI', async (route, expected) => {
  const restoreEnv = mockProcessEnv({ OPENAI_ORGANIZATION: 'org-fake-for-test' });
  try {
    const provider = new CloudflareGatewayOpenAiProvider(route, 'test-model', {
      config: {
        ...gateway,
        apiKey: 'testApiKey',
        resourceName: 'my-resource',
        deploymentName: 'my-deployment',
      },
    });
    http.mockResolvedValueOnce(Response.json(chatReply));

    await provider.callApi('Test prompt');

    expect(http).toHaveBeenCalledOnce();
    expect(http.mock.calls[0][0].headers.get('openai-organization') ?? undefined).toBe(expected);
  } finally {
    restoreEnv();
  }
});

it('keeps the gateway token when a prompt sets its own headers', async () => {
  const provider = new CloudflareGatewayAnthropicProvider('claude-sonnet-5', {
    config: {
      ...gateway,
      apiKey: 'testApiKey',
      cfAigToken: 'fake-cf-aig-token-for-test',
      headers: { 'x-provider-header': 'from-provider' },
    },
  });
  http.mockImplementation(async () => Response.json(anthropicReply));

  await provider.callApi('Test prompt', {
    prompt: {
      raw: 'Test prompt',
      label: 'Test prompt',
      config: { headers: { 'x-prompt-header': 'from-prompt' } },
    },
    vars: {},
  });

  const headers = http.mock.calls[0][0].headers;
  expect(headers.get('cf-aig-authorization')).toBe('Bearer fake-cf-aig-token-for-test');
  expect(headers.get('x-provider-header')).toBe('from-provider');
  expect(headers.get('x-prompt-header')).toBe('from-prompt');
});

it('does not cache gateway-token requests when a prompt sets empty headers', () =>
  withCompletedCache(async () => {
    const provider = new CloudflareGatewayAnthropicProvider('claude-sonnet-5', {
      label: 'gateway-cache-test',
      config: { ...gateway, apiKey: 'testApiKey', cfAigToken: 'fake-cf-aig-token-for-test' },
    });
    const create = vi
      .spyOn(provider.anthropic.messages, 'create')
      .mockResolvedValue(anthropicReply as any);
    const context = {
      prompt: { raw: 'Same prompt', label: 'Same prompt', config: { headers: {} } },
      vars: {},
    };

    await provider.callApi('Same prompt', context);
    const second = await provider.callApi('Same prompt', context);

    expect(second.cached).toBeFalsy();
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][1]?.headers).toMatchObject({
      'cf-aig-authorization': 'Bearer fake-cf-aig-token-for-test',
    });
  }));

it('keeps the gateway credentials when a prompt sets its own headers', async () => {
  const provider = new CloudflareGatewayOpenAiProvider('azure-openai', 'gpt-4', {
    config: {
      ...gateway,
      apiKey: 'fake-azure-key-for-test',
      cfAigToken: 'fake-cf-aig-token-for-test',
      resourceName: 'my-resource',
      deploymentName: 'my-deployment',
      headers: { 'x-provider-header': 'from-provider', 'X-Tenant': 'from-provider' },
    },
  });
  http.mockResolvedValueOnce(Response.json(chatReply));

  await provider.callApi('Test prompt', {
    prompt: {
      raw: 'Test prompt',
      label: 'Test prompt',
      config: { headers: { 'x-prompt-header': 'from-prompt', 'x-tenant': 'from-prompt' } },
    },
    vars: {},
  });

  const sentHeaders = (vi.mocked(fetch).mock.calls[0][1] as { headers: Record<string, string> })
    .headers;
  expect(sentHeaders).toMatchObject({
    'api-key': 'fake-azure-key-for-test',
    'cf-aig-authorization': 'Bearer fake-cf-aig-token-for-test',
    'x-provider-header': 'from-provider',
    'x-prompt-header': 'from-prompt',
    'x-tenant': 'from-prompt',
  });
  // A prompt header replaces a provider header of the same name in any letter case.
  expect(sentHeaders).not.toHaveProperty('X-Tenant');
});

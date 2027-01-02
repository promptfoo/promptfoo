import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import { getEnvOverridesProvider, setEnvOverridesProvider } from '../../src/envOverrides';
import logger from '../../src/logger';
import { AI21ChatCompletionProvider } from '../../src/providers/ai21';
import { AzureChatCompletionProvider } from '../../src/providers/azure/chat';
import { CloudflareAiChatCompletionProvider } from '../../src/providers/cloudflare-ai';
import { createCloudflareGatewayProvider } from '../../src/providers/cloudflare-gateway';
import { CohereChatCompletionProvider, CohereEmbeddingProvider } from '../../src/providers/cohere';
import { AIStudioChatProvider } from '../../src/providers/google/ai.studio';
import { GeminiImageProvider } from '../../src/providers/google/gemini-image';
import { GoogleImageProvider } from '../../src/providers/google/image';
import { GoogleInteractionsProvider } from '../../src/providers/google/interactions';
import { GoogleLiveProvider } from '../../src/providers/google/live';
import { VertexChatProvider } from '../../src/providers/google/vertex';
import {
  HuggingfaceChatCompletionProvider,
  HuggingfaceFeatureExtractionProvider,
  HuggingfaceSentenceSimilarityProvider,
  HuggingfaceTextClassificationProvider,
  HuggingfaceTextGenerationProvider,
  HuggingfaceTokenExtractionProvider,
} from '../../src/providers/huggingface';
import { loadApiProvider } from '../../src/providers/index';
import {
  MistralChatCompletionProvider,
  MistralEmbeddingProvider,
} from '../../src/providers/mistral';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { mergeProviderEnv } from '../../src/providers/registry';
import { SlackProvider } from '../../src/providers/slack';
import { SnowflakeCortexProvider } from '../../src/providers/snowflake';
import { VoyageEmbeddingProvider } from '../../src/providers/voyage';
import { XAIImageProvider } from '../../src/providers/xai/image';
import { XAIResponsesProvider } from '../../src/providers/xai/responses';
import { XAIVideoProvider } from '../../src/providers/xai/video';
import { XAIVoiceProvider } from '../../src/providers/xai/voice';
import { checkProviderApiKeys } from '../../src/util/provider';
import { ProviderOptionsSchema } from '../../src/validators/providers';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';

import type {
  ApiProvider,
  ApiSimilarityProvider,
  ProviderOptions,
} from '../../src/types/providers';

vi.mock('../../src/telemetry', () => ({ default: { record: vi.fn() } }));

// Record the upgrade request and stop before the streaming session begins.
const refused = new Error('fixture refused upgrade');
vi.mock('ws', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ws')>()),
  default: function (url: string, init?: RequestInit) {
    void http(new Request(url, init));
    throw refused;
  },
}));

// Clear every vendor's ambient credentials while recording requests after the provider transport.
const http = mockHttp('');
aroundEach((run) => withCacheEnabled(false, run));

function respond(data: unknown) {
  http.mockImplementation(async () => Response.json(data));
}

function sent() {
  expect(http).toHaveBeenCalledOnce();
  return http.mock.calls[0][0];
}

const chatReply = { choices: [{ message: { role: 'assistant', content: 'fixture output' } }] };
const vectorReply = { data: [{ embedding: [1] }] };

function call(provider: ApiProvider) {
  if ('callSimilarityApi' in provider) {
    return (provider as ApiSimilarityProvider).callSimilarityApi('before', 'after');
  }
  return provider.callEmbeddingApi ? provider.callEmbeddingApi('hello') : provider.callApi('hello');
}

async function request(provider: ApiProvider) {
  http.mockClear();
  await call(provider).catch((err) => {
    if (err !== refused) {
      throw err;
    }
  });
  return sent();
}

async function authorization(provider: ApiProvider) {
  return (await request(provider)).headers.get('Authorization');
}

const googleKey = (req: Request) => req.headers.get('x-goog-api-key');
const liveKey = (req: Request) => new URL(req.url).searchParams.get('key');
const azureKey = (req: Request) => req.headers.get('api-key');
const bearer = (req: Request) => req.headers.get('Authorization')?.match(/^Bearer (.+)$/)?.[1];

async function denied(provider: ApiProvider) {
  http.mockClear();
  const result = await call(provider).catch((err) => ({ error: String(err) }));
  expect(result.error).toMatch(/key|credential|authentication/i);
  expect(http).not.toHaveBeenCalled();
}

describe('provider environment scopes', () => {
  const previousProvider = getEnvOverridesProvider();
  function register(values: Record<string, string>) {
    setEnvOverridesProvider(
      (layer) => (layer === 'provider' ? { ...values } : previousProvider?.(layer)),
      {
        providerLayer: true,
      },
    );
  }

  beforeEach(() => {
    mockProcessEnv({ IS_TESTING: 'true' });
    // Stop media generation after its authenticated submission.
    http.mockImplementation(async () =>
      Response.json({ error: 'submission refused' }, { status: 400 }),
    );
  });
  afterEach(() => {
    setEnvOverridesProvider(previousProvider);
    vi.restoreAllMocks();
  });

  it('prefers registered provider credentials over suite credentials, below explicit provider env', async () => {
    setEnvOverridesProvider(
      (layer) => ({
        OPENAI_API_KEY: `${layer}-key`,
        GOOGLE_API_KEY: `${layer}-key`,
      }),
      { providerLayer: true },
    );
    expect({
      openai: bearer(await request(new OpenAiChatCompletionProvider('fixture'))),
      google: googleKey(await request(new AIStudioChatProvider('gemini-2.5-flash'))),
    }).toEqual({ openai: 'provider-key', google: 'provider-key' });
    const env = { OPENAI_API_KEY: 'explicit-key', GOOGLE_API_KEY: 'explicit-key' };
    expect({
      openai: bearer(await request(new OpenAiChatCompletionProvider('fixture', { env }))),
      google: googleKey(await request(new AIStudioChatProvider('gemini-2.5-flash', { env }))),
    }).toEqual({ openai: 'explicit-key', google: 'explicit-key' });
  });

  it.each([
    ['abliteratedai:fixture', 'ABLITERATEDAI_API_KEY', 'ABLITERATEDAI_API_KEY', bearer],
    ['openai:chat:fixture', 'OPENAI_API_KEY', 'OPENAI_API_KEY', bearer],
    ['google:gemini-2.5-flash', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', googleKey],
    ['fireworks:fixture', 'FIREWORKS_API_KEY', 'FIREWORKS_API_KEY', bearer],
  ] as const)(
    'preserves credential scopes through the %s loader',
    async (route, key, registeredKey, read) => {
      const values = { [registeredKey]: 'provider-key', DEPLOYMENT_ONLY: 'provider-secret' };
      register(values);
      const provider = await loadApiProvider(route, {
        env: { [key]: 'suite-key' },
        options: { label: `{{env.${key}}}|{{env.DEPLOYMENT_ONLY}}` },
      });
      expect(read(await request(provider))).toBe('provider-key');
      expect(provider.label).toBe('suite-key|{{env.DEPLOYMENT_ONLY}}');
      values[registeredKey] = 'rotated-key';
      expect(read(await request(provider))).toBe('rotated-key');
      const override = (env: Record<string, string>) =>
        loadApiProvider(route, {
          env: { [key]: 'suite-key' },
          options: { env },
        });
      const explicit = await override({ [registeredKey]: 'explicit-key' });
      expect(read(await request(explicit))).toBe('explicit-key');
      await denied(await override({ [key]: '', [registeredKey]: '' }));
      register({ [key]: '', [registeredKey]: '' });
      await denied(provider);
    },
  );

  const chat = '/chat/completions';
  const azure = {
    route: 'azure:chat:deployment',
    create: (options: ProviderOptions) => new AzureChatCompletionProvider('deployment', options),
    fallback: undefined,
    path: '/openai/deployments/deployment' + chat,
  };
  const openai = {
    route: 'openai:chat:gpt-4.1-mini',
    create: (options: ProviderOptions) => new OpenAiChatCompletionProvider('gpt-4.1-mini', options),
    fallback: 'https://api.openai.com/v1',
    path: chat,
  };
  const mistral = {
    route: 'mistral:chat:mistral-large-latest',
    create: (options: ProviderOptions) =>
      new MistralChatCompletionProvider('mistral-large-latest', options),
    fallback: 'https://api.mistral.ai/v1',
    path: chat,
  };
  const mistralEmbedding = {
    route: 'mistral:embedding:mistral-embed',
    create: (options: ProviderOptions) => new MistralEmbeddingProvider(options),
    fallback: mistral.fallback,
    path: '/embeddings',
  };
  const azureAlias = { ...azure, route: 'azureopenai:chat:deployment' };

  const namedProviders: [string, string, unknown, (options: ProviderOptions) => ApiProvider][] = [
    [
      'ai21:chat:jamba-large',
      'AI21_API_KEY',
      chatReply,
      (options) => new AI21ChatCompletionProvider('jamba-large', options),
    ],
    [
      'cohere:embedding:embed-english-v3.0',
      'COHERE_API_KEY',
      { embeddings: [[1]] },
      (options) => new CohereEmbeddingProvider('embed-english-v3.0', options.config, options.env),
    ],
    [mistral.route, 'MISTRAL_API_KEY', chatReply, mistral.create],
    ['mistral:embedding', 'MISTRAL_API_KEY', vectorReply, mistralEmbedding.create],
    [
      'voyage:voyage-3.5',
      'VOYAGE_API_KEY',
      vectorReply,
      (options) => new VoyageEmbeddingProvider('voyage-3.5', options.config, options.env),
    ],
  ];
  it.each(namedProviders)(
    '%s sends the selected bearer and honors masks after loading',
    async (route, key, data, create) => {
      respond(data);
      const registered = { [key]: 'registered' };
      register(registered);
      const load = (env?: Record<string, string>, apiKeyEnvar?: string, apiKey?: string) =>
        loadApiProvider(route, {
          env: { [key]: 'suite', NAMED_KEY: 'suite-named' },
          options: { env, config: { apiKeyEnvar, apiKey } },
        });
      const initial = await load();
      expect(await authorization(initial)).toBe('Bearer registered');
      registered[key] = 'rotated';
      expect(await authorization(initial)).toBe('Bearer rotated');

      const vendor = { [key]: 'vendor' };
      const named = { ...vendor, NAMED_KEY: 'named' };
      const direct = (env: Record<string, string>, apiKeyEnvar = 'NAMED_KEY', apiKey?: string) =>
        create({ env, config: { apiKeyEnvar, apiKey } });
      const dynamic = direct(vendor, 'CALL_KEY');
      http.mockClear();
      const tenants = ['left', 'right'];
      await Promise.all(
        tenants.map((tenant) => cliState.withEnv({ CALL_KEY: tenant }, () => call(dynamic))),
      );
      expect(http.mock.calls.map(([req]) => bearer(req)).sort()).toEqual(tenants);
      await cliState.withEnv({ NAMED_KEY: 'later', [key]: 'other' }, async () => {
        expect(await authorization(await load(vendor, 'MISSING'))).toBe('Bearer vendor');
        expect(await authorization(await load(vendor, 'NAMED_KEY'))).toBe('Bearer suite-named');
        expect(await authorization(direct(named))).toBe('Bearer named');
        expect(await authorization(direct(named, 'NAMED_KEY', 'config'))).toBe('Bearer config');
        http.mockClear();
        for (const masked of [
          await load({ [key]: '' }),
          direct({ [key]: '' }, 'MISSING'),
          direct({ ...vendor, NAMED_KEY: '' }),
        ]) {
          await expect(call(masked)).rejects.toThrow(/API key (must be|is not) set/);
        }
        expect(http).not.toHaveBeenCalled();
      });
    },
  );

  it('sends the registered or explicit Cohere chat credential and refuses an explicit mask', async () => {
    register({ COHERE_API_KEY: 'registered' });
    respond({ text: 'fixture output' });
    const load = (key?: string) =>
      loadApiProvider('cohere:chat:command-r', {
        env: { COHERE_API_KEY: 'suite' },
        options: { env: key === undefined ? undefined : { COHERE_API_KEY: key } },
      });
    expect(await authorization(await load())).toBe('Bearer registered');
    expect(await authorization(await load('explicit'))).toBe('Bearer explicit');
    http.mockClear();
    const empty = new CohereChatCompletionProvider('command-r', { env: { COHERE_API_KEY: '' } });
    for (const masked of [empty, await load('')]) {
      expect((await masked.callApi('hello')).error).toContain('Cohere API key is not set');
    }
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    ['abliteratedai:fixture', 'ABLITERATEDAI_API_BASE_URL', 'https://api.abliteratedai.io'],
    ['anthropic:messages:claude-sonnet-4-5', 'ANTHROPIC_BASE_URL'],
    ['f5:fixture', 'F5_API_BASE_URL'],
  ])('prefers registered endpoints to suite defaults for %s', async (route, key, fallback) => {
    async function destination(explicit?: string) {
      const provider = await loadApiProvider(route, {
        env: { [key]: 'https://suite.example' },
        options: {
          config: { apiKey: 'fixture' },
          env: explicit ? { [key]: explicit } : undefined,
        },
      });
      const sent = await request(provider);
      return new URL(sent.url).origin;
    }
    register({ [key]: 'https://registered.example' });
    respond(chatReply);
    expect(await destination()).toBe('https://registered.example');
    expect(await destination('https://explicit.example')).toBe('https://explicit.example');
    if (fallback) {
      register({ [key]: '' });
      expect(await destination()).toBe(fallback);
    }
  });

  it('preserves provider scope across Vertex Express image credential aliases', async () => {
    const provider = await loadApiProvider('google:gemini-2.5-flash-image', {
      env: { VERTEX_API_KEY: 'suite-vertex-key' },
      options: { config: { vertexai: true }, env: { GOOGLE_API_KEY: 'provider-google-key' } },
    });
    respond({});
    await provider.callApi('a blue square');
    const request = sent();
    expect(request.url).toBe(
      'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash-image:generateContent',
    );
    expect(request.headers.get('x-goog-api-key')).toBe('provider-google-key');
  });

  describe.each([
    ['snowflake:fixture', 'SNOWFLAKE_ACCOUNT_IDENTIFIER', 'SNOWFLAKE_API_KEY', 'accountIdentifier'],
    ['cloudera:fixture', 'CDP_DOMAIN', 'CDP_TOKEN', 'domain'],
  ])('%s endpoint and credential scopes', (route, endpointKey, credentialKey, configKey) => {
    const values = (scope: string) => ({
      [endpointKey]: `${scope}.example.invalid`,
      [credentialKey]: `${scope}-key`,
    });
    const url = (scope: string) =>
      route.startsWith('snowflake:')
        ? `https://${scope}.example.invalid.snowflakecomputing.com/api/v2/cortex/inference:complete`
        : `https://${scope}.example.invalid/namespaces/serving-default/endpoints/fixture/v1/chat/completions`;
    it('selects a matching endpoint and token as each environment layer takes precedence', async () => {
      respond(chatReply);
      async function check(source: string, context: Parameters<typeof loadApiProvider>[1] = {}) {
        const provider = await loadApiProvider(route, context);
        http.mockClear();
        expect(await provider.callApi('hello')).toMatchObject({ output: 'fixture output' });
        const req = sent();
        expect(req.url).toBe(url(source));
        expect(req.headers.get('Authorization')).toBe(`Bearer ${source}-key`);
      }
      mockProcessEnv(values('process'));
      await check('process');
      await cliState.withEnvFileOverrides(values('file'), async () => {
        await check('file');
        await check('suite', { env: values('suite') });
      });
      setEnvOverridesProvider((layer) => (layer === 'suite' ? values('legacy') : undefined));
      await check('legacy');
      register(values('registered'));
      const env = values('suite');
      const options = { env: values('provider') };
      await check('registered', { env });
      await check('provider', { env, options });
      await check('config', {
        env,
        options: {
          ...options,
          config: { [configKey]: 'config.example.invalid', apiKey: 'config-key' },
        },
      });
    });

    it('preserves the existing empty provider endpoint behavior', async () => {
      register(values('registered'));
      respond(chatReply);
      const loading = loadApiProvider(route, {
        env: values('suite'),
        options: { env: { [endpointKey]: '' } },
      });
      if (route.startsWith('snowflake:')) {
        await expect(loading).rejects.toThrow('Snowflake provider requires an account identifier');
        expect(http).not.toHaveBeenCalled();
      } else {
        const provider = await loading;
        expect(await provider.callApi('hello')).toMatchObject({ output: 'fixture output' });
        expect(sent().url).toBe(url('registered'));
      }
    });
  });

  it.each([
    ['provider-client', 'provider-client'],
    ['', 'promptfoo'],
  ])('sends the Cohere client header for override %j', async (name, expected) => {
    mockProcessEnv({ COHERE_CLIENT_NAME: 'ambient-client' });
    respond({ text: 'ok', embeddings: [[1]] });
    const env = { COHERE_API_KEY: 'fixture', COHERE_CLIENT_NAME: name };
    const chat = new CohereChatCompletionProvider('command-r', { env });
    const embedding = new CohereEmbeddingProvider('embed-english-v3.0', {}, env);
    await cliState.withEnv({ COHERE_CLIENT_NAME: 'suite-client' }, async () => {
      await chat.callApi('hello');
      await embedding.callEmbeddingApi('hello');
    });
    const headers = http.mock.calls.map(([request]) => request.headers.get('X-Client-Name'));
    expect(headers).toEqual([expected, expected]);
  });
  it('sends the selected Azure credential to the preferred base when a host is also present', async () => {
    const config = { apiKeyEnvar: 'Project_Key' };
    const env = {
      AZURE_API_HOST: 'host.example.invalid',
      AZURE_API_BASE_URL: 'https://base.example.invalid',
      AZURE_API_KEY: 'vendor',
      PROJECT_KEY: 'upper',
      project_key: 'lower',
      Project_Key: 'selected',
    };
    mockProcessEnv({ Project_Key: 'process-key' });
    const req = await request(azure.create({ config, env }));
    expect(req.url.split('?')[0]).toBe('https://base.example.invalid' + azure.path);
    expect(azureKey(req)).toBe('selected');
    expect(
      azureKey(await request(azure.create({ env, config: { ...config, apiKey: 'literal' } }))),
    ).toBe('literal');
    await denied(azure.create({ config, env: { ...env, Project_Key: '' } }));
    await denied(azure.create({ config: { apiKeyEnvar: 'MISSING' }, env }));
  });

  it('sends the highest unmasked Azure key at dispatch', async () => {
    const alias = (key: string) => ({ AZURE_OPENAI_API_KEY: key });
    const read = async (env?: Record<string, string>) => {
      const provider = azure.create({ config: { apiBaseUrl: 'https://azure.example' }, env });
      return azureKey(await request(provider));
    };
    mockProcessEnv({ AZURE_API_KEY: 'process', ...alias('process-alias') });
    expect(await read()).toBe('process');
    expect(await read({ AZURE_API_KEY: '' })).toBe('process-alias');
    await cliState.withEnvFileOverrides(alias('file'), async () => {
      expect(await read()).toBe('file');
      await cliState.withEnv(alias('suite'), async () => {
        expect(await read()).toBe('suite');
        expect(await read(alias('provider'))).toBe('provider');
      });
    });
    await cliState.withEnvFileOverrides(
      { AZURE_API_KEY: 'file-primary', ...alias('file-alias') },
      async () => {
        await cliState.withEnv(alias('suite'), async () => expect(await read()).toBe('suite'));
        await cliState.withEnv(alias(''), async () => expect(await read()).toBe('file-primary'));
      },
    );
  });

  it.each([
    { ...openai, host: 'OPENAI_API_HOST', base: 'OPENAI_API_BASE_URL' },
    { ...openai, host: 'OPENAI_API_HOST', base: 'OPENAI_BASE_URL' },
    { ...mistral, host: 'MISTRAL_API_HOST', base: 'MISTRAL_API_BASE_URL' },
    { ...mistralEmbedding, host: 'MISTRAL_API_HOST', base: 'MISTRAL_API_BASE_URL' },
    { ...azure, host: 'AZURE_API_HOST', base: 'AZURE_API_BASE_URL' },
    { ...azureAlias, host: 'AZURE_OPENAI_API_HOST', base: 'AZURE_OPENAI_API_BASE_URL' },
    { ...azure, host: 'AZURE_API_HOST', base: 'AZURE_OPENAI_BASE_URL' },
  ] as const)(
    '$route sends requests to the effective endpoint across $host and $base masks',
    async ({ route, create, path, fallback, host, base }) => {
      respond(path === '/embeddings' ? vectorReply : chatReply);
      const config = { apiKey: 'fixture' };
      const suite = { [host]: 'host.example', [base]: 'https://base.example/custom' };
      const viaHost = path === azure.path ? 'https://host.example' : 'https://host.example/v1';
      const viaBase = 'https://base.example/custom';
      const check = async (provider: ApiProvider, expected: string) => {
        const sent = await request(provider);
        expect(sent.url.split('?')[0]).toBe(expected + path);
      };
      mockProcessEnv({ [host]: 'process.example' });
      await cliState.withEnvFileOverrides({ [base]: 'https://file.example' }, async () => {
        await check(create({ config }), 'https://file.example');
        await cliState.withEnv(suite, async () => {
          const load = (env: Record<string, string>) =>
            loadApiProvider(route, {
              env: { [host]: 'lower.example', [base]: 'https://lower.example' },
              options: { env, config },
            });
          await check(create({ config, env: suite }), path === azure.path ? viaBase : viaHost);
          await check(await load({ [host]: suite[host] }), viaHost);
          await check(await load({ [base]: viaBase }), viaBase);
          await check(create({ config, env: { [host]: '' } }), viaBase);
          await check(create({ config, env: { [base]: '' } }), viaHost);
          await check(
            create({
              config: { ...config, apiBaseUrl: 'https://config.example/custom' },
              env: suite,
            }),
            'https://config.example/custom',
          );
          const masked = create({ config, env: { [host]: '', [base]: '' } });
          if (fallback) {
            await check(masked, fallback);
          } else {
            http.mockClear();
            await expect(masked.callApi('hello')).rejects.toThrow('Azure API host must be set');
            expect(http).not.toHaveBeenCalled();
          }
        });
      });
    },
  );

  it('validates OpenAI model routing using the selected provider endpoint', async () => {
    const target = await loadApiProvider('openai:chat:gpt-5.3-codex-spark', {
      env: { OPENAI_API_HOST: 'api.openai.com' },
      options: {
        env: { OPENAI_API_BASE_URL: 'https://gateway.example.invalid/v1' },
        config: { apiKey: 'fixture' },
      },
    });
    expect((await request(target)).url).toBe('https://gateway.example.invalid/v1/chat/completions');
  });
  it.each([
    ['grok-4', XAIResponsesProvider, 'XAI_API_KEY', bearer],
    ['grok-imagine-image', XAIImageProvider, 'XAI_API_KEY', bearer],
    ['grok-imagine-video', XAIVideoProvider, 'XAI_API_KEY', bearer],
    ['grok-voice', XAIVoiceProvider, 'XAI_API_KEY', bearer],
    ['gemini-live', GoogleLiveProvider, 'GEMINI_API_KEY', liveKey],
    ['imagen-4.0-generate-001', GoogleImageProvider, 'GEMINI_API_KEY', googleKey],
    ['gemini-2.5-flash-image', GeminiImageProvider, 'GEMINI_API_KEY', googleKey],
    ['hf-chat', HuggingfaceChatCompletionProvider, 'HF_API_TOKEN', bearer],
    ['hf-text-generation', HuggingfaceTextGenerationProvider, 'HF_API_TOKEN', bearer],
    ['hf-text-classification', HuggingfaceTextClassificationProvider, 'HF_API_TOKEN', bearer],
    ['hf-embedding', HuggingfaceFeatureExtractionProvider, 'HF_API_TOKEN', bearer],
    ['hf-similarity', HuggingfaceSentenceSimilarityProvider, 'HF_API_TOKEN', bearer],
    ['hf-token-classification', HuggingfaceTokenExtractionProvider, 'HF_API_TOKEN', bearer],
  ] as const)(
    '%s uses retained credentials across scopes and honors a mask',
    async (model, Provider, key, read) => {
      const env = { [key]: 'provider-key' };
      const bound = cliState.withEnv(
        { [key]: 'first-key', HF_TOKEN: 'first-key' },
        () => new Provider(model, { env }),
      );
      const configured = new Provider(model, { env, config: { apiKey: 'config-key' } });
      const unbound = new Provider(model, {});
      const masked = new Provider(model, { env: { [key]: '' } });
      await cliState.withEnv({ [key]: 'ambient-key' }, async () => {
        expect(read(await request(unbound))).toBe('ambient-key');
        if (key === 'HF_API_TOKEN') {
          expect(await authorization(masked)).toBeNull();
        } else {
          await denied(masked);
        }
      });
      mockProcessEnv({ GOOGLE_API_KEY: 'host-key', XAI_API_KEY: 'host-key', HF_TOKEN: 'host-key' });
      await cliState.withEnvFileOverrides({ [key]: 'file-key' }, async () => {
        expect(read(await request(unbound))).toBe('file-key');
        await cliState.withEnv(
          { [key]: 'suite-key', GOOGLE_API_KEY: 'suite-google', HF_TOKEN: 'suite-hf' },
          async () => {
            expect(read(await request(bound))).toBe('provider-key');
            expect(read(await request(configured))).toBe('config-key');
          },
        );
      });
    },
  );

  it('accepts a Google Live provider with only an inline key during evaluation preflight', () => {
    const provider = new GoogleLiveProvider('gemini-live', { config: { apiKey: 'config-key' } });
    expect(checkProviderApiKeys([provider]).size).toBe(0);
  });

  it('Slack posts with its retained token after the scope ends and rejects an explicit mask', async () => {
    respond({ ok: false, error: 'not_in_channel' });
    const key = 'SLACK_BOT_TOKEN';
    const create = (env?: Record<string, string>) =>
      new SlackProvider({ config: { channel: 'C-fixture' }, env });
    const suite = cliState.withEnv({ [key]: 'suite' }, create);
    const file = cliState.withEnvFileOverrides({ [key]: 'file' }, create);
    register({ [key]: 'registered' });
    const load = (explicit?: string, token?: string) =>
      loadApiProvider('slack:C-fixture', {
        env: { [key]: 'suite' },
        options: {
          env: explicit === undefined ? undefined : { [key]: explicit },
          config: { token },
        },
      });
    expect(await authorization(suite)).toBe('Bearer suite');
    expect(await authorization(file)).toBe('Bearer file');
    expect(await authorization(await load())).toBe('Bearer registered');
    expect(await authorization(await load('provider'))).toBe('Bearer provider');
    expect(await authorization(await load('provider', 'config'))).toBe('Bearer config');
    http.mockClear();
    expect(() => create({ [key]: '' })).toThrow('Slack provider requires a token');
    await expect(load('')).rejects.toThrow('Slack provider requires a token');
    expect(http).not.toHaveBeenCalled();
  });

  const cloudflare = {
    CLOUDFLARE_API_KEY: 'vendor-key',
    CLOUDFLARE_ACCOUNT_ID: 'vendor-account',
    CLOUDFLARE_GATEWAY_ID: 'vendor-gateway',
    CF_AIG_TOKEN: 'vendor-token',
  };

  it('Cloudflare AI uses named credentials, falls back on absence and rejects a mask', async () => {
    respond(chatReply);
    const ai = (env?: Record<string, string>) =>
      new CloudflareAiChatCompletionProvider('fixture', {
        config: { apiKeyEnvar: 'CF_KEY', accountIdEnvar: 'CF_ACCOUNT' },
        env,
      });
    await cliState.withEnv(cloudflare, async () => {
      const fallback = await request(ai());
      expect(fallback.url).toContain('/vendor-account/ai/');
      expect(fallback.headers.get('Authorization')).toBe('Bearer vendor-key');
    });
    await cliState.withEnv(
      { ...cloudflare, CF_ACCOUNT: 'lower-account', CF_KEY: 'lower-key' },
      async () => {
        const selected = await request(ai({ CF_ACCOUNT: 'named-account', CF_KEY: 'named-key' }));
        expect(selected.url).toContain('/named-account/ai/');
        expect(selected.headers.get('Authorization')).toBe('Bearer named-key');
        expect(() => ai({ CF_ACCOUNT: '' })).toThrow(/account ID required/i);
        expect(() => ai({ CF_KEY: '' })).toThrow(/token required/i);
      },
    );
  });

  const names = {
    accountIdEnvar: 'CF_ACCOUNT',
    gatewayIdEnvar: 'CF_GATEWAY',
    cfAigTokenEnvar: 'CF_TOKEN',
  };
  function cloudflareGateway(env?: Record<string, string>, named = true) {
    return createCloudflareGatewayProvider('cloudflare-gateway:openai:gpt-4o', {
      config: { apiKey: 'model-key', ...(named && names) },
      env,
    });
  }

  it('Cloudflare Gateway carries named file settings beyond construction and uses defaults for missing names', async () => {
    respond(chatReply);
    const file = cliState.withEnvFileOverrides(
      {
        CF_ACCOUNT: 'file-account',
        CF_GATEWAY: 'file-gateway',
        CF_TOKEN: 'file-token',
      },
      () => cloudflareGateway(),
    );
    await cliState.withEnv(cloudflare, async () => {
      const selected = await request(file);
      expect(selected.url).toContain('/file-account/file-gateway/');
      expect(selected.headers.get('cf-aig-authorization')).toBe('Bearer file-token');
      const fallback = await request(cloudflareGateway());
      expect(fallback.url).toContain('/vendor-account/vendor-gateway/');
      expect(fallback.headers.get('cf-aig-authorization')).toBe('Bearer vendor-token');
    });
  });

  it.each([
    ['CF_ACCOUNT', 'CF_GATEWAY', 'CF_TOKEN', true],
    ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_GATEWAY_ID', 'CF_AIG_TOKEN', false],
  ] as const)('Cloudflare Gateway honors masks with %s', async (account, gateway, token, named) => {
    respond(chatReply);
    await cliState.withEnv(
      { ...cloudflare, [account]: 'lower', [gateway]: 'lower', [token]: 'lower' },
      async () => {
        expect(() => cloudflareGateway({ [account]: '' }, named)).toThrow(/account ID required/i);
        expect(() => cloudflareGateway({ [gateway]: '' }, named)).toThrow(/gateway ID required/i);
        const sent = await request(cloudflareGateway({ [token]: '' }, named));
        expect(sent.headers.get('cf-aig-authorization')).toBeNull();
        expect(sent.headers.get('Authorization')).toBe('Bearer model-key');
      },
    );
  });

  it('Cloudflare Azure gateway masks the provider key', () => {
    cliState.withEnv({ AZURE_OPENAI_API_KEY: 'ambient-key' }, () => {
      expect(() =>
        createCloudflareGatewayProvider('cloudflare-gateway:azure-openai:fixture', {
          config: {
            accountId: 'fixture',
            gatewayId: 'fixture',
            resourceName: 'fixture',
            deploymentName: 'fixture',
          },
          env: { AZURE_OPENAI_API_KEY: '' },
        }),
      ).toThrow(/API key is required/);
    });
  });

  it('Google Interactions masks its legacy key alias', async () => {
    await cliState.withEnv({ GOOGLE_GENERATIVE_AI_API_KEY: 'ambient-key' }, async () => {
      const target = new GoogleInteractionsProvider('gemini-omni-flash-preview', {
        env: { GOOGLE_GENERATIVE_AI_API_KEY: '' },
      });
      expect((await target.callApi('hello')).error).toContain('requires an API key');
      expect(http).not.toHaveBeenCalled();
    });
  });

  it.each([
    'google:gemini-omni-1.2-flash',
    'palm:interactions:gemini-omni-1.2-flash',
    'google:gemini-omni-flash-preview',
    'palm:interactions:gemini-omni-1.1-flash',
    'google:gemini-transcribe-1',
    'palm:interactions:gemini-transcribe-1',
    'google:interactions:gemini-robotics-er-2-preview',
  ])('the %s loader preserves the provider legacy alias', async (route) => {
    respond({ status: 'completed', steps: [] });
    const provider = await loadApiProvider(route, {
      env: { GOOGLE_API_KEY: 'suite-key' },
      options: { env: { GOOGLE_GENERATIVE_AI_API_KEY: 'provider-key' } },
    });
    await provider.callApi('hello');
    expect(sent().headers.get('x-goog-api-key')).toBe('provider-key');
  });

  it.each(['google', 'palm'])(
    'does not apply Interactions-only aliases to an AI Studio %s model',
    async (prefix) => {
      const provider = await loadApiProvider(`${prefix}:gemini-omni-1.1-flash-preview`, {
        env: { GOOGLE_API_KEY: 'suite-key' },
        options: { env: { GOOGLE_GENERATIVE_AI_API_KEY: 'unrelated-key' } },
      });
      const sent = await request(provider);
      expect(new URL(sent.url).pathname).toContain(':generateContent');
      expect(googleKey(sent)).toBe('suite-key');
    },
  );

  it('parsed provider options retain the Snowflake endpoint', () => {
    const snowflake = new SnowflakeCortexProvider(
      'fixture',
      ProviderOptionsSchema.parse({ env: { SNOWFLAKE_ACCOUNT_IDENTIFIER: 'provider-account' } }),
    );
    expect(snowflake.getApiUrl()).toBe('https://provider-account.snowflakecomputing.com');
  });

  it('Snowflake rejects a masked account while allowing an explicit endpoint', () => {
    cliState.withEnv({ SNOWFLAKE_ACCOUNT_IDENTIFIER: 'ambient-account' }, () => {
      expect(
        () => new SnowflakeCortexProvider('fixture', { env: { SNOWFLAKE_ACCOUNT_IDENTIFIER: '' } }),
      ).toThrow(/requires an account identifier/);
      const provider = new SnowflakeCortexProvider('fixture', {
        env: { SNOWFLAKE_ACCOUNT_IDENTIFIER: '' },
        config: { apiBaseUrl: 'https://fixture.example.invalid' },
      });
      expect(provider.getApiUrl()).toBe('https://fixture.example.invalid');
    });
  });

  it.each(['suite', 'file'] as const)('constructs endpoint settings from the %s layer', (layer) => {
    const scopedEnv = {
      SNOWFLAKE_ACCOUNT_IDENTIFIER: 'scoped-account',
    };
    const run =
      layer === 'suite'
        ? cliState.withEnv.bind(cliState)
        : cliState.withEnvFileOverrides.bind(cliState);
    run(scopedEnv, () => {
      expect(new SnowflakeCortexProvider('model', {}).getApiUrl()).toBe(
        'https://scoped-account.snowflakecomputing.com',
      );
    });
  });
  it('does not issue a missing-ADC diagnostic for invocation-file credentials', () => {
    const debug = vi.spyOn(logger, 'debug');
    cliState.withEnvFileOverrides(
      { GOOGLE_APPLICATION_CREDENTIALS: '/synthetic/unused.json' },
      () => {
        new VertexChatProvider('gemini-2.5-flash');
      },
    );
    expect(debug).not.toHaveBeenCalledWith(
      expect.stringContaining('no projectId, credentials, or ADC detected'),
    );
  });
  it.each([
    ['huggingface:text-generation:fixture-model', 'HF_TOKEN', 'HF_API_TOKEN', bearer],
    ['hf:text-generation:fixture-model', 'HF_TOKEN', 'HF_API_TOKEN', bearer],
    ['google:live:gemini-fixture', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', liveKey],
    ['google:video:veo-3.0-generate-preview', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', googleKey],
    ['palm:video:veo-3.0-generate-preview', 'GOOGLE_API_KEY', 'PALM_API_KEY', googleKey],
    ['google:gemini-2.5-flash', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', googleKey],
    ['palm:gemini-2.5-flash', 'GOOGLE_API_KEY', 'PALM_API_KEY', googleKey],
    ['vertex:gemini-2.5-flash', 'VERTEX_API_KEY', 'GOOGLE_API_KEY', googleKey],
    ['azure:chat:fixture', 'AZURE_API_KEY', 'AZURE_OPENAI_API_KEY', azureKey],
    ['google:gemini-2.5-flash-image', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', googleKey],
    [
      'google:image:imagen-4.0-generate-001',
      'GOOGLE_API_KEY',
      'GOOGLE_GENERATIVE_AI_API_KEY',
      googleKey,
    ],
  ] as const)(
    'the loader preserves higher-scope aliases for %s',
    async (id, suiteKey, providerKey, read) => {
      const suite = { [suiteKey]: 'suite-key', AZURE_API_HOST: 'azure.example' };
      const provider = await loadApiProvider(id, {
        env: suite,
        options: { env: { [providerKey]: 'provider-key' } },
      });
      await cliState.withEnv(suite, async () => {
        expect(read(await request(provider))).toBe('provider-key');
      });
    },
  );
  it('retains named credentials and config through the plural Cohere embedding route', async () => {
    respond({ embeddings: [[0.25, 0.75]] });
    const provider = await loadApiProvider('cohere:embeddings:fixture-model', {
      env: { FIXTURE_KEY: 'suite-key' },
      options: {
        config: { apiBaseUrl: 'https://provider.example.invalid/v1', apiKeyEnvar: 'FIXTURE_KEY' },
        env: {
          COHERE_API_KEY: 'other-key',
          FIXTURE_KEY: 'provider-key',
          COHERE_CLIENT_NAME: 'provider-client',
        },
      },
    });
    expect((await provider.callEmbeddingApi!('hello')).embedding).toEqual([0.25, 0.75]);

    const request = sent();
    expect(request.url).toBe('https://provider.example.invalid/v1/embed');
    expect(request.headers.get('Authorization')).toBe('Bearer provider-key');
    expect(request.headers.get('X-Client-Name')).toBe('provider-client');
  });

  it.each(['cohere:embedding:fixture-model', 'voyage:fixture-model'])(
    '%s rejects a missing key before dispatch',
    async (id) => {
      const provider = await loadApiProvider(id);
      await expect(provider.callEmbeddingApi!('hello')).rejects.toThrow('API key must be set');
      expect(http).not.toHaveBeenCalled();
    },
  );
  it.each(['google', 'palm'])(
    'ignores unused Vertex API keys on %s video routes',
    async (prefix) => {
      const provider = await loadApiProvider(`${prefix}:video:veo-3.0-generate-preview`, {
        env: { GOOGLE_API_KEY: 'suite-key' },
        options: { env: { VERTEX_API_KEY: 'unused-vertex-key' } },
      });
      expect(googleKey(await request(provider))).toBe('suite-key');
    },
  );

  it('keeps Google key aliases scoped after provider construction', async () => {
    mockProcessEnv({ GOOGLE_API_KEY: 'host-key' });
    await cliState.withEnv({ GOOGLE_API_KEY: 'suite-key' }, async () => {
      const provider = await loadApiProvider('google:video:veo-3.0-generate-preview', {
        options: { env: { GEMINI_API_KEY: 'provider-key' } },
      });
      expect(googleKey(await request(provider))).toBe('provider-key');
    });
    await cliState.withEnvFileOverrides({ GEMINI_API_KEY: 'file-key' }, async () => {
      expect(googleKey(await request(new AIStudioChatProvider('gemini-2.5-flash')))).toBe(
        'file-key',
      );
    });
  });
  it('keeps alias order within a scope, empty entries, and unrelated variables', () => {
    expect(
      mergeProviderEnv(
        'huggingface:text-generation:fixture',
        { HF_TOKEN: 'suite-key', OTHER: 'retained' },
        { HF_TOKEN: '', HF_API_TOKEN: undefined },
      ),
    ).toEqual({ HF_TOKEN: '', OTHER: 'retained' });
    expect(
      mergeProviderEnv(
        'huggingface:text-generation:fixture',
        { HF_TOKEN: 'suite-key', OTHER: 'retained' },
        { HF_TOKEN: 'primary', HF_API_TOKEN: 'secondary' },
      ),
    ).toEqual({ HF_TOKEN: 'primary', HF_API_TOKEN: 'secondary', OTHER: 'retained' });
    expect(
      mergeProviderEnv('echo', { HF_TOKEN: 'suite-key' }, { HF_API_TOKEN: 'provider-key' }),
    ).toEqual({ HF_TOKEN: 'suite-key', HF_API_TOKEN: 'provider-key' });
  });
});

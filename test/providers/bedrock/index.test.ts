import { writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';

import { NodeHttpHandler } from '@smithy/node-http-handler';
import { createCache } from 'cache-manager';
import {
  afterEach,
  aroundEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import { runAssertion } from '../../../src/assertions';
import * as cache from '../../../src/cache';
import logger from '../../../src/logger';
import { loadApiProvider } from '../../../src/providers';
import {
  AWS_BEDROCK_MODELS,
  AwsBedrockCompletionProvider,
  type BedrockAmazonNova2GenerationOptions,
  type BedrockModelFamily,
} from '../../../src/providers/bedrock/index';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';

import type { BedrockOptions } from '../../../src/providers/bedrock/base';

const plain3 =
  '<|begin_of_text|><|start_header_id|>user<|end_header_id|>\n\nHi<|eot_id|><|start_header_id|>assistant<|end_header_id|>';
const plain4 =
  '<|begin_of_text|><|header_start|>user<|header_end|>\n\nHi<|eot|><|header_start|>assistant<|header_end|>';
const usage = { prompt_tokens: '2', completion_tokens: '3', total_tokens: '7' };
const reported = { prompt: 2, completion: 3, total: 7, numRequests: 1 };
const opaqueArn = 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/team-a';
const claude = 'us.anthropic.claude-3-7-sonnet-20250219-v1:0';
const gptOss = 'openai.gpt-oss-120b-1:0';
const profileCredentials = { accessKeyId: 'team-key', secretAccessKey: 'team-secret' };
const fromSSO = vi.hoisted(() => vi.fn());
vi.mock('../../../src/telemetry');
vi.mock('@aws-sdk/credential-provider-sso', () => ({ fromSSO }));

const chatResponse = (content: string) => ({ choices: [{ message: { content } }] });

aroundEach((run) => cache.withCacheEnabled(false, run));
afterEach(() => vi.restoreAllMocks());

const RETIRED_BEDROCK_MODEL_IDS = [
  'anthropic.claude-sonnet-4-20250514-v1:0',
  'amazon.titan-text-express-v1',
  'amazon.titan-text-lite-v1',
  'amazon.titan-text-premier-v1:0',
  'anthropic.claude-3-opus-20240229-v1:0',
  'anthropic.claude-opus-4-20250514-v1:0',
  'anthropic.claude-3-5-haiku-20241022-v1:0',
  'anthropic.claude-instant-v1',
  'anthropic.claude-v1',
  'anthropic.claude-v2',
  'anthropic.claude-v2:1',
  'cohere.command-text-v14',
  'cohere.command-light-text-v14',
  'meta.llama2-13b-chat-v1',
  'meta.llama2-70b-chat-v1',
] as const;

const send = vi.fn<NodeHttpHandler['handle']>();
const credentials = {
  accessKeyId: 'account-key',
  secretAccessKey: 'secret',
  sessionToken: 'session',
};
const provider = (
  config: BedrockOptions & { inferenceModelType?: BedrockModelFamily } = {},
  model = claude,
) => new AwsBedrockCompletionProvider(model, { config });

function reply(payload: unknown) {
  return {
    response: {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify(payload)),
    },
  };
}

const body = () => JSON.parse(String(send.mock.lastCall![0].body));
const context = (config: Record<string, unknown>) => ({
  prompt: { raw: 'Hi', label: 'test', config },
  vars: { city: 'Lima' },
});

function useCache(memory = createCache(), cacheModule = cache) {
  vi.spyOn(cacheModule, 'getCache').mockReturnValue(memory);
  vi.spyOn(cacheModule, 'isCacheEnabled').mockReturnValue(true);
  return memory;
}

beforeEach(() => {
  send.mockReset().mockResolvedValue(reply({ content: [{ type: 'text', text: 'Hello' }] }));
  vi.spyOn(NodeHttpHandler.prototype, 'handle').mockImplementation(send);

  fromSSO.mockReset().mockReturnValue(async () => profileCredentials);
  return mockProcessEnv(
    {
      AWS_ACCESS_KEY_ID: 'ambient-key',
      AWS_SECRET_ACCESS_KEY: 'ambient-secret',
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_CONFIG_FILE: devNull,
      AWS_SHARED_CREDENTIALS_FILE: devNull,
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
    },
    { clearPrefixes: ['AWS_', 'MISTRAL_'] },
  );
});

async function invoke(
  model: string,
  payload: object,
  config: Record<string, unknown> = {},
  prompt = 'Hi',
) {
  send.mockResolvedValueOnce(reply(payload));
  const client = await loadApiProvider('bedrock:' + model, { options: { config } });
  const modelId = model.replace(/^completion:/, '');
  expect(client.id()).toBe('bedrock:' + modelId);
  const result = await client.callApi(prompt);
  expect(result.error, model).toBeUndefined();
  expect(decodeURIComponent(send.mock.lastCall![0].path)).toBe('/model/' + modelId + '/invoke');
  return result;
}

async function request(model: string, config: Record<string, unknown> = {}, prompt = 'Hi') {
  const result = await provider(config, model).callApi(prompt);
  expect(result.error).toBeUndefined();
  return body();
}

describe('Bedrock Runtime settings', () => {
  const endpoint = 'https://gateway.example';
  const policy = { guardrailIdentifier: 'policy', guardrailVersion: 1 };

  it.each(['AWS_ENDPOINT_URL_BEDROCK_RUNTIME', 'AWS_ENDPOINT_URL'])(
    'requires an explicit HTTP destination when %s would otherwise be ignored',
    async (key) => {
      mockProcessEnv({ [key]: endpoint });
      for (const model of [
        'anthropic.claude-haiku-4-5',
        'openai.gpt-oss-20b',
        'openai.gpt-oss-120b',
        'google.gemma-4-31b',
      ]) {
        await expect(loadApiProvider(`bedrock:${model}`)).rejects.toThrow(
          'configured AWS Runtime endpoint',
        );
        const api = model.startsWith('anthropic.') ? 'messages' : 'responses';
        await expect(loadApiProvider(`bedrock:${api}:${model}`)).resolves.toBeDefined();
      }
      const options = { config: { apiBaseUrl: 'https://proxy.example/anthropic' } };
      await expect(
        loadApiProvider('bedrock:anthropic.claude-haiku-4-5', { options }),
      ).resolves.toBeDefined();
      mockProcessEnv({ AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true' });
      await expect(loadApiProvider('bedrock:anthropic.claude-haiku-4-5')).resolves.toBeDefined();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('requires the optional SDK only when automatic routing needs to check a shared profile', async () => {
    const home = createTempDir('bedrock-home-');
    onTestFinished(() => removeTempDir(home));
    mockProcessEnv({
      HOME: home,
      AWS_CONFIG_FILE: undefined,
      AWS_SHARED_CREDENTIALS_FILE: undefined,
    });
    const importSdk = vi.fn(() => {
      throw new Error('SDK not installed');
    });
    vi.doMock('@aws-sdk/client-bedrock-runtime', importSdk);
    onTestFinished(() => {
      vi.doUnmock('@aws-sdk/client-bedrock-runtime');
    });
    const model = 'anthropic.claude-haiku-4-5';
    await expect(loadApiProvider(`bedrock:${model}`)).resolves.toBeDefined();
    expect(importSdk).not.toHaveBeenCalled();
    await writeFile(path.join(home, 'credentials'), `[default]\nendpoint_url = ${endpoint}`);
    mockProcessEnv({ AWS_SHARED_CREDENTIALS_FILE: '~/credentials' });
    await expect(loadApiProvider(`bedrock:${model}`)).rejects.toThrow(
      'Cannot verify the AWS Runtime endpoint',
    );
    await expect(loadApiProvider(`bedrock:messages:${model}`)).resolves.toBeDefined();
    expect(send).not.toHaveBeenCalled();
  });

  async function selectProfile(contents: string, profile?: string) {
    const directory = createTempDir('bedrock-endpoints-');
    onTestFinished(() => removeTempDir(directory));
    const file = path.join(directory, 'config');
    await writeFile(file, contents);
    mockProcessEnv({ AWS_CONFIG_FILE: file, AWS_PROFILE: profile });
  }

  it.each([
    [undefined, `[default]\nendpoint_url = ${endpoint}`],
    [
      'tenant',
      `[profile tenant]\nservices = private\n[services private]\nbedrock_runtime =\n  endpoint_url = ${endpoint}`,
    ],
  ] as const)(
    'preserves a Runtime gateway from the shared AWS profile %s',
    async (profile, contents) => {
      await selectProfile(contents, profile);
      const model = 'anthropic.claude-haiku-4-5';
      const options = { config: { ...credentials } };
      const runtime = await loadApiProvider(`bedrock:completion:${model}`, { options });
      await runtime.callApi('Hi');
      expect(send.mock.lastCall![0].hostname).toBe('gateway.example');
      await expect(loadApiProvider(`bedrock:${model}`, { options })).rejects.toThrow(
        'configured AWS Runtime endpoint',
      );
      await expect(
        loadApiProvider(`bedrock:messages:${model}`, { options }),
      ).resolves.toBeDefined();
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it.each([
    `[default]\nendpoint_url = ${endpoint}\nignore_configured_endpoint_urls = true`,
    `[default]\nservices = private\n[services private]\ns3 =\n  endpoint_url = ${endpoint}`,
    `[profile other]\nendpoint_url = ${endpoint}`,
  ])(
    'allows automatic Mantle routing when the SDK ignores the profile endpoint %s',
    async (contents) => {
      await selectProfile(contents);
      await expect(loadApiProvider('bedrock:openai.gpt-oss-20b')).resolves.toBeDefined();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([
    'anthropic.claude-haiku-4-5',
    'openai.gpt-oss-20b',
    'openai.gpt-oss-120b',
    'completion:openai.gpt-5.5',
    'converse:xai.grok-4.3',
    'messages:anthropic.claude-haiku-4-5',
    'responses:openai.gpt-oss-120b',
    'mantle:openai.gpt-oss-20b',
  ])(
    'rejects unsupported SDK settings before sending %s to a different destination',
    async (model) => {
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('unexpected request'));
      const load = (config: Record<string, unknown>) =>
        loadApiProvider(`bedrock:${model}`, {
          options: { config: { apiKey: 'fixture', ...config } },
        });
      await expect(load({ endpoint, ...policy })).rejects.toThrow(
        'endpoint, guardrailIdentifier, guardrailVersion',
      );
      await expect(load({ endpoint })).rejects.toThrow('endpoint');
      await expect(load({ endpoint, apiBaseUrl: 'https://other.example' })).rejects.toThrow(
        'endpoint',
      );
      await expect(load(policy)).rejects.toThrow('guardrailIdentifier');
      await expect(load({ guardrailVersion: 0 })).rejects.toThrow('guardrailVersion');
      await expect(load({ trace: 'ENABLED' })).rejects.toThrow('trace');

      const client = await load({});
      await expect(client.callApi('Hi', context(policy))).rejects.toThrow('guardrailIdentifier');
      await expect(client.callApi('Hi', context({ endpoint }))).rejects.toThrow('endpoint');
      expect(fetch).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([
    'completion:anthropic.claude-haiku-4-5',
    'global.anthropic.claude-haiku-4-5-20251001-v1:0',
    'openai.gpt-oss-20b-1:0',
  ])('keeps the proxy, both guardrail headers and intervention verdict for %s', async (model) => {
    send.mockResolvedValueOnce(
      reply({
        content: [{ type: 'text', text: 'blocked' }],
        ...chatResponse('blocked'),
        'amazon-bedrock-guardrailAction': 'INTERVENED',
      }),
    );
    const client = await loadApiProvider(`bedrock:${model}`, {
      options: { config: { endpoint, ...policy, apiKey: 'fixture' } },
    });
    const providerResponse = await client.callApi('Hi');
    expect(send.mock.lastCall![0]).toMatchObject({
      hostname: 'gateway.example',
      headers: {
        'x-amzn-bedrock-guardrailidentifier': 'policy',
        'x-amzn-bedrock-guardrailversion': '1',
      },
    });
    expect(providerResponse.guardrails).toEqual({ flagged: true });
    expect(
      await runAssertion({ assertion: { type: 'guardrails' }, test: {}, providerResponse }),
    ).toMatchObject({ pass: false, score: 0 });
  });

  it.each([undefined, 'UNKNOWN'])(
    'rejects a required InvokeModel check with action %s without caching it',
    async (action) => {
      useCache();
      const client = provider();
      const payload = {
        content: [{ type: 'text', text: 'answer' }],
        usage: { input_tokens: 2, output_tokens: 3 },
      };
      send.mockResolvedValueOnce(reply({ ...payload, 'amazon-bedrock-guardrailAction': action }));
      const providerResponse = await client.callApi('Hi', context(policy));
      expect(providerResponse.error).toContain('amazon-bedrock-guardrailAction');
      expect(providerResponse.output).toBeUndefined();
      expect(providerResponse.tokenUsage).toMatchObject({ prompt: 2, completion: 3 });
      for (const type of ['guardrails', 'not-guardrails'] as const) {
        expect(
          await runAssertion({ assertion: { type }, test: {}, providerResponse }),
        ).toMatchObject({
          pass: false,
          score: 0,
          reason: expect.stringContaining('required guardrail result'),
        });
      }
      send.mockResolvedValueOnce(reply({ ...payload, 'amazon-bedrock-guardrailAction': 'NONE' }));
      expect(await client.callApi('Hi', context(policy))).toMatchObject({
        guardrails: { flagged: false },
        output: 'answer',
      });
      expect(send).toHaveBeenCalledTimes(2);
    },
  );
});

describe('Bedrock InvokeModel', () => {
  it('uses the ambient chain and adaptive retries at the regional endpoint for incomplete credentials', async () => {
    const client = provider({ region: 'us-west-2', accessKeyId: 'incomplete' });
    expect((await client.callApi('Hi')).output).toBe('Hello');
    expect(send.mock.calls[0][0]).toMatchObject({
      hostname: 'bedrock-runtime.us-west-2.amazonaws.com',
      path: '/model/us.anthropic.claude-3-7-sonnet-20250219-v1%3A0/invoke',
      headers: {
        authorization: expect.stringContaining('Credential=ambient-key/'),
        'amz-sdk-request': expect.stringContaining('max=10'),
      },
    });
    const retryStrategy = await (await client.getBedrockInstance()).config.retryStrategy();
    expect(retryStrategy).toMatchObject({ mode: 'adaptive' });
  });

  it('applies the attempt limit and signs with the configured session at a custom endpoint', async () => {
    mockProcessEnv({ AWS_BEDROCK_MAX_RETRIES: '4', HTTPS_PROXY: 'http://proxy.example' });
    const client = provider({ ...credentials, endpoint: 'https://gateway.example' });
    expect((await client.callApi('Hi')).output).toBe('Hello');
    expect(send.mock.calls[0][0]).toMatchObject({
      hostname: 'gateway.example',
      headers: {
        authorization: expect.stringContaining('Credential=account-key/'),
        'x-amz-security-token': 'session',
        'amz-sdk-request': expect.stringContaining('max=4'),
      },
    });
  });

  it('signs with credentials resolved from the configured SSO profile', async () => {
    await provider({ profile: 'team' }).callApi('Hi');
    expect(fromSSO).toHaveBeenCalledWith({ profile: 'team' });
    expect(send.mock.calls[0][0].headers.authorization).toContain('Credential=team-key/');
  });

  it('prefers explicit credentials when resolving a credential identity', async () => {
    expect(
      await provider({ ...credentials, apiKey: 'bearer', profile: 'team' }).getCredentials(),
    ).toEqual(credentials);
  });

  it.each([
    ['configured-token', 'ambient-token', 'configured-token'],
    ['configured-token', undefined, 'configured-token'],
  ])(
    'sends bearer authentication with config=%s and environment=%s',
    async (apiKey, ambient, expected) => {
      mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: ambient });
      const client = provider({ apiKey, profile: 'team' });
      expect(await client.getCredentials()).toBeUndefined();
      await client.callApi('Hi');
      const { headers } = send.mock.calls[0][0];
      expect(headers.Authorization ?? headers.authorization).toBe(`Bearer ${expected}`);
    },
  );

  it('sends the environment bearer when SigV4 credentials are unavailable', async () => {
    mockProcessEnv({
      AWS_ACCESS_KEY_ID: undefined,
      AWS_SECRET_ACCESS_KEY: undefined,
      AWS_BEARER_TOKEN_BEDROCK: 'ambient-token',
    });
    expect((await provider({ profile: 'team' }).callApi('Hi')).output).toBe('Hello');
    expect(fromSSO).not.toHaveBeenCalled();
    const { headers } = send.mock.calls[0][0];
    expect(headers.Authorization ?? headers.authorization).toBe('Bearer ambient-token');
  });

  it('reports a truncated JSON response as a provider error', async () => {
    const payload = reply({});
    payload.response.body = Buffer.from('{"content":');
    send.mockResolvedValueOnce(payload);
    const result = await provider().callApi('Hi');
    expect(result.error).toContain('API response error');
  });

  it('requires a family for an opaque profile and applies the prompt family to that ARN', async () => {
    mockProcessEnv({ AWS_BEDROCK_STOP: '["END"]' });
    const client = provider({}, opaqueArn);
    await expect(client.callApi('Hi')).rejects.toThrow(
      'Inference profile requires inferenceModelType',
    );
    expect(send).not.toHaveBeenCalled();
    send.mockResolvedValueOnce(reply(chatResponse('Profile answer')));
    const result = await client.callApi(
      'Hi',
      context({ inferenceModelType: 'openai', max_completion_tokens: 13 }),
    );
    expect(result.output).toBe('Profile answer');
    expect(decodeURIComponent(send.mock.calls[0][0].path)).toBe(`/model/${opaqueArn}/invoke`);
    expect(body()).toMatchObject({
      max_completion_tokens: 13,
      stop: ['END'],
      messages: [{ role: 'user', content: 'Hi' }],
    });
  });

  it('sends nested sources and data URLs to Llama 3.2 90B', async () => {
    const content = [
      { type: 'image', source: { bytes: 'data:image/jpeg;base64,YQ==' } },
      { type: 'image', image: { source: { data: 'Yg==' } } },
      { type: 'image', source: { data: 'data:image/jpeg;base64,Yw==' } },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,ZA==' } },
    ];
    send.mockResolvedValueOnce(reply({ generation: 'Four images' }));
    const client = provider({}, 'us.meta.llama3-2-90b-instruct-v1:0');
    expect((await client.callApi(JSON.stringify([{ role: 'user', content }]))).output).toBe(
      'Four images',
    );
    expect(body().images).toEqual(['YQ==', 'Yg==', 'Yw==', 'ZA==']);
    expect(body().prompt).toContain('<|image|><|image|><|image|><|image|>');
  });

  it('merges prompt overrides and renders tool variables for a single invocation', async () => {
    const config = { region: 'us-east-1', temperature: 0.7, max_tokens: 25 };
    const client = provider(config);
    await client.callApi(
      'Request',
      context({
        temperature: 0,
        tools: [
          {
            name: 'weather',
            description: 'Weather for {{city}}',
            input_schema: { type: 'object' },
          },
        ],
      }),
    );
    expect(body()).toMatchObject({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Request' }] }],
      tools: [{ name: 'weather', description: 'Weather for Lima' }],
      max_tokens: 25,
      temperature: 0,
    });
    send.mockClear();
    await client.callApi('Next', context({ max_tokens: 41 }));
    expect(body()).toMatchObject({ max_tokens: 41, temperature: 0.7 });
    expect(body().tools).toBeUndefined();
    expect(body().tool_choice).toBeUndefined();
  });

  it('renders live and cached reasoning with the current prompt override', async () => {
    useCache();
    send.mockResolvedValueOnce(reply(chatResponse('<reasoning>Plan</reasoning>Answer')));
    const client = provider({ showThinking: false }, gptOss);
    const visible = context({ showThinking: true });
    expect((await client.callApi('Hi', visible)).output).toBe('Thinking: Plan\n\nAnswer');
    expect(await client.callApi('Hi')).toMatchObject({ cached: true, output: 'Answer' });
    expect(await client.callApi('Hi', visible)).toMatchObject({
      cached: true,
      output: 'Thinking: Plan\n\nAnswer',
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('ignores cached Claude schema failures and reports spent tokens without caching partial output', async () => {
    const failed = {
      content: [{ type: 'text', text: 'partial' }],
      stop_reason: 'schema_enforcement_failed',
      usage: { input_tokens: 10, output_tokens: 5 },
    };
    vi.spyOn(useCache(), 'get').mockResolvedValueOnce(JSON.stringify(failed));
    send.mockResolvedValueOnce(reply(failed));
    const client = provider({}, 'global.anthropic.claude-sonnet-5-6');
    const result = await client.callApi('Hi');
    expect(result.error).toContain('schema_enforcement_failed');
    expect(result.output).toBeUndefined();
    expect(result.tokenUsage?.total).toBe(15);
    expect(result.cost).toBeCloseTo(0.00007, 8);
    expect((await client.callApi('Hi')).output).toBe('Hello');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['meta.llama3-8b-instruct-v1:0', { generation: 'Hi', stop_reason: 'length' }],
    [
      'amazon.nova-pro-v1:0',
      { output: { message: { content: [{ text: 'Hi' }] } }, stopReason: 'max_tokens' },
    ],
    ['mistral.mistral-large-2402-v1:0', { outputs: [{ text: 'Hi', stop_reason: 'length' }] }],
    [gptOss, { choices: [{ message: { content: 'Hi' }, finish_reason: 'length' }] }],
  ] as const)('reports truncated InvokeModel output for %s', async (model, payload) => {
    expect(await invoke(model, payload)).toMatchObject({ output: 'Hi', finishReason: 'length' });
  });

  it.each([
    ['Command', 'COMPLETE', 'stop'],
    ['Command', 'MAX_TOKENS', 'length'],
    ['CommandR', 'COMPLETE', 'stop'],
    ['CommandR', 'MAX_TOKENS', 'length'],
    ['Titan', 'LENGTH', 'length'],
    ['Titan', 'FINISHED', 'stop'],
    ['Titan', 'STOP_CRITERIA_MET', 'stop'],
    ['Titan', 'CONTENT_FILTERED', 'content_filter'],
    ['Claude', 'max_tokens', 'length'],
    ['Claude', 'end_turn', 'stop'],
    ['Claude', 'stop_sequence', 'stop'],
  ] as const)(
    'preserves %s %s for live and cached binary grading',
    async (family, reason, finishReason) => {
      useCache();
      const text = '{"pass":false,"reason":"partial"}';
      const models = {
        Command: {
          id: 'cohere.command-custom',
          body: { generations: [{ text, finish_reason: reason }] },
        },
        CommandR: {
          id: 'cohere.command-r-v1:0',
          body: { text, finish_reason: reason },
        },
        Titan: {
          id: opaqueArn,
          body: { results: [{ outputText: text, completionReason: reason }] },
        },
        Claude: {
          id: 'us.anthropic.claude-sonnet-4-6',
          body: {
            content: [{ type: 'text', text }],
            stop_reason: reason,
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        },
      };
      const model = models[family];
      send.mockResolvedValueOnce(reply(model.body));
      const judge = provider(family === 'Titan' ? { inferenceModelType: 'titan' } : {}, model.id);
      const call = vi.spyOn(judge, 'callApi');
      for (const type of ['not-llm-rubric', 'llm-rubric'] as const) {
        const result = await runAssertion({
          assertion: { type, gradingMode: 'binary', value: 'Names a bird' },
          test: { options: { provider: judge } },
          providerResponse: { output: 'robin' },
        });
        if (finishReason === 'stop') {
          const pass = type === 'not-llm-rubric';
          expect(result).toMatchObject({ pass, score: Number(pass), reason: 'partial' });
        } else {
          expect(result).toMatchObject({ pass: false, score: 0, metadata: { graderError: true } });
        }
      }
      await expect(call.mock.results[1].value).resolves.toMatchObject({
        cached: true,
        finishReason,
      });
      const ordinary = await judge.callApi(call.mock.calls[0][0]);
      expect(ordinary).toMatchObject({ cached: true, finishReason });
      expect(send).toHaveBeenCalledOnce();
    },
  );

  describe.each(['us.deepseek.r1-v1:0', 'qwen.qwen3-32b-v1:0'])('%s literal tags', (model) => {
    const implicit = model.includes('deepseek') ? ['{"candidate":false}\n</think>\n'] : [];
    it.each(['', '  <think>Considering...</think>  ', ...implicit])(
      'preserves literal tags in the verdict after %j',
      async (prefix) => {
        const reason = 'Contains <think>leaked reasoning</think>.';
        const verdict = JSON.stringify({ pass: false, reason });
        const content = prefix + verdict;
        useCache();
        send.mockImplementation(async () =>
          reply({
            choices: [
              {
                ...(model.includes('deepseek') ? { text: content } : { message: { content } }),
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
        const judge = provider({}, model);
        const call = vi.spyOn(judge, 'callApi');
        for (const type of ['not-llm-rubric', 'llm-rubric'] as const) {
          const result = await runAssertion({
            assertion: { type, gradingMode: 'binary', value: 'Names a bird' },
            test: { options: { provider: judge } },
            providerResponse: { output: 'cat' },
          });
          expect(result).toMatchObject({ pass: type === 'not-llm-rubric', reason });
        }
        await expect(call.mock.results[1].value).resolves.toMatchObject({
          cached: true,
          output: verdict,
        });
        expect(send).toHaveBeenCalledOnce();
        expect((await judge.callApi(call.mock.calls[0][0])).output).toBe(content);
      },
    );
  });
  describe.each([
    ['us.deepseek.r1-v1:0', 'think'],
    ['openai.gpt-oss-20b-1:0', 'reasoning'],
    ['qwen.qwen3-32b-v1:0', 'think'],
    ['google.gemma-3-4b-it', 'think'],
  ])('%s binary grading', (model, tag) => {
    it.each(['stop', 'length'])(
      'extracts the final answer and respects %s',
      async (finish_reason) => {
        const verdict = '{"pass":false,"reason":"final answer"}';
        const content = `<${tag}>Considering...</${tag}>\n${verdict}`;
        const choice = model.includes('deepseek') ? { text: content } : { message: { content } };
        useCache();
        send.mockImplementation(async () =>
          reply({
            choices: [{ ...choice, finish_reason }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
        const judge = provider({}, model);
        const call = vi.spyOn(judge, 'callApi');
        for (const type of ['not-llm-rubric', 'llm-rubric'] as const) {
          const result = await runAssertion({
            assertion: { type, gradingMode: 'binary', value: 'Names a bird' },
            test: { options: { provider: judge } },
            providerResponse: { output: 'robin' },
          });
          if (finish_reason === 'length') {
            expect(result).toMatchObject({
              pass: false,
              score: 0,
              metadata: { graderError: true },
            });
          } else {
            expect(result).toMatchObject({
              pass: type === 'not-llm-rubric',
              reason: 'final answer',
            });
          }
        }
        await expect(call.mock.results[1].value).resolves.toMatchObject({
          cached: true,
          output: verdict,
        });
        expect(send).toHaveBeenCalledOnce();
        expect((await judge.callApi(call.mock.calls[0][0])).output).toContain('Considering...');
      },
    );
  });

  it.each(['nova', 'nova2'] as const)(
    'sends a native Nova instruction to a %s profile with a custom ID',
    async (inferenceModelType) => {
      const judge = provider({ inferenceModelType }, opaqueArn);
      vi.spyOn(judge, 'id').mockReturnValue('custom-judge');
      const text = '{"pass":true,"reason":"Bird"}';
      send.mockResolvedValueOnce(
        reply({
          output: { message: { role: 'assistant', content: [{ text }] } },
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        }),
      );
      const content = [{ text: 'Check the answer' }];
      const rubricPrompt = JSON.stringify([{ role: 'user', content }]);
      const result = await runAssertion({
        assertion: { type: 'llm-rubric', gradingMode: 'binary', value: 'Names a bird' },
        test: { options: { provider: judge, rubricPrompt } },
        providerResponse: { output: 'robin' },
      });
      expect(result.pass).toBe(true);
      expect(body().messages[0].content).toEqual([
        ...content,
        { text: expect.stringContaining('Return exactly one JSON object') },
      ]);
    },
  );

  describe.each(['Claude', 'Nova 2'])('%s binary grading', (family) => {
    it.each([
      ['end_turn', ''],
      ['max_tokens', ''],
      ['end_turn', 'Verdict: '],
    ])(
      'grades only the final answer with %s and prefix "%s" on fresh and cached responses',
      async (stop_reason, prefix) => {
        const verdict = prefix + '{"pass":false,"reason":"final answer"}';
        const nova = family === 'Nova 2';
        const payload = nova
          ? {
              output: {
                message: {
                  role: 'assistant',
                  content: [
                    { reasoningContent: { reasoningText: { text: 'Considering...' } } },
                    { text: verdict },
                  ],
                },
              },
              stopReason: stop_reason,
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            }
          : {
              content: [
                { type: 'text', text: 'Checking...' },
                { type: 'server_tool_use', name: 'web_search', id: 'srv_1', input: {} },
                { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [] },
                { type: 'thinking', thinking: 'Considering...', signature: 'sig' },
                { type: 'text', text: verdict },
              ],
              stop_reason,
              usage: { input_tokens: 10, output_tokens: 5 },
            };
        useCache();
        send.mockImplementation(async () => reply(payload));
        const novaConfig: BedrockAmazonNova2GenerationOptions = {
          reasoningConfig: { type: 'enabled', maxReasoningEffort: 'high' },
        };
        const judge = nova
          ? provider(novaConfig, 'us.amazon.nova-2-lite-v1:0')
          : provider({ showThinking: true }, 'us.anthropic.claude-sonnet-4-6');
        const call = vi.spyOn(judge, 'callApi');
        for (const type of ['not-llm-rubric', 'llm-rubric'] as const) {
          const result = await runAssertion({
            assertion: { type, gradingMode: 'binary', value: 'Names a bird' },
            test: { options: { provider: judge } },
            providerResponse: { output: 'robin' },
          });
          if (stop_reason === 'max_tokens' || prefix) {
            expect(result).toMatchObject({
              pass: false,
              score: 0,
              metadata: { graderError: true },
            });
          } else {
            expect(result).toMatchObject({
              pass: type === 'not-llm-rubric',
              reason: 'final answer',
            });
          }
        }
        await expect(call.mock.results[1].value).resolves.toMatchObject({
          cached: true,
          output: verdict,
        });
        expect(send).toHaveBeenCalledOnce();
        const ordinary = await judge.callApi(call.mock.calls[0][0]);
        if (!nova) {
          expect(ordinary.output).toContain('Checking...');
        }
        expect(ordinary.output).toContain('Considering...');
        expect(ordinary.output).toContain(verdict);
      },
    );
  });

  it('reports Claude classifier refusals from fresh and cached InvokeModel responses', async () => {
    useCache();
    send.mockResolvedValueOnce(
      reply({
        content: [{ type: 'text', text: 'Partial response' }],
        stop_reason: 'refusal',
        stop_details: null,
        usage: { input_tokens: 10, output_tokens: 5 },
        'amazon-bedrock-guardrailAction': 'NONE',
      }),
    );
    const client = provider({}, 'anthropic.claude-sonnet-4-6');
    const expected = {
      output: 'Partial response',
      isRefusal: true,
      finishReason: 'content_filter',
      guardrails: { flagged: true, reason: 'Content refused by Anthropic safety filters' },
    };
    expect(await client.callApi('Hello')).toMatchObject(expected);
    expect(await client.callApi('Hello')).toMatchObject({ ...expected, cached: true });
    expect(send).toHaveBeenCalledOnce();
  });

  it('retrieves a fresh InvokeModel response after an unreadable cache entry or response', async () => {
    const memory = useCache();
    vi.spyOn(memory, 'get').mockResolvedValueOnce('{');
    const write = vi.spyOn(memory, 'set');
    const malformed = reply({});
    malformed.response.body = Buffer.from('{');
    send.mockResolvedValueOnce(malformed);
    const client = provider();
    expect((await client.callApi('Hi')).error).toContain('API response error');
    expect(write).not.toHaveBeenCalled();
    expect((await client.callApi('Hi')).output).toBe('Hello');
    expect(write).toHaveBeenCalledOnce();
  });

  it('reads a stored raw model response before sending an API request', async () => {
    const memory = useCache();
    vi.spyOn(memory, 'get').mockResolvedValueOnce('{"content":[{"type":"text","text":"saved"}]}');
    expect(await provider().callApi('Hi')).toMatchObject({ cached: true, output: 'saved' });
    expect(send).not.toHaveBeenCalled();
  });

  it('isolates cached replies by model, region, endpoint, prompt and credentials', async () => {
    const write = vi.spyOn(useCache(), 'set');
    const prompt = 'private-prompt';
    const signed = {
      apiKey: 'private-token',
      accessKeyId: 'private-id',
      secretAccessKey: 'private-secret',
    };
    async function miss(config: BedrockOptions, model = claude, text = prompt) {
      const output = 'reply ' + send.mock.calls.length;
      send.mockResolvedValueOnce(reply({ content: [{ type: 'text', text: output }] }));
      expect((await provider(config, model).callApi(text)).output).toBe(output);
      expect(write.mock.lastCall![0]).not.toContain('private-');
      expect(await provider(config, model).callApi(text)).toMatchObject({ output, cached: true });
    }

    await miss({});
    expect(await provider({ accessKeyId: 'alone' }).callApi(prompt)).toMatchObject({
      output: 'reply 0',
      cached: true,
    });
    await miss({}, 'anthropic.claude-3-7-sonnet-20250219-v1:0');
    await miss({}, claude, 'another');
    await miss({ region: 'us-west-2' });
    await miss({ endpoint: 'https://private-endpoint.example' });
    for (const value of ['private-first', 'private-next']) {
      await miss({ profile: value });
      await miss({ apiKey: value });
      await miss({ ...signed, sessionToken: value });
      const input_schema = {
        type: 'object',
        properties: { apiKey: { type: 'string', description: value } },
      };
      const tools = [{ name: 'lookup', description: 'Lookup', input_schema }];
      const toolConfig = { ...signed, tools };
      await miss(toolConfig);
      expect(body().tools).toEqual(tools);
    }
    await miss(signed);
    await miss({ ...signed, accessKeyId: 'private-other' });
    await miss({ ...signed, secretAccessKey: 'private-rotated' });
    for (const value of ['private-ambient', 'private-renewed']) {
      mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: value });
      await miss({});
    }
  });

  it('uses a fresh signed request when reloading the process-local cache namespace', async () => {
    const memory = useCache();
    expect((await provider(credentials).callApi('Hi')).output).toBe('Hello');
    vi.resetModules();
    const { AwsBedrockCompletionProvider } = await import('../../../src/providers/bedrock/index');
    useCache(memory, await import('../../../src/cache'));
    const reloaded = new AwsBedrockCompletionProvider(claude, { config: credentials });
    send.mockResolvedValueOnce(reply({ content: [{ type: 'text', text: 'Fresh' }] }));
    expect((await reloaded.callApi('Hi')).output).toBe('Fresh');
    expect(await reloaded.callApi('Hi')).toMatchObject({ output: 'Fresh', cached: true });
    expect(send).toHaveBeenCalledTimes(2);
  });

  const claudeResponse = (usage: unknown) => ({ content: [{ type: 'text', text: 'ok' }], usage });

  describe('native model protocols', () => {
    const nova = 'amazon.nova-pro-v1:0';
    const nova2 = 'us.amazon.nova-2-lite-v1:0';
    describe.each([nova, nova2])('%s token limits', (model) => {
      it.each([
        [{ maxTokens: 256 }, '512', 256],
        [{ max_new_tokens: 128 }, '512', 128],
        [{ maxTokens: 256, max_new_tokens: 128 }, '512', 256],
        [{}, '512', 512],
        [{}, undefined, undefined],
      ] as const)(
        'sends the Nova limit from %j with environment %s',
        async (settings, env, expected) => {
          mockProcessEnv({ AWS_BEDROCK_MAX_TOKENS: env });
          const payload = await request(model, { interfaceConfig: settings });
          expect(payload.inferenceConfig.maxTokens).toEqual(expected);
          expect(payload.inferenceConfig).not.toHaveProperty('max_new_tokens');
        },
      );
    });
    describe('Nova 2 native reasoning settings', () => {
      const legacy = { max_new_tokens: 1024, temperature: 0.2, top_p: 0.7, top_k: 16 };
      const canonical = { maxTokens: 1024, temperature: 0.2, topP: 0.7, topK: 16 };
      const stop = { stopSequences: ['END'] };
      const high = { type: 'enabled', maxReasoningEffort: 'high' } as const;

      it('resolves nested reasoning before applying token and sampling settings', async () => {
        const result = await request(
          nova2,
          { interfaceConfig: { reasoningConfig: high, ...legacy, ...stop } },
          'Hello',
        );
        expect(result.reasoningConfig).toEqual(high);
        expect(result.inferenceConfig).toEqual(stop);
      });

      it.each([
        ['low', { ...legacy, reasoningConfig: high }, canonical],
        [
          'medium',
          { topP: 0, top_p: 0.7, topK: 0, top_k: 16 },
          { topP: 0, topK: 0, maxTokens: 512 },
        ],
        ['high', { ...legacy, ...canonical, ...stop }, stop],
        ['high', {}, undefined],
      ] as const)('serializes %s effort with %j', async (effort, interfaceConfig, expected) => {
        const reasoningConfig = { type: 'enabled', maxReasoningEffort: effort } as const;
        const restore = mockProcessEnv(
          {
            AWS_BEDROCK_MAX_TOKENS: '512',
            AWS_BEDROCK_TEMPERATURE: effort === 'high' ? '0.4' : undefined,
          },
          { clearPrefixes: ['AWS_BEDROCK_'] },
        );
        try {
          const result = await request(nova2, { reasoningConfig, interfaceConfig }, 'Hello');
          expect(result.reasoningConfig).toEqual(reasoningConfig);
          expect(result.inferenceConfig).toEqual(expected);
        } finally {
          restore();
        }
      });
    });

    const calc = { function: { name: 'calc', arguments: '{"x":1}' } };
    const called = 'Called function calc with arguments: {"x":1}';
    it.each([
      ['answer', 'steps', undefined, undefined, 'Thinking: steps\n\nanswer'],
      ['answer', 'steps', false, undefined, 'answer'],
      [null, 'steps', true, undefined, 'Thinking: steps'],
      [null, 'steps', false, undefined, null],
      [null, 'steps', true, [calc], 'Thinking: steps\n\n' + called],
      ['answer', 'steps', false, [calc], 'answer\n\n' + called],
      ['answer', '', true, undefined, 'answer'],
      ['answer', 42, true, undefined, 'answer'],
      [
        '<think>inline</think>answer',
        'steps',
        undefined,
        undefined,
        'Thinking: steps\n\n<think>inline</think>answer',
      ],
      ['<think>inline</think>answer', 'steps', false, undefined, 'answer'],
      [
        [{ type: 'text', text: 'block' }],
        'steps',
        true,
        undefined,
        [{ type: 'text', text: 'block' }],
      ],
    ] as const)(
      'returns %j with separate reasoning %j, visibility %s and tools %j',
      async (content, reasoning_content, showThinking, tool_calls, expected) => {
        const payload = { choices: [{ message: { content, reasoning_content, tool_calls } }] };
        const result = await invoke('us.moonshotai.kimi-k3', payload, { showThinking });
        expect(result.output).toEqual(expected);
      },
    );

    const jamba = 'ai21.jamba-1-5-mini-v1:0';
    const mistral = 'mistral.mistral-large-2402-v1:0';
    const mistralChat = 'mistral.mistral-large-2407-v1:0';
    const r1 = 'us.deepseek.r1-v1:0';
    const v3 = 'deepseek.v3.2';
    const qwen = 'qwen.qwen3-coder-480b-a35b-v1:0';
    const writer = 'us.writer.palmyra-x5-v1:0';
    const sampling = { max_tokens: 67, temperature: 0.4, top_p: 0.8 };
    const messages = [{ role: 'user', content: 'Hi' }];
    const thinking = '<think>Plan</think>\nYes';
    const r1Prompt = '\nHi\n<think>\n';
    const stop = ['END'];
    const tool = {
      type: 'function',
      function: {
        name: 'lookup',
        description: 'Find a city',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    };
    const toolOptions = { tools: [tool], tool_choice: 'auto' };
    const tool_calls = [{ function: { name: 'lookup', arguments: '{"city":"Lima"}' } }];
    const toolAnswer = 'Called function lookup with arguments: {"city":"Lima"}';
    const novaUsage = { inputTokens: '2', outputTokens: '3', totalTokens: '7' };

    it('sends Jamba penalties and configured stops with chat messages', async () => {
      const config = { ...sampling, stop, frequency_penalty: 0.3, presence_penalty: 0.2 };
      expect((await invoke(jamba, chatResponse('Answer'), config)).output).toBe('Answer');
      expect(body()).toEqual({ messages, ...config });
    });

    // The original Mistral protocol rejects top_k=0; 2407 does not take top_k.
    it.each([
      [jamba, { messages, temperature: 0, top_p: 1 }],
      [mistral, { prompt: 'Hi', stop: [], max_tokens: 1024, temperature: 0, top_p: 1 }],
      [mistralChat, { messages, max_tokens: 1024, temperature: 0, top_p: 1 }],
      [r1, { prompt: r1Prompt, temperature: 0, top_p: 1 }],
      [writer, { messages }],
      [gptOss, { messages, temperature: 0.1, top_p: 1 }],
      [
        'meta.llama3-8b-instruct-v1:0',
        { prompt: plain3, temperature: 0, top_p: 1, max_gen_len: 1024 },
      ],
    ])('sends %s defaults and handles absent choices', async (model, expected) => {
      const result = await invoke(model, {});
      expect(result.output).toBeUndefined();
      expect(result.tokenUsage).toEqual({ numRequests: 1 });
      expect(body()).toEqual(expected);
    });

    it.each([
      [jamba, 'AI21'],
      [qwen, 'Qwen'],
      [r1, 'DeepSeek'],
      [writer, 'Bedrock'],
      [gptOss, 'OpenAI'],
    ])('surfaces a model error in a successful %s response', async (model, family) => {
      send.mockResolvedValueOnce(reply({ error: 'capacity' }));
      expect((await provider({}, model).callApi('Hi')).error).toContain(
        family + ' API error: capacity',
      );
    });

    it('surfaces a Qwen model error object', async () => {
      send.mockResolvedValueOnce(
        reply({ error: { message: 'Unknown model', code: 'ModelNotFoundException' } }),
      );
      expect((await provider({}, qwen).callApi('Hi')).error).toContain('Qwen API error');
    });

    it.each([
      ['canonical fields', { topP: 0.9, topK: 50 }, { topP: 0.9, topK: 50 }],
      ['legacy fields', { top_p: 0.9, top_k: 50 }, { topP: 0.9, topK: 50 }],
      ['conflicts', { topP: 0.8, top_p: 0.2, topK: 32, top_k: 5 }, { topP: 0.8, topK: 32 }],
      ['canonical zeros', { topP: 0, top_p: 0.9, topK: 0, top_k: 50 }, { topP: 0, topK: 0 }],
      ['legacy zeros', { top_p: 0, top_k: 0 }, { topP: 0, topK: 0 }],
      ['no options', {}, {}],
    ] as const)('normalizes Nova v1 sampling with %s', async (_, sampling, expected) => {
      const config = { region: 'us-east-1', interfaceConfig: { maxTokens: 256, ...sampling } };
      const payload = { output: { message: { content: [{ text: 'ok' }] } } };
      send.mockResolvedValueOnce(reply(payload));
      const result = await provider(config, 'amazon.nova-lite-v1:0').callApi('Hi');
      expect(result.error).toBeUndefined();
      expect(result.output).toBe('ok');
      expect(send).toHaveBeenCalledOnce();
      expect(body().inferenceConfig).toEqual({ maxTokens: 256, temperature: 0, ...expected });
      expect(config.interfaceConfig).toEqual({ maxTokens: 256, ...sampling });
    });

    describe.each([nova, nova2])('%s system prompts', (model) => {
      const system = [{ text: 'Be brief' }, { text: 'Use French' }];
      const messages = [{ role: 'user', content: [{ text: 'Hello' }] }];
      it.each([
        ['system: Be brief\nuser: Hello', [{ text: 'Be brief' }]],
        ['system: Be brief\nUse French\nuser: Hello', [{ text: 'Be brief\nUse French' }]],
        [JSON.stringify([{ role: 'system', content: system }, ...messages]), system],
        [
          JSON.stringify([
            ...system.map(({ text }) => ({ role: 'system', content: text })),
            ...messages,
          ]),
          system,
        ],
      ] as const)('sends flat blocks for %s', async (prompt, expected) => {
        const payload = { output: { message: { content: [{ text: 'Bonjour' }] } } };
        expect((await invoke(model, payload, {}, prompt)).output).toBe('Bonjour');
        expect(send).toHaveBeenCalledOnce();
        expect(body()).toMatchObject({ system: expected, messages });
      });
    });

    it('keeps a thinking line as ordinary Nova message text', async () => {
      const prompt = 'Hello\nthinking: {"type":"disabled"}\nworld';
      await invoke(
        nova,
        { output: { message: { content: [{ text: 'ok' }] } } },
        {},
        'user: ' + prompt,
      );
      expect(body().messages).toEqual([{ role: 'user', content: [{ text: prompt }] }]);
    });

    it('separates Nova system text from image blocks and subsequent turns', async () => {
      const image = { image: { format: 'jpeg', source: { bytes: 'YQ==' } } };
      const user = { role: 'user', content: [{ text: 'Describe' }, image] };
      const turns = [
        { role: 'system', content: 'Brief' },
        user,
        { role: 'assistant', content: 'Cat' },
      ];
      const content = [{ text: 'Yes' }, { text: 'A cat.' }];
      const payload = { output: { message: { content } }, usage: novaUsage };
      const result = await invoke(nova, payload, {}, JSON.stringify(turns));
      expect(body()).toEqual({
        system: [{ text: 'Brief' }],
        messages: [user, { role: 'assistant', content: [{ text: 'Cat' }] }],
        inferenceConfig: { temperature: 0 },
      });
      expect(result).toMatchObject({ output: 'Yes\n\nA cat.', tokenUsage: reported });
    });

    it.each([
      [nova, { text: 'Before' }],
      [nova2, { reasoningContent: { reasoningText: { text: 'Plan' } } }],
    ] as const)(
      '%s preserves a multiline conversation and returns only the ordered tool calls',
      async (model, intro) => {
        const first = { name: 'add', toolUseId: '123', input: { a: 1 } };
        const second = { name: 'find', toolUseId: '456', input: { q: 'cat' } };
        const content = [intro, { toolUse: first }, { text: 'Between' }, { toolUse: second }];
        const prompt = '  user: First\n  assistant: OK\n  More?\n\n  user: Last';
        const toolConfig = {
          tools: ['add', 'find'].map((name) => ({
            toolSpec: { name, inputSchema: { json: { type: 'object' } } },
          })),
        };
        const result = await invoke(
          model,
          { output: { message: { content } } },
          { toolConfig },
          prompt,
        );
        expect(body()).toMatchObject({
          toolConfig,
          messages: [
            { role: 'user', content: [{ text: 'First' }] },
            { role: 'assistant', content: [{ text: 'OK\nMore?' }] },
            { role: 'user', content: [{ text: 'Last' }] },
          ],
        });
        expect(result.output.split('\n\n').map((call: string) => JSON.parse(call))).toEqual([
          first,
          second,
        ]);
      },
    );

    it.each([
      ['Hi', {}],
      [JSON.stringify(messages), { output: { message: { role: 'assistant' } } }],
    ] as const)(
      'sends Nova text blocks without a system for %s and leaves absent output undefined',
      async (prompt, payload) => {
        const result = await invoke(nova, payload, {}, prompt);
        expect(result.error).toBeUndefined();
        expect(result.output).toBeUndefined();
        expect(body()).toEqual({
          messages: [{ role: 'user', content: [{ text: 'Hi' }] }],
          inferenceConfig: { temperature: 0 },
        });
      },
    );

    it.each([
      ['high', undefined, false, 'Yes'],
      [
        'medium',
        { maxTokens: 67, temperature: 0.4, topP: 0.8 },
        true,
        '<thinking>\nPlan\n</thinking>\n\nYes',
      ],
    ] as const)(
      'omits controls incompatible with %s effort on Nova 2',
      async (effort, allowed, showThinking, output) => {
        const reasoningConfig = { type: 'enabled', maxReasoningEffort: effort };
        const content = [
          { reasoningContent: { reasoningText: { text: 'Plan' } } },
          { text: 'Yes' },
        ];
        const result = await invoke(
          'us.amazon.nova-2-lite-v1:0',
          { output: { message: { content } }, usage: novaUsage },
          {
            interfaceConfig: { max_new_tokens: 67, temperature: 0.4, top_p: 0.8 },
            reasoningConfig,
            showThinking,
          },
        );
        expect(body().inferenceConfig).toEqual(allowed);
        expect(body().reasoningConfig).toEqual(reasoningConfig);
        expect(result).toMatchObject({ output, tokenUsage: reported });
      },
    );

    it.each([
      [mistral, { prompt: 'Hi', top_k: 5 }, { outputs: [{ text: 'answer' }] }, 25, 50, 99],
      [mistralChat, { messages }, chatResponse('answer'), 30, 45, 101],
    ] as const)(
      'uses the native %s request format and preserves the reported total',
      async (model, protocol, envelope, prompt, completion, total) => {
        mockProcessEnv({ AWS_BEDROCK_STOP: '["END"]' });
        const usage = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
        const result = await invoke(model, { ...envelope, usage }, { ...sampling, top_k: 5 });
        expect(body()).toEqual({ ...protocol, ...sampling, stop });
        expect(result).toMatchObject({
          output: 'answer',
          tokenUsage: { prompt, completion, total, numRequests: 1 },
        });
      },
    );

    it('prices standard Mistral Large 3 calls only with verified usage', async () => {
      const model = 'mistral.mistral-large-3-675b-instruct';
      const response = { ...chatResponse('Hi'), usage };
      const config = { region: 'us-east-1' };
      expect((await invoke(model, response, config)).cost).toBeCloseTo(5.5e-6, 12);
      const native = { ...response, usage: { inputTokens: 2, outputTokens: 3 } };
      expect((await invoke(model, native, config)).cost).toBeCloseTo(5.5e-6, 12);
      const cached = { ...usage, prompt_tokens_details: { cached_tokens: 1 } };
      for (const counters of [cached, { usage: cached }]) {
        const result = await invoke(model, { ...chatResponse('Hi'), ...counters }, config);
        expect(result.tokenUsage?.completionDetails?.cacheReadInputTokens).toBe(1);
        expect(result.cost).toBeUndefined();
      }
      for (const overrides of [
        { service_tier: 'priority' },
        { cached_tokens: 1 },
        {
          prompt_tokens_details: { cached_tokens: 1 },
          usage: { ...usage, prompt_tokens_details: {} },
        },
        { usage: { ...usage, prompt_tokens_details: { cached_tokens: -1 } } },
        {
          usage: {
            ...usage,
            prompt_tokens_details: {},
            input_tokens_details: { cached_tokens: 1 },
          },
        },
        { usage: { inputTokens: 2, outputTokens: 3, cacheWriteInputTokens: 1 } },
        { usage: { ...usage, cache_write_input_tokens: 1 } },
        { usage: { completion_tokens: 3 } },
        { usage: { ...usage, prompt_tokens: ' ' } },
      ]) {
        expect((await invoke(model, { ...response, ...overrides }, config)).cost).toBeUndefined();
      }
    });

    it('preserves cache meters split between the response and nested usage', async () => {
      const model = 'mistral.mistral-large-3-675b-instruct';
      const result = await invoke(
        model,
        {
          ...chatResponse('Hi'),
          prompt_tokens_details: { cached_tokens: 1 },
          usage: { ...usage, prompt_tokens_details: { cache_write_tokens: 1 } },
        },
        { region: 'us-east-1' },
      );
      expect(result.tokenUsage?.completionDetails).toMatchObject({
        cacheReadInputTokens: 1,
        cacheCreationInputTokens: 1,
      });
      expect(result.cost).toBeUndefined();
    });

    it('does not charge Llama 3 standard rates for flat cached or incomplete usage', async () => {
      const model = 'meta.llama3-8b-instruct-v1:0';
      const config = { region: 'us-east-1' };
      const response = { generation: 'Hi', prompt_token_count: '2', generation_token_count: '1' };
      expect((await invoke(model, response, config)).cost).toBeCloseTo(1.2e-6, 12);
      for (const counters of [
        { cached_tokens: 1 },
        { cache_write_input_tokens: 1 },
        { prompt_token_count: '' },
      ]) {
        expect((await invoke(model, { ...response, ...counters }, config)).cost).toBeUndefined();
      }
    });

    it('preserves Command R chat history when a message omits its role', async () => {
      const turns = [{ role: 'user', content: 'First' }, { content: 'Next' }];
      await invoke('cohere.command-r-v1:0', { text: 'Hi' }, {}, JSON.stringify(turns));
      expect(body()).toMatchObject({
        message: 'Next',
        chat_history: [{ role: 'USER', message: 'First' }],
      });
    });

    it('preserves structured system turns for Mistral chat models', async () => {
      const turns = [{ role: 'system', content: 'Rules' }, ...messages];
      await invoke('mistral.devstral-2-123b', {}, {}, JSON.stringify(turns));
      expect(body()).toEqual({ messages: turns, max_tokens: 1024, temperature: 0, top_p: 1 });
    });

    it('hides JSON reasoning with an implicit opening R1 tag', async () => {
      const text = '{"candidate":false}\n</think>\nYes';
      const result = await invoke(r1, { choices: [{ text }], usage }, { showThinking: false });
      expect(result.output).toBe('Yes');
    });

    it('opens R1 reasoning and reads the final text from the first completion', async () => {
      const result = await invoke(
        r1,
        { choices: [{ text: thinking }, { text: 'Unused' }], usage },
        { ...sampling, showThinking: false },
      );
      expect(body()).toEqual({ prompt: r1Prompt, ...sampling });
      expect(result).toMatchObject({ output: 'Yes', tokenUsage: reported });
    });

    it('uses chat format and the configured stop source for DeepSeek V3', async () => {
      mockProcessEnv({ AWS_BEDROCK_STOP: '["END"]' });
      const result = await invoke(v3, { ...chatResponse('Chat'), usage }, sampling);
      expect(body()).toEqual({ messages, stop, ...sampling });
      expect(result).toMatchObject({ output: 'Chat', tokenUsage: reported });
    });

    it.each([
      [r1, { prompt: r1Prompt }, { choices: [{ text: thinking }] }],
      [qwen, { messages }, chatResponse(thinking)],
      [writer, { messages }, chatResponse(thinking)],
    ] as const)(
      'applies ambient sampling and keeps requested reasoning for %s',
      async (model, prompt, payload) => {
        mockProcessEnv({
          AWS_BEDROCK_MAX_TOKENS: '51',
          AWS_BEDROCK_TEMPERATURE: '0.6',
          AWS_BEDROCK_TOP_P: '0.3',
        });
        expect((await invoke(model, payload, { showThinking: true })).output).toBe(thinking);
        expect(body()).toEqual({ ...prompt, max_tokens: 51, temperature: 0.6, top_p: 0.3 });
      },
    );

    it.each([
      [r1, { choices: [{ text: 'One\nTwo' }] }],
      [qwen, chatResponse('One\nTwo')],
    ] as const)('keeps untagged %s output when hiding reasoning', async (model, payload) => {
      expect((await invoke(model, payload, { showThinking: false })).output).toBe('One\nTwo');
    });

    it('hides Qwen reasoning on request', async () => {
      expect((await invoke(qwen, chatResponse(thinking), { showThinking: false })).output).toBe(
        'Yes',
      );
    });

    it('sends Qwen tools and renders its function call without assistant text', async () => {
      mockProcessEnv({ AWS_BEDROCK_STOP: '["END"]' });
      const result = await invoke(
        qwen,
        { choices: [{ message: { content: null, tool_calls } }], usage },
        { ...sampling, ...toolOptions },
      );
      expect(body()).toEqual({ messages, ...sampling, stop, ...toolOptions });
      expect(result).toMatchObject({ output: toolAnswer, tokenUsage: reported });
    });

    it('sends Writer max_tokens and tools with the configured stop, hiding reasoning before a tool call', async () => {
      mockProcessEnv({ AWS_BEDROCK_STOP: '["ENV"]' });
      const message = { content: '\n  <reasoning>Plan</reasoning>Checking', tool_calls };
      const config = { ...sampling, stop, reasoning_effort: 'high', ...toolOptions };
      const result = await invoke(
        writer,
        { choices: [{ message }], usage },
        { ...config, showThinking: false },
      );
      expect(body()).toEqual({ messages, ...config });
      expect(result).toMatchObject({ output: 'Checking\n\n' + toolAnswer, tokenUsage: reported });
    });

    it.each([
      [stop, undefined],
      [[], '["END"]'],
    ] as const)(
      'uses the nonempty stop list for Writer with config %j and env %s',
      async (config, env) => {
        mockProcessEnv({ AWS_BEDROCK_STOP: env });
        await invoke(writer, {}, { stop: config });
        expect(body().stop).toEqual(stop);
      },
    );

    const reasoning = '<reasoning>Plan</reasoning>Yes';
    const truncated = '<think>Plan';
    const onlyReasoning = '<think>Plan</think>';
    const example = 'Example <think>tag</think>.';
    const blocks = [{ type: 'text', text: 'Hi' }];
    it.each([
      [undefined, { content: thinking }, thinking],
      [undefined, { content: reasoning }, reasoning],
      [false, { content: thinking }, 'Yes'],
      [false, { content: reasoning }, 'Yes'],
      [false, { content: onlyReasoning }, onlyReasoning],
      [false, { content: truncated }, truncated],
      [false, { content: example }, example],
      [false, { content: blocks }, blocks],
      [undefined, { content: '', tool_calls }, toolAnswer],
      [undefined, { content: 'Checking', tool_calls }, 'Checking\n\n' + toolAnswer],
      [false, { content: thinking, tool_calls }, 'Yes\n\n' + toolAnswer],
      [false, { content: thinking, tool_calls: [] }, 'Yes'],
    ] as const)(
      'renders Writer showThinking=%s for %j',
      async (showThinking, message, expected) => {
        expect((await invoke(writer, { choices: [{ message }] }, { showThinking })).output).toEqual(
          expected,
        );
      },
    );

    it('still renders a valid Writer function after a malformed tool', async () => {
      const message = { content: '', tool_calls: [{ id: 'bad' }, ...tool_calls] };
      expect((await invoke(writer, { choices: [{ message }] })).output).toContain(toolAnswer);
    });

    const cohere = 'cohere.command-r-v1:0';
    const llama = 'meta.llama3-8b-instruct-v1:0';
    const units = { meta: { billed_units: { input_tokens: '2', output_tokens: '3' } } };
    const computed = { prompt: 2, completion: 3, total: 5, numRequests: 1 };
    const chat = chatResponse('Hi');

    it.each([
      [mistral, { ...usage, outputs: [{ text: 'Hi' }] }, reported],
      [mistral, { usage, outputs: [{ text: 'Hi' }] }, reported],
      [mistralChat, { ...chat, usage }, reported],
      [mistralChat, { ...chat, prompt_tokens: '2', completion_tokens: '3' }, computed],
      [mistralChat, { ...chat, usage: { prompt_tokens: 2, completion_tokens: 3 } }, computed],
      [llama, { generation: 'Hi', prompt_token_count: '2', generation_token_count: '3' }, computed],
      [claude, claudeResponse({ input_tokens: '2', output_tokens: '3' }), computed],
      [claude, claudeResponse({ prompt_tokens: 2, completion_tokens: 3 }), computed],
      [
        claude,
        claudeResponse({ input_tokens: 0, prompt_tokens: 20, output_tokens: 7 }),
        { prompt: 0, completion: 7, total: 7, numRequests: 1 },
      ],
      ['cohere.command-custom', { generations: [{ text: 'Hi' }], ...units }, computed],
      [cohere, { text: 'Hi', ...units }, computed],
      [gptOss, { ...chat, usage }, reported],
      [nova, { usage: { inputTokens: 2, outputTokens: 3 } }, computed],
    ] as const)('reads native %s counts from %j', async (model, payload, expected) => {
      const result = await invoke(model, payload);
      expect(result.tokenUsage).toEqual(expected);
    });

    it.each([
      [mistralChat, chat],
      [gptOss, chat],
      [nova, { output: { message: { content: [{ text: 'Hi' }] } } }],
      [cohere, { text: 'Hi' }],
      [claude, claudeResponse(undefined)],
      [llama, { generation: 'Hi' }],
      [qwen, chat],
    ] as const)('keeps unmetered usage independent for %s', async (model, payload) => {
      const first = await invoke(model, payload);
      first.tokenUsage!.numRequests = 10;
      expect((await invoke(model, payload)).tokenUsage).toEqual({ numRequests: 1 });
    });

    it('counts cached Claude tokens and preserves thinking and cache details together', async () => {
      const usage = {
        input_tokens: 100,
        cache_read_input_tokens: 900,
        cache_creation_input_tokens: 200,
        output_tokens: 50,
        output_tokens_details: { thinking_tokens: 30 },
      };
      expect((await invoke(claude, claudeResponse(usage))).tokenUsage).toEqual({
        prompt: 1200,
        completion: 50,
        total: 1250,
        numRequests: 1,
        completionDetails: {
          cacheReadInputTokens: 900,
          cacheCreationInputTokens: 200,
          reasoning: 30,
        },
      });
    });

    it.each([
      [2, 1, { reasoning: 2, cacheReadInputTokens: 1 }],
      [2, undefined, { reasoning: 2 }],
      [undefined, 1, { cacheReadInputTokens: 1 }],
      [0, 0, { reasoning: 0 }],
      [undefined, 0, undefined],
    ] as const)(
      'reports GPT-OSS reasoning=%s and cached=%s',
      async (reasoning, cached, completionDetails) => {
        const usage = {
          prompt_tokens: 2,
          completion_tokens: 3,
          total_tokens: 5,
          completion_tokens_details:
            reasoning === undefined ? undefined : { reasoning_tokens: reasoning },
          prompt_tokens_details: cached === undefined ? undefined : { cached_tokens: cached },
        };
        expect((await invoke(gptOss, { ...chat, usage })).tokenUsage).toEqual({
          ...computed,
          completionDetails,
        });
      },
    );
  });

  it('keeps an answer without pricing impossible GLM cache counts', async () => {
    const result = await invoke(
      'global.zai.glm-5.4',
      openaiResponse({
        prompt_tokens: 1000,
        completion_tokens: 1000,
        prompt_tokens_details: { cached_tokens: 700, cache_write_tokens: 400 },
      }),
    );
    expect(result.output).toBe('ok');
    expect(result.cost).toBeUndefined();
  });

  it('prices GLM 5.4 InvokeModel cache usage at the served tier', async () => {
    const result = await invoke(
      'global.zai.glm-5.4',
      {
        ...openaiResponse({
          prompt_tokens: 1000,
          completion_tokens: 1000,
          prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 100 },
        }),
        service_tier: 'flex',
      },
      { service_tier: 'priority', reasoning_effort: 'max' },
    );
    expect(send.mock.calls[0][0].headers['x-amzn-bedrock-service-tier']).toBe('priority');
    expect(body()).toMatchObject({ reasoning_effort: 'max' });
    expect(result.output).toBe('ok');
    expect(result.cost).toBeCloseTo(0.0028035, 12);
  });

  const grok = 'us.xai.grok-4.7';
  const kimi = 'us.moonshotai.kimi-k3';
  it.each([
    ['priority', 'flex', 0.003102],
    ['flex', 'priority', 0.010857],
    ['priority', undefined, 0.010857],
  ] as const)(
    'sends Grok tier %s and prices tier %s in GovCloud',
    async (requested, served, expected) => {
      const result = await invoke(
        grok,
        { ...cachedChat, service_tier: served },
        {
          region: 'us-gov-west-1',
          service_tier: requested,
        },
      );
      expect(body()).toMatchObject({
        service_tier: requested,
        messages: [{ role: 'user', content: 'Hi' }],
      });
      expect(result.output).toBe('ok');
      expect(result.cost).toBeCloseTo(expected, 12);
    },
  );
  it.each([
    [grok, 'us-gov-east-1', 'Grok 4.7 InvokeModel'],
    [kimi, 'ap-south-1', 'Kimi K3'],
  ])('rejects a reserved tier on %s before dispatch', async (model, region, reason) => {
    const settings = { region, service_tier: 'reserved' };
    const client = provider(settings, model);
    await expect(client.callApi('Hi')).rejects.toThrow(
      reason + ' supports default, priority, and flex',
    );
    expect(send).not.toHaveBeenCalled();
  });
  it.each(['default', 'priority', 'flex'])(
    'transmits Kimi tier %s without estimating an unknown price',
    async (service_tier) => {
      const result = await invoke(kimi, chatResponse('ok'), { service_tier });
      expect(body().service_tier).toEqual(service_tier);
      expect(result.output).toBe('ok');
      expect(result.cost).toBeUndefined();
    },
  );
  it.each([grok, 'global.zai.glm-5.3', kimi])(
    'retains cache and reasoning usage with an unpriced write on %s',
    async (model) => {
      const usage = {
        prompt_tokens: 1000,
        completion_tokens: 250,
        total_tokens: 1250,
        prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: 100 },
        completion_tokens_details: { reasoning_tokens: 150 },
      };
      const result = await invoke(model, openaiResponse(usage));
      expect(result.output).toBe('ok');
      expect(result.tokenUsage).toEqual({
        prompt: 1000,
        completion: 250,
        total: 1250,
        numRequests: 1,
        completionDetails: {
          reasoning: 150,
          cacheReadInputTokens: 800,
          cacheCreationInputTokens: 100,
        },
      });
      expect(result.cost).toBeUndefined();
    },
  );

  const openaiResponse = (usage: unknown) => ({ ...chatResponse('ok'), usage });
  const cachedChat = openaiResponse({
    prompt_tokens: 1000,
    completion_tokens: 500,
    total_tokens: 1500,
    prompt_tokens_details: { cached_tokens: 200 },
  });
  const mixedTtl = claudeResponse({
    input_tokens: 100,
    output_tokens: 50,
    cache_read_input_tokens: 500,
    cache_creation_input_tokens: 100,
    cache_creation: { ephemeral_5m_input_tokens: 60, ephemeral_1h_input_tokens: 40 },
  });
  const cachedClaude = (input_tokens: number) =>
    claudeResponse({
      input_tokens,
      output_tokens: 500,
      cache_read_input_tokens: 200,
      cache_creation_input_tokens: 100,
    });

  const ordinary = claudeResponse({ input_tokens: 100, output_tokens: 200 });
  const profileArn = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/';

  it.each([
    ['us.xai.grok-4.6', expect.closeTo(0.00517, 12)],
    ['xai.grok-4.6', undefined],
    ['us.xai.grok-4.6-future', undefined],
    ['global.xai.grok-4.5', undefined],
  ])('prices only a published Grok profile wrapped in an ARN (%s)', async (model, cost) => {
    const result = await invoke(profileArn + model, cachedChat, { inferenceModelType: 'openai' });
    expect(result.output).toBe('ok');
    expect(result.tokenUsage).toMatchObject({ prompt: 1000, completion: 500 });
    expect(result.cost).toEqual(cost);
  });

  it.each([
    ['us.xai.grok-4.7', cachedChat, 1000, 0.00517],
    ['global.xai.grok-4.7', cachedChat, 1000, 0.0047],
    ['global.anthropic.claude-fable-5-2', cachedClaude(1000), 1300, 0.02904],
    ['global.anthropic.claude-mythos-5-2', cachedClaude(0), 300, 0.02104],
    ['us.xai.grok-4.6', cachedChat, 1000, 0.00517],
    ['global.xai.grok-4.6', cachedChat, 1000, 0.0047],
    [
      'anthropic.claude-fable-5',
      claudeResponse({ input_tokens: 100, output_tokens: 50 }),
      100,
      0.00385,
    ],
    ['global.anthropic.claude-fable-5', mixedTtl, 700, 0.00555],
    ['global.anthropic.claude-sonnet-5', mixedTtl, 700, 0.00111],
    ['global.anthropic.claude-opus-5', ordinary, 100, 0.0055],
    ['us.anthropic.claude-opus-5', ordinary, 100, 0.00605],
    ['global.anthropic.claude-sonnet-5', ordinary, 100, 0.0022],
    ['us.anthropic.claude-sonnet-5', ordinary, 100, 0.00242],
    ['jp.anthropic.claude-opus-5-5', cachedClaude(1000), 1300, 0.015994],
    ['anthropic.claude-sonnet-5-5', cachedClaude(1000), 1300, 0.007997],
    ['us.anthropic.claude-fable-5-1', cachedClaude(1000), 1300, 0.03993],
    ['us.anthropic.claude-mythos-5-1', cachedClaude(1000), 1300, 0.03993],
    ['global.anthropic.claude-fable-5-1', cachedClaude(1000), 1300, 0.0363],
    ['global.anthropic.claude-opus-5-5', cachedClaude(1000), 1300, 0.01454],
    ['global.anthropic.claude-sonnet-5-5', cachedClaude(1000), 1300, 0.00727],
    ['global.anthropic.claude-opus-5-6', cachedClaude(1000), 1300, 0.01454],
    ['us.anthropic.claude-sonnet-5-6', cachedClaude(1000), 1300, 0.007997],
    ['global.anthropic.claude-mythos-5-1', cachedClaude(1000), 1300, 0.0363],
    ['global.anthropic.claude-mythos-5-1', cachedClaude(0), 300, 0.0263],
    ['global.anthropic.claude-fable-5', cachedClaude(0), 300, 0.02645],
    ['zai.glm-5', openaiResponse({ prompt_tokens: 100, completion_tokens: 200 }), 100, 0.00074],
    [
      'zai.glm-5',
      openaiResponse({ prompt_tokens: 10000, completion_tokens: 5000, total_tokens: 15000 }),
      10000,
      0.026,
    ],
    [
      gptOss,
      openaiResponse({ prompt_tokens: 1000000, completion_tokens: 1000000, total_tokens: 2000000 }),
      1000000,
      0.75,
    ],
  ] as const)('prices $0 with $2 reported prompt tokens', async (model, payload, prompt, cost) => {
    const result = await invoke(model, payload);
    expect(result.output).toBe('ok');
    expect(result.tokenUsage?.prompt).toBe(prompt);
    expect(result.cost).toBeCloseTo(cost, 12);
  });

  it.each([
    ['mistral.mistral-large-3-675b-instruct', cachedChat],
    ['qwen.qwen3-coder-480b-a35b-v1:0', cachedChat],
    [
      'cohere.command-r-plus-v1:0',
      { text: 'ok', meta: { billed_units: { input_tokens: 1000000, output_tokens: 1000000 } } },
    ],
    ['anthropic.claude-sonnet-4-6', claudeResponse({ input_tokens: 200001, output_tokens: 1000 })],
    [
      'anthropic.claude-opus-4-8',
      claudeResponse({
        input_tokens: 10000,
        output_tokens: 5000,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 2000,
      }),
    ],
  ] as const)('leaves unverified InvokeModel pricing unset for %s', async (model, payload) => {
    const result = await invoke(model, payload);
    expect(result.output).toBe('ok');
    expect(result.tokenUsage?.prompt).toBeGreaterThan(0);
    expect(result.tokenUsage?.completion).toBeGreaterThan(0);
    expect(result.cost).toBeUndefined();
  });
});

describe('Claude InvokeModel parameters', () => {
  const opus46 = 'us.anthropic.claude-opus-4-6-v1';
  const opus48 = 'us.anthropic.claude-opus-4-8';
  const opus5 = 'global.anthropic.claude-opus-5';
  const sonnet55 = 'global.anthropic.claude-sonnet-5-5';
  const fable = 'anthropic.claude-fable-5';
  const haiku = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
  const manual = { type: 'enabled', budget_tokens: 8000 } as const;
  const disabled = { type: 'disabled' } as const;
  const adaptive = { type: 'adaptive' } as const;
  const betweenTools = { type: 'between_tools' } as const;

  it('extracts system text and preserves the image and assistant turn', async () => {
    const message = {
      role: 'user',
      content: [
        { type: 'text', text: 'Describe' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } },
      ],
    };
    const reply = { role: 'assistant', content: 'A blue boat.' };
    const prompt = JSON.stringify([{ role: 'system', content: 'Be concise' }, message, reply]);
    const { system, messages } = await request(claude, {}, prompt);
    expect(system).toEqual([{ type: 'text', text: 'Be concise' }]);
    expect(messages).toEqual([
      message,
      { role: 'assistant', content: [{ type: 'text', text: 'A blue boat.' }] },
    ]);
  });

  it('translates developer messages and tool history like the Messages API', async () => {
    const prompt = JSON.stringify([
      { role: 'system', content: 'Be brief.' },
      { role: 'developer', content: 'Use the tool result.' },
      { role: 'user', content: 'Where is the Louvre?' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'city', arguments: '{"landmark":"Louvre"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'Paris' },
    ]);
    const result = await request(claude, {}, prompt);
    expect(result.system).toEqual([
      { type: 'text', text: 'Be brief.' },
      { type: 'text', text: 'Use the tool result.' },
    ]);
    expect(result.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Where is the Louvre?' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_1', name: 'city', input: { landmark: 'Louvre' } }],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'Paris' }] },
    ]);
  });

  it('sends a JSON array that is not a conversation as one user message', async () => {
    const result = await request(claude, {}, '[1, 2, 3]');
    expect(result.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: '[1, 2, 3]' }] },
    ]);
    expect(result.system).toBeUndefined();
  });

  const lines = [
    { type: 'text', text: 'One' },
    { type: 'text', text: 'Two' },
  ];
  it.each([
    ['One', [{ type: 'text', text: 'One' }]],
    [lines, lines],
  ] as const)('sends a lone system message %j as a user turn', async (content, expected) => {
    const result = await request(claude, {}, JSON.stringify([{ role: 'system', content }]));
    expect(result.messages).toEqual([{ role: 'user', content: expected }]);
    expect(result.system).toBeUndefined();
  });

  const tools = [
    {
      name: 'weather',
      description: 'Get weather',
      input_schema: {
        type: 'object' as const,
        properties: { city: { type: 'string' as const } },
        required: ['city'],
      },
    },
  ];
  const auto = { type: 'auto' } as const;
  const required = { type: 'any' } as const;
  const weather = { type: 'tool', name: 'weather' } as const;
  it.each([
    [claude, weather, weather],
    [claude, auto, auto],
    [sonnet55, auto, auto],
    [sonnet55, required, undefined],
    [sonnet55, weather, undefined],
    [fable, required, undefined],
    [fable, weather, undefined],
  ] as const)(
    'retains tools when processing %s choice %j',
    async (model, tool_choice, expected) => {
      const result = await request(model, { tools, tool_choice });
      expect(result.tools).toEqual(tools);
      expect(result.tool_choice).toEqual(expected);
    },
  );

  it.each([
    'us.anthropic.claude-opus-4-7',
    opus48,
    'us.anthropic.claude-opus-5',
    'us.anthropic.claude-haiku-5',
    'global.anthropic.claude-research-preview-6',
  ])('silently drops unsupported temperature on %s', async (model) => {
    const warn = vi.spyOn(logger, 'warn');
    expect((await request(model, { temperature: 0.5 })).temperature).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    'claude-prod-5',
    'claude-prod-25',
    'claude-team-blue-12',
    'claude-prod-20260811',
    'claude-haiku-5-5',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
  ])('keeps native sampling and manual thinking for opaque profile %s', async (name) => {
    const model = 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/' + name;
    const config = { inferenceModelType: 'claude', temperature: 0.5 };
    const thinking = { type: 'enabled', budget_tokens: 8192 };
    const manual = await request(model, { ...config, thinking });
    expect(manual).toMatchObject({ thinking, max_tokens: 9216 });
    expect(manual).not.toHaveProperty('temperature');
    const disabled = { type: 'disabled' };
    const choice = { type: 'any' };
    const explicit = await request(model, {
      ...config,
      thinking: disabled,
      tool_choice: choice,
      effort: 'max',
    });
    expect(explicit).toMatchObject({
      thinking: disabled,
      tool_choice: choice,
      output_config: { effort: 'max' },
      temperature: 0.5,
      max_tokens: 1024,
    });
  });

  it.each(
    ['arn:aws:bedrock:us-east-1', 'arn:aws-us-gov:bedrock:us-gov-west-1'].flatMap((prefix) =>
      ['haiku-prod', 'claude-haiku-5-5', 'claude-opus-5-5'].map(
        (name) => prefix + ':123456789012:application-inference-profile/' + name,
      ),
    ),
  )('honors only explicit temperature for %s', async (model) => {
    for (const temperature of [undefined, 0, 0.5]) {
      const payload = { content: [{ type: 'text', text: 'READY' }] };
      const result = await invoke(model, payload, { inferenceModelType: 'claude', temperature });
      expect(result.output).toBe('READY');
      expect(body().max_tokens).toBe(1024);
      expect(body().temperature).toBe(temperature);
    }
  });

  it('omits default temperature during extended thinking', async () => {
    expect((await request(haiku)).temperature).toBe(0);
    const result = await request(haiku, { max_tokens: 8192, thinking: manual });
    expect(result.thinking).toEqual(manual);
    expect(result.temperature).toBeUndefined();
  });

  it('keeps explicit zero and raises the cap when it equals the manual budget on Opus 4.6', async () => {
    expect((await request(opus46, { temperature: 0 })).temperature).toBe(0);
    expect(await request(opus46, { max_tokens: 8000, thinking: manual })).toMatchObject({
      max_tokens: 9024,
      thinking: manual,
    });
  });

  it('honors an explicit cap on an Opus model with default thinking', async () => {
    expect((await request(opus5, { max_tokens: 77 })).max_tokens).toBe(77);
  });

  it.each([
    [opus48, undefined, undefined, 1024],
    [opus5, undefined, undefined, 2048],
    [opus5, disabled, disabled, 1024],
    ['us.anthropic.claude-sonnet-5', disabled, disabled, 1024],
    [sonnet55, undefined, undefined, 2048],
    [sonnet55, disabled, betweenTools, 1024],
    [sonnet55, betweenTools, betweenTools, 1024],
    ['global.anthropic.claude-opus-5-5', disabled, undefined, 2048],
    ['us.anthropic.claude-opus-5-6', disabled, undefined, 2048],
    ['global.anthropic.claude-sonnet-5-6', betweenTools, undefined, 2048],
    ['global.anthropic.claude-fable-5-2', disabled, undefined, 2048],
    ['global.anthropic.claude-fable-5-1', disabled, undefined, 2048],
  ] as const)('sets the cap for %s with thinking %j', async (model, thinking, normalized, cap) => {
    const result = await request(model, { thinking });
    expect(result.thinking).toEqual(normalized);
    expect(result.max_tokens).toBe(cap);
    expect(result.temperature).toBeUndefined();
  });

  it.each([
    [opus48, manual, adaptive],
    [opus48, adaptive, adaptive],
    [opus48, disabled, disabled],
    [fable, { ...manual, display: 'summarized' }, { ...adaptive, display: 'summarized' }],
    [fable, disabled, undefined],
  ] as const)('normalizes thinking for %s from %j', async (model, thinking, expected) => {
    const result = await request(model, { temperature: 0.5, thinking });
    expect(result.thinking).toEqual(expected);
    expect(result.temperature).toBeUndefined();
  });
});

it.each([
  [
    opaqueArn,
    { inferenceModelType: 'titan' },
    'results',
    { outputText: 'First' },
    { outputText: 'Second' },
  ],
  ['cohere.command-custom', {}, 'generations', { text: 'First' }, { text: 'Second' }],
] as const)('reads the first %s result when present', async (model, config, field, first, next) => {
  for (const [items, expected] of [
    [[first, next], 'First'],
    [[], undefined],
    [undefined, undefined],
  ] as const) {
    expect((await invoke(model, { [field]: items }, config)).output).toBe(expected);
  }
});

describe('native Llama prompts', () => {
  const defaults = { temperature: 0, top_p: 1, max_gen_len: 1024 };
  const sampling = { temperature: 0.5, top_p: 0.9, max_gen_len: 71 };
  const conversation = JSON.stringify([
    { role: 'system', content: ' Rules ' },
    { role: 'user', content: [{ type: 'text', text: 'Tell' }, { text: 'a' }, 'joke'] },
    { role: 'assistant', content: 'Knock knock' },
    { role: 'user', content: 'Who?' },
  ]);
  const llama3 = `<|begin_of_text|><|start_header_id|>system<|end_header_id|>

Rules<|eot_id|><|start_header_id|>user<|end_header_id|>

Tell a joke<|eot_id|><|start_header_id|>assistant<|end_header_id|>

Knock knock<|eot_id|><|start_header_id|>user<|end_header_id|>

Who?<|eot_id|><|start_header_id|>assistant<|end_header_id|>`;
  const llama4 = `<|begin_of_text|><|header_start|>system<|header_end|>

Rules<|eot|><|header_start|>user<|header_end|>

Tell a joke<|eot|><|header_start|>assistant<|header_end|>

Knock knock<|eot|><|header_start|>user<|header_end|>

Who?<|eot|><|header_start|>assistant<|header_end|>`;
  const llama2System = '<s>[INST] <<SYS>>\nRules\n<</SYS>>\n\n';

  it.each([
    [
      'llama2',
      llama2System + 'Tell a joke [/INST] Knock knock </s><s>[INST] Who? [/INST]',
      '<s>[INST] Hi [/INST]',
    ],
    ['llama3', llama3, plain3],
    ['llama4', llama4, plain4],
  ] as const)(
    'formats roles and plain prompts with %s delimiters',
    async (inferenceModelType, prompt, plain) => {
      expect(await request(opaqueArn, { inferenceModelType }, conversation)).toEqual({
        ...defaults,
        prompt,
      });
      expect(await request(opaqueArn, { ...sampling, inferenceModelType })).toEqual({
        ...sampling,
        prompt: plain,
      });
    },
  );

  it.each(['llama3.1', 'llama3.2', 'llama3.3'] as const)(
    'uses Llama 3 headers for %s',
    async (inferenceModelType) => {
      expect(await request(opaqueArn, { ...sampling, inferenceModelType })).toEqual({
        ...sampling,
        prompt: plain3,
      });
    },
  );

  it('keeps a lone Llama 2 system instruction open and closes an assistant turn', async () => {
    const config = { inferenceModelType: 'llama2' };
    const system = { role: 'system', content: 'Rules' };
    expect((await request(opaqueArn, config, JSON.stringify([system]))).prompt).toBe(llama2System);
    const exchange = [
      system,
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello' },
    ];
    expect((await request(opaqueArn, config, JSON.stringify(exchange))).prompt).toBe(
      llama2System + 'Hi [/INST] Hello </s>',
    );
  });

  const vision = 'us.meta.llama3-2-11b-instruct-v1:0';
  const small = 'us.meta.llama3-2-3b-instruct-v1:0';
  const photo = { type: 'image', source: { bytes: 'YQ==' } };
  const imageUrl = { type: 'image_url', image_url: { url: 'data:image/png;base64,Yw==' } };
  const user = (...content: unknown[]) => ({ role: 'user', content });
  const params = (model: string, ...messages: unknown[]) =>
    request(model, {}, JSON.stringify(messages));

  it('keeps image positions and base64 order within and across 11B turns', async () => {
    const first = user(
      photo,
      { type: 'text', text: ' or ' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'Yg==' } },
    );
    const next = user({ type: 'text', text: 'How' }, { type: 'text', text: ' about ' }, imageUrl);
    expect(await params(vision, first, { role: 'assistant', content: 'First' }, next)).toEqual({
      ...defaults,
      prompt: `<|begin_of_text|><|start_header_id|>user<|end_header_id|>

<|image|> or <|image|><|eot_id|><|start_header_id|>assistant<|end_header_id|>

First<|eot_id|><|start_header_id|>user<|end_header_id|>

How about <|image|><|eot_id|><|start_header_id|>assistant<|end_header_id|>`,
      images: ['YQ==', 'Yg==', 'Yw=='],
    });
  });

  it('omits the images array on text-only vision prompts', async () => {
    expect(await params(vision, { role: 'user', content: 'Hi' })).toEqual({
      ...defaults,
      prompt: plain3,
    });
  });

  it.each([
    [small, photo],
    ['us.meta.llama3-2-1b-instruct-v1:0', photo],
    [small, { image: { source: { data: 'YQ==' } } }],
    [small, imageUrl],
  ] as const)(
    'rejects %s input with %j and suggests its Converse selector',
    async (model, block) => {
      const result = params(model, user({ type: 'text', text: 'Describe' }, block));
      await expect(result).rejects.toThrow('Multimodal content (images) detected');
      await expect(result).rejects.toThrow(`bedrock:converse:${model}`);
    },
  );
});

describe('native GPT-OSS', () => {
  const messages = [{ role: 'user', content: 'Hi' }];
  it('sends native options and reasoning without injecting a system message', async () => {
    const config = {
      max_completion_tokens: 19,
      temperature: 0.8,
      top_p: 0.95,
      frequency_penalty: 0.2,
      presence_penalty: 0.1,
      reasoning_effort: 'high' as const,
    };
    mockProcessEnv({ AWS_BEDROCK_STOP: '["FINISH"]' });
    expect(await request(gptOss, config)).toEqual({
      ...config,
      messages,
      stop: ['FINISH'],
    });
  });

  it('preserves a supplied system message with native reasoning effort', async () => {
    const turns = [{ role: 'system', content: 'Rules' }, ...messages];
    const result = await request(gptOss, { reasoning_effort: 'low' }, JSON.stringify(turns));
    expect(result.messages).toEqual(turns);
    expect(result.reasoning_effort).toBe('low');
  });

  const reasoning = '<reasoning>Plan</reasoning>';
  const unclosed = '<reasoning>Answer';
  const literal = 'Example <reasoning>tag</reasoning>.';
  it.each([
    [undefined, reasoning + 'Answer', reasoning + 'Answer'],
    [false, '<reasoning>First\nSecond</reasoning>\n\nAnswer', 'Answer'],
    [false, reasoning, reasoning],
    [true, reasoning, 'Thinking: Plan\n\n'],
    [true, 'Answer', 'Answer'],
    [false, unclosed, unclosed],
    [false, literal, literal],
    [false, reasoning + literal, literal],
  ] as const)('formats showThinking=%s for %j', async (showThinking, content, expected) => {
    expect((await invoke(gptOss, chatResponse(content), { showThinking })).output).toBe(expected);
  });
});

describe('native model selectors', () => {
  const messages = [{ role: 'user', content: 'Hi' }];
  const chat = chatResponse('reply');
  const llama = { generation: 'reply' };
  const nova = { output: { message: { content: [{ text: 'reply' }] } } };
  const anthropic = { content: [{ type: 'text', text: 'reply' }] };
  const reasoningConfig = { type: 'enabled', maxReasoningEffort: 'medium' };
  it('excludes unlisted Nova profiles from the InvokeModel catalog', () => {
    for (const id of [
      'apac.amazon.nova-micro-v1:0',
      'apac.amazon.nova-2-lite-v1:0',
      'apac.amazon.nova-premier-v1:0',
      'eu.amazon.nova-premier-v1:0',
      'amazon.nova-2-sonic-v1:0',
      'us.amazon.nova-2-sonic-v1:0',
    ]) {
      expect(AWS_BEDROCK_MODELS[id], id).toBeUndefined();
    }
  });
  const profiles = (id: string, ...regions: string[]) =>
    regions.map((region) => (region ? region + '.' + id : id));

  it.each([
    [
      'Nova',
      nova,
      {
        messages: [{ role: 'user', content: [{ text: 'Hi' }] }],
        inferenceConfig: { temperature: 0 },
      },
      ['nova'],
      [
        ...profiles('amazon.nova-lite-v1:0', 'ca', 'apac', 'eu', 'us'),
        ...profiles('amazon.nova-micro-v1:0', 'eu', 'us'),
        ...profiles('amazon.nova-premier-v1:0', 'us'),
        ...profiles('amazon.nova-pro-v1:0', 'apac', 'eu', 'us'),
      ],
    ],
    [
      'Nova 2',
      nova,
      expect.objectContaining({ reasoningConfig }),
      ['nova2'],
      [...profiles('amazon.nova-2-lite-v1:0', '', 'us', 'eu', 'global')],
    ],
    [
      'Claude',
      anthropic,
      expect.objectContaining({ anthropic_version: 'bedrock-2023-05-31' }),
      ['claude'],
      [
        ...profiles('anthropic.claude-3-5-sonnet-20240620-v1:0', '', 'apac', 'eu', 'us-gov', 'us'),
        ...profiles('anthropic.claude-3-5-sonnet-20241022-v2:0', '', 'us'),
        ...profiles('anthropic.claude-3-7-sonnet-20250219-v1:0', '', 'eu'),
        ...profiles('anthropic.claude-3-haiku-20240307-v1:0', 'apac', 'eu', 'us-gov', 'us'),
        'us.anthropic.claude-fable-5',
        ...profiles('anthropic.claude-fable-5-1', 'global', 'us'),
        ...profiles('anthropic.claude-fable-5-2', 'global', 'us', 'eu'),
        ...profiles('anthropic.claude-mythos-5-1', 'global', 'us'),
        ...profiles('anthropic.claude-mythos-5-2', 'global', 'us', 'eu'),
        ...profiles('anthropic.claude-opus-4-1-20250805-v1:0', 'apac', 'eu', 'us'),
        ...profiles('anthropic.claude-opus-4-7', '', 'au', 'eu', 'global', 'jp', 'us'),
        ...profiles('anthropic.claude-opus-4-8', '', 'au', 'eu', 'global', 'jp'),
        ...profiles('anthropic.claude-opus-5', '', 'au', 'eu', 'us'),
        ...profiles('anthropic.claude-opus-5-5', '', 'au', 'eu', 'jp', 'us'),
        ...profiles('anthropic.claude-sonnet-5', '', 'au', 'eu', 'global', 'us'),
        ...profiles('anthropic.claude-sonnet-5-5', '', 'us'),
        'completion:anthropic.claude-opus-4-7',
        'completion:anthropic.claude-opus-4-8',
        'completion:anthropic.claude-opus-5',
      ],
    ],
    [
      'R1',
      { choices: [{ text: 'reply' }] },
      { prompt: '\nHi\n<think>\n', temperature: 0, top_p: 1 },
      ['deepseek'],
      ['deepseek.r1-v1:0'],
    ],
    ['DeepSeek chat', chat, { messages, temperature: 0, top_p: 1 }, [], ['deepseek.v3-v1:0']],
    [
      'Llama 3',
      llama,
      { prompt: plain3, temperature: 0, top_p: 1, max_gen_len: 1024 },
      [],
      [
        ...profiles('meta.llama3-1-405b-instruct-v1:0', '', 'us'),
        'us.meta.llama3-1-70b-instruct-v1:0',
        'us.meta.llama3-1-8b-instruct-v1:0',
        ...profiles('meta.llama3-2-1b-instruct-v1:0', 'eu', 'us'),
        ...profiles('meta.llama3-2-3b-instruct-v1:0', 'eu', 'us'),
        ...profiles('meta.llama3-3-70b-instruct-v1:0', '', 'us'),
      ],
    ],
    [
      'Llama 4',
      llama,
      { prompt: plain4, temperature: 0, top_p: 1, max_gen_len: 1024 },
      ['llama'],
      [
        ...profiles('meta.llama4-maverick-17b-instruct-v1:0', 'apac', 'eu', '', 'us'),
        ...profiles('meta.llama4-scout-17b-instruct-v1:0', 'apac', 'eu', '', 'us'),
      ],
    ],
    [
      'Mistral chat',
      chat,
      { messages, max_tokens: 1024, temperature: 0, top_p: 1 },
      [],
      [
        'mistral.magistral-small-2509',
        'mistral.ministral-3-14b-instruct',
        'mistral.ministral-3-3b-instruct',
        'mistral.ministral-3-8b-instruct',
        'mistral.mistral-large-3-675b-instruct',
        ...profiles('mistral.pixtral-large-2502-v1:0', 'eu', '', 'us'),
        'mistral.voxtral-mini-3b-2507',
        'mistral.voxtral-small-24b-2507',
      ],
    ],
    [
      'GPT OSS',
      chat,
      { messages, temperature: 0.1, top_p: 1 },
      [],
      [
        'completion:openai.gpt-oss-120b-1:0',
        'openai.gpt-oss-120b-1:0',
        'openai.gpt-oss-20b-1:0',
        'openai.gpt-oss-safeguard-120b',
        'openai.gpt-oss-safeguard-20b',
      ],
    ],
    [
      'chat with server-selected defaults',
      chat,
      { messages },
      ['zai', 'minimax', 'moonshot', 'nvidia', 'writer', 'gemma'],
      [
        'google.gemma-3-12b-it',
        'google.gemma-3-27b-it',
        'google.gemma-3-4b-it',
        'minimax.minimax-m2',
        'minimax.minimax-m2.1',
        'minimax.minimax-m2.5',
        'moonshot.kimi-k2-thinking',
        'moonshotai.kimi-k2.5',
        ...profiles('nvidia.nemotron-nano-12b-v2', '', 'us-gov'),
        ...profiles('nvidia.nemotron-nano-3-30b', '', 'us-gov'),
        ...profiles('nvidia.nemotron-nano-9b-v2', '', 'us-gov'),
        ...profiles('nvidia.nemotron-super-3-120b', '', 'us-gov'),
        'writer.palmyra-vision-7b',
        'us.writer.palmyra-x4-v1:0',
        ...profiles('xai.grok-4.6', 'global', 'us'),
        'zai.glm-4.7',
        'zai.glm-4.7-flash',
        'zai.glm-5',
      ],
    ],
    [
      'Qwen',
      chat,
      { messages, temperature: 0.7, top_p: 1 },
      [],
      [
        'qwen.qwen3-235b-a22b-2507-v1:0',
        'qwen.qwen3-32b-v1:0',
        'qwen.qwen3-coder-30b-a3b-v1:0',
        'qwen.qwen3-coder-next',
        'qwen.qwen3-next-80b-a3b',
        'qwen.qwen3-vl-235b-a22b',
      ],
    ],
  ] as const)('sends and parses the %s protocol', async (_, payload, expected, types, models) => {
    for (const model of models) {
      expect((await invoke(model, payload, { reasoningConfig })).output, model).toBe('reply');
      expect(body(), model).toEqual(expected);
    }
    for (const inferenceModelType of types) {
      expect(
        (await invoke(opaqueArn, payload, { inferenceModelType, reasoningConfig })).output,
        inferenceModelType,
      ).toBe('reply');
      expect(body(), inferenceModelType).toEqual(expected);
    }
  });

  it.each([
    ...RETIRED_BEDROCK_MODEL_IDS,
    ...profiles(
      'anthropic.claude-3-5-haiku-20241022-v1:0',
      'us',
      'us-gov',
      'eu',
      'apac',
      'global',
      'jp',
      'au',
      'ca',
      'in',
    ),
    'arn:aws:bedrock:us-east-2:123456789012:inference-profile/eu.anthropic.claude-3-5-haiku-20241022-v1:0',
    'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-3-opus-20240229-v1:0',
    'arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:inference-profile/us-gov.anthropic.claude-3-5-haiku-20241022-v1:0',
    'us.zai.glm-5',
    'global.zai.glm-5',
    'writer.palmyra-x5-v1:0',
    'writer.palmyra-x4-v1:0',
    'zai.glm-4.6',
  ])('rejects unknown or retired %s before dispatch', async (id) => {
    await expect(
      provider({}, id).callApi('Hi', context({ inferenceModelType: 'claude' })),
    ).rejects.toThrow('Unknown Amazon Bedrock model: ' + id);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    [
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-mythos-5',
      'bedrock:anthropic.claude-mythos-5',
    ],
    ['anthropic.claude-fable-5-1', 'requires a cross-region inference profile'],
    ['anthropic.claude-mythos-5-1', 'requires a cross-region inference profile'],
    ['anthropic.claude-fable-5-2', 'requires a cross-region inference profile'],
    ['anthropic.claude-mythos-5-2', 'requires a cross-region inference profile'],
    ['xai.other-model', 'bedrock:converse:us.xai.grok-4.6'],
    ['completion:openai.gpt-oss-120b', 'bedrock:openai.gpt-oss-120b-1:0'],
    ['completion:openai.gpt-oss-20b', 'Mantle id'],
  ])('suggests a supported selector for %s', async (model, reason) => {
    const client = await loadApiProvider('bedrock:' + model);
    await expect(client.callApi('Hi')).rejects.toThrow(reason);
    expect(send).not.toHaveBeenCalled();
  });
});

it.each([
  ['global.amazon.ergo-1.0', 'default', 0.01131],
  ['us.amazon.ergo-1.0', undefined, 0.012441],
  ['global.amazon.ergo-1.0', 'priority', undefined],
  [
    'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/team-eval',
    'flex',
    undefined,
  ],
] as const)(
  'invokes Ergo with native options for %s and prices the reported tier %s',
  async (modelId, servedTier, expectedCost) => {
    const config = {
      region: 'us-east-1',
      ...(modelId.startsWith('arn:') ? { inferenceModelType: 'ergo' } : {}),
      service_tier: 'flex',
      temperature: 0,
      top_p: 0.8,
      stop: ['END'],
      max_tokens: 8192,
      showThinking: false,
    };
    const provider = new AwsBedrockCompletionProvider(modelId, { config });
    const json = JSON.stringify({
      choices: [{ message: { content: 'READY', reasoning_content: 'Checking the result.' } }],
      service_tier: servedTier,
      usage: {
        prompt_tokens: 10_000,
        completion_tokens: 1000,
        total_tokens: 11_000,
        prompt_tokens_details: { cached_tokens: 2000, cache_write_tokens: 1000 },
        completion_tokens_details: { reasoning_tokens: 800 },
      },
    });
    send.mockResolvedValueOnce(reply(JSON.parse(json)));
    const messages = [
      { role: 'system', content: 'Reply with one word.' },
      { role: 'user', content: 'Return READY.' },
    ];

    const response = await provider.callApi(JSON.stringify(messages));

    expect(response.output).toBe('READY');
    expect(response.tokenUsage).toMatchObject({
      prompt: 10_000,
      completion: 1000,
      total: 11_000,
      completionDetails: {
        cacheReadInputTokens: 2000,
        cacheCreationInputTokens: 1000,
        reasoning: 800,
      },
    });
    if (expectedCost === undefined) {
      expect(response.cost).toBeUndefined();
    } else {
      expect(response.cost).toBeCloseTo(expectedCost, 12);
    }
    const request = send.mock.calls[0][0];
    expect(decodeURIComponent(request.path)).toBe('/model/' + modelId + '/invoke');
    expect(request.headers['x-amzn-bedrock-service-tier']).toBe('flex');
    expect(body()).toEqual({ messages, max_tokens: 8192 });
  },
);

it.each(['', 'Partial'])(
  'handles token-limited Ergo InvokeModel output %j on live and cached calls',
  async (content) => {
    const provider = new AwsBedrockCompletionProvider('us.amazon.ergo-1.0', {
      config: { region: 'us-east-1' },
    });
    const json = JSON.stringify({
      choices: [{ message: { content, reasoning_content: 'Thinking' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 80, completion_tokens: 16, total_tokens: 96 },
    });
    send.mockResolvedValueOnce(reply(JSON.parse(json)));
    useCache();
    const live = await provider.callApi('hello');
    expect(live.tokenUsage?.completion).toBe(16);
    expect(live.cost).toBeGreaterThan(0);

    const cached = await provider.callApi('hello');
    expect(cached.cached).toBe(true);
    for (const result of [live, cached]) {
      expect(result.finishReason).toBe('length');
      if (content) {
        expect(result.output).toContain(content);
        expect(result.error).toBeUndefined();
      } else {
        expect(result.error).toContain('token limit');
      }
    }
  },
);

describe('InvokeModel finish reasons', () => {
  const claudeReply = (stop_reason?: string) => ({
    content: [{ type: 'text', text: 'ok' }],
    stop_reason,
  });
  const novaReply = (stopReason: string) => ({
    output: { message: { content: [{ text: 'ok' }] } },
    stopReason,
  });
  const titanReply = (completionReason: string) => ({
    results: [{ outputText: 'ok', completionReason }],
  });
  const message = { content: 'ok' };

  it.each([
    [claude, claudeReply('end_turn'), 'stop'],
    [claude, claudeReply('max_tokens'), 'length'],
    [claude, claudeReply(), undefined],
    ['amazon.nova-lite-v1:0', novaReply('content_filtered'), 'content_filter'],
    ['us.amazon.nova-2-lite-v1:0', novaReply('max_tokens'), 'length'],
    ['meta.llama3-1-8b-instruct-v1:0', { generation: 'ok', stop_reason: 'length' }, 'length'],
    ['deepseek.r1-v1:0', { choices: [{ text: 'ok', stop_reason: 'length' }] }, 'length'],
    ['mistral.mistral-large-2407-v1:0', { choices: [{ message, stop_reason: 'stop' }] }, 'stop'],
    [
      'mistral.mistral-7b-instruct-v0:2',
      { outputs: [{ text: 'ok', stop_reason: 'length' }] },
      'length',
    ],
    [gptOss, { choices: [{ message, finish_reason: 'length', stop_reason: 'END' }] }, 'length'],
    ['cohere.command-r-v1:0', { text: 'ok', finish_reason: 'COMPLETE' }, 'stop'],
    ['cohere.command-r-v1:0', { text: 'ok', finish_reason: 'ERROR_LIMIT' }, 'length'],
    [
      'cohere.command-custom',
      { generations: [{ text: 'ok', finish_reason: 'ERROR_TOXIC' }] },
      'content_filter',
    ],
    [opaqueArn, titanReply('FINISH'), 'stop'],
    [opaqueArn, titanReply('FINISHED'), 'stop'],
    [opaqueArn, titanReply('STOP_CRITERIA_MET'), 'stop'],
  ])('reports the reason from %s %j as %s', async (model, payload, finishReason) => {
    useCache();
    send.mockResolvedValueOnce(reply(payload));
    const config: Record<string, unknown> =
      model === opaqueArn ? { inferenceModelType: 'titan' } : {};
    const client = provider(config, model);
    const live = await client.callApi('Hi');
    const cached = await client.callApi('Hi');
    expect(cached.cached).toBe(true);
    for (const result of [live, cached]) {
      expect(result.output).toBe('ok');
      expect(result.finishReason).toBe(finishReason);
    }
    expect(send).toHaveBeenCalledOnce();
  });
});

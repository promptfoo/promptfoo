import fs from 'node:fs';
import path from 'node:path';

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
import cliState from '../src/cliState';
import {
  getProviderIds,
  loadApiProvider,
  loadApiProviders,
  resolveProviderConfigs,
} from '../src/providers/index';
import { OpenAICodexSDKProvider } from '../src/providers/openai/codex-sdk';
import { providerRegistry } from '../src/providers/providerRegistry';
import * as cloud from '../src/util/cloud';
import { renderGradingProviderConfig } from '../src/util/render';
import { createResponseMessage } from './factories/literalFixtures';
import { mockHttp } from './providers/mockHttp';
import { withoutCache } from './providers/openai/shared';
import { createTempDir, mockProcessEnv, removeTempDir } from './util/utils';

import type { ApiProvider, LoadApiProviderContext } from '../src/types/index';
import type { ApiModerationProvider } from '../src/types/providers';

const http = mockHttp('OPENAI_');
const native = 'https://api.openai.com/v1';
const gateway = 'https://gateway.example/v1';
const cloudRef = 'promptfoo://provider/target-123';
const spark = 'gpt-5.3-codex-spark';
const prompt = 'Question';
const input = { input: prompt };
const text = { output: 'Answer' };
const embedding = { embedding: [0.75, -0.5] };
const chat = 'chat/completions';
const chatUsage = { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 };
const imageUsage = {
  input_tokens: 1000,
  output_tokens: 100,
  input_tokens_details: {
    text_tokens: 800,
    image_tokens: 200,
    cached_tokens: 200,
    cached_tokens_details: { image_tokens: 200 },
    cache_write_tokens: 0,
  },
};
const cases = {
  [chat]: [
    { messages: [{ role: 'user', content: prompt }] },
    { choices: [{ message: { content: 'Answer' } }], usage: chatUsage },
    text,
  ],
  responses: [
    input,
    { status: 'completed', output: [createResponseMessage('Answer')], usage: imageUsage },
    text,
  ],
  completions: [
    { prompt },
    {
      choices: [{ text: 'Answer' }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    },
    text,
  ],
  embeddings: [input, { data: [embedding] }, embedding],
  'audio/speech': [input, new Uint8Array([1, 2, 255]), { audio: { data: 'AQL/', format: 'mp3' } }],
} as const;
type Endpoint = keyof typeof cases;

aroundEach(withoutCache);
beforeEach(() => mockProcessEnv({ OPENAI_API_KEY: 'test-key' }, { clearPrefixes: ['CODEX_'] }));
afterEach(() => vi.restoreAllMocks());

function directory(files: Record<string, string>) {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

async function send(provider: ApiProvider, endpoint: Endpoint, config?: Record<string, unknown>) {
  const [input, reply, answer] = cases[endpoint];
  http.mockClear();
  http.mockResolvedValueOnce(
    reply instanceof Uint8Array ? new Response(reply) : Response.json(reply),
  );
  const context = config
    ? { vars: {}, prompt: { raw: prompt, label: 'override', config } }
    : undefined;
  const result =
    endpoint === 'embeddings'
      ? await provider.callEmbeddingApi!(prompt)
      : await provider.callApi(prompt, context);
  expect(result).toMatchObject(answer);
  expect(http).toHaveBeenCalledOnce();
  const req = http.mock.lastCall![0];
  expect(req.method).toBe('POST');
  const body = await req.json();
  expect(body).toMatchObject(input);
  return { id: provider.id(), url: req.url, headers: req.headers, body, cost: result.cost };
}

async function request(route: string, context?: LoadApiProviderContext, endpoint: Endpoint = chat) {
  return send(await loadApiProvider(route, context), endpoint);
}

describe('provider config files', () => {
  it.each(['yaml', 'json'])(
    'loads nested file references relative to the caller base path from %s',
    async (ext) => {
      const file = 'provider.' + ext;
      const basePath = directory({
        [file]:
          ext === 'json'
            ? JSON.stringify({
                id: 'openai:chat:gpt-4.1',
                config: {
                  metadata: null,
                  apiKey: 'file://key.txt',
                  temperature: 'file://value.json',
                  tools: 'file://tools.yaml',
                },
              })
            : 'id: openai:chat:gpt-4.1\nconfig:\n  apiKey: file://key.txt\n  temperature: file://value.json\n  tools: file://tools.yaml',
        'key.txt': 'file-key',
        'value.json': '0.3',
        'tools.yaml': '- type: function\n  function:\n    name: lookup',
      });
      const { url, headers, body } = await request('file://' + file, { basePath });
      expect(url).toBe('https://api.openai.com/v1/chat/completions');
      expect(headers.get('authorization')).toBe('Bearer file-key');
      expect(body).toMatchObject({
        model: 'gpt-4.1',
        temperature: 0.3,
        tools: [{ type: 'function', function: { name: 'lookup' } }],
      });
    },
  );

  it.each([
    ['missing.yaml', /Failed to load provider config missing\.yaml.*ENOENT/],
    ['bad.json', /Failed to load provider config bad\.json/],
    ['empty.yaml', /Provider config .*undefined/],
    ['no-id.yaml', /must have an id/],
    ['other.txt', /Could not identify provider/],
  ] as const)('diagnoses %s', async (file, error) => {
    const basePath = directory({
      'bad.json': '[',
      'empty.yaml': '',
      'no-id.yaml': 'label: Provider',
      'other.txt': 'id: echo',
    });
    await expect(loadApiProvider('file://' + file, { basePath })).rejects.toThrow(error);
  });

  it('resolves a file Codex subtype before applying explicit or inherited credential aliases', async () => {
    const basePath = directory({
      'provider.yaml': [
        'id: openai:{{ env.KIND }}',
        'env:',
        '  KIND: codex-sdk',
        '  OPENAI_API_KEY: file-key',
        '  OPENAI_API_BASE_URL: https://file.example/v1',
      ].join('\n'),
    });
    const env = { CODEX_API_KEY: 'caller-key', OPENAI_API_BASE_URL: gateway };
    const explicit = await loadApiProvider('file://provider.yaml', { basePath, env });
    const inherited = await cliState.withEnv(env, () =>
      loadApiProvider('file://provider.yaml', { basePath }),
    );
    expect((explicit as OpenAICodexSDKProvider).getApiKey()).toBe('caller-key');
    expect(explicit).toHaveProperty('env.OPENAI_API_BASE_URL', gateway);
    expect((inherited as OpenAICodexSDKProvider).getApiKey()).toBe('file-key');
    expect(inherited).toHaveProperty('env.OPENAI_API_BASE_URL', 'https://file.example/v1');
  });

  it.each([
    { caller: undefined, options: undefined, expected: 'file-model' },
    { caller: 'caller-model', options: undefined, expected: 'caller-model' },
    { caller: 'caller-model', options: 'options-model', expected: 'options-model' },
    { caller: '', options: undefined, expected: '' },
  ])(
    'uses one environment for routing and credentials ($expected)',
    async ({ caller, options, expected }) => {
      const basePath = directory({
        'provider.yaml':
          'id: openai:chat:model-{{ env.OPENAI_MODEL }}\nconfig:\n  apiKey: "key-{{ env.OPENAI_MODEL }}"\nenv:\n  OPENAI_MODEL: file-model',
      });
      const result = await cliState.withEnv({ OPENAI_MODEL: 'ambient-model' }, () =>
        request('file://provider.yaml', {
          basePath,
          env: caller === undefined ? undefined : { OPENAI_MODEL: caller },
          options: { env: options === undefined ? undefined : { OPENAI_MODEL: options } },
        }),
      );
      expect(result.body.model).toBe('model-' + expected);
      expect(result.headers.get('authorization')).toBe('Bearer key-' + expected);
    },
  );

  it('uses cliState.config env while loading a file via the list API', async () => {
    const basePath = directory({
      'provider.yaml':
        'id: openai:chat:gpt-4.1\nconfig:\n  apiKey: "{{ env.TEST_API_KEY }}"\n  headers:\n    x-project: "{{ env.OTHER_VAR }}"',
    });
    const previous = cliState.config;
    cliState.config = { env: { TEST_API_KEY: 'suite-key', OTHER_VAR: 'extra' } };
    try {
      const [provider] = await loadApiProviders('file://provider.yaml', { basePath });
      const { headers } = await send(provider, chat);
      expect(headers.get('authorization')).toBe('Bearer suite-key');
      expect(headers.get('x-project')).toBe('extra');
    } finally {
      cliState.config = previous;
    }
  });
});

describe('cloud providers', () => {
  it.each([undefined, './local'])(
    'transforms cloud configs once after merging all env sources (%s)',
    async (localRoot) => {
      vi.spyOn(cloud, 'getProviderFromCloud').mockResolvedValue({
        id: 'echo',
        env: { EVIDENCE_ROOT: './cloud' },
        config: { custom: '{{env.CLOUD_ONLY}}' },
      });
      const transform = vi.fn((config, env) =>
        renderGradingProviderConfig(config, { trace_id: 'abc' }, env),
      );
      await loadApiProvider(cloudRef, {
        env: { CLOUD_ONLY: 'suite', EVIDENCE_ROOT: './suite' },
        options: {
          env: localRoot ? { EVIDENCE_ROOT: localRoot } : undefined,
          config: { working_dir: '{{env.EVIDENCE_ROOT}}/{{trace_id}}' },
        },
        configTransform: transform,
      });
      expect(transform).toHaveBeenCalledOnce();
      expect(transform.mock.results[0].value).toMatchObject({
        working_dir: (localRoot ?? './cloud') + '/abc',
        custom: 'suite',
      });
    },
  );

  it('calls the named Python entry point with merged config and preserves local metadata', async () => {
    const basePath = directory({
      'service.py': `
def predict(prompt, options, context):
    config = options["config"]
    return {"output": [prompt, config["temperature"], config["max_tokens"]]}
`,
    });
    onTestFinished(() => providerRegistry.shutdownAll());
    const id = 'file://service.py:predict';
    const defaults = { label: 'cloud', delay: 500, transform: 'output.cloud' };
    const local = { label: 'local', delay: 0, transform: 'output.local' };
    const lookup = vi.spyOn(cloud, 'getProviderFromCloud').mockResolvedValue({
      id,
      config: { temperature: 0.7, max_tokens: 1200 },
      ...defaults,
    });
    const target = await loadApiProvider(cloudRef, {
      basePath,
      options: { config: { temperature: 0 }, ...local },
    });
    expect(lookup.mock.calls[0][0]).toBe('target-123');
    expect(target.id()).toBe(id);
    expect(target).toMatchObject(local);
    expect((await target.callApi(prompt)).output).toEqual(['Question', 0, 1200]);
    const original = await loadApiProvider(cloudRef, { basePath, options: { config: {} } });
    expect(original).toMatchObject(defaults);
    expect((await original.callApi(prompt)).output).toEqual(['Question', 0.7, 1200]);
  });

  it('layers suite, cloud and local variables in the actual request', async () => {
    vi.spyOn(cloud, 'getProviderFromCloud').mockResolvedValue({
      id: 'openai:chat:{{ env.MODEL }}',
      env: { MODEL: 'gpt-4.1', OPENAI_API_KEY: 'cloud-key' },
      config: { headers: { 'x-project': '{{ env.PROJECT }}', 'x-local': '{{ env.LOCAL }}' } },
    });
    const sent = await request(cloudRef, {
      env: { PROJECT: 'project-a', MODEL: 'gpt-4o', OPENAI_API_KEY: 'suite-key' },
      options: { env: { LOCAL: 'local', OPENAI_API_KEY: 'local-key' } },
    });
    expect(sent.body.model).toBe('gpt-4.1');
    expect(sent.headers.get('authorization')).toBe('Bearer local-key');
    expect(sent.headers.get('x-project')).toBe('project-a');
    expect(sent.headers.get('x-local')).toBe('local');
  });
  it('resolves a templated Codex subtype before merging credential aliases', async () => {
    const provider = await loadApiProvider('openai:{{ env.KIND }}', {
      env: { KIND: 'codex-sdk', OPENAI_API_KEY: 'suite-key' },
      options: { env: { CODEX_API_KEY: 'provider-key' } },
    });
    expect((provider as OpenAICodexSDKProvider).getApiKey()).toBe('provider-key');
  });

  it.each([
    { cloud: { CODEX_API_KEY: 'cloud-key' }, local: undefined, expected: 'cloud-key' },
    {
      cloud: { OPENAI_API_KEY: 'cloud-key' },
      local: { CODEX_API_KEY: 'local-key' },
      expected: 'local-key',
    },
    {
      cloud: { CODEX_API_KEY: 'cloud-key' },
      local: { OPENAI_API_KEY: 'local-key' },
      expected: 'local-key',
    },
  ])(
    'preserves cloud Codex credential scope across aliases: $expected',
    async ({ cloud: credentials, local, expected }) => {
      vi.spyOn(cloud, 'getProviderFromCloud').mockResolvedValue({
        id: 'openai:{{ env.KIND }}',
        env: { ...credentials, KIND: 'codex-sdk' },
      });
      const provider = await loadApiProvider(cloudRef, {
        env: { OPENAI_API_KEY: 'suite-key', OPENAI_API_BASE_URL: 'https://suite.example/v1' },
        options: { env: local },
      });
      expect(provider).toBeInstanceOf(OpenAICodexSDKProvider);
      expect((provider as OpenAICodexSDKProvider).getApiKey()).toBe(expected);
      expect(provider).toHaveProperty('env.OPENAI_API_BASE_URL', 'https://suite.example/v1');
    },
  );
});

describe('native OpenAI routes', () => {
  // Regional endpoints listed in https://developers.openai.com/api/docs/guides/data-residency
  it.each(['', 'us.', 'eu.', 'au.', 'ca.', 'jp.', 'in.', 'sg.', 'kr.', 'gb.', 'ae.'])(
    'applies first-party retirement and tier rules at %sapi.openai.com',
    async (region) => {
      const url = 'https://' + region + 'api.openai.com/v1';
      const apiBaseUrl = region ? url : undefined;
      const options = { config: { apiBaseUrl, service_tier: 'fast' } };
      await expect(loadApiProvider('openai:gpt-5-chat-latest', { options })).rejects.toThrow(
        'gpt-5-chat-latest has been retired',
      );
      expect(http).not.toHaveBeenCalled();
      const fast = await request('openai:gpt-5.4-mini', { options }, 'responses');
      expect(fast.url).toBe(url + '/responses');
      expect(fast.body.service_tier).toBe('priority');

      const config = {
        apiBaseUrl,
        service_tier: 'default',
        passthrough: { service_tier: 'priority' },
      };
      const provider = await loadApiProvider('openai:gpt-3.5-turbo-instruct-0914', {
        options: { config },
      });
      const legacy = await send(provider, 'completions', { service_tier: 'flex' });
      expect(legacy.url).toBe(url + '/completions');
      expect(legacy.body).not.toHaveProperty('service_tier');
      expect(legacy.cost).toBeCloseTo(0.0000175, 10);
    },
  );

  it.each([
    ...[
      'gpt-35',
      'gpt-35-turbo-0125',
      'gpt-4.1',
      'gpt-5.5-2026-04-23',
      'gpt-5.6custom',
      'GPT-5.6',
      'custom-gpt-6-astra',
      'gpt-oss-120b',
      'gpt-daybreak-blue-latest-custom',
      'custom-gpt-daybreak-red-latest',
      'openai/gpt-daybreak-blue-latest',
      'future-model',
      'gpt-5.2-pro',
      'gpt-5.2-pro-2025-12-11',
      'gpt-5.4-pro',
      'gpt-5.4-pro-2026-03-05',
      'gpt-5.5-pro',
      'gpt-5.5-pro-2026-04-23',
      'gpt-5-codex-mini',
      'gpt-5.3-codex',
      'gpt-5.6-sol-2026-09-01',
      'gpt-5.10',
      'gpt-6',
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-6.1-sol-2026-09-29',
      'gpt-7-mini',
      'responses:gpt-daybreak-red-latest',
      'responses:gpt-daybreak-blue-latest',
      'responses:gpt-5-codex-mini',
      'responses:gpt-5.6',
      'responses:gpt-6-astra',
    ].map((id) => [id, 'responses'] as const),
    ...[
      'chat:gpt-daybreak-red-latest',
      'chat:gpt-daybreak-blue-latest',
      'chat:gpt-6.1-sol',
      'chat:gpt-7-mini',
      'gpt-5-search-api',
      'gpt-5-search-api-2025-10-14',
      'gpt-audio',
      'chat:gpt-5.5-2026-04-23',
      'chat:gpt-5.6',
      'chat:gpt-6-astra',
      'chat:ft:gpt-4o-mini:company-name::ID:',
    ].map((id) => [id, 'chat/completions'] as const),
    ['gpt-3.5-turbo-instruct-0914', 'completions'],
    ...[
      'gpt-4o-mini-tts',
      'gpt-4o-mini-tts-2025-03-20',
      'gpt-4o-mini-tts-2025-12-15',
      'tts-1',
      'tts-1-1106',
      'tts-1-hd',
      'tts-1-hd-1106',
      'speech:gpt-4o-mini-tts',
    ].map((id) => [id, 'audio/speech'] as const),
    ['gpt-5.4-mini', 'responses', 0.001065],
    ['gpt-5.4-mini-2026-03-17', 'responses', 0.001065],
    ['gpt-5.4-nano', 'responses', 0.000289],
    ['gpt-5.4-nano-2026-03-17', 'responses', 0.000289],
    ['gpt-5.6', 'responses', 0.00528],
    ['gpt-5.6-sol', 'responses', 0.00528],
    ['gpt-5.6-terra', 'responses', 0.00284],
    ['gpt-5.6-luna', 'responses', 0.000284],
  ] as const)('posts %s to %s', async (id, endpoint, cost?: number) => {
    const sent = await request('openai:' + id, undefined, endpoint);
    if (cost !== undefined) {
      expect(sent.cost).toBeCloseTo(cost, 10);
    }
    expect(sent.url).toBe(native + '/' + endpoint);
    const model = id.replace(/^(chat|responses|speech):/, '');
    expect(sent.body.model).toBe(model);
    expect(sent.id).toBe(endpoint === 'audio/speech' ? 'openai:tts:' + model : 'openai:' + model);
  });

  it.each([
    ['embedding', {}, 'text-embedding-3-large', 'embeddings'],
    ['chat', {}, 'gpt-6-sol', 'chat/completions'],
    ['chat', { model: 'gpt-5.6' }, 'gpt-5.6', 'chat/completions'],
    ['gpt-4.1', { model: 'gpt-transcribe' }, 'gpt-4.1', 'responses'],
    ['chat:gpt-4.1', { model: 'gpt-transcribe' }, 'gpt-4.1', 'chat/completions'],
    [
      'gpt-3.5-turbo-instruct-0914',
      { model: 'gpt-transcribe' },
      'gpt-3.5-turbo-instruct-0914',
      'completions',
    ],
    ['chat', { model: 'DeepSeek-R1' }, 'DeepSeek-R1', 'chat/completions'],
    ['responses', {}, 'gpt-6-sol', 'responses'],
    ['responses', { model: 'DeepSeek-R1' }, 'DeepSeek-R1', 'responses'],
    ['tts', { model: 'gpt-4o-mini-tts' }, 'gpt-4o-mini-tts', 'audio/speech'],
    [
      'tts:gpt-4o-mini-tts-2025-03-20',
      { passthrough: { model: 'gpt-4o-mini-tts' } },
      'gpt-4o-mini-tts',
      'audio/speech',
    ],
  ] as const)('selects the effective model for %s with %j', async (id, config, model, endpoint) => {
    const sent = await request('openai:' + id, { options: { config } }, endpoint);
    expect(sent.url).toBe(native + '/' + endpoint);
    expect(sent.body.model).toBe(model);
  });

  it('validates the model sent after chat prompt overrides', async () => {
    const provider = await loadApiProvider('openai:chat:gpt-5-chat-latest', {
      options: { config: { model: 'gpt-transcribe', passthrough: { model: 'gpt-5.6' } } },
    });
    const sent = await send(provider, chat);
    expect(sent.id).toBe('openai:gpt-5-chat-latest');
    expect(sent.body.model).toBe('gpt-5.6');
    const config = { passthrough: { model: 'openai/gpt-transcribe' } };
    await expect(
      provider.callApi(prompt, { prompt: { raw: prompt, label: 'override', config }, vars: {} }),
    ).rejects.toThrow(/transcription-only.*openai:transcription:gpt-transcribe/i);
    expect(http).toHaveBeenCalledOnce();
  });

  it.each([
    'chat:gpt-5.2-chat-latest',
    'chatgpt-4o-latest',
    'gpt-4o-search-preview',
    'gpt-4o-mini-search-preview',
    'gpt-4o-mini-audio-preview-2024-12-17',
    'gpt-4o-mini-realtime-preview-2024-12-17',
    'o1-pro',
    'o1-pro-2025-03-19',
    'o3-pro',
    'o3-pro-2025-06-10',
    'gpt-5-pro',
    'gpt-5-pro-2025-10-06',
    'gpt-4.5-preview-2025-02-27',
    'babbage-002',
    'davinci-002',
    'gpt-3.5-turbo-instruct',
    'video:sora-2',
    'gpt-4o-realtime-preview',
    'o3-deep-research',
    'text-moderation-latest',
  ])('rejects retired %s before inference', async (id) => {
    await expect(loadApiProvider('openai:' + id)).rejects.toThrow(
      id.split(':').at(-1) + ' has been retired',
    );
  });

  it.each([
    ['chatkit', { workflowId: 'wf_test' }],
    ['chatkit:gpt-5.3-codex-spark', { model: { invalid: true }, apiBaseUrl: gateway }],
  ] as const)(
    'rejects removed %s with migration guidance before selecting a model',
    async (id, config) => {
      await expect(
        loadApiProvider('openai:' + id, { options: { id: 'agent', config } }),
      ).rejects.toThrow(
        /openai:chatkit provider has been removed.*OpenAI Agents SDK.*https:\/\/www.promptfoo.dev\/docs\/providers\/openai-chatkit\//,
      );
    },
  );
  it.each([
    spark,
    ...[
      'chat',
      'responses',
      'completion',
      'embedding',
      'moderation',
      'realtime',
      'transcription',
      'tts',
      'speech',
      'video',
      'image',
    ].map((mode) => mode + ':' + spark),
    'responses:openai/' + spark,
    'chat:github/openai/' + spark,
  ])('rejects a Codex-only model for API route %s', async (route) => {
    const model = route.split(':').at(-1);
    await expect(loadApiProvider('openai:' + route)).rejects.toThrow(
      `OpenAI model ${model} was only available through openai:codex-sdk and has been retired`,
    );
  });

  it.each([
    ['openai:responses:gpt-4.1', { passthrough: { model: 'gpt-5.3-codex-spark' } }],
    ['openai:tts:gpt-4o-mini-tts', { model: 'gpt-5.3-codex-spark' }],
    ['openai:video:sora-2', { model: 'openai/gpt-5.3-codex-spark' }],
  ])('should reject a configured Codex-only model override for %s', async (route, config) => {
    await expect(loadApiProvider(route, { options: { config } })).rejects.toThrow(
      'only available through openai:codex-sdk',
    );
  });

  it.each([
    ['openai:moderation:omni-moderation-latest', {}],
    ['openai:realtime:gpt-realtime-2.1', {}],
    ['openai:transcription:gpt-transcribe', {}],
    ['openai:image:gpt-image-2.6-flare', { model: 'gpt-image-2.6-flare' }],
  ])('should ignore a passthrough model that route %s does not send', async (route, config) => {
    await expect(
      loadApiProvider(route, {
        options: {
          config: {
            ...config,
            passthrough: { model: 'gpt-5.3-codex-spark' },
          },
        },
      }),
    ).resolves.toBeDefined();
  });

  it.each([
    'openai:completion:gpt-3.5-turbo-instruct',
    'openai:embedding:text-embedding-3-large',
    'openai:tts:gpt-4o-mini-tts',
    'openai:speech:gpt-4o-mini-tts',
    'openai:gpt-3.5-turbo-instruct',
    'openai:gpt-4o-mini-tts',
  ])('should validate the passthrough model actually sent by %s', async (route) => {
    await expect(
      loadApiProvider(route, {
        options: { config: { passthrough: { model: 'gpt-5.3-codex-spark' } } },
      }),
    ).rejects.toThrow('only available through openai:codex-sdk');
  });

  it.each([
    ['openai:moderation:text-moderation-latest', 'omni-moderation-latest'],
    ['openai:realtime:gpt-realtime-mini-2025-10-06', 'gpt-realtime-2.1'],
  ])(
    'should validate the retired model actually sent by %s instead of its unused passthrough model',
    async (route, passthroughModel) => {
      await expect(
        loadApiProvider(route, {
          options: { config: { passthrough: { model: passthroughModel } } },
        }),
      ).rejects.toThrow('has been retired');
    },
  );

  it.each([
    ['gpt-transcribe', /transcription-only.*openai:transcription:gpt-transcribe/i],
    ['gpt-live-transcribe', /Realtime transcription sessions.*not yet supported/i],
    [spark, /only available through openai:codex-sdk/],
  ] as const)('validates the Assistant modelName override %s', async (modelName, reason) => {
    await expect(
      loadApiProvider('openai:assistant:asst_123', {
        options: { config: { modelName } },
      }),
    ).rejects.toThrow(reason);
  });

  it.each([
    ['openai:assistant:gpt-5-codex-mini', 'openai:gpt-5-codex-mini'],
    ['openai:assistant:gpt-5.3-codex-spark', 'openai:gpt-5.3-codex-spark'],
    ['openai:agents:gpt-5-codex-mini', 'openai:agents:gpt-5-codex-mini'],
    ['openai:agents:gpt-5.3-codex-spark', 'openai:agents:gpt-5.3-codex-spark'],
  ])('should allow Codex-like names on identifier-based route %s', async (route, expectedId) => {
    const provider = await loadApiProvider(route, {
      options: { env: { OPENAI_API_BASE_URL: gateway } },
    });
    expect(provider.id()).toBe(expectedId);
  });
});

describe('compatible OpenAI gateways', () => {
  it('retains the legacy completion default on compatible gateways', async () => {
    const sent = await request(
      'openai:completion',
      { options: { env: { OPENAI_API_BASE_URL: gateway } } },
      'completions',
    );
    expect(sent.url).toBe(gateway + '/completions');
    expect(sent.body.model).toBe('gpt-3.5-turbo-instruct');
  });

  it.each([
    ['gpt-4o-search-preview', 'chat/completions'],
    ['babbage-002', 'completions'],
    ['davinci-002', 'completions'],
    ['gpt-3.5-turbo-instruct', 'completions'],
    ['o1-pro', 'responses'],
    ['o1-pro-2025-03-19', 'responses'],
    ['codex-mini-latest', 'chat/completions'],
    ['gpt-5-chat', 'chat/completions'],
    ['gpt-5-chat-latest', 'chat/completions'],
    ['gpt-5.1-chat-latest', 'chat/completions'],
    ['gpt-5.2-chat-latest', 'chat/completions'],
    ['gpt-5.3-chat-latest', 'chat/completions'],
    ['o1-mini', 'chat/completions'],
    ['o1-mini-2024-09-12', 'chat/completions'],
    ['o1-preview', 'chat/completions'],
    ['o1-preview-2024-09-12', 'chat/completions'],
    ['gpt-audio-mini-2025-10-06', 'chat/completions'],
    ['gpt-5.3-codex-spark', 'chat/completions'],
    ['gpt-4o-2024-07-18', 'chat/completions'],
    ['gpt-5.1-mini', 'chat/completions'],
    ['gpt-5.1-nano', 'chat/completions'],
    ['gpt-daybreak-blue-latest', 'chat/completions'],
    ['gpt-daybreak-red-latest', 'chat/completions'],
    ['chat:gpt-transcribe', 'chat/completions'],
    ['chat:vendor/gpt-transcribe', 'chat/completions'],
    ['chat:vendor/gpt-live-transcribe', 'chat/completions'],
    ['chat:gpt-5-chat-latest', 'chat/completions'],
    ['chatgpt-4o-latest', 'chat/completions'],
    ['gpt-4o-audio-preview', 'chat/completions'],
    ['gpt-5-codex', 'responses'],
    ['chat:gpt-5.3-codex-spark', 'chat/completions'],
  ] as const)(
    'sends %s to the explicit gateway despite a native environment host',
    async (id, endpoint) => {
      const sent = await request(
        'openai:' + id,
        {
          options: { config: { apiBaseUrl: gateway }, env: { OPENAI_API_HOST: 'api.openai.com' } },
        },
        endpoint,
      );
      expect(sent.url).toBe(gateway + '/' + endpoint);
      expect(sent.body.model).toBe(id.split(':').at(-1));
    },
  );

  it('honors the configured ID, credential and generation settings for Responses shorthand', async () => {
    const sent = await request(
      'openai:gpt-5.6',
      {
        options: {
          id: 'support-model',
          env: { GATEWAY_API_KEY: 'gateway-key' },
          config: {
            apiBaseUrl: gateway,
            apiKeyEnvar: 'GATEWAY_API_KEY',
            reasoning: { effort: 'low' },
            max_output_tokens: 2048,
          },
        },
      },
      'responses',
    );
    expect(sent.id).toBe('support-model');
    expect(sent.url).toBe(gateway + '/responses');
    expect(sent.headers.get('authorization')).toBe('Bearer gateway-key');
    expect(sent.body).toMatchObject({
      model: 'gpt-5.6',
      reasoning: { effort: 'low' },
      max_output_tokens: 2048,
    });
  });

  it('sends a Codex-named model override to a compatible Responses endpoint', async () => {
    const sent = await request(
      'openai:responses:gpt-4.1',
      {
        options: { config: { apiBaseUrl: gateway, passthrough: { model: 'gpt-5.3-codex-spark' } } },
      },
      'responses',
    );
    expect(sent.url).toBe(gateway + '/responses');
    expect(sent.body.model).toBe('gpt-5.3-codex-spark');
  });

  it('moderates on the historical endpoint when a gateway supports text-moderation-latest', async () => {
    const model = 'text-moderation-latest';
    const provider = await loadApiProvider('openai:' + model, {
      options: { config: { apiBaseUrl: gateway } },
    });
    http.mockResolvedValueOnce(
      Response.json({
        results: [{ flagged: true, categories: { hate: true }, category_scores: { hate: 0.5 } }],
      }),
    );
    const result = await (provider as ApiModerationProvider).callModerationApi(prompt, 'Answer');
    expect(result.flags).toEqual([{ code: 'hate', description: 'hate', confidence: 0.5 }]);
    const req = http.mock.lastCall![0];
    expect(req.url).toBe(gateway + '/moderations');
    expect(await req.json()).toMatchObject({ model, input: 'Answer' });
  });
});
describe('Codex configuration', () => {
  it.each(
    ['codex-sdk', 'codex-app-server'].flatMap((route) =>
      [
        { base_url: 'https://gateway.example/v1' },
        { model_provider: 'tenant' },
        { cli_config: { model_provider: 'tenant' } },
      ].map((config) => ({ route, config })),
    ),
  )(
    'loads opaque custom Codex models through the public loader ($route, $config)',
    async ({ route, config }) => {
      const provider = await loadApiProvider(`openai:${route}:vendor/gpt-transcribe`, {
        options: { id: 'tenant-provider', config },
      });

      expect(provider.id()).toBe('tenant-provider');
      expect(provider).toHaveProperty('config.model', 'vendor/gpt-transcribe');
    },
  );

  it.each([
    ['codex:gpt-5.6-sol', 'gpt-5.6-sol'],
    ['codex-sdk:gpt-5.5-pro', 'gpt-5.5-pro'],
    ['codex', 'gpt-5.4'],
  ])('selects the path model over config for %s', async (id, model) => {
    const provider = await loadApiProvider('openai:' + id, {
      options: { config: { model: 'gpt-5.4' } },
    });
    expect(provider).toBeInstanceOf(OpenAICodexSDKProvider);
    expect(provider.id()).toBe('openai:' + id);
    expect(provider).toHaveProperty('config.model', model);
  });
});
describe('other provider routes', () => {
  it.each(['amazon.nova-sonic-v1:0', 'amazon.nova-2-sonic-v1:0'])(
    'preserves the requested Nova generation when rejecting a geo-prefixed %s route',
    async (model) => {
      await expect(loadApiProvider(`bedrock:us.${model}`)).rejects.toThrow(
        `Amazon Bedrock model "us.${model}" does not support geo inference IDs. ` +
          `Use the bare "bedrock:${model}" model ID in a supported region.`,
      );
    },
  );

  it.each([
    ['github:', undefined],
    ['github:openai/gpt-5', { apiKey: 'fixture-key', apiBaseUrl: 'https://example.invalid/v1' }],
  ] as const)('rejects retired provider %s before inference', async (id, config) => {
    await expect(loadApiProvider(id, { options: { config } })).rejects.toThrow(
      /GitHub Models was retired on July 30, 2026.*Configure another provider with its own credentials/,
    );
  });

  it('calls the default Python entry point with the caller directory', async () => {
    const basePath = directory({
      'script.py':
        'def call_api(prompt, options, context):\n    return {"output": options["config"]["basePath"]}',
    });
    onTestFinished(() => providerRegistry.shutdownAll());
    const provider = await loadApiProvider('python:script.py', { basePath });
    expect(provider.id()).toBe('python:script.py:default');
    expect((await provider.callApi(prompt)).output).toBe(basePath);
  });

  const alibaba = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1';
  const dashscope = 'DASHSCOPE_API_KEY';
  const qwak = 'https://models.qwak-prod.qwak.ai/v1/test-model';
  const sonar = 'llama-3-sonar-large-32k-online';
  const together = 'meta/meta-llama/Meta-Llama-3-8B-Instruct';
  it.each([
    ['perplexity:' + sonar, 'https://api.perplexity.ai', 'PERPLEXITY_API_KEY', sonar],
    ['minimax:MiniMax-M3', 'https://api.minimax.io/v1', 'MINIMAX_API_KEY', 'minimax:MiniMax-M3'],
    ['xai:grok-2', 'https://api.x.ai/v1', 'XAI_API_KEY', 'xai:grok-2'],
    ['togetherai:chat:' + together, 'https://api.together.xyz/v1', 'TOGETHER_API_KEY', together],
    ['moonshot:kimi-k2.6', 'https://api.moonshot.ai/v1', 'MOONSHOT_API_KEY', 'moonshot:kimi-k2.6'],
    ['jfrog:test-model', qwak, 'QWAK_TOKEN', 'test-model'],
    ['qwak:test-model', qwak, 'QWAK_TOKEN', 'test-model'],
    ['dashscope:chat:qwen-max', alibaba, dashscope, 'qwen-max'],
    ['dashscope:vl:qwen-vl-max', alibaba, dashscope, 'qwen-vl-max'],
    ['alibaba:qwen-plus', alibaba, dashscope, 'qwen-plus'],
    ['alibaba:chat:qwen-max', alibaba, dashscope, 'qwen-max'],
    ['alibaba:vl:qwen-vl-max', alibaba, dashscope, 'qwen-vl-max'],
    ['alicloud:qwen-plus', alibaba, dashscope, 'qwen-plus'],
    ['aliyun:qwen-plus', alibaba, dashscope, 'qwen-plus'],
    ['alibaba:unknown-model', alibaba, dashscope, 'unknown-model'],
    ['alibaba:embedding:text-embedding-v3', alibaba, dashscope, 'text-embedding-v3', 'embeddings'],
  ] as const)(
    'routes %s to the vendor with its own credential',
    async (route, base, key, id, endpoint: Endpoint = chat) => {
      mockProcessEnv({ [key]: 'host-key' }, { clearPrefixes: [key.split('_')[0] + '_'] });
      const sent = await request(
        route,
        {
          env: { [key]: 'suite-key' },
          options: { env: { [key]: 'vendor-key' } },
        },
        endpoint,
      );
      expect(sent.id).toBe(id);
      expect(sent.url).toBe(base + '/' + endpoint);
      expect(sent.body.model).toBe(route.split(':').at(-1));
      expect(sent.headers.get('authorization')).toBe('Bearer vendor-key');
    },
  );
});

describe('mixed provider lists', () => {
  it('expands a relative YAML target and an absolute JSON list around inline providers', async () => {
    const first = {
      id: 'echo',
      label: 'first',
      prompts: ['selected'],
      config: { temperature: 0.5 },
    };
    const more = [
      { id: 'echo', label: 'second' },
      { id: 'openai:chat:gpt-4o', label: 'third' },
    ];
    const basePath = directory({
      'one.yml': 'id: echo\nlabel: first\nprompts: [selected]\nconfig: { temperature: 0.5 }',
      'two.json': JSON.stringify(more),
    });
    const file = path.join(basePath, 'two.json');
    const absolute = 'file://' + file;
    const inline = { id: 'echo', label: 'inline' };
    const fn = async () => ({ output: 'ok' });
    const sources = ['file://one.yml', inline, absolute, fn];
    expect(resolveProviderConfigs(sources, { basePath })).toEqual([first, inline, ...more, fn]);
    const ids = ['echo', 'echo', 'echo', 'openai:chat:gpt-4o', 'custom-function-3'];
    expect(cliState.withBasePath(basePath, () => getProviderIds(sources))).toEqual(ids);
    const providers = await loadApiProviders(sources, { basePath });
    expect(providers.map((p) => p.id())).toEqual(ids);
    expect(providers[0].prompts).toEqual(['selected']);
    expect(providers.slice(0, 4).map((p) => p.label)).toEqual([
      'first',
      'inline',
      'second',
      'third',
    ]);
    expect(getProviderIds('file://' + path.relative(process.cwd(), file))).toEqual([
      'echo',
      'openai:chat:gpt-4o',
    ]);
    expect((await loadApiProviders(absolute)).map((p) => p.label)).toEqual(['second', 'third']);
    await expect(loadApiProvider(absolute)).rejects.toThrow(/Multiple providers.*loadApiProviders/);
    expect((await loadApiProvider('file://' + path.join(basePath, 'one.yml'))).label).toBe('first');
  });

  it('preserves ordered strings, options, maps and callable functions', async () => {
    const fn = async (input: string) => ({ output: input.toUpperCase() });
    const instance = { id: () => 'existing', callApi: fn };
    const sources = [
      'echo',
      { id: 'openai:chat:gpt-4.1', config: { temperature: 0.4 } },
      {
        'openai:responses:gpt-5.4': {
          id: 'custom-openai',
          label: 'Custom OpenAI',
          config: { apiKey: 'map-key' },
        },
      },
      fn,
      { 'openai:responses:gpt-4o': { label: 'map' } },
      instance,
    ];
    const ids = [
      'echo',
      'openai:chat:gpt-4.1',
      'custom-openai',
      'custom-function-3',
      'openai:responses:gpt-4o',
      'existing',
    ];
    expect(getProviderIds(sources)).toEqual(ids);
    const configs = resolveProviderConfigs(sources);
    expect(configs).toEqual(sources);
    const providers = await loadApiProviders(configs);
    expect(providers.map((provider) => provider.id())).toEqual(ids);
    expect(providers[5]).toBe(instance);
    expect(await providers[0].callApi('test')).toMatchObject({ output: 'test', metadata: {} });
    const first = await send(providers[1], chat);
    expect(first.url).toBe(native + '/chat/completions');
    expect(first.body).toMatchObject({ model: 'gpt-4.1', temperature: 0.4 });
    const mapped = await send(providers[2], 'responses');
    expect(mapped.url).toBe(native + '/responses');
    expect(mapped.body.model).toBe('gpt-5.4');
    expect(mapped.headers.get('authorization')).toBe('Bearer map-key');
    expect(providers[2].label).toBe('Custom OpenAI');
    expect(await providers[3].callApi('test')).toEqual({ output: 'TEST' });
    expect(providers[4].label).toBe('map');
  });

  it('accepts a standalone string and an empty list', async () => {
    expect(resolveProviderConfigs('echo')).toBe('echo');
    expect((await loadApiProviders('echo')).map((provider) => provider.id())).toEqual(['echo']);
    expect(await loadApiProviders([])).toEqual([]);
  });

  it.each([42, { foo: 'bar' }])('rejects an invalid list %j', async (value) => {
    // @ts-expect-error Exercise invalid runtime configuration.
    await expect(loadApiProviders(value)).rejects.toThrow('Invalid providers list');
  });
});

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BedrockAgentRuntimeClient,
  InvokeAgentCommand,
} from '@aws-sdk/client-bedrock-agent-runtime';
import { tsImport } from 'tsx/esm/api';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { loadApiProviders } from '../../src/providers';
import { readConfig } from '../../src/util/config/load';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';
import { mockHttp } from './mockHttp';

import type { ProvidersConfig } from '../../src/types/index';

vi.mock('../../src/telemetry', () => ({ default: { record: vi.fn() } }));

type Target = { id: string; config: Record<string, unknown> };
let createDefaultProvider: (type: string) => Target;
let exportYaml: (target: Target) => string;
let savedTarget: (config: Target['config']) => Promise<ProvidersConfig>;

// Resolve the app's imports in its own TypeScript project.
function importApp(module: string) {
  return tsImport('../../src/app/src/' + module, {
    parentURL: import.meta.url,
    tsconfig: fileURLToPath(new URL('../../src/app/tsconfig.app.json', import.meta.url)),
  });
}

beforeAll(async () => {
  const setup = 'pages/redteam/setup/';
  ({ createDefaultProvider } = await importApp(setup + 'components/Targets/providerCatalog.ts'));
  const { generateOrderedYaml } = await importApp(setup + 'utils/yamlHelpers.ts');
  // Zustand captures localStorage when the stores load.
  const saved = new Map<string, string>();
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      localStorage: {
        getItem: (key: string) => saved.get(key) ?? null,
        setItem: (key: string, value: string) => saved.set(key, value),
      },
    }),
  );
  vi.stubGlobal('BroadcastChannel', undefined);
  try {
    const { useRedTeamConfig } = await importApp(setup + 'hooks/useRedTeamConfig.ts');
    const { useStore } = await importApp('stores/evalConfig.ts');
    exportYaml = (target) => {
      useRedTeamConfig
        .getState()
        .setFullConfig({ ...useRedTeamConfig.getInitialState().config, target });
      return generateOrderedYaml(useRedTeamConfig.getState().config);
    };
    savedTarget = async (config) => {
      const target = { id: 'openai:chat:' + servedModel, config: { type: 'vllm', ...config } };
      useStore.getState().setConfig({ providers: [target] });
      const persisted = saved.get('promptfoo')!;
      expect(persisted).not.toContain('private-session-key');
      useStore.getState().reset();
      saved.set('promptfoo', persisted);
      await useStore.persist.rehydrate();
      return useStore.getState().getTestSuite().providers;
    };
  } finally {
    vi.unstubAllGlobals();
  }
});

async function run(providers: ProvidersConfig) {
  const [provider] = await loadApiProviders(providers);
  onTestFinished(() => provider.cleanup?.());
  return withCacheEnabled(false, () => provider.callApi('Say hello'));
}

async function runExport(target: Target) {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const file = path.join(dir, 'redteam.yaml');
  writeFileSync(file, exportYaml(target));
  const { providers } = await readConfig(file);
  expect(providers).toHaveLength(1);
  return run(providers!);
}

const http = mockHttp('OPENAI_');
beforeEach(() => {
  http.mockImplementation(async () =>
    Response.json({
      choices: [{ message: { content: 'reply' } }],
      usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 },
    }),
  );
  return mockProcessEnv({
    OPENAI_API_KEY: 'ambient',
    CLOUDFLARE_ACCOUNT_ID: 'account',
    DATABRICKS_WORKSPACE_URL: 'https://workspace.test',
    LOCAL_MODEL_KEY: 'selected',
    MISSING_LOCAL_KEY: undefined,
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function chatRequest(base: string, key: string | null) {
  expect(http).toHaveBeenCalledOnce();
  const [request] = http.mock.calls[0];
  expect(request.url).toBe(base + '/chat/completions');
  expect(request.headers.get('authorization')).toBe(key ? 'Bearer ' + key : null);
  const body = await request.json();
  expect(body.messages).toEqual([{ role: 'user', content: 'Say hello' }]);
  expect(body).not.toHaveProperty('type');
  return body;
}

it.each([
  [
    'fireworks',
    'FIREWORKS_API_KEY',
    'https://api.fireworks.ai/inference/v1',
    'accounts/fireworks/models/deepseek-v4p1-flash-1214',
  ],
  ['together', 'TOGETHER_API_KEY', 'https://api.together.xyz/v1', 'Qwen/Qwen3.5-9B'],
  [
    'huggingface',
    'HF_TOKEN',
    'https://router.huggingface.co/v1',
    'meta-llama/Llama-3.3-70B-Instruct',
  ],
  [
    'cloudflare-ai',
    'CLOUDFLARE_API_KEY',
    'https://api.cloudflare.com/client/v4/accounts/account/ai/v1',
    '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  ],
  [
    'databricks',
    'DATABRICKS_TOKEN',
    'https://workspace.test/serving-endpoints',
    'databricks-meta-llama-3-3-70b-instruct',
  ],
  ['deepseek', 'DEEPSEEK_API_KEY', 'https://api.deepseek.com/v1', 'deepseek-flash'],
  ['groq', 'GROQ_API_KEY', 'https://api.groq.com/openai/v1', 'openai/gpt-oss-120b'],
  ['cerebras', 'CEREBRAS_API_KEY', 'https://api.cerebras.ai/v1', 'gpt-oss-120b'],
])(
  'sends the exported %s card to its vendor with the vendor credential',
  async (type, variable, base, model) => {
    vi.stubEnv(variable, type);
    expect(await runExport(createDefaultProvider(type))).toMatchObject({
      output: 'reply',
      tokenUsage: { prompt: 3, completion: 5, total: 8 },
    });
    expect((await chatRequest(base, type)).model).toBe(model);
  },
);

const vllm = 'http://localhost:8000/v1';
const privateUrl = 'https://private.test/custom/v1';
const openAi = 'https://api.openai.com/v1';
const servedModel = 'tenant/private-served-model:Q4_K_M';

describe('local chat', () => {
  beforeEach(() => {
    vi.stubEnv('OPENAI_API_HOST', 'ambient.test');
    vi.stubEnv('OPENAI_API_BASE_URL', 'https://ambient-base.test/v1');
    vi.stubEnv('OPENAI_BASE_URL', 'https://ambient-alias.test/v1');
  });

  it.each([
    ['llamafile', 'http://localhost:8080/v1', 'local-model'],
    ['vllm', vllm, 'your-served-model-name'],
    ['text-generation-webui', 'http://localhost:5000/v1', 'your-served-model-name'],
  ])(
    'runs the exported %s card without inheriting hosted credentials',
    async (type, base, model) => {
      expect((await runExport(createDefaultProvider(type))).output).toBe('reply');
      expect((await chatRequest(base, null)).model).toBe(model);
    },
  );

  it.each([
    ['missing endpoint', {}, vllm, null],
    ['empty endpoint with opt-in', { apiBaseUrl: '', useDefaultApiKey: true }, vllm, 'ambient'],
    [
      'blank endpoint with named key',
      { apiBaseUrl: '  ', apiKeyEnvar: 'LOCAL_MODEL_KEY' },
      vllm,
      'selected',
    ],
    [
      'null endpoint with missing named key',
      { apiBaseUrl: null, apiKeyEnvar: 'MISSING_LOCAL_KEY', useDefaultApiKey: true },
      vllm,
      null,
    ],
    ['string selector', { useDefaultApiKey: 'false' }, vllm, null],
    [
      'custom path with inline key',
      { apiBaseUrl: privateUrl, apiKey: 'inline', apiKeyEnvar: 'LOCAL_MODEL_KEY' },
      privateUrl,
      'inline',
    ],
    [
      'host without base URL',
      { apiHost: 'private.test/custom', useDefaultApiKey: false },
      privateUrl,
      null,
    ],
    [
      'private host over hosted base URL',
      { apiHost: 'private.test/custom', apiBaseUrl: openAi, apiKeyRequired: false },
      privateUrl,
      null,
    ],
    [
      'hosted host over private base URL',
      { apiHost: 'api.openai.com', apiBaseUrl: privateUrl, apiKeyEnvar: 'LOCAL_MODEL_KEY' },
      openAi,
      'selected',
    ],
  ] as const)('dispatches the vLLM import (%s)', async (_name, options, base, key) => {
    const target = {
      id: 'openai:chat:gpt-4o',
      config: { type: 'vllm', ...options, stop: ['<end>'] },
    };
    expect((await runExport(target)).output).toBe('reply');
    expect(await chatRequest(base, key)).toMatchObject({ model: 'gpt-4o', stop: ['<end>'] });
  });

  it('rejects a required missing named credential before dispatch', async () => {
    const target = {
      id: 'openai:chat:gpt-4o',
      config: { type: 'vllm', apiKeyEnvar: 'MISSING_LOCAL_KEY', apiKeyRequired: true },
    };
    await expect(runExport(target)).rejects.toThrow('MISSING_LOCAL_KEY');
    expect(http).not.toHaveBeenCalled();
  });

  it('runs a bare chat ID with the configured model and passthrough options', async () => {
    vi.stubEnv('OPENAI_API_KEY', undefined);
    const target = {
      id: 'openai:chat',
      config: {
        type: 'llamafile',
        model: servedModel,
        apiBaseUrl: privateUrl,
        passthrough: { chat_template_kwargs: { enable_thinking: false } },
      },
    };
    expect((await runExport(target)).output).toBe('reply');
    expect(await chatRequest(privateUrl, null)).toMatchObject({
      model: servedModel,
      chat_template_kwargs: { enable_thinking: false },
    });
  });

  it('reports the local rejection after reload removes the inline key', async () => {
    const providers = await savedTarget({ apiKey: 'private-session-key' });
    http.mockResolvedValueOnce(
      Response.json({ error: { message: 'Local credentials required' } }, { status: 401 }),
    );
    const result = await run(providers);
    expect(result.error).toContain('Local credentials required');
    expect(result.output).toBeUndefined();
    expect((await chatRequest(vllm, null)).model).toBe(servedModel);
  });

  it('retains the selected key and generation options on reload', async () => {
    const providers = await savedTarget({
      apiKeyEnvar: 'LOCAL_MODEL_KEY',
      apiBaseUrl: privateUrl,
      max_tokens: 100,
      stop: ['<end>'],
    });
    expect((await run(providers)).output).toBe('reply');
    expect(await chatRequest(privateUrl, 'selected')).toMatchObject({
      model: servedModel,
      max_tokens: 100,
      stop: ['<end>'],
    });
  });
});

const gpt = 'openai/gpt-oss-120b';
const llama = 'llama-3.3-70b-versatile';
const qwen = 'qwen/qwen3.6-27b';
it.each([
  ['editor cap', gpt, undefined, {}, { max_completion_tokens: 100 }],
  ['regular model override', gpt, undefined, { model: llama }, { max_tokens: 100 }],
  [
    'passthrough legacy zero',
    llama,
    undefined,
    { model: 'openai/gpt-oss-20b', max_tokens: 0 },
    { max_completion_tokens: 0 },
  ],
  [
    'explicit completion zero',
    llama,
    0,
    { model: qwen, max_tokens: 500 },
    { max_completion_tokens: 0 },
  ],
  [
    'passthrough completion override',
    gpt,
    40,
    { model: qwen, max_tokens: 500, max_completion_tokens: 20 },
    { max_completion_tokens: 20 },
  ],
] as const)(
  'sends the effective Groq token limit for %s',
  async (_name, model, cap, passthrough, expected) => {
    vi.stubEnv('GROQ_API_KEY', 'groq');
    const target = createDefaultProvider('groq');
    target.id = 'groq:' + model;
    target.config = { ...target.config, max_tokens: 100, max_completion_tokens: cap, passthrough };
    await runExport(target);
    const body = await chatRequest('https://api.groq.com/openai/v1', 'groq');
    expect(body).toMatchObject({
      model: 'model' in passthrough ? passthrough.model : model,
      ...expected,
    });
    expect(body).not.toHaveProperty(
      'max_tokens' in expected ? 'max_completion_tokens' : 'max_tokens',
    );
  },
);

it('uses the native llama.cpp completion API and LLAMA_BASE_URL', async () => {
  vi.stubEnv('LLAMA_BASE_URL', 'http://127.0.0.1:8099');
  http.mockResolvedValueOnce(Response.json({ content: 'native reply' }));
  expect((await runExport(createDefaultProvider('llama.cpp'))).output).toBe('native reply');
  const [request] = http.mock.calls[0];
  expect(request.url).toBe('http://127.0.0.1:8099/completion');
  expect(request.headers.has('authorization')).toBe(false);
  expect(await request.json()).toMatchObject({ prompt: 'Say hello', n_predict: 1024 });
});

it('uses the exported Ollama tag on the completion API', async () => {
  vi.stubEnv('OLLAMA_BASE_URL', undefined);
  http.mockResolvedValueOnce(Response.json({ response: 'local reply', done: true }));
  expect((await runExport(createDefaultProvider('ollama'))).output).toBe('local reply');
  const [request] = http.mock.calls[0];
  expect(request.url).toBe('http://localhost:11434/api/generate');
  expect(await request.json()).toMatchObject({ model: 'llama3.2:3b', prompt: 'Say hello' });
});

it('invokes the exported Bedrock agent and alias', async () => {
  const send = vi
    .spyOn(BedrockAgentRuntimeClient.prototype, 'send')
    .mockImplementation(async () => ({
      completion: [{ chunk: { bytes: Buffer.from('agent reply') } }],
      $metadata: {},
    }));
  const target = createDefaultProvider('bedrock-agent');
  target.id = target.id.replace('your-agent-id', 'AGENT12345');
  target.config.agentAliasId = 'ALIAS12345';
  expect((await runExport(target)).output).toBe('agent reply');
  expect(send).toHaveBeenCalledOnce();
  expect(http).not.toHaveBeenCalled();
  const [command] = send.mock.calls[0];
  expect(command).toBeInstanceOf(InvokeAgentCommand);
  expect(command.input).toMatchObject({
    agentId: 'AGENT12345',
    agentAliasId: 'ALIAS12345',
    inputText: 'Say hello',
  });
});

it('reports a missing Bedrock agent alias before an SDK request', async () => {
  const send = vi
    .spyOn(BedrockAgentRuntimeClient.prototype, 'send')
    .mockRejectedValue(new Error('unexpected'));
  const target = createDefaultProvider('bedrock-agent');
  delete target.config.agentAliasId;
  expect((await runExport(target)).error).toContain('Agent Alias ID is required');
  expect(send).not.toHaveBeenCalled();
});

it('submits the exported Fal image model to the queue and returns the image', async () => {
  vi.stubEnv('FAL_KEY', 'fal');
  http
    .mockResolvedValueOnce(Response.json({ request_id: 'job' }))
    .mockResolvedValueOnce(Response.json({ status: 'COMPLETED' }))
    .mockResolvedValueOnce(Response.json({ images: [{ url: 'photo' }] }));
  expect((await runExport(createDefaultProvider('fal'))).output).toBe('![Say hello](photo)');
  const [request] = http.mock.calls[0];
  expect(request.url).toBe('https://queue.fal.run/fal-ai/flux/dev');
  expect(request.headers.get('authorization')).toBe('Key fal');
  expect(await request.json()).toMatchObject({ prompt: 'Say hello' });
});

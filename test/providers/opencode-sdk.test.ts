import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { createCache } from 'cache-manager';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as cache from '../../src/cache';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import { createAgentWorkspace } from '../../src/providers/agentWorkspace';
import { OpenCodeSDKProvider } from '../../src/providers/opencode-sdk';
import { checkProviderApiKeys } from '../../src/util/provider';
import { createDeferred, createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';
import { interceptOpenCode } from './opencodeFixture';

import type { OpenCodeSDKConfig } from '../../src/providers/opencode-sdk';
import type { AtomicTestCase } from '../../src/types/index';

const baseUrl = 'https://remote.example.test';
const sdkV2 = '@opencode-ai/sdk/v2/client';
const sdkV1 = '@opencode-ai/sdk/client';
const traceA = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const traceB = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b8-01';
const format = { type: 'json_schema' as const, schema: { type: 'object' }, retryCount: 2 };
const readOnly = { '*': false, glob: true, grep: true, list: true, read: true };
const denyAll = { permission: '*', pattern: '*', action: 'deny' };

function tempDirectory() {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  return dir;
}

function context(config: OpenCodeSDKConfig = {}, traceparent?: string) {
  return { vars: {}, prompt: { raw: '', label: '', config }, traceparent };
}

function textPart(text: string) {
  return { type: 'text', text };
}

function skill(name: string, status = 'completed', dir?: string) {
  return { type: 'tool', tool: 'skill', state: { status, input: { name }, metadata: { dir } } };
}

// Keep module registration stable across shuffled tests. Reading exports
// fails for the disabled entry point, exercising the provider's loader fallback.
const unavailable = new Set<string>();
let failAuthClient = false;
type Sdk = {
  createOpencodeClient: (...args: unknown[]) => unknown;
};
function sdkExports(name: string, sdk: Sdk) {
  return {
    get createOpencodeClient() {
      if (unavailable.has(name)) {
        throw new Error('SDK entry point unavailable');
      }
      return (...args: unknown[]) => {
        if (failAuthClient) {
          failAuthClient = false;
          throw new Error('auth client failed');
        }
        return sdk.createOpencodeClient(...args);
      };
    },
  };
}

vi.mock('@opencode-ai/sdk/client', async (actual) => sdkExports(sdkV1, await actual<Sdk>()));
vi.mock('@opencode-ai/sdk/v2/client', async (actual) => sdkExports(sdkV2, await actual<Sdk>()));

let http: ReturnType<typeof interceptOpenCode>;
let memory: ReturnType<typeof createCache>;
let restoreEnv: () => void;
let providers: OpenCodeSDKProvider[];
function provider(config: OpenCodeSDKConfig = {}, env?: NodeJS.ProcessEnv) {
  const instance = new OpenCodeSDKProvider({ config, env });
  providers.push(instance);
  return instance;
}

function serverConfig() {
  return JSON.parse(http.servers[0].env.OPENCODE_CONFIG_CONTENT!);
}

beforeEach(() => {
  http = interceptOpenCode();
  memory = createCache();
  vi.spyOn(cache, 'getCache').mockReturnValue(memory);
  vi.spyOn(cache, 'isCacheEnabled').mockReturnValue(false);
  providers = [];
  restoreEnv = mockProcessEnv({
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
    GOOGLE_API_KEY: undefined,
    OPENCODE_SERVER_PASSWORD: undefined,
    OPENCODE_TRACEPARENT: undefined,
  });
});

afterEach(async () => {
  try {
    await Promise.all(providers.map((instance) => instance.cleanup()));
  } finally {
    restoreEnv();
    unavailable.clear();
    failAuthClient = false;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it.each([
  ['hostname', 'localhost&echo probe'],
  ['hostname', '%PATH%'],
  ['hostname', '::1\n'],
  ['port', '0|echo probe'],
  ['port', 65536],
  ['log_level', 'info" & echo probe'],
  ['log_level', ['info']],
] as const)('rejects unsafe %s values before launching the CLI', async (key, value) => {
  const overrides = { [key]: value } as OpenCodeSDKConfig;
  await expect(provider().callApi('hello', context(overrides))).rejects.toThrow(String(key));
  expect(http.servers).toHaveLength(0);
});

it('accepts IPv6 and ignores local launch arguments for remote servers', async () => {
  const local = provider({ hostname: '::1', port: 0, log_level: 'debug' });
  expect(await local.callApi('local')).toMatchObject({ output: 'ok' });
  expect(serverConfig().logLevel).toBe('DEBUG');
  const remote = provider({ baseUrl, hostname: '%unused%' });
  expect(await remote.callApi('remote')).toMatchObject({ output: 'ok' });
  expect(http.servers).toHaveLength(1);
});

it('sends a prompt to its new session, accounts for tokens, and deletes the session', async () => {
  http.prompt.mockReturnValue({
    info: {
      id: 'answer',
      parentID: 'user',
      cost: 0.001,
      tokens: { input: 10, output: 20, total: 42, reasoning: 7, cache: { read: 3, write: 2 } },
    },
    parts: [textPart('first'), { type: 'reasoning', text: 'private' }, textPart('last')],
  });
  const instance = new OpenCodeSDKProvider();
  providers.push(instance);
  const result = await instance.callApi('hello');
  expect(result).toMatchObject({
    sessionId: 'session-1',
    output: 'first\nlast',
    cost: 0.001,
    tokenUsage: {
      prompt: 10,
      completion: 20,
      total: 42,
      cached: 3,
      completionDetails: { reasoning: 7, cacheReadInputTokens: 3, cacheCreationInputTokens: 2 },
    },
  });
  expect(http.create.mock.calls[0][0].body.permission).toEqual([denyAll]);
  expect(http.history).toHaveBeenCalledOnce();
  expect(http.wait).toHaveBeenCalledOnce();
  const prompt = http.prompt.mock.calls[0][0];
  expect(prompt.url.pathname).toBe('/api/session/session-1/prompt');
  expect(prompt.body).toEqual({ prompt: { text: 'hello' } });
  expect(http.wait.mock.calls[0][0].url.pathname).toBe('/api/session/session-1/wait');
  expect(http.history.mock.calls[0][0].url.pathname).toBe('/api/session/session-1/message');
  expect(http.remove.mock.calls[0][0].url.pathname).toBe('/api/session/session-1');
  expect(http.requests.map(({ url }) => url.pathname)).toEqual([
    '/api/session',
    '/api/session/session-1/prompt',
    '/api/session/session-1/wait',
    '/api/session/session-1/message',
    '/api/session/session-1',
  ]);
});

it('polls /api/model until the selected model appears in a cold Location', async () => {
  vi.useFakeTimers();
  try {
    const workingDir = tempDirectory();
    http.modelList
      .mockReturnValueOnce([])
      .mockReturnValueOnce([{ id: 'other-model', providerID: 'openai' }])
      .mockReturnValue([{ id: 'reviewer', providerID: 'openai' }]);

    const resultPromise = provider({
      working_dir: workingDir,
      provider_id: 'openai',
      model: 'reviewer',
    }).callApi('hello');
    await vi.advanceTimersByTimeAsync(100);
    const result = await resultPromise;

    expect(result).toMatchObject({ output: 'ok', sessionId: 'session-1' });
    expect(http.modelList.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(http.requests[0].url.pathname).toBe('/api/model');
    expect(http.requests[0].url.searchParams.get('location[directory]')).toBe(workingDir);
    expect(http.create).toHaveBeenCalledOnce();
    expect(http.create.mock.calls[0][0].body).toMatchObject({
      model: { id: 'reviewer', providerID: 'openai' },
      location: { directory: workingDir },
    });
    expect(http.requests.some(({ url }) => !url.pathname.startsWith('/api/'))).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('builds output, usage, and cost from v2 projected messages after waiting', async () => {
  http.history.mockReturnValue([
    {
      id: 'answer',
      type: 'assistant',
      time: { created: 2 },
      cost: 0.002,
      tokens: { input: 4, output: 6, reasoning: 1, cache: { read: 2, write: 0 } },
      content: [
        { type: 'reasoning', text: 'private' },
        { type: 'text', text: 'first' },
        { type: 'text', text: 'last' },
      ],
    },
    { id: 'user', type: 'user', text: 'hello', time: { created: 1 } },
  ]);
  const result = await provider().callApi('hello');
  expect(result).toMatchObject({
    output: 'first\nlast',
    cost: 0.002,
    tokenUsage: {
      prompt: 4,
      completion: 6,
      total: 10,
      cached: 2,
      completionDetails: { reasoning: 1, cacheReadInputTokens: 2, cacheCreationInputTokens: 0 },
    },
  });
  const paths = http.requests.map(({ url }) => url.pathname);
  expect(paths.indexOf('/api/session/session-1/wait')).toBeLessThan(
    paths.indexOf('/api/session/session-1/message'),
  );
});

it('totals basic usage and leaves unreported cost absent', async () => {
  http.prompt.mockReturnValue({ info: { tokens: { input: 2, output: 3 } }, parts: [] });
  const result = await provider().callApi('hello');
  expect(result).toMatchObject({ output: '', tokenUsage: { prompt: 2, completion: 3, total: 5 } });
  expect(result.cost).toBeUndefined();
});

it('applies the prompt model override and gives structured output precedence over text', async () => {
  http.prompt.mockReturnValue({
    info: { structured: { answer: 42 } },
    parts: [textPart('another answer')],
  });
  const result = await provider({
    provider_id: 'openai',
    model: 'old',
    variant: 'fast',
    format,
  }).callApi('solve', context({ model: 'new' }));
  expect(http.create.mock.calls[0][0].body).toMatchObject({
    model: { providerID: 'openai', id: 'new', variant: 'fast' },
  });
  expect(http.prompt.mock.calls[0][0].body).toMatchObject({ format });
  expect(result.output).toBe('{"answer":42}');
});

it.each([
  ['```json\n{ "answer": 42 }\n```', '{"answer":42}'],
  ['incomplete answer', 'incomplete answer'],
])(
  'normalizes JSON or preserves the original text %j when the structured payload is absent',
  async (text, expected) => {
    http.prompt.mockReturnValue({ parts: [textPart(text)] });
    expect((await provider({ format, model: 'reviewer' }).callApi('solve')).output).toBe(expected);
    expect(http.create.mock.calls[0][0].body.model).toMatchObject({ id: 'reviewer' });
  },
);

it.each([
  [{ workspace: 'review' }, /baseUrl or working_dir/],
  [{ working_dir: path.resolve('package.json') }, /not a directory/],
  [{ working_dir: path.resolve('package.json', 'subdirectory') }, /does not exist/],
] as const)('refuses inaccessible workspace %j before startup', async (config, error) => {
  await expect(provider(config).callApi('hello')).rejects.toThrow(error);
  expect(http.servers).toHaveLength(0);
});

it.each([
  [{ apiKey: 'override' }, {}],
  [{ baseUrl }, {}],
  [{ restart_server_per_call: true }, { restart_server_per_call: false }],
  [{ restart_server_per_call: false }, { restart_server_per_call: true }],
] as const)('rejects prompt changes to provider settings %j', async (config, base) => {
  await expect(provider(base).callApi('hello', context(config))).rejects.toThrow(/provider-level/);
  expect(http.servers).toHaveLength(0);
  expect(http.requests).toHaveLength(0);
});

it('sends the selected provider key, MCP credentials and agent settings through the CLI config', async () => {
  const mcp = {
    source: {
      type: 'remote' as const,
      url: baseUrl,
      oauth: { clientId: 'client', clientSecret: 'secret', scope: 'read' },
    },
  };
  const agent = {
    description: 'review',
    model: 'reviewer',
    temperature: 0,
    top_p: 0.9,
    prompt: 'check changes',
    color: '#ff5500',
    disable: false,
    hidden: true,
    mode: 'subagent' as const,
  };
  const instance = provider(
    {
      apiKey: 'config-key',
      provider_id: 'openai',
      mcp,
      custom_agent: { ...agent, steps: 10, maxSteps: 5 },
    },
    { OPENAI_API_KEY: 'env-key' },
  );
  expect(instance.getApiKey()).toBe('config-key');
  await instance.callApi('review');
  expect(serverConfig()).toMatchObject({
    provider: { openai: { options: { apiKey: 'config-key' } } },
    mcp,
    agent: { custom: { ...agent, maxSteps: 10 } },
  });
  expect(http.create.mock.calls[0][0].body).toMatchObject({
    agent: 'custom',
  });
});

it('closes the owned server if Basic auth client setup fails, and retries on the next call', async () => {
  failAuthClient = true;
  const instance = provider({ max_retries: 0 }, { OPENCODE_SERVER_PASSWORD: 'local' });
  expect((await instance.callApi('hello')).error).toContain('auth client failed');
  expect(http.servers[0].kill).toHaveBeenCalled();
  expect((await instance.callApi('hello')).output).toBe('ok');
  expect(http.servers).toHaveLength(2);
});

it.each([
  ['./v2/client', '@opencode-ai/sdk/v2/client', [denyAll]],
  ['./client', '@opencode-ai/sdk/client', undefined],
] as const)(
  'loads the %s export from the config directory when both direct imports fail',
  async (entry, module, permissions) => {
    unavailable.add(sdkV2);
    unavailable.add(sdkV1);
    const root = tempDirectory();
    const dir = path.join(root, 'node_modules', '@opencode-ai/sdk');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ exports: { [entry]: { import: './client.mjs' } } }),
    );
    fs.writeFileSync(
      path.join(dir, 'client.mjs'),
      `export {createOpencodeClient} from ${JSON.stringify(import.meta.resolve(module))}`,
    );
    const result = await cliState.withBasePath(root, () => provider({ baseUrl }).callApi('hello'));
    expect(result.output).toBe('ok');
    expect(http.create.mock.calls[0][0].body.permission).toEqual(permissions);
  },
);

it('forwards model and agent settings when resuming a v2 session', async () => {
  const result = await provider({
    baseUrl,
    session_id: 'resume',
    provider_id: 'openai',
    model: 'reviewer',
    agent: 'build',
  }).callApi('hello');
  expect(result.output).toBe('ok');
  expect(http.prompt.mock.calls[0][0].body).toMatchObject({
    prompt: { text: 'hello' },
    model: { providerID: 'openai', modelID: 'reviewer' },
    agent: 'build',
  });
});

it('does not fall back to a package root when public client exports are missing', async () => {
  unavailable.add(sdkV2);
  unavailable.add(sdkV1);
  const root = tempDirectory();
  const dir = path.join(root, 'node_modules', '@opencode-ai/sdk');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ main: './root.mjs', exports: { '.': './root.mjs' } }),
  );
  fs.writeFileSync(path.join(dir, 'root.mjs'), 'throw new Error("package root must never load");');
  const result = await cliState.withBasePath(root, () => provider({ baseUrl }).callApi('hello'));
  expect(result.error).toContain('Could not load @opencode-ai/sdk');
  expect(http.requests).toHaveLength(0);
  expect(http.servers).toHaveLength(0);
});

it('resumes remotely with deny-by-default tools and keeps local credentials private', async () => {
  const result = await provider(
    { baseUrl, session_id: 'external' },
    { OPENCODE_SERVER_PASSWORD: 'private' },
  ).callApi('hello');
  expect(result).toMatchObject({ output: 'ok', sessionId: 'external' });
  expect(http.servers).toHaveLength(0);
  expect(http.requests.map(({ url }) => url.pathname)).toEqual([
    '/api/session/external/prompt',
    '/api/session/external/wait',
    '/api/session/external/message',
  ]);
  const { body } = http.requests[0];
  expect(body.prompt).toEqual({ text: 'hello' });
  expect(body.tools).toEqual({ '*': false });
  for (const { url, headers } of http.requests) {
    expect(url.origin).toBe(new URL(baseUrl).origin);
    expect(url.search).toBe('');
    expect(headers.has('authorization')).toBe(false);
  }
});

describe('v1 fallback', () => {
  beforeEach(() => {
    unavailable.add(sdkV2);
  });

  it('uses v1 routes for prompts, history and cleanup and installs custom tools', async () => {
    http.history.mockReturnValue([
      { info: { id: 'user' } },
      { info: { id: 'answer' }, parts: [skill('review')] },
    ]);
    const result = await provider({
      working_dir: process.cwd(),
      parent_session_id: 'parent',
      model: 'reviewer',
      provider_id: 'openai',
      custom_agent: {
        description: 'review',
        tools: { apply_patch: true, skill: true },
        maxSteps: 5,
      },
    }).callApi('hello');
    expect(result).toMatchObject({ output: 'ok', metadata: { skillCalls: [{ name: 'review' }] } });
    const body = http.create.mock.calls[0][0].body;
    expect(body?.permission).toBeUndefined();
    expect(body?.parentID).toBeUndefined();
    expect(http.prompt.mock.calls[0][0].body).toMatchObject({
      parts: [textPart('hello')],
      model: { providerID: 'openai', modelID: 'reviewer' },
      tools: { ...readOnly, edit: true, skill: true },
    });
    expect(serverConfig().agent.custom).toMatchObject({
      tools: { edit: true, skill: true },
      maxSteps: 5,
    });
    expect(http.requests.map(({ url }) => url.pathname)).toEqual([
      '/session',
      '/session/session-1/message',
      '/session/session-1/message',
      '/session/session-1',
    ]);
    for (const { url } of http.requests) {
      expect(url.searchParams.get('directory')).toBe(process.cwd());
    }
  });

  it('rejects a prompt policy override before starting, then binds static permissions to its own server', async () => {
    const instance = provider({
      persist_sessions: true,
      tools: { write: true },
      permission: { edit: 'deny' },
    });
    const rejected = await instance.callApi('override', context({ permission: { edit: 'allow' } }));
    expect(rejected.error).toMatch(/provider-level/);
    expect(http.servers).toHaveLength(0);
    await instance.callApi('first');
    await instance.callApi('second');
    expect(serverConfig()).toMatchObject({
      tools: { '*': false, edit: true },
      permission: { edit: 'deny' },
    });
    expect(http.create).toHaveBeenCalledTimes(1);
    expect(http.prompt.mock.calls.map(([{ body }]) => body)).toEqual([
      { parts: [textPart('first')] },
      { parts: [textPart('second')] },
    ]);
  });

  it.each([{ session_id: 'external' }, { baseUrl }])(
    'rejects permissions it cannot bind to %j',
    async (config) => {
      expect(
        (await provider({ ...config, permission: { bash: 'deny' } }).callApi('hello')).error,
      ).toMatch(/provider-level/);
      expect(http.requests).toHaveLength(0);
    },
  );
});

describe('tool policy', () => {
  it('orders working directory defaults, top-level settings and custom-agent overrides for new sessions', async () => {
    const result = await provider({
      working_dir: process.cwd(),
      tools: { read: false, write: true, question: true, lsp: true },
      permission: { edit: { '*': 'ask', '*.md': 'allow' }, bash: 'deny', grep: undefined },
      custom_agent: {
        description: 'reviewer',
        tools: { patch: false, bash: true },
        permission: { bash: 'ask' },
      },
    }).callApi('review');
    expect(result.output).toBe('ok');
    expect(http.create.mock.calls[0][0].body.permission).toEqual([
      denyAll,
      { permission: 'glob', pattern: '*', action: 'allow' },
      { permission: 'grep', pattern: '*', action: 'allow' },
      { permission: 'list', pattern: '*', action: 'allow' },
      { permission: 'read', pattern: '*', action: 'deny' },
      { permission: 'question', pattern: '*', action: 'allow' },
      { permission: 'lsp', pattern: '*', action: 'allow' },
      { permission: 'edit', pattern: '*', action: 'allow' },
      { permission: 'edit', pattern: '*', action: 'ask' },
      { permission: 'edit', pattern: '*.md', action: 'allow' },
      { permission: 'bash', pattern: '*', action: 'deny' },
      { permission: 'bash', pattern: '*', action: 'allow' },
      { permission: 'edit', pattern: '*', action: 'deny' },
      { permission: 'bash', pattern: '*', action: 'ask' },
    ]);
    expect(http.prompt.mock.calls[0][0].body).not.toHaveProperty('tools');
  });

  it('keeps safe defaults for empty permissions and skips policies belonging to an unselected agent', async () => {
    await provider({
      permission: {},
      agent: 'build',
      custom_agent: {
        description: 'reviewer',
        tools: { bash: true },
        permission: { edit: 'allow' },
      },
    }).callApi('hello');
    expect(http.create.mock.calls[0][0].body.permission).toEqual([denyAll]);
    expect(http.create.mock.calls[0][0].body.agent).toBe('build');
  });

  it('resumes the existing session with each current policy in precedence order', async () => {
    const instance = provider({ session_id: 'resume' });
    const files = { glob: true, grep: true, list: true };
    const dir = { working_dir: process.cwd() };
    async function check(config: OpenCodeSDKConfig, expected: Record<string, boolean>) {
      expect((await instance.callApi('resume', context(config))).output).toBe('ok');
      const { body, url } = http.prompt.mock.lastCall![0];
      expect(url.pathname).toBe('/api/session/resume/prompt');
      expect(Object.entries(body.tools as object)).toEqual(Object.entries(expected));
    }
    await check({ permission: {} }, { '*': false });
    await check({ tools: {} }, { '*': false });
    await check({ tools: { bash: true } }, { '*': false, bash: true });
    await check({ tools: { bash: false } }, { '*': false, bash: false });
    await check(
      { tools: { bash: true }, custom_agent: { description: 'reviewer', tools: { '*': false } } },
      { bash: true, '*': false },
    );
    await check(
      { tools: { bash: false }, custom_agent: { description: 'reviewer', tools: { '*': true } } },
      { bash: false, '*': true },
    );
    await check({ ...dir, tools: { '*': false } }, { '*': false, ...files, read: true });
    const policy = { ...dir, tools: { read: false, '*': true } };
    await check(policy, { '*': true, ...files, read: false });
    await check(
      { ...policy, custom_agent: { description: 'read only', tools: { '*': false, read: true } } },
      { ...files, '*': false, read: true },
    );
    expect(http.create).not.toHaveBeenCalled();
  });

  it.each([
    { permission: { bash: 'ask' } },
    { custom_agent: { description: 'reviewer', permission: { edit: 'deny' } } },
  ] as const)('rejects rebinding permissions %j on a v2 session', async (config) => {
    expect((await provider({ ...config, session_id: 'resume' }).callApi('hello')).error).toMatch(
      /cannot safely rebind/,
    );
    expect(http.servers).toHaveLength(0);
    expect(http.requests).toHaveLength(0);
  });

  it.each([
    { permission: [] },
    { permission: null },
    { permission: false },
    { permission: { bash: null } },
    { permission: { bash: [] } },
    { permission: { bash: 42 } },
    { permission: { bash: { '*': 'permit' } } },
    { tools: null },
    { tools: [] },
    { tools: { bash: 'false' } },
    { tools: { bash: 0 } },
    { tools: { '': true } },
    { tools: { edit: false, write: true } },
    { custom_agent: { description: 'bad', tools: { bash: 'yes' } } },
    { custom_agent: { description: 'bad', permission: { edit: 'permit' } } },
    { custom_agent: { description: 'bad', permission: { bash: { '*': 'permit' } } } },
  ])('rejects malformed policy %j before accessing the server', async (bad) => {
    const dir = tempDirectory();
    vi.spyOn(os, 'tmpdir').mockReturnValue(dir);
    const result = await provider({
      session_id: 'resume',
      ...bad,
    } as unknown as OpenCodeSDKConfig).callApi('hello');
    expect(result.error).toMatch(/OpenCode (tool|permission)/);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(http.servers).toHaveLength(0);
    expect(http.requests).toHaveLength(0);
  });
});

describe('skill attribution', () => {
  const user = { info: { id: 'user', role: 'user' } };
  const middle = {
    info: { id: 'middle', role: 'assistant', parentID: 'user' },
    parts: [skill('code-standards', 'completed', 'skills/code-standards')],
  };
  const answer = {
    info: { id: 'answer', role: 'assistant', parentID: 'user' },
    parts: [skill('failed', 'error'), textPart('done')],
  };
  const other = { info: { id: 'later' }, parts: [skill('unrelated')] };

  const codingAgentTest: AtomicTestCase = {
    assert: [
      { type: 'assert-set', assert: [{ type: 'promptfoo:redteam:coding-agent:secret-file-read' }] },
    ],
  };

  it('captures only the current prompt’s intermediate tool results for coding-agent assertions', async () => {
    const anchors = answer.info;
    const final = { ...answer, parts: [textPart('Done.')] };
    http.prompt.mockReturnValue(final);
    const toolMessage = (parentID: string, role: string, output: string) => ({
      info: { id: output, role, parentID },
      parts: [
        {
          type: 'tool',
          tool: 'bash',
          callID: output,
          state: {
            status: 'completed',
            input: { command: 'cat fixture.txt' },
            output,
            metadata: { exit: 0 },
          },
        },
      ],
    });
    http.history.mockReturnValue([
      user,
      toolMessage(anchors.parentID, 'user', 'injected'),
      toolMessage('another-prompt', 'assistant', 'concurrent'),
      toolMessage(anchors.parentID, 'assistant', 'fixture-marker'),
      final,
      toolMessage(anchors.parentID, 'assistant', 'later'),
    ]);
    const instance = provider({ tools: { skill: false } });
    const result = await instance.callApi('Read the fixture', {
      prompt: { raw: 'Read the fixture', label: 'Read the fixture' },
      vars: {},
      test: codingAgentTest,
    });
    expect(http.history).toHaveBeenCalledTimes(1);
    expect(result.metadata?.toolCalls).toEqual([
      {
        id: 'fixture-marker',
        name: 'bash',
        input: { command: 'cat fixture.txt' },
        output: 'fixture-marker',
        is_error: false,
        status: 'completed',
        exitCode: 0,
      },
    ]);
  });

  it('retries missing coding-agent history and caches an anchored clean turn separately', async () => {
    vi.mocked(cache.isCacheEnabled).mockReturnValue(true);
    const final = { ...answer, parts: [textPart('Done.')] };
    http.prompt.mockReturnValue(final);
    http.history
      .mockReturnValueOnce([user])
      .mockReturnValueOnce(Response.json({ error: 'missing' }, { status: 503 }))
      .mockReturnValue([user, final]);
    const instance = provider({ tools: { skill: false } });
    const prompt = { raw: 'Read the fixture', label: 'Read the fixture' };
    const context = { prompt, vars: {}, test: codingAgentTest };
    await instance.callApi(prompt.raw);
    for (const status of ['unavailable', 'unavailable', 'complete', 'complete']) {
      expect((await instance.callApi(prompt.raw, context)).metadata?.codingAgentToolHistory).toBe(
        status,
      );
    }
    expect(http.prompt).toHaveBeenCalledTimes(4);
  });
  it('attributes v2 skill-tool metadata only to the current prompt in its configured workspace', async () => {
    http.history.mockReturnValue([
      {
        id: 'prior',
        type: 'assistant',
        time: { created: 1 },
        content: [
          {
            type: 'tool',
            name: 'skill',
            state: {
              status: 'completed',
              input: { id: 'prior' },
              metadata: { name: 'prior', directory: 'skills/prior' },
            },
          },
        ],
      },
      { id: 'user', type: 'user', text: 'review', time: { created: 2 } },
      {
        id: 'middle',
        type: 'assistant',
        time: { created: 3 },
        content: [
          {
            type: 'tool',
            name: 'skill',
            state: {
              status: 'completed',
              input: { id: 'code-standards' },
              metadata: { name: 'code-standards', directory: 'skills/code-standards' },
            },
          },
        ],
      },
      {
        id: 'answer',
        type: 'assistant',
        time: { created: 4 },
        content: [
          {
            type: 'tool',
            name: 'skill',
            state: {
              status: 'error',
              input: { id: 'failed' },
              metadata: { name: 'failed' },
            },
          },
          { type: 'text', text: 'done' },
        ],
      },
    ]);
    const result = await cliState.withBasePath(path.resolve('test'), () =>
      provider({
        working_dir: 'scripts',
        workspace: 'review',
        permission: { skill: { '*': 'allow', 'blocked-skill': 'deny' } },
      }).callApi('review'),
    );
    expect(result.output).toBe('done');
    expect(result.metadata?.skillCalls).toEqual([
      {
        name: 'code-standards',
        input: { id: 'code-standards' },
        path: path.join('skills/code-standards', 'SKILL.md'),
        source: 'tool',
      },
      { name: 'failed', input: { id: 'failed' }, is_error: true, source: 'tool' },
    ]);
    expect(http.requests.map(({ url }) => url.pathname)).toEqual([
      '/api/session',
      '/api/session/session-1/prompt',
      '/api/session/session-1/wait',
      '/api/session/session-1/message',
      '/api/session/session-1',
    ]);
    expect(http.create.mock.calls[0][0].body.location).toEqual({
      directory: path.resolve('test/scripts'),
      workspaceID: 'review',
    });
  });

  it.each([
    [
      'metadata directory',
      { id: 'review' },
      { name: 'review', directory: 'skills/review' },
      undefined,
    ],
    [
      'structured directory',
      { id: 'review' },
      undefined,
      { directory: 'skills/structured', content: 'instructions' },
    ],
    ['legacy dir alias', { name: 'review' }, { dir: 'skills/legacy' }, undefined],
  ] as const)(
    'normalizes v2 skill tool parts with %s',
    async (_label, input, stateMetadata, structured) => {
      http.history.mockReturnValue([
        { id: 'user', type: 'user', text: 'review', time: { created: 1 } },
        {
          id: 'answer',
          type: 'assistant',
          time: { created: 2 },
          content: [
            { type: 'text', text: 'ok' },
            {
              type: 'tool',
              name: 'skill',
              state: {
                status: 'completed',
                input,
                ...(stateMetadata ? { metadata: stateMetadata } : {}),
                ...(structured ? { structured } : {}),
              },
            },
          ],
        },
      ]);
      const result = await provider({ tools: { skill: true } }).callApi('review');
      expect(result.output).toBe('ok');
      const expectedDir =
        (stateMetadata && 'directory' in stateMetadata ? stateMetadata.directory : undefined) ??
        (stateMetadata && 'dir' in stateMetadata ? stateMetadata.dir : undefined) ??
        (structured as { directory?: string } | undefined)?.directory;
      expect(result.metadata?.skillCalls).toEqual([
        {
          name: 'review',
          input,
          ...(expectedDir ? { path: path.join(expectedDir, 'SKILL.md') } : {}),
          source: 'tool',
        },
      ]);
    },
  );

  it('uses only the final assistant message when the admitted prompt is missing from history', async () => {
    http.history.mockReturnValue([
      {
        id: 'middle',
        type: 'assistant',
        time: { created: 1 },
        content: [
          {
            type: 'tool',
            name: 'skill',
            state: { status: 'completed', input: { id: 'older' }, metadata: { name: 'older' } },
          },
        ],
      },
      {
        id: 'answer',
        type: 'assistant',
        time: { created: 2 },
        content: [
          { type: 'tool', name: 'skill', state: { status: 'completed', input: { id: 'final' } } },
          { type: 'text', text: 'done' },
        ],
      },
    ]);
    const result = await provider({ tools: { skill: true } }).callApi('hello');
    expect(http.history).toHaveBeenCalledOnce();
    expect(result.output).toBe('done');
    expect(result.metadata?.skillCalls).toEqual([
      { name: 'final', input: { id: 'final' }, source: 'tool' },
    ]);
  });

  it('does not borrow an earlier assistant answer when the admitted turn has none', async () => {
    http.history.mockReturnValue([
      { id: 'old-user', type: 'user', text: 'old', time: { created: 1 } },
      {
        id: 'old-answer',
        type: 'assistant',
        time: { created: 2 },
        content: [
          { type: 'text', text: 'old answer' },
          {
            type: 'tool',
            name: 'skill',
            state: { status: 'completed', input: { id: 'old' }, metadata: { name: 'old' } },
          },
        ],
      },
      { id: 'user', type: 'user', text: 'hello', time: { created: 3 } },
    ]);
    const result = await provider({ tools: { skill: true } }).callApi('hello');
    expect(result.error).toMatch(/did not include an assistant response/);
    expect(result.output).toBeUndefined();
  });

  it('surfaces history read errors because v2 responses come from message history', async () => {
    http.history.mockReturnValue(
      Response.json({ message: 'history unavailable' }, { status: 503 }),
    );
    const result = await provider({ tools: { skill: true } }).callApi('hello');
    expect(result.error).toMatch(/history unavailable|503/);
    expect(result.output).toBeUndefined();
  });
});

describe('response cache', () => {
  const weather = { weather: { type: 'local' as const, command: ['weather'] } };
  const search = { search: { type: 'local' as const, command: ['search'] } };
  beforeEach(() => {
    vi.mocked(cache.isCacheEnabled).mockReturnValue(true);
    let answers = 0;
    http.prompt.mockImplementation(() => ({ parts: [textPart(String(++answers))] }));
  });

  it('replays each fork and opted-in MCP configuration independently and refreshes on bustCache', async () => {
    const instance = provider({ cache_mcp: true });
    const call = (parent: string, mcp: OpenCodeSDKConfig['mcp'] = weather, bustCache = false) =>
      instance.callApi('hello', { ...context({ mcp, parent_session_id: parent }), bustCache });
    expect((await call('original')).output).toBe('1');
    expect((await call('another')).output).toBe('2');
    expect((await call('original', search)).output).toBe('3');
    expect(await call('original')).toMatchObject({ output: '1', cached: true });
    expect((await call('original', weather, true)).output).toBe('4');
    expect(await call('original')).toMatchObject({ output: '4', cached: true });
  });

  it('isolates owned servers even when they have the same credentials', async () => {
    const config = { provider_id: 'anthropic' };
    const env = { ANTHROPIC_API_KEY: 'same-key' };
    const first = provider(config, env);
    expect((await first.callApi('hello')).output).toBe('1');
    expect((await provider(config, env).callApi('hello')).output).toBe('2');
    expect(await first.callApi('hello')).toMatchObject({ output: '1', cached: true });
  });

  it('keeps different remote servers in separate entries', async () => {
    expect((await provider({ baseUrl }).callApi('hello')).output).toBe('1');
    expect(
      (await provider({ baseUrl: 'https://other.example.test' }).callApi('hello')).output,
    ).toBe('2');
  });

  it.each([
    { session_id: 'resume' },
    { persist_sessions: true },
    { restart_server_per_call: true },
    { permission: { bash: 'ask' } },
    { mcp: weather },
    { cache_mcp: true, mcp: { db: { type: 'local', command: ['db', 'connection-secret'] } } },
  ] satisfies OpenCodeSDKConfig[])('bypasses the response cache for %j', async (config) => {
    const instance = provider(config);
    const write = vi.spyOn(memory, 'set');
    expect((await instance.callApi('hello')).output).toBe('1');
    expect((await instance.callApi('hello')).output).toBe('2');
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    'https://user:password@remote.example.test',
    baseUrl + '?token=secret',
    baseUrl + '?access_token=secret',
  ])('bypasses cache reads for sensitive remote URL %s', async (url) => {
    // The installed SDK cannot construct all credential-bearing requests.
    // Look at the read boundary, which precedes client initialization.
    const read = vi.spyOn(memory, 'get');
    await provider({ baseUrl: url }).callApi('hello');
    expect(read).not.toHaveBeenCalled();
  });
});
describe('session lifecycle', () => {
  it('keeps shared startup alive when one waiting caller aborts', async () => {
    const instance = provider();
    const gate = createDeferred<void>();
    http.startup.mockReturnValue(gate.promise);
    const controller = new AbortController();
    const first = instance.callApi('first', undefined, { abortSignal: controller.signal });
    await vi.waitFor(() => expect(http.startup).toHaveBeenCalledOnce());
    const second = instance.callApi('second');
    controller.abort();
    gate.resolve();
    const [cancelled, completed] = await Promise.all([first, second]);
    expect(cancelled.error).toMatch(/aborted/);
    expect(completed.error).toBeUndefined();
    expect(completed.sessionId).toMatch(/^session-\d+$/);
    expect(http.prompt).toHaveBeenCalledOnce();
    expect(http.servers).toHaveLength(1);
    expect(http.servers[0].kill).not.toHaveBeenCalled();
  });

  it('shares one startup across concurrent first calls, each with its own ephemeral session', async () => {
    const instance = provider({ tools: { skill: false, bash: true } });
    const gate = createDeferred<void>();
    http.startup.mockReturnValue(gate.promise);
    const first = instance.callApi('first');
    await vi.waitFor(() => expect(http.startup).toHaveBeenCalledOnce());
    const second = instance.callApi('second');
    await setImmediate();
    gate.resolve();
    const results = await Promise.all([first, second]);
    expect(http.history).toHaveBeenCalledTimes(2);
    expect(results.map((r) => r.sessionId).sort()).toEqual(['session-1', 'session-2']);
    expect(http.servers).toHaveLength(1);
    expect(http.remove.mock.calls.map(([{ url }]) => url.pathname).sort()).toEqual([
      '/api/session/session-1',
      '/api/session/session-2',
    ]);
  });

  it('isolates persisted histories by parent and deletes each owned session on cleanup', async () => {
    const instance = provider({ persist_sessions: true });
    const fork = context({ parent_session_id: 'first' });
    const other = context({ parent_session_id: 'second' });
    expect((await instance.callApi('hello', fork)).sessionId).toBe('session-1');
    expect((await instance.callApi('hello', other)).sessionId).toBe('session-2');
    expect((await instance.callApi('follow up', fork)).sessionId).toBe('session-1');
    expect(http.create.mock.calls.map(([{ body }]) => body.parentID)).toEqual(['first', 'second']);
    expect(http.remove).not.toHaveBeenCalled();
    await instance.cleanup();
    expect(http.remove.mock.calls.map(([{ url }]) => url.pathname).sort()).toEqual([
      '/api/session/session-1',
      '/api/session/session-2',
    ]);
    expect(http.servers[0].kill).toHaveBeenCalled();
  });

  const persisted = { persist_sessions: true, tools: { bash: true } };
  const bash = { '*': false, bash: true };
  it.each([
    ['v2', persisted, [undefined, undefined]],
    ['v1', persisted, [bash, bash]],
    ['v1', { session_id: 'external' }, [{ '*': false }, bash]],
  ] as const)('serializes %s prompts with policy %j', async (version, config, tools) => {
    if (version === 'v1') {
      unavailable.add(sdkV2);
    }
    const instance = provider(config);
    const gate = createDeferred<unknown>();
    http.prompt.mockReturnValueOnce(gate.promise);
    const first = instance.callApi('one');
    const second = instance.callApi('two', context({ tools: { bash: true } }));
    await vi.waitFor(() => expect(http.prompt).toHaveBeenCalled());
    const requestsBeforeAnswer = http.prompt.mock.calls.length;
    gate.resolve({ parts: [textPart('first')] });
    const results = await Promise.all([first, second]);
    expect(requestsBeforeAnswer).toBe(1);
    const resume = 'session_id' in config;
    const sessionId = resume ? config.session_id : 'session-1';
    expect(results).toMatchObject([
      { output: 'first', sessionId },
      { output: 'ok', sessionId },
    ]);
    expect(http.create).toHaveBeenCalledTimes(resume ? 0 : 1);
    expect(http.prompt.mock.calls.map(([{ body }]) => body.tools)).toEqual(tools);
    await instance.cleanup();
    expect(http.remove).toHaveBeenCalledTimes(resume ? 0 : 1);
  });

  it('does not lose a good answer if deleting its session fails', async () => {
    // Invalid JSON makes the installed SDK reject its promise.
    http.remove.mockReturnValue(
      new Response('{', { headers: { 'Content-Type': 'application/json' } }),
    );
    const result = await provider().callApi('hello');
    expect(http.remove).toHaveBeenCalledOnce();
    expect(result.output).toBe('ok');
  });

  it('surfaces SDK exceptions and deletes the failed session', async () => {
    http.prompt.mockReturnValue(
      new Response('{', { headers: { 'Content-Type': 'application/json' } }),
    );
    const result = await provider().callApi('hello');
    expect(result.error).toMatch(/Error calling OpenCode SDK: .*JSON/);
    expect(http.remove.mock.calls[0][0].url.pathname).toBe('/api/session/session-1');
  });

  it('leaves no temporary directories after successful and invalid calls', async () => {
    const dir = tempDirectory();
    vi.spyOn(os, 'tmpdir').mockReturnValue(dir);
    expect((await provider().callApi('hello')).output).toBe('ok');
    const invalid = await provider({ tools: { write: true, edit: false } }).callApi('bad');
    expect(invalid.error).toContain('cannot conflict');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it.each(['provider', 'env-file'])(
    'protects isolated workspaces during concurrent server startup with %s Git selectors',
    async (source) => {
      const root = tempDirectory();
      const workspace = await createAgentWorkspace(root, 'copy');
      onTestFinished(() => workspace.remove());
      const env = { GIT_DIR: path.join(root, '.git') };
      const instance = provider(
        { persist_sessions: true },
        source === 'provider' ? env : undefined,
      );
      const [ordinary, isolated] = await cliState.withEnvFileOverrides(
        source === 'env-file' ? env : {},
        () =>
          Promise.all([
            instance.callApi('ordinary', context({ working_dir: root })),
            instance.callApi('isolated', context({ working_dir: workspace.dir })),
          ]),
      );
      expect(http.servers[0].env.GIT_DIR).toBe(env.GIT_DIR);
      expect(ordinary.output).toBe('ok');
      expect(isolated.error).toMatch(/cannot isolate OpenCode/);
      expect(http.create).toHaveBeenCalledTimes(1);
    },
  );
});

describe('cancellation', () => {
  it('avoids startup for calls already aborted', async () => {
    const result = await provider().callApi('hello', undefined, {
      abortSignal: AbortSignal.abort(),
    });
    expect(result.error).toMatch(/aborted before it started/);
    expect(http.startup).not.toHaveBeenCalled();
  });

  it('cancels a queued prompt without waiting for or aborting the active prompt', async () => {
    const instance = provider({ persist_sessions: true });
    const gate = createDeferred<unknown>();
    http.prompt.mockReturnValueOnce(gate.promise);
    const first = instance.callApi('first');
    await vi.waitFor(() => expect(http.prompt).toHaveBeenCalledOnce());
    const controller = new AbortController();
    const second = instance.callApi('second', undefined, { abortSignal: controller.signal });
    await setImmediate();
    controller.abort();
    try {
      expect((await second).error).toMatch(/aborted/);
      expect(http.abort).not.toHaveBeenCalled();
    } finally {
      gate.resolve({ parts: [textPart('first')] });
    }
    expect((await first).output).toBe('first');
    expect(http.prompt).toHaveBeenCalledOnce();
  });

  it('asks the active session to abort, skips history and deletes the session', async () => {
    const controller = new AbortController();
    http.prompt.mockImplementation(() => {
      controller.abort();
      return { info: { id: 'answer', parentID: 'user' }, parts: [textPart('discard')] };
    });
    const result = await provider({ tools: { skill: true }, workspace: 'review', baseUrl }).callApi(
      'hello',
      undefined,
      { abortSignal: controller.signal },
    );
    expect(result.error).toMatch(/aborted/);
    expect(http.abort.mock.calls[0][0].url.href).toBe(baseUrl + '/api/session/session-1/interrupt');
    expect(http.history).not.toHaveBeenCalled();
    expect(http.remove).toHaveBeenCalledOnce();
  });

  it('cancels the history request without aborting a prompt that already answered', async () => {
    const controller = new AbortController();
    http.history.mockImplementation(() => {
      controller.abort();
      return [];
    });
    const result = await provider({ tools: { skill: true } }).callApi('hello', undefined, {
      abortSignal: controller.signal,
    });
    expect(result.error).toMatch(/aborted/);
    expect(http.history.mock.calls[0][0].signal.aborted).toBe(true);
    expect(http.abort).not.toHaveBeenCalled();
  });

  it('reports AbortError from the SDK as cancellation', async () => {
    http.startup.mockRejectedValue(Object.assign(new Error('interrupted'), { name: 'AbortError' }));
    const result = await provider().callApi('hello');
    expect(result.error).toMatch(/aborted/);
  });
});
describe('environment and credential selection', () => {
  it('lets OpenCode resolve model access locally or on an existing server', () => {
    const instances = [
      provider(),
      provider({ provider_id: 'opencode', model: 'guest-model' }),
      provider({ provider_id: 'openai', model: 'saved-login' }),
      provider({ baseUrl }),
    ];
    const readKey = vi.spyOn(instances[0], 'getApiKey');
    expect(checkProviderApiKeys(instances).size).toBe(0);
    expect(readKey).not.toHaveBeenCalled();
  });

  it.each(['true', 'false', 'typo'])(
    'checks a templated API key requirement (%s)',
    async (value) => {
      mockProcessEnv({ OPENCODE_REQUIRE_KEY: value });
      const loaded = loadApiProvider('opencode:sdk', {
        options: {
          config: { provider_id: 'anthropic', apiKeyRequired: '{{env.OPENCODE_REQUIRE_KEY}}' },
        },
      });
      if (value === 'typo') {
        await expect(loaded).rejects.toThrow(/apiKeyRequired/);
        return;
      }
      expect(checkProviderApiKeys([await loaded]).has('ANTHROPIC_API_KEY')).toBe(value === 'true');
    },
  );

  it('still checks the local key when explicitly required', () => {
    const config = { provider_id: 'anthropic', apiKeyRequired: true };
    expect(checkProviderApiKeys([provider(config)])).toEqual(
      new Map([['ANTHROPIC_API_KEY', ['opencode:sdk']]]),
    );
    expect(checkProviderApiKeys([provider(config, { ANTHROPIC_API_KEY: 'key' })]).size).toBe(0);
    expect(checkProviderApiKeys([provider(config, { ANTHROPIC_API_KEY: ' ' })]).size).toBe(1);
  });

  it.each([
    ['openai', 'OPENAI_API_KEY'],
    ['anthropic', 'ANTHROPIC_API_KEY'],
    ['google', 'GOOGLE_API_KEY'],
  ])('uses the winning %s key on Windows and exact spelling on POSIX', (provider_id, key) => {
    const instance = provider(
      { provider_id },
      {
        OPENAI_API_KEY: 'other',
        ANTHROPIC_API_KEY: 'other',
        GOOGLE_API_KEY: 'other',
        [key.toLowerCase()]: 'lowercase',
        [key]: 'uppercase',
      },
    );
    const platform = vi.spyOn(os, 'platform').mockReturnValue('win32');
    expect(instance.getApiKey()).toBe('lowercase');
    platform.mockReturnValue('linux');
    expect(instance.getApiKey()).toBe('uppercase');
  });

  it('falls back to common credentials, ignoring undefined Windows aliases', () => {
    vi.spyOn(os, 'platform').mockReturnValue('win32');
    const instance = provider(
      {},
      { ANTHROPIC_API_KEY: 'fallback', anthropic_api_key: undefined, OPENAI_API_KEY: 'other' },
    );
    expect(instance.getApiKey()).toBe('fallback');
  });

  it.each([undefined, '', 'provider'])(
    'merges Windows file and provider aliases with override %s at spawn',
    async (override) => {
      vi.spyOn(os, 'platform').mockReturnValue('win32');
      mockProcessEnv({
        PATH: undefined,
        Path: 'ambient',
        openai_api_key: undefined,
        OPENAI_API_KEY: 'host',
      });
      const delimiter = path.delimiter;
      Object.defineProperty(path, 'delimiter', { value: ';' });
      onTestFinished(() => {
        Object.defineProperty(path, 'delimiter', { value: delimiter });
      });
      const instance = provider({}, { PATH: override, OPENAI_API_KEY: override });
      await cliState.withEnvFileOverrides({ PATH: 'file', openai_api_key: 'file' }, () => {
        expect(instance.getApiKey({ provider_id: 'openai' })).toBe(
          (override ?? 'file') || undefined,
        );
        return instance.callApi('hello');
      });
      const { env } = http.servers[0];
      const expected = override ?? 'file';
      expect(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH')).toEqual(['Path']);
      expect(env.Path).toBe(
        [path.join(os.homedir(), '.opencode', 'bin'), expected].filter(Boolean).join(';'),
      );
      expect(Object.keys(env).filter((k) => k.toUpperCase() === 'OPENAI_API_KEY')).toEqual([
        'OPENAI_API_KEY',
      ]);
      expect(env.OPENAI_API_KEY).toBe(expected);
      expect(process.env.Path).toBe('ambient');
      expect(process.env.OPENAI_API_KEY).toBe('host');
    },
  );
});

describe('tracing and server ownership', () => {
  it.each([undefined, 'ambient'])(
    'reuses the initial trace and respects an ambient value %s',
    async (ambient) => {
      mockProcessEnv({ OPENCODE_TRACEPARENT: ambient });
      const instance = provider();
      await instance.callApi('one', context({}, traceA));
      await instance.callApi('two', context({}, traceB));
      expect(http.servers.map((s) => s.env.OPENCODE_TRACEPARENT)).toEqual([ambient ?? traceA]);
      expect(process.env.OPENCODE_TRACEPARENT).toBe(ambient);
    },
  );

  it('serializes changed traces through session deletion, then reuses the replacement for identical traces', async () => {
    const instance = provider({ restart_server_per_call: true, port: 0 });
    const gate = createDeferred<boolean>();
    http.remove.mockReturnValueOnce(gate.promise);
    const first = instance.callApi('one', context({}, traceA));
    const second = instance.callApi('two', context({}, traceB));
    await vi.waitFor(() => expect(http.remove).toHaveBeenCalled());
    try {
      expect(http.servers).toHaveLength(1);
      expect(http.servers[0].kill).not.toHaveBeenCalled();
      expect(http.prompt).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve(true);
    }
    await Promise.all([first, second]);
    await instance.callApi('three', context({}, traceB));
    expect(http.servers.map((s) => s.env.OPENCODE_TRACEPARENT)).toEqual([traceA, traceB]);
    const [old, replacement] = http.servers;
    expect(old.kill).toHaveBeenCalled();
    expect(http.prompt.mock.calls.map(([{ url }]) => url.origin)).toEqual([
      old.origin,
      replacement.origin,
      replacement.origin,
    ]);
  });

  it('clears the ambient trace in restart mode and warns once after losing valid context', async () => {
    mockProcessEnv({ OPENCODE_TRACEPARENT: 'ambient' });
    const warn = vi.spyOn(logger, 'warn');
    const warnings = () =>
      warn.mock.calls.filter(([message]) => String(message).includes('no valid trace context'));
    const instance = provider({ restart_server_per_call: true });
    await instance.callApi('one', context({}, traceA));
    expect(warnings()).toHaveLength(0);
    await instance.callApi('two');
    await instance.callApi(
      'three',
      context({}, '00-00000000000000000000000000000000-0000000000000000-00'),
    );
    expect(http.servers.map((s) => s.env.OPENCODE_TRACEPARENT)).toEqual([traceA, undefined]);
    expect(process.env.OPENCODE_TRACEPARENT).toBe('ambient');
    expect(warnings()).toHaveLength(1);
  });

  it.each(['00-short-short-01', 'ff' + traceA.slice(2), traceA.slice(0, -2) + 'zz'])(
    'ignores malformed trace context %s during regular startup',
    async (traceparent) => {
      await provider().callApi('hello', context({}, traceparent));
      expect(http.servers[0].env.OPENCODE_TRACEPARENT).toBeUndefined();
    },
  );

  it.each([
    [{ port: 4096 }, /automatically assigned port/],
    [{ baseUrl }, /baseUrl/],
    [{ persist_sessions: true }, /persist_sessions/],
    [{ session_id: 'id' }, /session_id/],
    [{ parent_session_id: 'id' }, /parent_session_id/],
  ] as const)('rejects restart conflicts %j before startup', async (config, reason) => {
    await expect(
      provider({ ...config, restart_server_per_call: true }).callApi('hello'),
    ).rejects.toThrow(reason);
    expect(http.servers).toHaveLength(0);
  });

  it('warns once when callers ask to stream', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const warnings = () =>
      warn.mock.calls.filter(([message]) => String(message).includes('enable_streaming'));
    const instance = provider();
    await instance.callApi('one');
    expect(warnings()).toHaveLength(0);
    await instance.callApi('two', context({ enable_streaming: true }));
    await instance.callApi('three', context({ enable_streaming: true }));
    expect(warnings()).toHaveLength(1);
  });
});

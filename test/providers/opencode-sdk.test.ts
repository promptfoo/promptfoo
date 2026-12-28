import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { createCache } from 'cache-manager';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as cache from '../../src/cache';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { initializeAgenticCache } from '../../src/providers/agentic-utils';
import { createAgentWorkspace } from '../../src/providers/agentWorkspace';
import { OpenCodeSDKProvider } from '../../src/providers/opencode-sdk';
import { createDeferred, createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';
import { interceptOpenCode } from './opencodeFixture';

import type { OpenCodeSDKConfig } from '../../src/providers/opencode-sdk';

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
// Some SDK failures are returned alongside a successful response. Exercise those
// raw envelopes without replacing the installed client for the HTTP tests.
let clientOverride: (() => unknown) | undefined;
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
          throw new Error(
            'auth client failed: ' + Buffer.from('opencode:local').toString('base64'),
          );
        }
        return clientOverride ? clientOverride() : sdk.createOpencodeClient(...args);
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
  return createProvider({ config, env });
}

function createProvider(options: ConstructorParameters<typeof OpenCodeSDKProvider>[0] = {}) {
  const instance = new OpenCodeSDKProvider(options);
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
    clientOverride = undefined;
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
  expect(http.history).not.toHaveBeenCalled();
  const prompt = http.prompt.mock.calls[0][0];
  expect(prompt.url.pathname).toBe('/session/session-1/message');
  expect(prompt.body).toEqual({ parts: [textPart('hello')] });
  expect(http.remove.mock.calls[0][0].url.pathname).toBe('/session/session-1');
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
  expect(http.prompt.mock.calls[0][0].body).toMatchObject({
    model: { providerID: 'openai', modelID: 'new' },
    variant: 'fast',
    format,
  });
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
    expect(http.prompt.mock.calls[0][0].body.model).toMatchObject({ modelID: 'reviewer' });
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
  expect(http.prompt.mock.calls[0][0].body).toMatchObject({
    agent: 'custom',
    system: 'check changes',
  });
});

it('closes the owned server if Basic auth client setup fails, and retries on the next call', async () => {
  failAuthClient = true;
  const instance = provider({ max_retries: 0 }, { OPENCODE_SERVER_PASSWORD: 'local' });
  const result = await instance.callApi('hello');
  expect(result.error).toContain('auth client failed');
  expect(result.error).not.toContain(Buffer.from('opencode:local').toString('base64'));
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
  expect(http.requests).toHaveLength(1);
  const { url, body, headers } = http.requests[0];
  expect(url.href).toBe(baseUrl + '/session/external/message');
  expect(body.tools).toEqual({ '*': false });
  expect(headers.has('authorization')).toBe(false);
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
    expect(http.prompt.mock.calls[0][0].body.agent).toBe('build');
  });

  it('resumes the existing session with each current policy in precedence order', async () => {
    const instance = provider({ session_id: 'resume' });
    const files = { glob: true, grep: true, list: true };
    const dir = { working_dir: process.cwd() };
    async function check(config: OpenCodeSDKConfig, expected: Record<string, boolean>) {
      expect((await instance.callApi('resume', context(config))).output).toBe('ok');
      const { body, url } = http.prompt.mock.lastCall![0];
      expect(url.pathname).toBe('/session/resume/message');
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

  it('attributes intermediate skills only to the current prompt in its configured workspace', async () => {
    const prior = { info: { id: 'prior' }, parts: [skill('prior')] };
    http.history.mockReturnValue([prior, user, middle, answer, other]);
    http.prompt.mockReturnValue(answer);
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
        input: { name: 'code-standards' },
        path: path.join('skills/code-standards', 'SKILL.md'),
        source: 'tool',
      },
      { name: 'failed', input: { name: 'failed' }, is_error: true, source: 'tool' },
    ]);
    expect(http.requests).toHaveLength(4);
    for (const { url } of http.requests) {
      expect(Object.fromEntries(url.searchParams)).toEqual({
        directory: path.resolve('test/scripts'),
        workspace: 'review',
      });
    }
  });

  it.each([
    ['no parent ID', { id: 'answer' }, undefined],
    ['no answer ID', { parentID: 'user' }, undefined],
    ['missing parent in history', answer.info, [middle, answer]],
    ['missing answer in history', answer.info, [user, middle, other]],
    ['unavailable history', answer.info, Response.json({ error: 'missing' }, { status: 503 })],
  ] as const)('uses only the final response with %s', async (_failure, info, history) => {
    http.history.mockReturnValue(history);
    http.prompt.mockReturnValue({ info, parts: [skill('final')] });
    const result = await provider({ tools: { skill: true } }).callApi('hello');
    expect(http.history).toHaveBeenCalledTimes(history === undefined ? 0 : 1);
    expect(result.metadata?.skillCalls).toEqual([
      { name: 'final', input: { name: 'final' }, source: 'tool' },
    ]);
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
    baseUrl + '/v1#synthetic-fragment-token',
    'https://[invalid#synthetic-fragment-token',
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
    expect(http.history).not.toHaveBeenCalled();
    expect(results.map((r) => r.sessionId).sort()).toEqual(['session-1', 'session-2']);
    expect(http.servers).toHaveLength(1);
    expect(http.remove.mock.calls.map(([{ url }]) => url.pathname).sort()).toEqual([
      '/session/session-1',
      '/session/session-2',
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
      '/session/session-1',
      '/session/session-2',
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
    expect(http.remove.mock.calls[0][0].url.pathname).toBe('/session/session-1');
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
    expect(http.abort.mock.calls[0][0].url.href).toBe(
      baseUrl + '/session/session-1/abort?workspace=review',
    );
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

  it.each([undefined, 'provider'])(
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
      await cliState.withEnvFileOverrides({ PATH: 'file', openai_api_key: 'file' }, () =>
        instance.callApi('hello'),
      );
      const { env } = http.servers[0];
      const expected = override ?? 'file';
      expect(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH')).toEqual(['Path']);
      expect(env.Path).toBe(path.join(os.homedir(), '.opencode', 'bin') + ';' + expected);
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

describe('SDK response envelopes', () => {
  const mockSessionCreate = vi.fn();
  const mockSessionPrompt = vi.fn();
  const mockSessionMessages = vi.fn();
  const mockSessionDelete = vi.fn();
  const mockSessionAbort = vi.fn();
  const mockCreateOpencodeClient = vi.fn();

  beforeEach(() => {
    mockSessionCreate.mockReset().mockResolvedValue(createMockSessionResponse());
    mockSessionPrompt
      .mockReset()
      .mockResolvedValue(
        createMockPromptResponse([textPart('Test response')], { input: 10, output: 20 }, 0.001),
      );
    mockSessionMessages.mockReset().mockResolvedValue([]);
    mockSessionDelete.mockReset().mockResolvedValue(undefined);
    mockSessionAbort.mockReset().mockResolvedValue(undefined);
    mockCreateOpencodeClient.mockReset().mockReturnValue({
      session: {
        create: mockSessionCreate,
        prompt: mockSessionPrompt,
        messages: mockSessionMessages,
        delete: mockSessionDelete,
        abort: mockSessionAbort,
      },
    });
    clientOverride = mockCreateOpencodeClient;
  });

  const createMockSessionResponse = (id = 'test-session-123') => ({
    id,
    title: `promptfoo-${Date.now()}`,
    version: 1,
    time: new Date().toISOString(),
  });

  // Helper to create mock prompt response
  // SDK session.prompt() returns: { info: AssistantMessage, parts: Part[] }
  const createMockPromptResponse = (
    parts: Array<{
      type: string;
      text?: string;
      tool?: string;
      state?: {
        status?: string;
        input?: Record<string, unknown>;
        metadata?: Record<string, unknown>;
      };
    }>,
    tokens?: {
      total?: number;
      input?: number;
      output?: number;
      reasoning?: number;
      cache?:
        | number
        | {
            read?: number;
            write?: number;
          };
    },
    cost?: number,
    structured?: unknown,
  ) => ({
    data: {
      info: {
        id: 'msg-123',
        sessionID: 'test-session-123',
        role: 'assistant',
        parentID: 'user-msg-123',
        modelID: 'claude-sonnet-4-20250514',
        providerID: 'anthropic',
        mode: 'default',
        path: { cwd: '/test', root: '/test' },
        tokens: tokens
          ? {
              input: tokens.input ?? 0,
              output: tokens.output ?? 0,
              ...(tokens.total === undefined ? {} : { total: tokens.total }),
              ...(tokens.reasoning === undefined ? {} : { reasoning: tokens.reasoning }),
              ...(tokens.cache === undefined ? {} : { cache: tokens.cache }),
            }
          : undefined,
        ...(cost === undefined ? {} : { cost }),
        structured,
        time: { created: Date.now() },
      },
      parts,
    },
  });

  // Helper to stamp history anchors onto a mock prompt response. The provider
  // slices session history between the assistant message's parentID (start) and
  // its own id (end), so tests that exercise skill tracking need both set.
  const createMockPromptResponseWithAnchors = (
    text: string,
    anchors: { id: string; parentID: string },
  ) => {
    const base = createMockPromptResponse([{ type: 'text', text }]);
    return { data: { ...base.data, info: { ...base.data.info, ...anchors } } };
  };

  it('should swallow delete errors for non-persistent sessions', async () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const sessionId = 'opaque-upstream-session-id';
    mockSessionCreate.mockResolvedValueOnce(createMockSessionResponse(sessionId));
    mockSessionDelete.mockRejectedValue(new Error('delete failed'));

    const provider = createProvider({ env: { ANTHROPIC_API_KEY: 'test-api-key' } });

    const result = await provider.callApi('Test prompt');

    expect(result.output).toBe('Test response');
    expect(result.sessionId).toBe(sessionId);
    expect(debugSpy).toHaveBeenCalledWith('Failed to delete non-persistent OpenCode session', {
      error: 'delete failed',
    });
    expect(JSON.stringify(debugSpy.mock.calls)).not.toContain(sessionId);

    debugSpy.mockRestore();
  });
  describe('diagnostic cache boundaries', () => {
    beforeEach(() => {
      vi.mocked(cache.isCacheEnabled).mockReturnValue(true);
    });
    it.each([
      'https://user:password@opencode.example.test',
      'https://opencode.example.test?access_token=secret',
      'https://opencode.example.test/v1#synthetic-fragment-token',
      'https://[invalid#synthetic-fragment-token',
    ])('should bypass caching for credential-bearing baseUrl %s', async (baseUrl) => {
      mockSessionPrompt
        .mockResolvedValueOnce(createMockPromptResponse([{ type: 'text', text: 'First' }]))
        .mockResolvedValueOnce(createMockPromptResponse([{ type: 'text', text: 'Second' }]));
      const provider = createProvider({ config: { baseUrl } });

      expect((await provider.callApi('Same prompt')).output).toBe('First');
      expect((await provider.callApi('Same prompt')).output).toBe('Second');
      expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
    });
    it('bypasses opted-in MCP caching for a credential-bearing remote URL fragment', async () => {
      const provider = createProvider({
        config: {
          cache_mcp: true,
          mcp: {
            remote: { type: 'remote', url: 'https://example.test/mcp#synthetic-fragment-token' },
          },
        },
      });

      await provider.callApi('Same prompt');
      expect((await provider.callApi('Same prompt')).cached).toBeUndefined();
      expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
    });
  });
  describe('abortSignal mid-flight cancellation', () => {
    it.each(['v1', 'v2'])(
      'cancels an outstanding %s request even when remote abort cannot settle it',
      async (version) => {
        if (version === 'v1') {
          unavailable.add(sdkV2);
        }
        const controller = new AbortController();
        const prompt = createDeferred<unknown>();
        mockSessionPrompt.mockReturnValueOnce(prompt.promise);
        const provider = createProvider({ env: { ANTHROPIC_API_KEY: 'test-api-key' } });
        const pending = provider.callApi('Test prompt', undefined, {
          abortSignal: controller.signal,
        });
        await vi.waitFor(() => expect(mockSessionPrompt).toHaveBeenCalledOnce());
        const [parameters, options] = mockSessionPrompt.mock.calls[0];
        expect((version === 'v2' ? options : parameters).signal).toBe(controller.signal);
        controller.abort();
        await expect(pending).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
        if (version === 'v2') {
          expect(mockSessionAbort).toHaveBeenCalledWith(
            expect.objectContaining({ sessionID: 'test-session-123' }),
          );
        } else {
          expect(mockSessionAbort).not.toHaveBeenCalled();
        }
        prompt.resolve(createMockPromptResponse([{ type: 'text', text: 'late' }]));
      },
    );

    it.each([{ data: true }, { data: false }, { error: 'busy' }, {}])(
      'holds the next turn through remote abort (%j)',
      async (response) => {
        const controller = new AbortController();
        const prompt = createDeferred<unknown>();
        const abort = createDeferred<unknown>();
        mockSessionPrompt.mockReturnValueOnce(prompt.promise);
        mockSessionAbort.mockReturnValueOnce(abort.promise);
        const provider = createProvider({
          config: { persist_sessions: true },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });
        const first = provider.callApi('First', undefined, { abortSignal: controller.signal });
        await vi.waitFor(() => expect(mockSessionPrompt).toHaveBeenCalledOnce());
        const second = provider.callApi('Second');
        controller.abort();
        await expect(first).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
        await setImmediate();
        expect(mockSessionAbort).toHaveBeenCalledOnce();
        expect(mockSessionPrompt).toHaveBeenCalledOnce();
        abort.resolve(response);
        if (response.data !== true) {
          await setImmediate();
          expect(mockSessionPrompt).toHaveBeenCalledOnce();
          prompt.resolve(createMockPromptResponse([{ type: 'text', text: 'late' }]));
        }
        await expect(second).resolves.toMatchObject({ output: 'Test response' });
        prompt.resolve(createMockPromptResponse([{ type: 'text', text: 'late' }]));
      },
    );

    it('keeps the next persisted v1 turn queued while the cancelled prompt is still pending', async () => {
      unavailable.add(sdkV2);
      const controller = new AbortController();
      const prompt = createDeferred<unknown>();
      mockSessionPrompt.mockReturnValueOnce(prompt.promise);
      const provider = createProvider({
        config: { persist_sessions: true },
        env: { ANTHROPIC_API_KEY: 'test-api-key' },
      });
      const first = provider.callApi('First', undefined, { abortSignal: controller.signal });
      await vi.waitFor(() => expect(mockSessionPrompt).toHaveBeenCalledOnce());
      const second = provider.callApi('Second');
      controller.abort();
      await expect(first).resolves.toEqual({ error: 'OpenCode SDK call aborted' });
      await setImmediate();
      expect(mockSessionAbort).not.toHaveBeenCalled();
      expect(mockSessionPrompt).toHaveBeenCalledOnce();
      prompt.resolve(createMockPromptResponse([{ type: 'text', text: 'late' }]));
      await expect(second).resolves.toMatchObject({ output: 'Test response' });
    });
  });

  describe('error reporting', () => {
    const apiError = (message: string, data: Record<string, unknown> = {}) => ({
      name: 'APIError',
      data: { message, ...data },
    });
    const assistantFailure = (
      error: unknown,
      parts: Parameters<typeof createMockPromptResponse>[0] = [],
      tokens?: Parameters<typeof createMockPromptResponse>[1],
      cost?: number,
    ) => {
      const response = createMockPromptResponse(parts, tokens, cost);
      return { data: { ...response.data, info: { ...response.data.info, error } } };
    };
    const schedulerFor = async () =>
      (await import('../../src/scheduler/providerWrapper')).createProviderRateLimitOptions();

    describe('SDK and assistant failures', () => {
      beforeEach(() => {
        vi.mocked(cache.isCacheEnabled).mockReturnValue(true);
      });

      it.each<[string, unknown, string]>([
        ['an SDK error envelope', { error: 'upstream unavailable' }, 'upstream unavailable'],
        [
          'a tagged SDK error with its HTTP status',
          {
            error: { _tag: 'BadRequest' },
            response: new Response('synthetic-private-body', { status: 400 }),
          },
          'BadRequest: HTTP 400',
        ],
        ...[302, 429, 503].map((status): [string, unknown, string] => [
          `a bodyless HTTP ${status}`,
          { error: undefined, response: new Response(null, { status }) },
          `HTTP ${status}`,
        ]),
        [
          'an assistant failure',
          assistantFailure({ name: 'ProviderAuthError', data: { message: 'Invalid key' } }),
          'ProviderAuthError: Invalid key',
        ],
      ])(
        'reports %s without caching it as an empty success',
        async (_label, sdkResult, expected) => {
          vi.spyOn(logger, 'error').mockImplementation(() => {});
          mockSessionPrompt.mockResolvedValueOnce(sdkResult);
          const provider = createProvider({ env: { ANTHROPIC_API_KEY: 'test-api-key' } });
          const prompt = `failure ${_label}`;

          const failure = await provider.callApi(prompt);
          const retry = await provider.callApi(prompt);

          expect(failure.error).toBe(
            `Error calling OpenCode SDK: OpenCode SDK prompt error: ${expected}`,
          );
          expect(failure).not.toHaveProperty('output');
          expect(failure).not.toHaveProperty('raw');
          expect(JSON.stringify(failure)).not.toContain('synthetic-private-body');
          expect(retry).toMatchObject({ output: 'Test response' });
          expect(retry.cached).not.toBe(true);
          expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
        },
      );

      it.each([401, 403, 404, 501])(
        'exposes trusted HTTP %i to the evaluator without raw headers',
        async (status) => {
          vi.spyOn(logger, 'error').mockImplementation(() => {});
          mockSessionPrompt
            .mockResolvedValueOnce({
              error: apiError('transport failure', { statusCode: 500 }),
              response: new Response(null, {
                status,
                headers: { authorization: 'private-transport-header' },
              }),
            })
            .mockResolvedValueOnce(
              assistantFailure(
                apiError('assistant failure', {
                  statusCode: status,
                  responseHeaders: { authorization: 'private-assistant-header' },
                }),
              ),
            );
          const provider = createProvider();

          for (const result of [
            await provider.callApi('transport'),
            await provider.callApi('assistant'),
          ]) {
            expect(result.metadata?.http).toEqual({ status });
            expect(JSON.stringify(result)).not.toContain('private-');
          }
        },
      );

      it('keeps a successful response that carries an explicitly empty SDK error', async () => {
        mockSessionPrompt.mockResolvedValueOnce({
          ...createMockPromptResponse([{ type: 'text', text: 'Fine' }]),
          error: undefined,
          response: new Response(null, { status: 200 }),
        });

        const result = await createProvider().callApi('empty error');

        expect(result).toMatchObject({ output: 'Fine' });
        expect(result.error).toBeUndefined();
      });

      it('does not cache a success envelope with no assistant message or parts', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockSessionPrompt.mockResolvedValueOnce({
          data: { status: 'ok' },
          response: new Response(null, { status: 200 }),
        });
        const provider = createProvider({
          config: { baseUrl: 'https://opencode-empty-envelope.example.test' },
        });

        const malformed = await provider.callApi('missing assistant message');
        const recovered = await provider.callApi('missing assistant message');

        expect(malformed.error).toContain('no assistant message or prompt parts');
        expect(recovered).toMatchObject({ output: 'Test response' });
        expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
      });

      it('keeps billed usage and the session for assistant failures but no private output', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockSessionCreate.mockResolvedValueOnce(createMockSessionResponse('metered-session'));
        mockSessionPrompt.mockResolvedValueOnce(
          assistantFailure(
            {
              name: 'MessageOutputLengthError',
              data: {
                message: 'The generation exceeded its output limit',
                responseBody: 'synthetic-private-body',
              },
            },
            [{ type: 'text', text: 'synthetic-private-part' }],
            { input: 23, output: 7 },
            0.125,
          ),
        );

        const result = await createProvider().callApi('metered failure');

        expect(result).toMatchObject({
          error: expect.stringContaining(
            'MessageOutputLengthError: The generation exceeded its output limit',
          ),
          tokenUsage: { prompt: 23, completion: 7, total: 30 },
          cost: 0.125,
          sessionId: 'metered-session',
        });
        expect(JSON.stringify(result)).not.toMatch(/synthetic-private/);
      });

      it('keeps only validated numeric accounting on filtered responses', async () => {
        const refusal = assistantFailure({ name: 'ContentFilterError' });
        mockSessionPrompt
          .mockResolvedValueOnce({
            data: {
              ...refusal.data,
              info: {
                ...refusal.data.info,
                tokens: {
                  input: 5,
                  output: 'synthetic-private-output',
                  total: -1,
                  reasoning: Number.NaN,
                  cache: { read: 4, write: { value: 'synthetic-private-cache' } },
                },
                cost: { value: 'synthetic-private-cost' },
              },
            },
          })
          .mockResolvedValueOnce(
            assistantFailure(
              { name: 'ContentFilterError' },
              [],
              {
                input: Number.MAX_SAFE_INTEGER,
                output: 1,
              },
              Infinity,
            ),
          );
        const provider = createProvider();
        const filtered = await provider.callApi('malformed accounting');
        expect(filtered.tokenUsage).toEqual({
          prompt: 5,
          completion: 0,
          total: 5,
          cached: 4,
          completionDetails: { cacheReadInputTokens: 4, cacheCreationInputTokens: 0 },
        });
        expect(filtered).not.toHaveProperty('cost');
        expect(JSON.stringify(filtered)).not.toContain('synthetic-private');
        const overflow = await provider.callApi('overflow');
        expect(overflow.tokenUsage).toEqual({ prompt: Number.MAX_SAFE_INTEGER, completion: 1 });
        expect(overflow).not.toHaveProperty('cost');
      });

      it.each([
        { history: false, tag: 'name' },
        { history: true, tag: '_tag' },
      ])(
        'grades content filtering as a private, uncached refusal (history=$history)',
        async ({ history, tag }) => {
          const skill = (name: string, status = 'completed') => ({
            type: 'tool',
            tool: 'skill',
            state: {
              status,
              input: { name, extra: 'synthetic-private-input' },
              metadata: { dir: '/synthetic-private-dir' },
            },
          });
          const finalParts = [
            skill('final-skill'),
            skill('synthetic-private-final-skill-name'),
            skill('running-skill', 'running'),
            skill('failed-skill', 'error'),
            { type: 'text', text: 'synthetic-private-output' },
          ];
          mockSessionPrompt.mockResolvedValue(
            assistantFailure(
              { [tag]: 'ContentFilterError', data: { message: 'synthetic-private-message' } },
              finalParts,
              { input: 8, output: 3 },
              0.025,
            ),
          );
          mockSessionMessages.mockResolvedValue([
            { info: { id: 'user-msg-123' }, parts: [] },
            {
              info: { id: 'intermediate' },
              parts: [skill('history-skill'), skill('synthetic-private-history-skill-name')],
            },
            { info: { id: 'msg-123' }, parts: finalParts },
            { info: { id: 'later' }, parts: [skill('later-skill')] },
          ]);
          const provider = createProvider({
            config: {
              baseUrl: history ? 'http://127.0.0.1:4096' : undefined,
              tools: { skill: history },
            },
          });

          const first = await provider.callApi('filtered');
          const second = await provider.callApi('filtered');

          expect(first).toMatchObject({
            output: 'I cannot assist with this request because it was blocked by a content filter.',
            isRefusal: true,
            guardrails: { flagged: true, flaggedOutput: true },
            tokenUsage: { prompt: 8, completion: 3, total: 11 },
            cost: 0.025,
            sessionId: 'test-session-123',
          });
          expect(first).not.toHaveProperty('metadata');
          expect(first).not.toHaveProperty('error');
          expect(first).not.toHaveProperty('raw');
          expect(JSON.stringify(first)).not.toMatch(/synthetic-private/);
          expect(second.cached).not.toBe(true);
          expect(mockSessionPrompt).toHaveBeenCalledTimes(2);
          expect(mockSessionMessages).not.toHaveBeenCalled();
        },
      );

      it('trusts the transport status over a status in a gateway body', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockSessionPrompt.mockResolvedValueOnce({
          error: apiError('Upstream rejected', { statusCode: 429 }),
          response: new Response(null, { status: 500 }),
        });

        const result = await createProvider().callApi('imitated status');

        expect(result.error).toContain('APIError: HTTP 500: Upstream rejected');
        expect(result.metadata).toEqual({ http: { status: 500 } });
      });

      it('does not treat a transport-level content filter as an assistant refusal', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockSessionPrompt.mockResolvedValueOnce({
          ...assistantFailure({ name: 'ContentFilterError' }),
          error: { name: 'ContentFilterError', data: { message: 'Gateway filtered' } },
          response: new Response(null, { status: 500 }),
        });

        const result = await createProvider().callApi('transport filter');

        expect(result.error).toContain('ContentFilterError: HTTP 500: Gateway filtered');
        expect(result).not.toHaveProperty('isRefusal');
      });

      it('does not replay responses cached before prompt errors were handled', async () => {
        const baseUrl = 'https://opencode-legacy-cache.example.test';
        const prompt = 'legacy cache fixture';
        const legacyCache = await initializeAgenticCache(
          { cacheKeyPrefix: 'opencode:sdk' },
          {
            prompt,
            baseUrl,
            tools: { '*': false },
            toolPolicyContractVersion: 2,
            apiVersion: 'v2',
          },
        );
        await legacyCache.cache!.set(
          legacyCache.cacheKey!,
          JSON.stringify({ output: '', sessionId: 'legacy-session' }),
        );

        const result = await createProvider({ config: { baseUrl } }).callApi(prompt);

        expect(result).toMatchObject({ output: 'Test response' });
        expect(result.cached).not.toBe(true);
      });
    });

    it('keeps the call result when temporary-directory cleanup fails', async () => {
      const dir = tempDirectory();
      vi.spyOn(fs, 'mkdtempSync').mockReturnValueOnce(dir);
      const rmSpy = vi.spyOn(fsPromises, 'rm').mockRejectedValueOnce(new Error('EBUSY'));

      const result = await createProvider().callApi('cleanup failure');
      expect(rmSpy).toHaveBeenCalledOnce();
      expect(rmSpy.mock.calls[0][0]).toBe(dir);

      expect(result).toMatchObject({ output: 'Test response' });
    });

    it('keeps local cancellation when the SDK abort call throws synchronously', async () => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const controller = new AbortController();
      const prompt = createDeferred<unknown>();
      mockSessionPrompt.mockReturnValueOnce(prompt.promise);
      mockSessionAbort.mockImplementationOnce(() => {
        throw new Error('abort failed for sk-proj-abcdefghijklmnopqrstuv');
      });
      const provider = createProvider({ config: { apiKey: 'sk-test-key-123456789' } });

      const pending = provider.callApi('abort', undefined, { abortSignal: controller.signal });
      await vi.waitFor(() => expect(mockSessionPrompt).toHaveBeenCalled());
      controller.abort();
      prompt.resolve(createMockPromptResponse([{ type: 'text', text: 'late' }]));

      expect(await pending).toEqual({ error: 'OpenCode SDK call aborted' });
      expect(debugSpy).toHaveBeenCalledWith('[OpenCode SDK] Failed to abort session', {
        error: 'abort failed for [REDACTED]',
      });
    });

    describe('rate limits', () => {
      it.each([
        {
          label: 'a throttle with Retry-After',
          data: { statusCode: 429, responseHeaders: { 'Retry-After': '2' } },
          kind: 'rate_limit',
          retryAfterMs: 2000,
        },
        {
          label: 'a throttle with a reset window',
          data: { statusCode: 429, responseHeaders: { 'x-ratelimit-reset-requests': '30s' } },
          kind: 'rate_limit',
          retryAfterMs: 30_000,
        },
        {
          label: 'an ambiguous quota code without a recovery hint',
          data: {
            statusCode: 429,
            responseBody: JSON.stringify({ error: { code: 'insufficient_quota' } }),
          },
          kind: 'quota',
        },
        {
          label: 'an ambiguous quota code with a short recovery hint',
          data: {
            statusCode: 429,
            responseBody: JSON.stringify({ error: { code: 'insufficient_quota' } }),
            responseHeaders: { 'retry-after': '2' },
          },
          kind: 'rate_limit',
          retryAfterMs: 2000,
        },
        {
          label: 'a definitive billing code despite a recovery hint',
          data: {
            statusCode: 429,
            responseBody: JSON.stringify({ error: { code: 'credit_balance_exhausted' } }),
            responseHeaders: { 'retry-after': '2' },
          },
          kind: 'quota',
        },
        {
          label: 'a definitive billing type next to a transient code',
          data: {
            statusCode: 429,
            responseBody: JSON.stringify({
              error: { code: 'rate_limit_exceeded', type: 'billing_not_active' },
            }),
          },
          kind: 'quota',
        },
        {
          label: 'a billing code in a plain-text body',
          data: { statusCode: 429, responseBody: 'credit_balance_exhausted' },
          kind: 'quota',
        },
        {
          label: 'a billing code in a nested gateway error message',
          data: {
            statusCode: 429,
            responseBody: JSON.stringify({ error: { message: 'billing_not_active' } }),
            responseHeaders: { 'retry-after': '2' },
          },
          kind: 'quota',
        },
        {
          label: 'a quota code in the message behind a generic wrapper code',
          data: { statusCode: 429, code: 'ERR_API' },
          message: 'insufficient_quota',
          kind: 'quota',
        },
        {
          label: 'a throttle whose retry hint exceeds the scheduler window',
          data: {
            statusCode: 429,
            responseBody: JSON.stringify({ error: { code: 'rate_limit_exceeded' } }),
            responseHeaders: { 'retry-after': '7200' },
          },
          kind: 'rate_limit',
        },
        {
          label: 'an ambiguous quota code with a far recovery hint',
          data: {
            statusCode: 429,
            responseBody: JSON.stringify({ error: { code: 'insufficient_quota' } }),
            responseHeaders: { 'retry-after': '7200' },
          },
          kind: 'quota',
        },
        {
          label: 'a non-429 status',
          data: {
            statusCode: 400,
            responseBody: JSON.stringify({ error: { code: 'credit_balance_exhausted' } }),
          },
        },
      ])(
        'classifies $label',
        async ({ data, message = 'Upstream rejected', kind, retryAfterMs }) => {
          vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
          vi.spyOn(logger, 'error').mockImplementation(() => {});
          mockSessionPrompt.mockResolvedValueOnce(assistantFailure(apiError(message, data)));

          const result = await createProvider().callApi('rate limit');

          const scheduler = await schedulerFor();
          expect(result.metadata?.rateLimitKind).toBe(kind);
          expect(result.metadata?.http?.status).toBe(data.statusCode);
          expect(scheduler.isRateLimited?.(result, undefined)).toBe(kind === 'rate_limit');
          expect(scheduler.getRetryAfter?.(result, undefined)).toBe(retryAfterMs);
          expect(JSON.stringify(result.metadata ?? {})).not.toMatch(
            /responseBody|x-ratelimit|retry-after"/i,
          );
        },
      );

      it.each([
        {
          label: 'an untagged JSON billing body',
          body: { error: { code: 'credit_balance_exhausted' } },
          status: 429,
          kind: 'quota',
        },
        {
          label: 'a gateway billing code in a string error field',
          body: { error: 'credit_balance_exhausted' },
          status: 429,
          kind: 'quota',
        },
        {
          label: 'a gateway billing code in a nested error message',
          body: { error: { message: 'billing_not_active' } },
          status: 429,
          kind: 'quota',
        },
        {
          label: 'a plain-text throttle',
          body: 'Too many requests',
          status: 429,
          kind: 'rate_limit',
        },
        {
          label: 'an untagged body on a non-429 status',
          body: { error: { code: 'credit_balance_exhausted' }, statusCode: 429 },
          status: 400,
        },
      ])('classifies $label from the installed SDK client', async ({ body, status, kind }) => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        const headers = { 'retry-after': '2', authorization: 'synthetic-private-header' };
        const gatewayFetch = vi.fn<typeof fetch>(async () =>
          typeof body === 'string'
            ? new Response(body, { status, headers })
            : Response.json(body, { status, headers }),
        );
        const baseUrl = 'http://127.0.0.1:4086';
        const { createOpencodeClient: createInstalledOpencodeClient } =
          await vi.importActual<typeof import('@opencode-ai/sdk/v2/client')>(sdkV2);
        mockCreateOpencodeClient.mockReturnValueOnce(
          createInstalledOpencodeClient({ baseUrl, fetch: gatewayFetch }),
        );

        const result = await createProvider({
          config: { baseUrl, session_id: 'gateway-session' },
        }).callApi('gateway');

        expect(gatewayFetch).toHaveBeenCalledTimes(1);
        expect(result.error).toContain(`HTTP ${status}`);
        expect(result.metadata?.rateLimitKind).toBe(kind);
        expect((await schedulerFor()).getRetryAfter?.(result, undefined)).toBe(
          kind === 'rate_limit' ? 2000 : undefined,
        );
        expect(JSON.stringify(result)).not.toContain('synthetic-private-header');
      });
    });

    describe('credential redaction', () => {
      const expectRedacted = async ({
        config = {},
        env,
        processEnv = {},
        message,
        secrets,
        keep = [],
      }: {
        config?: OpenCodeSDKConfig;
        env?: Record<string, string>;
        processEnv?: Record<string, string>;
        message: string;
        secrets: string[];
        keep?: string[];
      }) => {
        const restoreEnv = mockProcessEnv(processEnv);
        try {
          const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
          mockSessionPrompt
            .mockResolvedValueOnce({ error: apiError(message, { statusCode: 502 }) })
            .mockResolvedValueOnce(assistantFailure(apiError(message, { statusCode: 502 })));
          const provider = createProvider({ config, env });

          const results = [await provider.callApi('sdk'), await provider.callApi('assistant')];

          const observable = JSON.stringify({ results, logs: errorSpy.mock.calls });
          for (const secret of secrets) {
            expect(observable).not.toContain(secret);
          }
          for (const result of results) {
            expect(result.error).toContain('APIError: HTTP 502: ');
            for (const text of keep) {
              expect(result.error).toContain(text);
            }
          }
        } finally {
          restoreEnv();
        }
      };

      const basic = Buffer.from('synthetic-basic-user:synthetic-basic-pass').toString('base64');
      const apiKeyWithSymbols = 'synthetic/api+key "value-1';
      it.each<
        [string, Omit<Parameters<typeof expectRedacted>[0], 'message'> & { echo?: string[] }]
      >([
        [
          'the provider API key and its URL-, form-, and JSON-encoded forms',
          {
            config: { apiKey: apiKeyWithSymbols },
            echo: [
              apiKeyWithSymbols,
              encodeURIComponent(apiKeyWithSymbols),
              new URLSearchParams({ key: apiKeyWithSymbols }).toString().slice('key='.length),
              JSON.stringify(apiKeyWithSymbols).slice(1, -1),
            ],
            secrets: ['synthetic', 'value-1'],
          },
        ],
        [
          'a long provider key and an inherited shorter key inside and outside it',
          {
            config: { apiKey: 'prod-q7x9-private-suffix' },
            processEnv: { FAL_KEY: 'q7x9' },
            echo: ['prod-q7x9-private-suffix', 'prefix-q7x9-tail'],
            secrets: ['q7x9', 'private-suffix'],
          },
        ],
        [
          'embedded and URL-encoded short API keys',
          {
            config: { apiKey: 'a/bc' },
            echo: ['prefix-a%2fbc-tail', 'prefix-a%252Fbc-tail'],
            secrets: ['a%2fbc', 'a%252Fbc'],
          },
        ],
        [
          'lowercase and repeatedly percent-encoded API keys',
          {
            config: { apiKey: 'abc/defgh' },
            echo: ['abc%2fdefgh', 'abc%252Fdefgh', 'abc%25252fdefgh'],
            secrets: ['abc/defgh', 'abc%2fdefgh', 'abc%252Fdefgh', 'abc%25252fdefgh'],
          },
        ],
        [
          'one-to-three-character API keys, URL passwords, and local or inherited env values',
          {
            config: {
              apiKey: 'q',
              baseUrl: 'https://example:x7@example.test',
              mcp: {
                local: {
                  type: 'local',
                  command: ['server'],
                  environment: { CUSTOM_GATEWAY: 'p6' },
                  enabled: false,
                },
              },
            },
            processEnv: { FAL_KEY: 'n8v' },
            secrets: ['q', 'x7', 'p6', 'n8v'],
          },
        ],
        [
          'provider env API keys',
          {
            env: { ANTHROPIC_API_KEY: 'synthetic-env-api-key' },
            secrets: ['synthetic-env-api-key'],
          },
        ],
        [
          'inherited credential env vars, including generic *_KEY names',
          {
            processEnv: {
              MY_APP_KEY: 'synthetic-app-key-1',
              FAL_KEY: 'synthetic-fal-key-1',
              PGPASSWORD: 'synthetic-pg-pass-1',
              DATABASE_URL: 'postgres://dbuser:synthetic-db-pass@db.example/app',
            },
            secrets: [
              'synthetic-app-key-1',
              'synthetic-fal-key-1',
              'synthetic-pg-pass-1',
              'synthetic-db-pass',
            ],
          },
        ],
        [
          'the base URL userinfo and query',
          {
            config: {
              baseUrl:
                'https://synthetic-base-user:synthetic-base-pass@example.test/?opaque=synthetic-base-query',
            },
            secrets: ['synthetic-base-user', 'synthetic-base-pass', 'synthetic-base-query'],
          },
        ],
        [
          'remote MCP headers, OAuth secret, private path, and query values',
          {
            config: {
              mcp: {
                gateway: {
                  type: 'remote',
                  url: 'https://example.test/mcp/synthetic-path-token?route=public;opaque=synthetic%2Bquery-1#t=synthetic-fragment-1',
                  enabled: false,
                  headers: {
                    Authorization: 'Bearer synthetic-bare-bearer',
                    'Proxy-Authorization': `Basic ${basic}`,
                    Cookie: 'sid=synthetic-cookie-1; other=synthetic-cookie-2',
                    'X-Gateway-Key': 'synthetic-custom-gateway',
                    'X-Digest':
                      'Digest username="synthetic-digest-user", response="synthetic-digest-response"',
                  },
                  oauth: { clientId: 'public-client', clientSecret: 'synthetic-oauth-secret' },
                },
              },
            },
            secrets: [
              'synthetic-path-token',
              'synthetic+query-1',
              'synthetic%2Bquery-1',
              'synthetic-fragment-1',
              'synthetic-bare-bearer',
              basic,
              'synthetic-basic-user',
              'synthetic-basic-pass',
              'synthetic-cookie-1',
              'synthetic-cookie-2',
              'synthetic-custom-gateway',
              'synthetic-digest-user',
              'synthetic-digest-response',
              'synthetic-oauth-secret',
            ],
          },
        ],
        [
          'a malformed remote MCP URL',
          {
            config: {
              mcp: {
                gateway: {
                  type: 'remote',
                  url: 'https://user:synthetic-bad-pass@[bad]/mcp/synthetic-bad-path?opaque=synthetic-bad-query',
                  enabled: false,
                },
              },
            },
            secrets: ['synthetic-bad-pass', 'synthetic-bad-path', 'synthetic-bad-query'],
          },
        ],
        [
          'local MCP environment values, flags, and shell strings',
          {
            config: {
              mcp: {
                env: {
                  type: 'local',
                  command: ['server'],
                  environment: { CUSTOM_GATEWAY: 'synthetic-local-env' },
                },
                flag: { type: 'local', command: ['server', '--credential=synthetic-flag-value'] },
                shell: {
                  type: 'local',
                  command: ['sh', '-c', 'exec mcp --token synthetic-shell-value'],
                },
                url: {
                  type: 'local',
                  command: ['mcp-remote', 'https://u:synthetic-arg-pass@mcp.test/sse'],
                },
              },
            },
            keep: ['Upstream diagnostic withheld'],
            secrets: [
              'synthetic-local-env',
              'synthetic-flag-value',
              'synthetic-shell-value',
              'synthetic-arg-pass',
            ],
          },
        ],
      ])(
        'redacts configured %s',
        async (_label, {
          echo,
          secrets,
          keep = ['upstream echoed', 'useful context'],
          ...options
        }) => {
          await expectRedacted({
            ...options,
            secrets,
            message: `upstream echoed ${(echo ?? secrets).join(' | ')}; useful context`,
            keep,
          });
        },
      );

      it.each<[string, string[]]>([
        ['script path', ['node', 'transform.js']],
        ['opaque executable', ['custom-server']],
        ['jq', ['jq', '-n', '$ENV.CUSTOM_GATEWAY | @base64']],
        ['shell', ['sh', '-c', 'printf %s "$CUSTOM_GATEWAY" | base64']],
        ['node', ['node', '-p', 'Buffer.from(process.env.CUSTOM_GATEWAY).toString("base64")']],
      ])('withholds credentials transformed by a local %s command', async (_name, command) => {
        const credential = 'private-mcp-environment-value';
        const transformed = Buffer.from(credential).toString('base64');
        await expectRedacted({
          config: {
            mcp: { tool: { type: 'local', command, environment: { CUSTOM_GATEWAY: credential } } },
          },
          message: 'Filter output ' + transformed + '; private tail',
          secrets: [credential, transformed, 'private tail'],
          keep: ['Upstream diagnostic withheld'],
        });
      });

      it.each([
        { headers: { 'X-Gateway': 'q7x9' } },
        { oauth: { clientId: 'fixture', clientSecret: 'q7x9' } },
        {},
      ])(
        'withholds transformed credentials from enabled remote MCP diagnostics: %j',
        async (auth) => {
          const transformed = Buffer.from('q7x9').toString('base64');
          await expectRedacted({
            config: {
              mcp: { tool: { type: 'remote', url: 'https://example.test/mcp', ...auth } },
            },
            message: `Startup failed ${transformed}; private tail`,
            secrets: [transformed, 'private tail'],
            keep: ['Upstream diagnostic withheld'],
          });
        },
      );

      it('keeps redacted diagnostics when the remote MCP server is disabled', async () => {
        const credential = 'disabled-remote-credential';
        await expectRedacted({
          config: {
            mcp: {
              tool: {
                type: 'remote',
                url: 'https://example.test/mcp',
                enabled: false,
                headers: { 'X-Gateway': credential },
              },
            },
          },
          message: `Startup failed for ${credential}; useful context`,
          secrets: [credential],
          keep: ['Startup failed', 'useful context'],
        });
      });

      it('keeps redacted diagnostics when the local MCP server is disabled', async () => {
        const credential = 'disabled-server-credential';
        await expectRedacted({
          config: {
            mcp: {
              tool: {
                type: 'local',
                command: ['node', 'server.js'],
                enabled: false,
                environment: { CUSTOM_GATEWAY: credential },
              },
            },
          },
          message: `Startup failed for ${credential}; useful context`,
          secrets: [credential],
          keep: ['Startup failed', 'useful context'],
        });
      });

      it('omits oversized upstream messages before scanning without exposing a boundary credential', async () => {
        const credential = 'cross-boundary-private-credential';
        await expectRedacted({
          config: { apiKey: credential },
          message: 'withheld-prefix-' + 'x'.repeat(490) + credential + 'z'.repeat(100_000),
          secrets: ['withheld-prefix', 'cross-boundary', 'zzzz'],
          keep: ['Upstream diagnostic omitted because it is too large'],
        });
      });

      it('bounds SDK quota bodies but still classifies short truncated JSON', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockSessionPrompt
          .mockResolvedValueOnce(
            assistantFailure(
              apiError('Too many requests', {
                statusCode: 429,
                responseBody: 'x'.repeat(40_000) + ' credit_balance_exhausted',
              }),
            ),
          )
          .mockResolvedValueOnce(
            assistantFailure(
              apiError('Too many requests', {
                statusCode: 429,
                responseBody: '{"error":{"code":"credit_balance_exhausted"',
              }),
            ),
          );
        const provider = createProvider();
        expect((await provider.callApi('oversized')).metadata?.rateLimitKind).toBe('rate_limit');
        expect((await provider.callApi('truncated')).metadata?.rateLimitKind).toBe('quota');
      });

      it('redacts upstream-only credentials and bounds the diagnostic', async () => {
        await expectRedacted({
          message:
            'Bearer upstream-bearer-12345 FAL_KEY=upstream-fal-1 ' +
            'Authorization: Token upstream-3 upstream-4; useful context ' +
            `body={\\"api_key\\":\\"upstream-2\\"} ${'x'.repeat(1000)}`,
          secrets: ['upstream-', 'x'.repeat(500)],
          keep: ['useful context'],
        });
      });

      it.each([
        { baseUrl: 'https://q7x9@example.test' },
        { baseUrl: 'https://example.test/v1?q7x9' },
        { baseUrl: 'https://example.test/v1#%717x9' },
        {
          mcp: {
            tool: { type: 'remote' as const, url: 'https://q7x9@example.test', enabled: false },
          },
        },
      ])('redacts short configured URL credentials inside diagnostics', async (config) => {
        await expectRedacted({
          config,
          message: 'upstream echoed prefix-q7x9-suffix; useful context',
          secrets: ['q7x9'],
          keep: ['upstream echoed', 'useful context'],
        });
      });

      it.each(['?dGVzdC1zZWNyZXQ=', '#dGVzdA=='])(
        'redacts padded opaque URL credentials (%#)',
        async (suffix) => {
          const token = suffix.slice(1);
          await expectRedacted({
            config: { baseUrl: 'https://example.test/v1' + suffix },
            message: 'echoed ' + token,
            secrets: [token],
            keep: ['echoed'],
          });
        },
      );

      it('redacts short auth tokens and slash-escaped URLs from errors and logs', async () => {
        await expectRedacted({
          message:
            'Bearer abc123; Basic dTpw; ' +
            JSON.stringify({
              url: 'https://synthetic-user:synthetic-pass@example.test/v1',
            }).replaceAll('/', '\\/'),
          secrets: ['abc123', 'dTpw', 'synthetic-user', 'synthetic-pass'],
        });
      });

      it.each([
        ['pass', 'password=private-value'],
        ['Bearer', 'Bearer private-value'],
        ['https', 'https://user:private-value@host.example.test/v1'],
      ])('masks upstream values when a key overlaps the %s label', async (apiKey, message) => {
        await expectRedacted({
          config: { apiKey },
          message,
          secrets: [apiKey, 'private-value'],
        });
      });

      it('redacts upstream-only fields with long whitespace around their separators', async () => {
        await expectRedacted({
          message: `gateway api_key${' '.repeat(24)}=${'\t'.repeat(24)}upstream-private-value; useful context`,
          secrets: ['upstream-private-value'],
          keep: ['gateway', 'useful context'],
        });
      });

      it('keeps ordinary diagnostics and scheduler timing when unrelated env vars are short', async () => {
        const restoreEnv = mockProcessEnv({
          MAX_TOKENS: '4',
          TOKENIZERS_PARALLELISM: 'false',
          IDENTITY_ENDPOINT: 'https://example.test/oauth/token',
        });
        try {
          vi.spyOn(logger, 'error').mockImplementation(() => {});
          mockSessionPrompt.mockResolvedValueOnce(
            assistantFailure(
              apiError('Rate limited for 40 seconds; stream=false; total_tokens=17', {
                statusCode: 429,
                responseHeaders: { 'retry-after': '40' },
              }),
            ),
          );

          const result = await createProvider().callApi('short env values');

          expect(result.error).toContain(
            'APIError: HTTP 429: Rate limited for 40 seconds; stream=false; total_tokens=17',
          );
          expect((await schedulerFor()).getRetryAfter?.(result, undefined)).toBe(40_000);
        } finally {
          restoreEnv();
        }
      });

      it('keeps redacting env-file values forwarded to the server after their scope ends', async () => {
        const restoreEnv = mockProcessEnv({ FAL_KEY: 'synthetic-host-fal-key' });
        try {
          const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
          const message = 'echoed prefix-q7x9-suffix and synthetic-host-fal-key';
          mockSessionPrompt
            .mockResolvedValueOnce({ error: apiError(message) })
            .mockResolvedValueOnce({ error: apiError(message) });
          const provider = createProvider();

          const scoped = await cliState.withEnvFileOverrides({ FAL_KEY: 'q7x9' }, () =>
            provider.callApi('scoped'),
          );
          const later = await provider.callApi('after the env-file scope');

          for (const result of [scoped, later]) {
            expect(result.error).toContain('echoed prefix-[REDACTED]-suffix and [REDACTED]');
          }
          expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('q7x9');
        } finally {
          restoreEnv();
        }
      });

      it('keeps withholding diagnostics for MCP on a reused server', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        const provider = createProvider();
        const mcp: OpenCodeSDKConfig['mcp'] = {
          gateway: {
            type: 'remote',
            url: 'https://example.test/mcp',
            headers: { Authorization: 'Bearer synthetic-first-prompt-token' },
          },
        };
        await provider.callApi('start', {
          vars: {},
          prompt: { raw: 'start', label: 'start', config: { mcp } },
        });
        mockSessionPrompt.mockResolvedValueOnce({
          error: apiError('server still sends synthetic-first-prompt-token'),
        });

        const result = await provider.callApi('later prompt without MCP');

        expect(http.startup).toHaveBeenCalledTimes(1);
        expect(result.error).toContain('Upstream diagnostic withheld');
        expect(result.error).not.toContain('synthetic-first-prompt-token');
      });

      it('keeps later diagnostics when MCP client initialization failed', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        http.startup.mockRejectedValueOnce(new Error('could not start the server'));
        const provider = createProvider();
        const mcp: OpenCodeSDKConfig['mcp'] = {
          gateway: { type: 'remote', url: 'https://example.test/mcp' },
        };
        await expect(
          provider.callApi('start', {
            vars: {},
            prompt: { raw: 'start', label: 'start', config: { mcp } },
          }),
        ).resolves.toMatchObject({
          error: expect.stringContaining('Upstream diagnostic withheld'),
        });
        mockSessionPrompt.mockResolvedValueOnce({ error: apiError('upstream timed out') });

        const result = await provider.callApi('retry without MCP');

        expect(http.startup).toHaveBeenCalledTimes(2);
        expect(result.error).toContain('upstream timed out');
      });

      it('omits server-controlled history anchors and output from debug logs', async () => {
        const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
        const secret = 'synthetic-anchor-secret-1';
        mockSessionPrompt.mockResolvedValueOnce(
          createMockPromptResponseWithAnchors(secret, { id: 'msg-123', parentID: secret }),
        );
        mockSessionMessages.mockResolvedValueOnce([]);

        const result = await createProvider({
          config: { apiKey: secret, tools: { skill: true } },
        }).callApi('anchors');

        expect(result.output).toBe(secret);
        expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('Parent message not found'));
        expect(JSON.stringify(debugSpy.mock.calls)).not.toContain(secret);
      });

      it('redacts credentials in debug logs for cleanup and history failures', async () => {
        const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
        const secret = 'synthetic-log-secret-1';
        mockSessionPrompt.mockResolvedValueOnce(
          createMockPromptResponseWithAnchors('ok', { id: 'msg-123', parentID: 'user-msg-123' }),
        );
        mockSessionMessages.mockRejectedValueOnce(new Error(`history failed: ${secret}`));
        mockSessionDelete.mockRejectedValueOnce(new Error(`delete failed: ${secret}`));
        const provider = createProvider({
          config: { apiKey: secret, tools: { skill: true } },
        });

        await provider.callApi('logs');

        expect(JSON.stringify(debugSpy.mock.calls)).not.toContain(secret);
        expect(debugSpy).toHaveBeenCalledWith(
          '[OpenCode SDK] Could not fetch session history for skill tracking',
          { error: 'history failed: [REDACTED]' },
        );
      });

      it('keeps local validation diagnostics readable', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        const result = await createProvider({
          config: { tools: { bash: 'yes' } as unknown as OpenCodeSDKConfig['tools'] },
        }).callApi('invalid tools');

        expect(result.error).toBe(
          'Error calling OpenCode SDK: OpenCode tools.bash must be a boolean',
        );
      });
    });
  });
});

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SpanStatusCode } from '@opentelemetry/api';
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
import cliState from '../../src/cliState';
import { loadApiProvider } from '../../src/providers';
import {
  createOpenClawProvider,
  OpenClawAgentProvider,
  OpenClawChatProvider,
  OpenClawResponsesProvider,
  OpenClawToolInvokeProvider,
  resetConfigCache,
} from '../../src/providers/openclaw';
import {
  loadOpenClawDeviceAuthToken,
  loadOrCreateOpenClawDeviceIdentity,
  storeOpenClawDeviceAuthToken,
} from '../../src/providers/openclaw/device-auth';
import { setConfigDirectoryPath } from '../../src/util/config/manage';
import { createResponseMessage } from '../factories/literalFixtures';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withCompletedCache, withoutCache } from './openai/shared';
import { installTracerSpy } from './openai/tracing';

import type { OpenClawConfig } from '../../src/providers/openclaw/types';
import type { ApiProvider } from '../../src/types/providers';

const send = mockHttp('OPENAI_');
aroundEach(withoutCache);

vi.mock('ws', () => ({
  default: class {
    constructor(url: string, options?: { headers: Record<string, string> }) {
      const socket = new GatewaySocket(url, options?.headers);
      sockets.push(socket);
      return socket;
    }
  },
}));

let directory: string;
let configPath: string;
let devicePaths: { device_auth_path: string; device_identity_path: string };
const sockets: GatewaySocket[] = [];

beforeEach(() => {
  directory = createTempDir();
  setConfigDirectoryPath(directory);
  configPath = path.join(directory, 'config.json');
  devicePaths = {
    device_auth_path: path.join(directory, 'tokens.json'),
    device_identity_path: path.join(directory, 'identity.json'),
  };
  onTestFinished(
    mockProcessEnv(
      {
        OPENCLAW_CONFIG_PATH: configPath,
      },
      { clearPrefixes: ['OPENCLAW_', 'CLAWDBOT_'] },
    ),
  );
  sockets.length = 0;
});

afterEach(() => {
  for (const socket of sockets) {
    if (!socket.closed) {
      socket.close();
    }
  }
  vi.restoreAllMocks();
  setConfigDirectoryPath(undefined);
  resetConfigCache();
  vi.useRealTimers();
  removeTempDir(directory);
});

function configureGateway(gateway: object, file = configPath) {
  fs.writeFileSync(file, JSON.stringify({ gateway }));
}

async function destination(config?: OpenClawConfig, env?: Record<string, string>) {
  return callGateway(await loadApiProvider('openclaw', { options: { config, env } }));
}

function maskedDestination(name: string) {
  return callGateway(new OpenClawChatProvider(undefined, { env: { [name]: '' } }));
}

async function callGateway(provider: ApiProvider) {
  send.mockClear().mockResolvedValue(chatReply());
  expect((await provider.callApi('hello')).output).toBe('reply');
  const { url, headers } = await lastRequest();
  return [new URL(url).origin, headers.get('authorization')];
}

async function socketUrl(env?: Record<string, string>) {
  const { socket, pending } = startAgent(undefined, {}, env);
  socket.close();
  await pending;
  return socket.url;
}

describe('gateway discovery', () => {
  it('reads the upstream JSON5 format and preserves punctuation within credentials and URLs', async () => {
    vi.spyOn(os, 'homedir').mockReturnValue(directory);
    mockProcessEnv({ OPENCLAW_CONFIG_PATH: undefined });
    fs.mkdirSync(path.join(directory, '.openclaw'));
    fs.writeFileSync(
      path.join(directory, '.openclaw/openclaw.json'),
      `{
      // Gateway settings
      gateway: {
        mode: 'remote',
        remote: { /* comment */ url: 'wss://host:1234', token: 'a/*b*/,} //c', },
      },
    }`,
    );
    expect(await destination()).toEqual(['https://host:1234', 'Bearer a/*b*/,} //c']);
    expect(await socketUrl()).toBe('wss://host:1234');

    configureGateway({ auth: { token: 'host-key' } });
    mockProcessEnv({ OPENCLAW_CONFIG_PATH: configPath });
    expect(await maskedDestination('OPENCLAW_CONFIG_PATH')).toEqual([
      'https://host:1234',
      'Bearer a/*b*/,} //c',
    ]);
  });

  it('uses the loopback default for an incomplete config file', async () => {
    fs.writeFileSync(configPath, '{gateway: { /*');
    mockProcessEnv({ OPENCLAW_GATEWAY_PORT: '22222' });
    expect(await maskedDestination('OPENCLAW_GATEWAY_PORT')).toEqual([
      'http://127.0.0.1:18789',
      null,
    ]);
  });

  it('reuses configuration until the active file or its mtime changes', async () => {
    const other = path.join(directory, 'other.json');
    configureGateway({ auth: { token: 'first' } });
    configureGateway({ auth: { token: 'second' } }, other);
    fs.utimesSync(configPath, 100, 100);
    fs.utimesSync(other, 100, 100);
    const read = vi.spyOn(fs, 'readFileSync');
    expect((await destination())[1]).toBe('Bearer first');
    expect((await destination())[1]).toBe('Bearer first');
    expect(read.mock.calls.filter(([file]) => file === configPath)).toHaveLength(1);
    expect((await destination({}, { OPENCLAW_CONFIG_PATH: other }))[1]).toBe('Bearer second');
    expect((await destination())[1]).toBe('Bearer first');
    configureGateway({ auth: { token: 'rotated' } });
    fs.utimesSync(configPath, 200, 200);
    expect((await destination())[1]).toBe('Bearer rotated');
  });

  it('preserves a higher-scope legacy URL and its path on HTTP and socket requests', async () => {
    const primary = { OPENCLAW_GATEWAY_URL: 'https://other.example' };
    const legacy = { CLAWDBOT_GATEWAY_URL: 'https://provider.example.invalid/path' };
    const verify = async (env?: Record<string, string>, suite?: Record<string, string>) => {
      await callGateway(await loadApiProvider('openclaw', { env: suite, options: { env } }));
      expect(send.mock.lastCall![0].url).toBe(
        'https://provider.example.invalid/path/v1/chat/completions',
      );
      expect(await socketUrl(env)).toBe('wss://provider.example.invalid/path');
    };
    await cliState.withEnv(primary, async () => {
      await verify(legacy, primary);
      await verify({ ...legacy, OPENCLAW_GATEWAY_URL: '' });
    });
    await cliState.withEnvFileOverrides(primary, () => cliState.withEnv(legacy, () => verify()));
  });

  it('selects the endpoint and credential together in priority order', async () => {
    configureGateway({ port: 19000, auth: { token: 'file' } });
    expect(await destination()).toEqual(['http://127.0.0.1:19000', 'Bearer file']);
    mockProcessEnv({ CLAWDBOT_GATEWAY_URL: 'http://legacy', CLAWDBOT_GATEWAY_TOKEN: 'legacy' });
    expect(await destination()).toEqual(['http://legacy', 'Bearer legacy']);
    mockProcessEnv({ OPENCLAW_GATEWAY_URL: 'http://process', OPENCLAW_GATEWAY_TOKEN: 'process' });
    expect(await destination({ gateway_url: '  ' })).toEqual(['http://process', 'Bearer process']);
    const env = { OPENCLAW_GATEWAY_URL: 'http://provider', OPENCLAW_GATEWAY_TOKEN: 'provider' };
    expect(await destination({}, env)).toEqual(['http://provider', 'Bearer provider']);
    const suite = {
      OPENCLAW_GATEWAY_TOKEN: 'suite-primary',
      CLAWDBOT_GATEWAY_TOKEN: 'suite-alias',
    };
    await cliState.withEnv(suite, async () => {
      expect(await maskedDestination('OPENCLAW_GATEWAY_TOKEN')).toEqual([
        'http://process',
        'Bearer suite-alias',
      ]);
    });
    const explicit = { gateway_url: 'http://explicit', auth_token: 'explicit' };
    expect(await destination(explicit, env)).toEqual(['http://explicit', 'Bearer explicit']);
  });

  const local = { token: 'local', password: 'password' };
  const remote = {
    mode: 'remote',
    auth: { mode: 'password', password: 'local' },
    remote: { token: 'token', password: 'remote' },
  };
  const loopback = '127.0.0.1';
  it.each([
    ['lan', loopback, { auth: { ...local, mode: 'token' } }, 'Bearer local'],
    ['loopback', loopback, { auth: { ...local, mode: 'password' } }, 'Bearer password'],
    ['0.0.0.0', loopback, { mode: 'local', remote: { token: 'remote' } }, 'Bearer remote'],
    ['::', loopback, {}, null],
    ['192.168.1.5', '192.168.1.5', {}, null],
    ['custom', '192.168.1.8', remote, 'Bearer remote'],
  ] as const)(
    'connects bind %s to %s with credentials from %j',
    async (bind, host, gateway, auth) => {
      configureGateway({ ...gateway, bind, customBindHost: '192.168.1.8' });
      expect(await destination()).toEqual(['http://' + host + ':18789', auth]);
    },
  );

  it('applies the environment port to both default and configured local endpoints', async () => {
    mockProcessEnv({ OPENCLAW_GATEWAY_PORT: '19999' });
    expect(await destination()).toEqual(['http://127.0.0.1:19999', null]);
    expect(await socketUrl()).toBe('ws://127.0.0.1:19999');
    configureGateway({ port: 20000, tls: { enabled: true } });
    expect((await destination())[0]).toBe('https://127.0.0.1:19999');
    expect(await socketUrl()).toBe('wss://127.0.0.1:19999');
    mockProcessEnv({ OPENCLAW_GATEWAY_PORT: '19999x' });
    expect((await destination())[0]).toBe('https://127.0.0.1:20000');
  });
});

function chatReply() {
  return Response.json({
    choices: [{ message: { content: 'reply' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

function responsesReply() {
  return Response.json({
    output: [createResponseMessage('reply')],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  });
}

async function lastRequest() {
  expect(send).toHaveBeenCalledOnce();
  const req = send.mock.lastCall![0];
  return {
    url: req.url,
    body: (await req.json()) as Record<string, unknown>,
    headers: req.headers,
    method: req.method,
  };
}

describe.each([
  {
    prefix: 'openclaw',
    Provider: OpenClawChatProvider,
    reply: chatReply,
    endpoint: 'chat/completions',
    limit: 'max_tokens',
  },
  {
    prefix: 'openclaw:responses',
    Provider: OpenClawResponsesProvider,
    reply: responsesReply,
    endpoint: 'responses',
    limit: 'max_output_tokens',
  },
])('$prefix HTTP requests', ({ prefix, Provider, reply, endpoint, limit }) => {
  let finished: ReturnType<typeof installTracerSpy>;

  function expectSpan(providerId: string, model: string) {
    expect(finished).toHaveLength(1);
    expect(finished[0].name).toBe('chat ' + model);
    expect(finished[0].attributes).toMatchObject({
      'gen_ai.provider.name': 'openclaw',
      'gen_ai.operation.name': 'chat',
      'gen_ai.request.model': model,
      'promptfoo.provider.id': providerId,
    });
    expect(finished[0].attributes).not.toHaveProperty('openai.api.type');
    expect(finished[0].status?.code).toBe(SpanStatusCode.OK);
  }

  beforeEach(() => {
    finished = installTracerSpy();
    send.mockImplementation(async () => reply());
  });

  // v2026.3.8 treats the suffix in openclaw/default as a literal agent. Bare
  // openclaw falls back to main there and the configured default on newer gateways.
  it('sends the configured-default route without an OpenAI credential or agent override', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'unrelated', OPENAI_BASE_URL: 'https://openai.test' });
    const provider = await loadApiProvider(prefix, {
      options: {
        config: {
          passthrough: { model: 'gpt-5-mini' },
          headers: { 'X-OpenClaw-Agent-Id': 'stale', 'x-openclaw-agent': 'other' },
        },
      },
    });
    expect(provider.id()).toBe(prefix);
    const result = await provider.callApi('hello');
    expect(result.output).toBe('reply');
    expect(result.cost).toBeUndefined();
    const { url, body, headers } = await lastRequest();
    expectSpan(prefix, 'openclaw');
    expect(url).toBe('http://127.0.0.1:18789/v1/' + endpoint);
    expect(body.model).toBe('openclaw');
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('x-openclaw-agent-id')).toBe(false);
    expect(headers.has('x-openclaw-agent')).toBe(false);
    expect(headers.has('x-openclaw-session-key')).toBe(false);
  });

  it('targets the literal agent named default and authenticates to the selected gateway', async () => {
    const id = prefix + ':default';
    const provider = await loadApiProvider(id, {
      env: { OPENCLAW_GATEWAY_TOKEN: 'suite', OPENCLAW_GATEWAY_URL: 'https://suite' },
      options: {
        config: { session_key: 'provider-session' },
        env: {
          CLAWDBOT_GATEWAY_TOKEN: 'provider-token',
          CLAWDBOT_GATEWAY_URL: 'http://configured:18789',
        },
      },
    });
    expect(provider.id()).toBe(id);
    const result = await provider.callApi('hello', {
      vars: {},
      prompt: {
        raw: 'hello',
        label: 'hello',
        config: {
          passthrough: { model: 'gpt-5-mini' },
          headers: { 'X-OpenClaw-Session-Key': 'agent:other:prompt-session' },
        },
      },
    });
    expect(result.output).toBe('reply');
    expect(result.cost).toBeUndefined();
    expectSpan(id, 'openclaw/default');
    const { url, body, headers } = await lastRequest();
    expect(url).toBe('http://configured:18789/v1/' + endpoint);
    expect(body.model).toBe('openclaw/default');
    expect(headers.get('x-openclaw-agent-id')).toBe('default');
    expect(headers.get('x-openclaw-session-key')).toBe('agent:default:provider-session');
    expect(headers.get('authorization')).toBe('Bearer provider-token');
  });

  it('keeps the route, token parameters and backend billing isolated from prompt passthrough', async () => {
    const provider = new Provider(undefined, {
      id: 'customer-gateway',
      config: {
        model_override: 'openai/gpt-4.1',
        passthrough: { seed: 7 },
      },
    });
    const context = {
      vars: {},
      prompt: {
        raw: 'hello',
        label: 'hello',
        config: {
          temperature: 0.25,
          [limit]: 73,
          passthrough: { model: 'gpt-5-mini', user: 'prompt-user' },
        },
      },
    };
    const original = structuredClone(context);
    const result = await provider.callApi('hello', context);
    expect(result.output).toBe('reply');
    // GPT-4.1: 10 input tokens at $2/M, 5 output tokens at $8/M.
    expect(result.cost).toBeCloseTo(0.00006, 10);
    const { body, headers } = await lastRequest();
    expect(body).toMatchObject({
      model: 'openclaw',
      user: 'prompt-user',
      temperature: 0.25,
      [limit]: 73,
    });
    expect(headers.get('x-openclaw-model')).toBe('openai/gpt-4.1');
    expect(provider.id()).toBe('customer-gateway');
    expectSpan('customer-gateway', 'openclaw');
    expect(context).toEqual(original);
    expect(provider.config.passthrough).toEqual({ seed: 7 });
  });

  it('reapplies agent routing and typed context after merging prompt headers', async () => {
    const provider = new Provider('dev', {
      config: {
        session_key: 'provider-session',
        message_channel: 'slack',
        account_id: 'work',
        scopes: ['operator.read', 'operator.write'],
        backend_model: 'openai/gpt-4.1',
        thinking_level: 'high',
      },
    });
    const result = await provider.callApi('hello', {
      vars: {},
      prompt: {
        raw: 'hello',
        label: 'hello',
        config: {
          session_key: 'prompt-session',
          headers: {
            'X-OpenClaw-Agent-Id': 'other-agent',
            'x-openclaw-agent': 'legacy',
            'X-OpenClaw-Session-Key': 'agent:other:stale',
            'X-OpenClaw-Model': 'stale/model',
            'X-OpenClaw-Message-Channel': 'discord',
            'X-OpenClaw-Account-Id': 'other',
            'X-OpenClaw-Scopes': 'admin',
            'x-custom': 'prompt',
          },
        },
      },
    });
    expect(result.output).toBe('reply');
    expect(result.cost).toBeCloseTo(0.00006, 10);
    const { headers, body } = await lastRequest();
    expect(body.model).toBe('openclaw/dev');
    expectSpan(prefix + ':dev', 'openclaw/dev');
    expect(Object.fromEntries(headers)).toMatchObject({
      'x-openclaw-agent-id': 'dev',
      'x-openclaw-session-key': 'agent:dev:prompt-session',
      'x-openclaw-model': 'openai/gpt-4.1',
      'x-openclaw-message-channel': 'slack',
      'x-openclaw-account-id': 'work',
      'x-openclaw-scopes': 'operator.read,operator.write',
      'x-custom': 'prompt',
    });
    expect(headers.has('x-openclaw-thinking-level')).toBe(false);
    expect(headers.has('x-openclaw-agent')).toBe(false);
  });

  it('omits cost for GPT-5.6 when cache-write usage is unavailable', async () => {
    const result = await new Provider('main', {
      config: { backend_model: 'openai/gpt-5.6-terra' },
    }).callApi('hello');
    expect(result.output).toBe('reply');
    expectSpan(prefix + ':main', 'openclaw/main');
    expect((await lastRequest()).body.model).toBe('openclaw/main');
    expect(result.cost).toBeUndefined();
  });
});

describe('HTTP selectors and session keys', () => {
  it.each([
    ['OPENCLAW/DEFAULT', undefined, 'agent:dev:chat::tail'],
    ['', undefined, 'chat::tail'],
    ['openclaw:default', 'default', 'global'],
    ['openclaw: default ', 'default', 'GLOBAL'],
    ['agent:default', 'default', 'unknown'],
    ['agent: default ', 'default', 'Unknown'],
    ['openclaw/dev', 'dev', 'agent:dev:chat::tail'],
    ['openclaw', 'openclaw'],
    ['team:agent:v2', 'team:agent:v2'],
    ['missing agent', 'missing agent'],
    ['openclaw:', 'openclaw:'],
    ['openclaw/', 'openclaw/'],
    ['agent:', 'agent:'],
  ] as const)(
    'routes selector "%s" to %s and preserves the session header',
    async (selector, agent, session_key?: string) => {
      send.mockResolvedValue(responsesReply());
      const prefix = 'openclaw:responses';
      const provider = await loadApiProvider(prefix + ':' + selector, {
        options: { config: { session_key } },
      });
      expect(provider.id()).toBe(agent ? prefix + ':' + agent : prefix);
      expect((await provider.callApi('hello')).output).toBe('reply');
      const { body, headers } = await lastRequest();
      expect(body.model).toBe(agent ? 'openclaw/' + agent : 'openclaw');
      expect(headers.get('x-openclaw-agent-id')).toBe(agent ?? null);
      expect(headers.get('x-openclaw-session-key')).toBe(session_key ?? null);
    },
  );

  const malformed = 'must use the form "agent:<agent-id>:<session-id>"';
  it.each([
    ['openclaw', 'agent:main', malformed],
    ['openclaw:responses:main', 'agent:main:', malformed],
    ['openclaw:embedding', 'agent:main::tail', malformed],
    ['openclaw', 'agent:main:::foo', malformed],
    ['openclaw:main', 'agent:main: :tail', malformed],
    ['openclaw', 'agent::chat', malformed],
    ['openclaw', ' :tail', 'non-empty session ID'],
    ['openclaw', '::foo', 'non-empty session ID'],
    ['openclaw:main', 'agent:other:chat', 'targets agent "other"'],
  ])('rejects %s session %s before sending', async (route, session_key, message) => {
    await expect(loadApiProvider(route, { options: { config: { session_key } } })).rejects.toThrow(
      message,
    );
    expect(send).not.toHaveBeenCalled();
  });
});

describe('Responses gateway compatibility', () => {
  it('accepts a reply without usage and removes unsupported formatting from its request', async () => {
    send.mockResolvedValue(Response.json({ output: [createResponseMessage('reply')] }));
    const result = await new OpenClawResponsesProvider('main', {
      config: { passthrough: { text: { format: { type: 'text' } } } },
    }).callApi('hello');
    expect(result.output).toBe('reply');
    expect(result).not.toHaveProperty('cost');
    expect((await lastRequest()).body).not.toHaveProperty('text');
  });

  const hidden = { input_tokens: 4, output_tokens: 2, total_tokens: 10 };
  const mini = { config: { backend_model: 'openai/gpt-5.4-mini' } };
  const search = { type: 'web_search_call', action: { type: 'search' } };
  function replyWithUsage(usage: object, tools: object[] = []) {
    send.mockResolvedValue(
      Response.json({ output: [createResponseMessage('reply'), ...tools], usage }),
    );
  }

  it('infers hidden cached input and prices the cached tokens and hosted tool', async () => {
    await withCompletedCache(async () => {
      replyWithUsage(hidden, [{ type: 'file_search_call', status: 'completed' }]);
      const provider = new OpenClawResponsesProvider('main', mini);
      const result = await provider.callApi('hello');
      expect(result.tokenUsage).toMatchObject({
        prompt: 8,
        completion: 2,
        total: 10,
        completionDetails: { cacheReadInputTokens: 4 },
      });
      // $0.0025 file search, 4 fresh inputs at $0.75/M, 4 cached at $0.075/M, 2 outputs at $4.50/M.
      expect(result.cost).toBeCloseTo(0.0025123, 10);
      const replay = await provider.callApi('hello');
      expect(replay).toMatchObject({ output: 'reply', cost: 0 });
      expect(send).toHaveBeenCalledOnce();
    });
  });

  it('counts explicitly reported cache reads once', async () => {
    replyWithUsage({
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_tokens_details: { cached_tokens: 4 },
    });
    const result = await new OpenClawResponsesProvider('main', mini).callApi('hello');
    expect(result.tokenUsage).toMatchObject({
      prompt: 10,
      completion: 5,
      total: 15,
      completionDetails: { cacheReadInputTokens: 4 },
    });
  });

  it('prices hosted search for the backend even with zero token usage', async () => {
    replyWithUsage({ input_tokens: 0, output_tokens: 0, total_tokens: 0 }, [search]);
    const provider = new OpenClawResponsesProvider('main', {
      config: { ...mini.config, tools: [{ type: 'web_search_preview' }] },
    });
    expect((await provider.callApi('search')).cost).toBeCloseTo(0.01, 10);
  });

  it('prices the effective search tool when inferring hidden cache reads', async () => {
    replyWithUsage(hidden, [search]);
    const provider = new OpenClawResponsesProvider('main', {
      config: {
        backend_model: 'openai/gpt-4o',
        tools: [{ type: 'web_search_preview' }],
        passthrough: { tools: [{ type: 'web_search' }] },
      },
    });
    expect((await provider.callApi('search')).cost).toBeCloseTo(0.010035, 10);
  });
});

describe('embeddings', () => {
  beforeEach(() => {
    send.mockResolvedValue(
      Response.json({
        data: [{ embedding: [0.1, 0.2] }],
        usage: { prompt_tokens: 10, total_tokens: 10 },
      }),
    );
  });

  it('embeds with the configured default despite passthrough and ambient OpenAI settings', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'unrelated', OPENAI_BASE_URL: 'https://openai.test' });
    const provider = await loadApiProvider('openclaw:embeddings:', {
      options: {
        config: { passthrough: { model: 'openclaw/other' } },
      },
    });
    expect(provider.id()).toBe('openclaw:embedding');
    const result = await provider.callEmbeddingApi!('embed this');
    expect(result.embedding).toEqual([0.1, 0.2]);
    const { url, body, headers } = await lastRequest();
    expect(url).toBe('http://127.0.0.1:18789/v1/embeddings');
    expect(body.model).toBe('openclaw');
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('x-openclaw-agent-id')).toBe(false);
  });

  it.each([
    ['embedding', 'default'],
    ['embedding', 'team:agent:v2'],
    ['embeddings', 'team:agent:v2'],
  ])('routes %s to the literal agent %s and bills the selected backend', async (type, agent) => {
    const provider = await loadApiProvider('openclaw:' + type + ':' + agent, {
      options: {
        config: {
          headers: { 'X-OpenClaw-Session-Key': 'chat::tail' },
          backend_model: 'openai/text-embedding-3-small',
          gateway_url: 'https://gateway',
        },
      },
    });
    expect(provider.id()).toBe('openclaw:embedding:' + agent);
    const result = await provider.callEmbeddingApi!('embed this');
    expect(result.cost).toBeCloseTo(0.0000002, 10);
    const { url, body, headers } = await lastRequest();
    expect(url).toBe('https://gateway/v1/embeddings');
    expect(body.model).toBe('openclaw/' + agent);
    expect(headers.get('x-openclaw-agent-id')).toBe(agent);
    expect(headers.get('x-openclaw-session-key')).toBe('agent:' + agent + ':chat::tail');
    expect(headers.get('x-openclaw-model')).toBe('openai/text-embedding-3-small');
  });
});

describe('tool invocation', () => {
  it('requires a tool name', async () => {
    await expect(loadApiProvider('openclaw:tools')).rejects.toThrow('requires a tool name');
  });

  it('posts JSON arguments with the selected action, account and credentials', async () => {
    send.mockResolvedValue(Response.json({ ok: true, result: { count: 4 } }));
    const provider = await loadApiProvider('openclaw:tools:ns:list', {
      options: {
        config: {
          gateway_url: 'https://gateway',
          auth_token: 'gateway-secret',
          session_key: 'pinned',
          action: 'list',
          dry_run: true,
          message_channel: 'slack',
          account_id: 'work',
          headers: { 'x-custom': 'custom' },
        },
      },
    });
    expect(JSON.parse(JSON.stringify(provider))).toEqual({ provider: 'openclaw:tools:ns:list' });
    expect((await provider.callApi('{"limit":5}')).output).toBe('{"count":4}');
    const { url, body, method, headers } = await lastRequest();
    expect(url).toBe('https://gateway/tools/invoke');
    expect(method).toBe('POST');
    expect(Object.fromEntries(headers)).toMatchObject({
      authorization: 'Bearer gateway-secret',
      'content-type': 'application/json',
      'x-custom': 'custom',
      'x-openclaw-message-channel': 'slack',
      'x-openclaw-account-id': 'work',
    });
    expect(body).toEqual({
      tool: 'ns:list',
      args: { limit: 5 },
      action: 'list',
      dryRun: true,
      sessionKey: 'pinned',
    });
  });

  it('forwards plain text as input with an explicit dry_run false and no implicit session or auth', async () => {
    send.mockResolvedValue(Response.json({ ok: true, result: 'listed' }));
    const provider = new OpenClawToolInvokeProvider('list', { config: { dry_run: false } });
    expect((await provider.callApi('hello')).output).toBe('listed');
    const { body, headers } = await lastRequest();
    expect(body).toEqual({
      tool: 'list',
      args: { input: 'hello' },
      dryRun: false,
    });
    expect(headers.has('authorization')).toBe(false);
  });

  it.each([
    ['denied', 'denied'],
    [{ type: 'forbidden', message: 'policy denied' }, 'policy denied'],
    [undefined, 'Unknown tool error'],
  ])('reports tool error %j', async (error, expected) => {
    send.mockResolvedValue(Response.json({ ok: false, error }));
    expect((await new OpenClawToolInvokeProvider('list').callApi('{}')).error).toBe(expected);
  });

  it('reports HTTP error details', async () => {
    send.mockResolvedValue(new Response('bad request', { status: 400 }));
    expect((await new OpenClawToolInvokeProvider('list').callApi('{}')).error).toContain(
      '(400): bad request',
    );
  });

  it('reports transport errors', async () => {
    send.mockRejectedValue(new Error('connection refused'));
    expect((await new OpenClawToolInvokeProvider('list').callApi('{}')).error).toContain(
      'connection refused',
    );
  });
});

interface Request {
  type: string;
  method: string;
  id: string;
  params: Record<string, unknown>;
}

class GatewaySocket extends EventEmitter {
  constructor(
    readonly url: string,
    readonly headers?: Record<string, string>,
  ) {
    super();
  }
  readonly runId = 'run-' + (sockets.length + 1);
  readonly requests: Request[] = [];
  closed = false;

  send(raw: string) {
    this.requests.push(JSON.parse(raw));
  }

  take(method: string): Request {
    const req = this.requests.shift();
    expect(req).toMatchObject({ type: 'req', method, id: expect.any(String) });
    return req!;
  }

  close() {
    this.closed = true;
    this.emit('close');
  }

  frame(value: object) {
    this.emit('message', Buffer.from(JSON.stringify(value)));
  }

  challenge(nonce = 'challenge', ts = 123) {
    this.frame({ type: 'event', event: 'connect.challenge', payload: { nonce, ts } });
    return this.take('connect');
  }

  accept(req: Request, payload: object) {
    this.frame({ type: 'res', id: req.id, ok: true, payload });
  }

  reject(req: Request, error: object) {
    this.frame({ type: 'res', id: req.id, ok: false, error });
  }

  startRun(connect = this.challenge(), payload: object = { type: 'hello-ok' }) {
    this.accept(connect, payload);
    const agent = this.take('agent');
    this.accept(agent, { runId: this.runId, status: 'accepted' });
    const wait = this.take('agent.wait');
    expect(wait.params.runId).toBe(this.runId);
    return { agent, wait };
  }

  stream(stream: string, data: object, runId = this.runId) {
    this.frame({ type: 'event', event: 'agent', payload: { runId, stream, data } });
  }
}

function startAgent(
  agentId: string | undefined,
  config: OpenClawConfig = {},
  env?: Record<string, string>,
) {
  const options = { config: { ...devicePaths, ...config } };
  const provider = createOpenClawProvider('openclaw:agent:' + (agentId ?? ''), options, env);
  const pending = provider.callApi('Hello agent');
  return { pending, socket: sockets.at(-1)! };
}

function authRecord() {
  const identity = loadOrCreateOpenClawDeviceIdentity(devicePaths.device_identity_path);
  return { deviceId: identity.deviceId, role: 'operator', filePath: devicePaths.device_auth_path };
}

interface SignedDevice {
  id: string;
  publicKey: string;
  signature: string;
  nonce: string;
  signedAt: number;
}

function verifyProof(req: Request, nonce: string, ts: number, token: string, family = '') {
  const device = req.params.device as SignedDevice;
  expect(device).toMatchObject({ nonce, signedAt: ts });
  expect(req.params).toMatchObject({
    client: { id: 'gateway-client', mode: 'cli', platform: process.platform },
    role: 'operator',
    scopes: ['operator.read', 'operator.write'],
  });
  const key = crypto.createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: device.publicKey },
    format: 'jwk',
  });
  const id = crypto
    .createHash('sha256')
    .update(Buffer.from(device.publicKey, 'base64url'))
    .digest('hex');
  expect(device.id).toBe(id);
  // Gateway v3 proof, verified against the public key carried in the connect frame.
  const payload = `v3|${id}|gateway-client|cli|operator|operator.read,operator.write|${ts}|${token}|${nonce}|${process.platform}|${family}`;
  expect(
    crypto.verify(null, Buffer.from(payload), key, Buffer.from(device.signature, 'base64url')),
  ).toBe(true);
  return id;
}

describe('WebSocket agent protocol', () => {
  it('negotiates the protocol, signs the server challenge and dispatches the scoped agent request', async () => {
    const { socket, pending } = startAgent('team:agent:v2', {
      gateway_url: 'https://gateway',
      auth_token: 'token',
      device_family: 'PromptFoo',
      session_key: 'chat::tail',
      thinking_level: 'high',
      message_channel: 'slack',
      account_id: 'work',
      extra_system_prompt: 'Be terse.',
      headers: { 'x-trusted-user': 'alice' },
      ws_headers: { 'x-openclaw-account-id': 'work' },
    });
    expect(socket.url).toBe('wss://gateway');
    expect(socket.headers).toMatchObject({
      'x-trusted-user': 'alice',
      'x-openclaw-account-id': 'work',
    });
    const connect = socket.challenge('server-nonce', 1737264000000);
    expect(connect.params).toMatchObject({
      minProtocol: 3,
      maxProtocol: 4,
      auth: { token: 'token' },
      client: { deviceFamily: 'PromptFoo' },
    });
    verifyProof(connect, 'server-nonce', 1737264000000, 'token', 'promptfoo');
    const { agent, wait } = socket.startRun(connect);
    expect(agent.params).toMatchObject({
      message: 'Hello agent',
      agentId: 'team:agent:v2',
      sessionKey: 'agent:team:agent:v2:chat::tail',
      channel: 'slack',
      accountId: 'work',
      thinking: 'high',
      extraSystemPrompt: 'Be terse.',
    });
    socket.stream('assistant', { delta: 'Hello' });
    socket.stream('assistant', { delta: ' world!' });
    socket.accept(wait, { status: 'ok' });
    expect((await pending).output).toBe('Hello world!');
    expect(socket.closed).toBe(true);
  });

  it.each([0, Number.MAX_SAFE_INTEGER])(
    'signs valid timestamp boundary %s without credentials',
    async (ts) => {
      const { socket, pending } = startAgent(undefined, { gateway_url: 'http://gateway' });
      expect(socket.url).toBe('ws://gateway');
      const connect = socket.challenge('nonce', ts);
      expect(connect.params.auth).toBeUndefined();
      verifyProof(connect, 'nonce', ts, '');
      socket.close();
      await pending;
    },
  );

  it.each([undefined, null, '1737264000000', -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'sends nothing for invalid timestamp %s',
    async (ts) => {
      const { socket, pending } = startAgent(undefined);
      socket.frame({ type: 'event', event: 'connect.challenge', payload: { nonce: 'nonce', ts } });
      expect(socket.requests).toEqual([]);
      expect(socket.closed).toBe(true);
      expect((await pending).error).toContain('Invalid OpenClaw connect challenge timestamp');
    },
  );

  it.each([
    [{ auth_password: 'password' }, {}, { OPENCLAW_GATEWAY_PASSWORD: 'other' }],
    [{}, {}, { OPENCLAW_GATEWAY_PASSWORD: 'password' }],
    [{}, { CLAWDBOT_GATEWAY_PASSWORD: 'password' }, { OPENCLAW_GATEWAY_TOKEN: 'other' }],
  ] as const)(
    'uses the selected password outside the proof for config %j and provider %j',
    async (config, env, host) => {
      mockProcessEnv(host);
      const { socket, pending } = startAgent(undefined, config, env);
      const connect = socket.challenge();
      expect(connect.params.auth).toEqual({ password: 'password' });
      verifyProof(connect, 'challenge', 123, '');
      socket.close();
      await pending;
    },
  );

  it('honors disabled device auth without creating an identity or requiring a timestamp', async () => {
    const { socket, pending } = startAgent(undefined, { disable_device_auth: true });
    socket.frame({ type: 'event', event: 'connect.challenge', payload: { nonce: 'nonce' } });
    expect(socket.take('connect').params.device).toBeUndefined();
    expect(fs.existsSync(devicePaths.device_identity_path)).toBe(false);
    socket.close();
    await pending;
  });

  it('reuses the paired token with write scope when the gateway config contains a SecretRef', async () => {
    const first = startAgent('main', { auth_token: 'pairing-secret' });
    const connect = first.socket.challenge();
    const id = verifyProof(connect, 'challenge', 123, 'pairing-secret');
    const { wait } = first.socket.startRun(connect, {
      type: 'hello-ok',
      auth: {
        deviceToken: 'issued',
        role: 'operator',
        scopes: ['operator.read'],
      },
    });
    first.socket.accept(wait, { status: 'ok' });
    await first.pending;
    expect(loadOpenClawDeviceAuthToken(authRecord())).toMatchObject({
      token: 'issued',
      scopes: ['operator.read'],
    });
    configureGateway({
      auth: {
        mode: 'token',
        token: { source: 'env', provider: 'default', id: 'OPENCLAW_GATEWAY_TOKEN' },
      },
    });
    const provider = await loadApiProvider('openclaw:agent:main', {
      options: { config: devicePaths },
    });
    expect(JSON.parse(JSON.stringify(provider))).toEqual({ provider: 'openclaw:agent:main' });
    const pending = provider.callApi('hello');
    const socket = sockets.at(-1)!;
    const next = socket.challenge('second', 456);
    expect(next.params.auth).toEqual({ deviceToken: 'issued' });
    expect(verifyProof(next, 'second', 456, 'issued')).toBe(id);
    const run = socket.startRun(next);
    socket.stream('assistant', { text: 'paired reply' });
    socket.accept(run.wait, { status: 'ok' });
    expect((await pending).output).toBe('paired reply');
  });

  it('reconnects after an auth mismatch and signs the new challenge with the cached token', async () => {
    const record = authRecord();
    // Version 1 pairing from an earlier Promptfoo install.
    const operator = {
      role: 'operator',
      token: 'cached',
      scopes: ['operator.read'],
      updatedAtMs: 123,
    };
    const pairing = { version: 1, deviceId: record.deviceId, tokens: { operator } };
    fs.writeFileSync(record.filePath, JSON.stringify(pairing));
    const { socket, pending } = startAgent('dev', { auth_token: 'bad' });
    const first = socket.challenge('first', 1);
    expect(first.params.auth).toEqual({ token: 'bad' });
    expect(verifyProof(first, 'first', 1, 'bad')).toBe(record.deviceId);
    socket.reject(first, {
      code: 'AUTH_UNAUTHORIZED',
      message: 'Invalid token',
      details: {
        code: 'AUTH_TOKEN_MISMATCH',
        canRetryWithDeviceToken: true,
        recommendedNextStep: 'retry_with_device_token',
      },
    });
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    expect(socket.closed).toBe(true);
    const retry = sockets[1];
    const next = retry.challenge('second', 2);
    expect(next.params.auth).toEqual({ deviceToken: 'cached' });
    expect(verifyProof(next, 'second', 2, 'cached')).toBe(record.deviceId);
    const { wait } = retry.startRun(next);
    retry.stream('assistant', { text: 'retried' });
    retry.accept(wait, { status: 'ok' });
    expect((await pending).output).toBe('retried');
  });

  it.each([
    ['explicit', 'stored'],
    [undefined, undefined],
  ] as const)(
    'only clears a mismatched token when it came from storage (override %s)',
    async (device_token, remaining) => {
      const record = authRecord();
      storeOpenClawDeviceAuthToken({ ...record, token: 'stored', scopes: ['operator.admin'] });
      const { socket, pending } = startAgent('dev', { device_token, scopes: ['operator.read'] });
      const connect = socket.challenge();
      expect(connect.params.scopes).toEqual(['operator.read']);
      expect(connect.params.auth).toEqual({ deviceToken: device_token ?? 'stored' });
      socket.reject(connect, {
        code: 'AUTH_DEVICE_TOKEN_MISMATCH',
        message: 'Mismatched device token',
      });
      expect((await pending).error).toContain('Mismatched device token');
      expect(loadOpenClawDeviceAuthToken(record)?.token).toBe(remaining);
    },
  );

  // Protocol 3 resolves raw global to main and loses the selected agent for raw unknown.
  it.each([
    ['dev', 'global', 'agent:dev:global'],
    ['dev', 'GLOBAL', 'agent:dev:GLOBAL'],
    ['main', 'global', 'global'],
    [undefined, 'global', 'global'],
    ['dev', 'unknown', 'agent:dev:unknown'],
    ['dev', 'Unknown', 'agent:dev:Unknown'],
  ] as const)(
    'routes agent %s with session %s through protocol 3',
    async (agentId, session_key, expected) => {
      const { socket, pending } = startAgent(agentId, { session_key });
      const { agent, wait } = socket.startRun(socket.challenge(), {
        type: 'hello-ok',
        protocol: 3,
      });
      expect(agent.params.agentId).toBe(agentId);
      expect(agent.params.sessionKey).toBe(expected);
      socket.accept(wait, { status: 'ok', output: 'terminal reply' });
      expect((await pending).output).toBe('terminal reply');
    },
  );

  it.each([
    [undefined, undefined, ''],
    [undefined, '   ', ''],
    ['main', '   ', 'agent:main:'],
    ['dev', undefined, 'agent:dev:'],
    ['default', undefined, 'agent:default:'],
    ['openclaw', undefined, 'agent:openclaw:'],
  ] as const)(
    'generates isolated sessions for agent %s with config %s',
    async (agentId, session_key, prefix) => {
      const id = 'openclaw:agent:' + (agentId ?? '');
      const provider = await loadApiProvider(id, {
        options: { config: { ...devicePaths, session_key } },
      });
      expect(provider.id()).toBe(agentId ? id : 'openclaw:agent');
      const sessions = [];
      for (let i = 0; i < 2; i++) {
        const pending = provider.callApi('hello');
        const socket = sockets.at(-1)!;
        const { agent, wait } = socket.startRun();
        expect(agent.params.agentId).toBe(agentId);
        expect(agent.params.sessionKey).toMatch(new RegExp('^' + prefix + 'promptfoo-.+'));
        sessions.push(agent.params.sessionKey);
        socket.accept(wait, { status: 'ok' });
        expect((await pending).output).toBe('No output from agent');
      }
      expect(sessions[0]).not.toBe(sessions[1]);
    },
  );

  it.each([
    [undefined, ' Unknown ', 'requires an explicit agent'],
    ['dev', 'agent:other:chat', 'targets agent "other"'],
    [undefined, 'agent:dev::tail', 'must use the form'],
    ['dev', ':tail', 'non-empty session ID'],
  ] as const)(
    'rejects agent %s session %s before opening a socket',
    async (agentId, session_key, message) => {
      const provider = new OpenClawAgentProvider(agentId, {
        config: { ...devicePaths, session_key },
      });
      const pending = provider.callApi('hello');
      sockets.at(-1)?.close();
      await expect(pending).rejects.toThrow(message);
      expect(sockets).toHaveLength(0);
    },
  );

  it('takes the latest assistant snapshot for the accepted run after a transient error', async () => {
    const pending = createOpenClawProvider('openclaw:agent').callApi('hello');
    const socket = sockets[0];
    expect(socket.url).toBe('ws://127.0.0.1:18789');
    socket.emit('message', Buffer.from('not json'));
    const { wait } = socket.startRun();
    socket.stream('lifecycle', { phase: 'error', error: 'transient' });
    socket.stream('assistant', { text: 'partial' });
    socket.stream('assistant', { text: 'correct answer' });
    socket.stream('assistant', { text: 'foreign answer' }, 'other-run');
    socket.stream('tool', { text: 'tool output' });
    socket.accept(wait, { status: 'ok' });
    expect((await pending).output).toBe('correct answer');
  });

  it.each(['lifecycle', 'error'])(
    'surfaces an unrecovered %s error after partial output',
    async (stream) => {
      const { socket, pending } = startAgent('dev');
      const { wait } = socket.startRun();
      socket.stream('assistant', { text: 'partial' });
      socket.stream(
        stream,
        stream === 'error' ? { reason: 'interrupted' } : { phase: 'error', error: 'interrupted' },
      );
      socket.stream('assistant', { delta: '' });
      socket.stream('assistant', { text: '' });
      socket.accept(wait, { status: 'ok' });
      const result = await pending;
      expect(result.output).toBeUndefined();
      expect(result.error).toContain('interrupted');
    },
  );

  it('accepts terminal recovery instead of stale partial text', async () => {
    const { socket, pending } = startAgent('dev');
    const { wait } = socket.startRun();
    socket.stream('assistant', { text: 'partial' });
    socket.stream('error', { error: 'interrupted' });
    socket.accept(wait, { status: 'ok', output: 'recovered' });
    expect((await pending).output).toBe('recovered');
  });

  it('honors terminal text when output is an empty string', async () => {
    const { socket, pending } = startAgent('dev');
    const { wait } = socket.startRun();
    socket.stream('assistant', { text: 'partial' });
    socket.stream('error', { error: 'interrupted' });
    socket.accept(wait, { status: 'ok', output: '', text: 'recovered' });
    expect((await pending).output).toBe('recovered');
  });

  it('reports an unrecovered lifecycle error', async () => {
    const { socket, pending } = startAgent('dev');
    const { wait } = socket.startRun();
    socket.stream('lifecycle', { phase: 'error', error: 'network failed' });
    socket.accept(wait, { status: 'ok' });
    expect((await pending).error).toContain('network failed');
  });

  it('reports connect failure before invoking the agent', async () => {
    const { socket, pending } = startAgent('dev');
    socket.reject(socket.challenge(), { code: 'AUTH_FAILED', message: 'Invalid token' });
    expect((await pending).error).toContain('Invalid token');
    expect(socket.requests).toEqual([]);
  });

  it('reports agent rejection', async () => {
    const { socket, pending } = startAgent('dev');
    socket.accept(socket.challenge(), { type: 'hello-ok' });
    socket.reject(socket.take('agent'), { message: 'Agent rejected' });
    expect((await pending).error).toContain('Agent rejected');
  });

  it('fails without sending agent.wait when acceptance has no run ID', async () => {
    const { socket, pending } = startAgent('dev');
    socket.accept(socket.challenge(), { type: 'hello-ok' });
    socket.accept(socket.take('agent'), { status: 'accepted' });
    expect(socket.requests).toEqual([]);
    expect((await pending).error).toContain('without a runId');
  });

  it('reports agent.wait rejection', async () => {
    const { socket, pending } = startAgent('dev');
    socket.reject(socket.startRun().wait, { message: 'Agent crashed' });
    expect((await pending).error).toContain('Agent crashed');
  });

  it.each([
    [{ status: 'error', error: 'network failed' }, 'network failed'],
    [{ status: 'timeout' }, 'timed out waiting for run run-1'],
  ] as const)('surfaces terminal wait payload %j', async (payload, message) => {
    const { socket, pending } = startAgent('dev');
    socket.accept(socket.startRun().wait, payload);
    expect((await pending).error).toContain(message);
  });

  it('closes the socket on a transport error', async () => {
    const { socket, pending } = startAgent('dev');
    socket.emit('error', new Error('connection refused'));
    expect((await pending).error).toContain('connection refused');
    expect(socket.closed).toBe(true);
  });

  it('closes the socket at the configured timeout', async () => {
    vi.useFakeTimers();
    const { socket, pending } = startAgent('dev', { timeoutMs: 5000 });
    vi.advanceTimersByTime(4999);
    expect(socket.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(socket.closed).toBe(true);
    expect((await pending).error).toContain('timed out');
  });

  it('closes all active sockets during cleanup and settles their pending calls', async () => {
    const provider = new OpenClawAgentProvider('dev', { config: devicePaths });
    const pending = [provider.callApi('one'), provider.callApi('two')];
    await provider.cleanup();
    expect(sockets.map((socket) => socket.closed)).toEqual([true, true]);
    for (const response of await Promise.all(pending)) {
      expect(response.error).toContain('closed unexpectedly');
    }
  });
});

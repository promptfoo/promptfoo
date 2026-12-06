import { getEventListeners } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { SpanStatusCode } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { OpenAICodexAppServerProvider } from '../../src/providers/openai/codex-app-server';
import { OpenInterpreterProvider } from '../../src/providers/openinterpreter';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { mockProcessEnv } from '../util/utils';
import { createMockAppServer, type MockAppServer, waitForMessage } from './appServerTestUtils';
import { interceptSpawn } from './openai/codexFixture';
import { installTracerSpy } from './openai/tracing';

import type { CodexAppServerConfig } from '../../src/providers/openai/codex-app-server';
import type { CallApiContextParams } from '../../src/types/index';

function createProvider(config: CodexAppServerConfig = {}) {
  return new OpenAICodexAppServerProvider({ config });
}

function promptContext(config: CodexAppServerConfig): CallApiContextParams {
  return { prompt: { raw: '{{input}}', label: 'Request', config }, vars: {} };
}

const spawn = vi.fn();

function enqueueServer(options?: Parameters<typeof createMockAppServer>[0]) {
  const server = createMockAppServer(options);
  spawn.mockReturnValueOnce(server.proc);
  return server;
}

async function reply(server: MockAppServer, method: string, result: unknown = {}) {
  const request = await server.next(method);
  server.send({ id: request.id, result });
  return request;
}

async function acceptTurn(server: MockAppServer, threadId: string, turnId: string) {
  const start = await reply(server, 'turn/start', { turn: { id: turnId, status: 'inProgress' } });
  expect(start.params.threadId).toBe(threadId);
  return (output: string) => completeTurn(server, threadId, turnId, output);
}

async function unsubscribe(server: MockAppServer, threadId: string) {
  const request = await reply(server, 'thread/unsubscribe', { status: 'unsubscribed' });
  expect(request.params.threadId).toBe(threadId);
}

function completeTurn(server: MockAppServer, threadId: string, turnId: string, delta?: string) {
  if (delta !== undefined) {
    server.send({
      method: 'item/agentMessage/delta',
      params: { threadId, turnId, itemId: 'message_' + turnId, delta },
    });
  }
  server.send({
    method: 'turn/completed',
    params: { threadId, turn: { id: turnId, status: 'completed', items: [], error: null } },
  });
}

// Let the mock acknowledge startup RPCs, then drive the stream during a real callApi.
async function startMockTurn(
  config: CodexAppServerConfig = {},
  prompt = 'Hello',
  context?: CallApiContextParams,
) {
  const threadId = config.thread_id ?? 'thr_mock';
  const ids = { threadId, turnId: 'turn_mock' };
  const server = enqueueServer({ autoReplyThread: threadId, holdTurn: true });
  const provider = createProvider(config);
  const result = provider.callApi(prompt, context);
  await server.next('turn/start');

  const notify = (method: string, params: Record<string, unknown>) =>
    server.send({ method, params: { ...ids, ...params } });

  return {
    ids,
    provider,
    server,
    stdout: server.stdout,
    result,
    sent: (method: string) => server.requests(method)[0],
    notify,
    item: (item: Record<string, unknown>) => notify('item/completed', { item }),
    request(id: number, method: string, params: Record<string, unknown>) {
      server.send({ id, method, params });
      return waitForMessage(server, (message) => message.id === id && message.method === undefined);
    },
    complete(delta?: string) {
      completeTurn(server, threadId, ids.turnId, delta);
      return result;
    },
  };
}

// Let the queued call run up to its next pending RPC.
const flushRequests = () => new Promise<void>((resolve) => setImmediate(resolve));

const createNoCleanupOptions = () => ({
  config: {
    thread_cleanup: 'none' as const,
  },
});

const createTracedNoCleanupOptions = () => ({
  config: {
    deep_tracing: true,
    thread_cleanup: 'none' as const,
  },
});

async function flushMicrotasks(): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    await Promise.resolve();
  }
}

async function waitForMessageWithoutTimers(
  server: MockAppServer,
  predicate: (message: any) => boolean,
): Promise<any> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const found = server.messages().find(predicate);
    if (found) {
      return found;
    }
    await flushMicrotasks();
  }
  throw new Error('Timed out waiting for mock app-server message');
}

describe('OpenAICodexAppServerProvider', () => {
  let restoreEnv: () => void;

  beforeEach(() => {
    restoreEnv = mockProcessEnv({ OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined });
    vi.clearAllMocks();
    interceptSpawn(spawn.mockReset());
  });

  afterEach(async () => {
    await providerRegistry.shutdownAll();
    cliState.setActiveOtlpReceiver();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    restoreEnv();
  });

  it('identifies MCP and dynamic tools on their execution spans', async () => {
    const spans = installTracerSpy();
    const turn = await startMockTurn();
    turn.item({ id: 'lookup', type: 'mcpToolCall', server: 'inventory', tool: 'lookup_order' });
    turn.item({ id: 'search', type: 'dynamicToolCall', tool: 'search_documents' });
    await turn.complete();

    expect(
      spans
        .filter((span) => span.attributes['gen_ai.operation.name'] === 'execute_tool')
        .map((span) => span.attributes['gen_ai.tool.name']),
    ).toEqual(['lookup_order', 'search_documents']);
  });

  it.each([
    [undefined, 'http/json', 'json'],
    ['json', 'http/json', 'json'],
    ['protobuf', 'http/protobuf', 'binary'],
  ] as const)(
    'routes native app-server spans to the eval receiver accepting %s',
    async (format, envProtocol, exporterProtocol) => {
      await cliState.withRequestTracingConfig(
        {
          enabled: true,
          otlp: {
            http: {
              enabled: true,
              host: '127.0.0.2',
              port: 14318,
              acceptFormats: format ? [format] : undefined,
            },
          },
        },
        async () => {
          const turn = await startMockTurn({ deep_tracing: true });
          await turn.complete();
        },
      );
      const [, args, { env }] = spawn.mock.calls[0];
      expect(env).toMatchObject({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.2:14318',
        OTEL_EXPORTER_OTLP_PROTOCOL: envProtocol,
      });
      expect(args).toContain(
        'otel.trace_exporter.otlp-http.endpoint="http://127.0.0.2:14318/v1/traces"',
      );
      expect(args).toContain('otel.trace_exporter.otlp-http.protocol="' + exporterProtocol + '"');
    },
  );

  it('routes app-server telemetry to the receiver actually shared by overlapping evals', async () => {
    cliState.setActiveOtlpReceiver({ host: '127.0.0.2', port: 14318, acceptFormats: ['protobuf'] });
    await cliState.withRequestTracingConfig(
      {
        enabled: true,
        otlp: { http: { enabled: true, host: '127.0.0.3', port: 24318, acceptFormats: ['json'] } },
      },
      async () => {
        const turn = await startMockTurn({ deep_tracing: true });
        await turn.complete();
      },
    );

    expect(spawn.mock.calls[0][2].env).toMatchObject({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.2:14318',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    });
  });

  it('initializes with safe defaults and validates config strictly', () => {
    const provider = new OpenAICodexAppServerProvider();

    expect(provider.id()).toBe('openai:codex-app-server');
    expect(provider.requiresApiKey()).toBe(false);

    const create = (config: Record<string, unknown>) =>
      new OpenAICodexAppServerProvider({ config });
    expect(() => create({ sandbox_mode: 'readonly' })).toThrow(
      /Invalid OpenAI Codex app-server config: sandbox_mode/,
    );
    expect(() => create({ sandboxMode: 'read-only' })).toThrow(
      /Invalid OpenAI Codex app-server config: \(root\)/,
    );
    expect(() => create({ service_tier: 'auto' })).toThrow(
      /Invalid OpenAI Codex app-server config: service_tier/,
    );
    expect(() => create({ personality: 'chatgpt' })).toThrow(
      /Invalid OpenAI Codex app-server config: personality/,
    );
    expect(() => create({ model: 'gpt-5.6-terra', model_reasoning_effort: 'ultra' })).not.toThrow();
    expect(() => create({ model: 'gpt-5.6-luna', model_reasoning_effort: 'max' })).not.toThrow();
  });

  it('runs a complete stdio app-server turn and normalizes the response', async () => {
    const turn = await startMockTurn(
      {
        apiKey: 'test-api-key',
        codex_path_override: '/usr/local/bin/codex',
        model: 'gpt-5.5',
        service_tier: 'fast',
        model_reasoning_effort: 'none',
        reasoning_summary: 'detailed',
        personality: 'friendly',
        approvals_reviewer: 'auto_review',
        base_instructions: 'You are evaluating repository quality.',
        developer_instructions: 'Return concise, actionable output.',
        collaboration_mode: {
          mode: 'plan',
          settings: {
            model: 'gpt-5.5',
            reasoning_effort: 'none',
            developer_instructions: null,
          },
        },
        thread_cleanup: 'none',
      },
      'Summarize this repo',
    );
    const { server, provider } = turn;
    const handshake = [
      'initialize',
      'initialized',
      'account/login/start',
      'thread/start',
      'turn/start',
    ];
    expect(
      server
        .messages()
        .map(({ method }) => method)
        .filter((method) => handshake.includes(method)),
    ).toEqual(handshake);
    expect(turn.sent('initialize').params).toMatchObject({
      clientInfo: { name: 'promptfoo_codex_app_server' },
      capabilities: { experimentalApi: true },
    });
    expect(turn.sent('account/login/start').params).toEqual({
      type: 'apiKey',
      apiKey: 'test-api-key',
    });
    expect(turn.sent('thread/start').params).toMatchObject({
      approvalPolicy: 'never',
      sandbox: 'read-only',
      ephemeral: true,
      model: 'gpt-5.5',
      serviceTier: 'fast',
      baseInstructions: 'You are evaluating repository quality.',
      developerInstructions: 'Return concise, actionable output.',
      personality: 'friendly',
      approvalsReviewer: 'auto_review',
    });
    expect(turn.sent('turn/start').params).toMatchObject({
      threadId: 'thr_mock',
      approvalsReviewer: 'auto_review',

      sandboxPolicy: { type: 'readOnly', access: { type: 'fullAccess' }, networkAccess: false },
      input: [{ type: 'text', text: 'Summarize this repo', text_elements: [] }],
      approvalPolicy: 'never',
      model: 'gpt-5.5',
      serviceTier: 'fast',
      effort: 'none',
      summary: 'detailed',
      personality: 'friendly',
      collaborationMode: {
        mode: 'plan',
        settings: {
          model: 'gpt-5.5',
          reasoning_effort: 'none',
          developer_instructions: null,
        },
      },
    });
    turn.notify('thread/tokenUsage/updated', {
      tokenUsage: {
        last: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 5, reasoningOutputTokens: 0 },
      },
    });
    turn.item({ type: 'agentMessage', id: 'item_msg', text: 'Final response' });
    const result = await turn.complete();

    expect(result.output).toBe('Final response');
    expect(result.sessionId).toBe('thr_mock');
    expect(result.tokenUsage).toEqual({
      prompt: 10,
      completion: 5,
      total: 15,
      cached: 2,
      completionDetails: { reasoning: 0 },
    });
    expect(result.cost).toBeCloseTo(0.000191, 10);
    expect(result.metadata?.codexAppServer).toMatchObject({
      threadId: 'thr_mock',
      turnId: 'turn_mock',
      model: 'gpt-5.5',
      sandboxMode: 'read-only',
      approvalPolicy: 'never',
      itemCounts: { agentMessage: 1 },
      notificationCount: 3,
    });
    expect(JSON.parse(result.raw as string)).toMatchObject({
      output: 'Final response',
      tokenUsage: {
        last: {
          inputTokens: 10,
          cachedInputTokens: 2,
          outputTokens: 5,
        },
      },
    });
    expect(spawn).toHaveBeenCalledWith(
      '/usr/local/bin/codex',
      ['app-server', '--listen', 'stdio://'],
      expect.objectContaining({
        env: expect.objectContaining({
          OPENAI_API_KEY: 'test-api-key',
          CODEX_API_KEY: 'test-api-key',
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    );

    expect(turn.sent('thread/unsubscribe')).toBeUndefined();
    expect(turn.sent('thread/archive')).toBeUndefined();
    await provider.cleanup();
    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  describe('on Windows', () => {
    const originalPlatform = process.platform;
    const cwd = process.cwd();
    let npmBinDir: string;
    let entrypoint: string;
    let restoreEnvironment: () => void;

    beforeEach(() => {
      restoreEnvironment = mockProcessEnv(
        Object.fromEntries(
          Object.keys(process.env)
            .filter((key) =>
              ['PATH', 'NODEFAULTCURRENTDIRECTORYINEXEPATH'].includes(key.toUpperCase()),
            )
            .map((key) => [key, undefined]),
        ),
      );
      npmBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo codex & npm-'));
      entrypoint = path.join(npmBinDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      fs.mkdirSync(path.dirname(entrypoint), { recursive: true });
      fs.writeFileSync(entrypoint, '');
      fs.writeFileSync(path.join(npmBinDir, 'codex.cmd'), '');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    });

    afterEach(() => {
      process.chdir(cwd);
      restoreEnvironment();
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      fs.rmSync(npmBinDir, { recursive: true, force: true });
    });

    function writeNative(directory = 'native', executable = 'codex.exe') {
      const dir = path.join(npmBinDir, directory);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, executable), '');
      return dir;
    }

    async function getSpawnCall(config: Record<string, unknown>) {
      spawn.mockImplementation(() => {
        throw new Error('spawn stub');
      });
      await new OpenAICodexAppServerProvider({ config }).callApi('Hello');
      return spawn.mock.calls[0];
    }

    it.each(['global', '.BIN'])('runs a %s npm installation with Node', async (directory) => {
      const binDirectory =
        directory === 'global' ? npmBinDir : path.join(npmBinDir, 'node_modules', directory);
      fs.mkdirSync(binDirectory, { recursive: true });
      fs.writeFileSync(path.join(binDirectory, 'codex.cmd'), '');

      const [command, args, options] = await getSpawnCall({ cli_env: { PATH: binDirectory } });

      expect(command).toBe(process.execPath);
      expect(args).toEqual([entrypoint, 'app-server', '--listen', 'stdio://']);
      expect(options).toEqual({
        env: expect.objectContaining({ PATH: binDirectory }),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    });

    it('discovers npm through an inherited mixed-case PATH name', async () => {
      mockProcessEnv({ PaTh: npmBinDir });

      const [command, args] = await getSpawnCall({ inherit_process_env: true });

      expect(command).toBe(process.execPath);
      expect(args[0]).toBe(entrypoint);
    });

    it.each([
      ['PATH', 'PaTh'],
      ['PaTh', 'Path'],
    ])('uses %s before %s when child PATH keys conflict', async (firstKey, laterKey) => {
      const nativeBinDir = writeNative();

      const [command, args] = await getSpawnCall({
        cli_env: { [laterKey]: nativeBinDir, [firstKey]: npmBinDir },
      });

      expect(command).toBe(process.execPath);
      expect(args[0]).toBe(entrypoint);
    });

    it('falls back to parent PATH when a file env leaves child PATH absent', async () => {
      mockProcessEnv({ PaTh: npmBinDir });

      const [command, args, options] = await cliState.withEnvFileOverrides(
        { PATH: undefined },
        () => getSpawnCall({}),
      );

      expect(Object.keys(options.env).some((key) => key.toUpperCase() === 'PATH')).toBe(false);
      expect(command).toBe(process.execPath);
      expect(args[0]).toBe(entrypoint);
    });

    it('preserves an explicitly empty child PATH instead of using parent PATH', async () => {
      mockProcessEnv({ PaTh: npmBinDir });

      const [command] = await getSpawnCall({ cli_env: { PATH: '' } });

      expect(command).toBe('codex');
    });

    it('passes shell metacharacters literally to Node without a shell', async () => {
      const value = 'spaces & | < > ^ %PATH% "quotes"';
      const [command, args, options] = await getSpawnCall({
        cli_env: { PATH: npmBinDir },
        cli_config: { model: value },
      });

      expect(command).toBe(process.execPath);
      expect(args).toEqual([
        entrypoint,
        'app-server',
        '--listen',
        'stdio://',
        '-c',
        `model=${JSON.stringify(value)}`,
      ]);
      expect(options.shell).toBeUndefined();
    });

    it.each([
      ['a bare Codex command', () => 'codex'],
      ['a bare Codex shim', () => 'codex.cmd'],
      ['a custom Codex wrapper', () => path.join(npmBinDir, 'codex.cmd')],
      ['a bare interpreter command', () => 'interpreter'],
      ['a native executable', () => path.join(npmBinDir, 'codex.exe')],
    ])('preserves %s supplied as an explicit override', async (_label, getCommand) => {
      // A custom wrapper can set environment variables before launching its adjacent npm package.
      fs.writeFileSync(path.join(npmBinDir, 'codex.cmd'), '@set CUSTOM_CODEX_ENV=enabled');
      const command = getCommand();

      const [spawnCommand, args] = await getSpawnCall({
        codex_path_override: command,
        cli_env: { PATH: npmBinDir },
      });

      expect(spawnCommand).toBe(command);
      expect(args).toEqual(['app-server', '--listen', 'stdio://']);
    });

    it('preserves the command when the npm entrypoint is missing', async () => {
      fs.unlinkSync(entrypoint);

      const [command] = await getSpawnCall({ cli_env: { PATH: npmBinDir } });

      expect(command).toBe('codex');
    });

    it.each([
      ['cwd', 'codex.exe'],
      ['cwd', 'codex.com'],
      ['earlier PATH', 'codex.exe'],
      ['later PATH', 'codex.exe'],
      ['relative PATH', 'codex.exe'],
    ])('preserves a native %s %s ahead of npm discovery', async (location, executable) => {
      const nativeBinDir = writeNative('native', executable);
      let searchPath = npmBinDir;
      if (location === 'cwd') {
        process.chdir(nativeBinDir);
      } else {
        if (location === 'relative PATH') {
          process.chdir(npmBinDir);
        }
        const nativePath = location === 'relative PATH' ? 'native' : nativeBinDir;
        searchPath =
          location === 'earlier PATH'
            ? [nativePath, npmBinDir].join(path.delimiter)
            : [npmBinDir, nativePath].join(path.delimiter);
      }

      const [command, args] = await getSpawnCall({
        working_dir: cwd,
        cli_env: { PATH: searchPath },
      });

      expect(command).toBe('codex');
      expect(args).toEqual(['app-server', '--listen', 'stdio://']);
    });

    it.each([
      ['NoDefaultCurrentDirectoryInExePath', ''],
      ['nodefaultcurrentdirectoryinexepath', '0'],
    ])('honors the parent cwd opt-out %s=%j', async (key, value) => {
      mockProcessEnv({ [key]: value });
      const nativeBinDir = writeNative();
      process.chdir(nativeBinDir);

      const [command, args] = await getSpawnCall({
        working_dir: cwd,
        // Unquoted empty PATH entries must not reintroduce cwd searching.
        cli_env: { PATH: `${path.delimiter}${npmBinDir}${path.delimiter}${path.delimiter}` },
      });

      expect(command).toBe(process.execPath);
      expect(args[0]).toBe(entrypoint);
    });

    it.each(['.', '""', "''", 'drive-relative'])(
      'preserves native cwd lookup explicitly requested by PATH entry %s',
      async (directory) => {
        mockProcessEnv({ NoDefaultCurrentDirectoryInExePath: '1' });
        const nativeBinDir = writeNative();
        process.chdir(nativeBinDir);

        const pathEntry =
          directory === 'drive-relative'
            ? (path.parse(nativeBinDir).root.match(/^[a-z]:/i)?.[0] ?? '.')
            : directory;
        const [command] = await getSpawnCall({
          working_dir: cwd,
          cli_env: { PATH: [pathEntry, npmBinDir].join(path.delimiter) },
        });

        expect(command).toBe('codex');
      },
    );

    it('does not use a child-only cwd opt-out to change parent executable lookup', async () => {
      const nativeBinDir = writeNative();
      process.chdir(nativeBinDir);

      const [command, , options] = await getSpawnCall({
        working_dir: cwd,
        cli_env: { PATH: npmBinDir, NoDefaultCurrentDirectoryInExePath: '1' },
      });

      expect(command).toBe('codex');
      expect(options.env.NoDefaultCurrentDirectoryInExePath).toBe('1');
    });

    it.each([
      ['"', `native${path.delimiter}directory`],
      ["'", `native${path.delimiter}directory`],
      ["'", "O'Brien"],
    ])(
      'preserves native binaries in PATH entries quoted with %s and named %s',
      async (quote, directory) => {
        const nativeBinDir = writeNative(directory);

        const [command] = await getSpawnCall({
          cli_env: { PATH: `${quote}${nativeBinDir}${quote}${path.delimiter}${npmBinDir}` },
        });

        expect(command).toBe('codex');
      },
    );

    it('ignores relative PATH entries that would discover npm in the cwd', async () => {
      process.chdir(npmBinDir);

      const [command] = await getSpawnCall({ working_dir: cwd, cli_env: { PATH: '.' } });

      expect(command).toBe('codex');
    });
  });

  it('emits a protocol turn span with nested usage when no turn/started notification arrives', async () => {
    const spans = installTracerSpy();
    const turn = await startMockTurn();
    turn.item({ type: 'agentMessage', id: 'msg', text: 'Done' });
    turn.notify('thread/tokenUsage/updated', {
      tokenUsage: {
        last: {
          inputTokens: 13,
          outputTokens: 5,
          cachedInputTokens: 2,
          cacheWriteInputTokens: 3,
          reasoningOutputTokens: 1,
        },
      },
    });
    await expect(turn.complete()).resolves.toMatchObject({ output: 'Done' });

    const turnSpan = spans.find((span) => span.name === 'gen_ai.turn 1');
    expect(turnSpan?.attributes).toMatchObject({
      'gen_ai.turn.index': 1,
      'gen_ai.usage.input_tokens': 13,
      'gen_ai.usage.output_tokens': 5,
      'gen_ai.usage.cache_read.input_tokens': 2,
      'gen_ai.usage.cache_creation.input_tokens': 3,
      'gen_ai.usage.reasoning.output_tokens': 1,
    });
    expect(turnSpan?.ended).toBe(true);

    const messageSpan = spans.find((span) => span.name === 'agent response');
    expect(messageSpan?.attributes['gen_ai.turn.index']).toBe(1);
  });

  it('keeps usage that arrives before the first turn/started on the response and span', async () => {
    const spans = installTracerSpy();
    const turn = await startMockTurn();
    turn.notify('thread/tokenUsage/updated', {
      tokenUsage: { last: { inputTokens: 21, outputTokens: 8 } },
    });
    turn.notify('turn/started', { turn: { id: turn.ids.turnId } });
    turn.item({ type: 'agentMessage', id: 'msg', text: 'Done' });

    await expect(turn.complete()).resolves.toMatchObject({
      output: 'Done',
      tokenUsage: { prompt: 21, completion: 8, total: 29 },
    });
    expect(spans.find((span) => span.name === 'gen_ai.turn 1')?.attributes).toMatchObject({
      'gen_ai.usage.input_tokens': 21,
      'gen_ai.usage.output_tokens': 8,
    });
  });

  it('ends an interrupted protocol span with an error and clears its usage on the next marker', async () => {
    const spans = installTracerSpy();
    const turn = await startMockTurn();
    const marker = { turn: { id: turn.ids.turnId } };
    turn.notify('turn/started', marker);
    turn.notify('thread/tokenUsage/updated', {
      tokenUsage: { last: { inputTokens: 9, outputTokens: 4 } },
    });
    turn.notify('turn/started', marker);

    const result = await turn.complete();
    expect(result.error).toBeUndefined();
    expect(result.tokenUsage).toBeUndefined();
    const turnSpans = spans.filter((span) => span.name.startsWith('gen_ai.turn '));
    expect(turnSpans).toHaveLength(2);
    expect(turnSpans[0]).toMatchObject({
      ended: true,
      status: {
        code: SpanStatusCode.ERROR,
        message: expect.stringContaining('not properly closed'),
      },
    });
    expect(turnSpans[1].ended).toBe(true);
    expect(turnSpans[1].attributes).not.toHaveProperty(['gen_ai.usage.input_tokens']);
    expect(turnSpans[1].attributes).not.toHaveProperty(['gen_ai.usage.output_tokens']);
  });

  it('uses the last completed agent message as the final output', async () => {
    const turn = await startMockTurn();
    turn.item({
      type: 'agentMessage',
      id: 'progress',
      text: '{"comments":[],"summary":"Inspecting diff."}',
    });
    turn.item({
      type: 'agentMessage',
      id: 'final',
      text: '{"comments":[],"summary":"No actionable findings."}',
    });
    turn.notify('item/agentMessage/delta', { itemId: 'final', delta: 'partial' });

    expect((await turn.complete()).output).toBe(
      '{"comments":[],"summary":"No actionable findings."}',
    );
  });

  it('declines command and file approvals by default, grants no permissions, and records decisions', async () => {
    const turn = await startMockTurn();
    const response = await turn.request(99, 'item/commandExecution/requestApproval', {
      ...turn.ids,
      itemId: 'cmd',
      command: 'cat .env',
      cwd: process.cwd(),
    });
    expect(response.result).toEqual({ decision: 'decline' });

    const file = await turn.request(100, 'item/fileChange/requestApproval', {
      ...turn.ids,
      itemId: 'patch',
    });
    expect(file.result).toEqual({ decision: 'decline' });
    const permission = await turn.request(101, 'item/permissions/requestApproval', {
      ...turn.ids,
      itemId: 'permission',
      permissions: { network: { enabled: true } },
    });
    expect(permission.result).toEqual({ permissions: {}, scope: 'turn' });

    const result = await turn.complete('Declined');
    expect(result.output).toBe('Declined');
    expect(result.metadata?.codexAppServer.serverRequests).toEqual([
      {
        id: 99,
        method: 'item/commandExecution/requestApproval',
        params: expect.objectContaining({ command: 'cat .env', itemId: 'cmd' }),
        response: { decision: 'decline' },
      },
      expect.objectContaining({ id: 100, response: { decision: 'decline' } }),
      expect.objectContaining({ id: 101, response: { permissions: {}, scope: 'turn' } }),
    ]);
  });

  it('continues with env-based auth when older app-server binaries lack account/login/start', async () => {
    const server = enqueueServer();

    const provider = new OpenAICodexAppServerProvider({
      config: {
        apiKey: 'legacy-api-key',
        thread_cleanup: 'none',
      },
    });

    const resultPromise = provider.callApi('Use legacy auth compatibility');

    await reply(server, 'initialize', {});

    const loginStart = await server.next('account/login/start');
    server.send({
      id: loginStart.id,
      error: {
        code: -32601,
        message: 'account/login/start is unavailable on this binary',
      },
    });

    await reply(server, 'thread/start', { thread: { id: 'thr_legacy_auth' } });
    await reply(server, 'turn/start', { turn: { id: 'turn_legacy_auth', status: 'inProgress' } });
    completeTurn(server, 'thr_legacy_auth', 'turn_legacy_auth', 'Legacy auth ok');

    await expect(resultPromise).resolves.toMatchObject({ output: 'Legacy auth ok' });
  });

  it.each([
    ['gpt-6.1-sol', 2_000, 500, 250, 0.013175],
    ['openai.gpt-6-sol', 2_000, 500, 250, 0.0145475],
    ['openai.gpt-6-astra', 2_000, 500, 250, undefined],
    ['openai.gpt-6.1-sol', 2_000, 500, 250, undefined],
    ['openai.gpt-6.2-astra', 2_000, 500, 250, undefined],
    ['openai.gpt-6.2-sol', 2_000, 500, 250, undefined],
    ['openai.gpt-6.1-terra', 272_000, 4_000, 3_000, 0.301345],
    ['openai.gpt-6.1-terra', 272_001, 4_000, 3_000, 0.5999422],
    ['openai.gpt-6.1-terra', 1_000, 0, undefined, undefined],
    ['openai.gpt-daybreak-blue-latest', 2_000, 500, 250, undefined],
    ['openai.gpt-6-luna', 2_000, 0, undefined, undefined],
    ['openai.gpt-6-luna', 2_000, 0, 0, 0.00077],
    ['openai.gpt-5.6-sol', 2_000, 500, undefined, undefined],
    ['openai.gpt-5.6-terra', 2_000, 500, undefined, undefined],
    ['openai.gpt-5.6-luna', 2_000, 500, undefined, undefined],
    ['openai.gpt-5.6-sol', 272_000, 100_000, 50_000, 0.8778],
    ['openai.gpt-5.6-sol', 272_001, 100_000, 50_000, 1.7446088],
  ] as const)(
    'prices a %s turn with %i input, %i cached and %s written tokens',
    async (model, inputTokens, cachedInputTokens, cacheWriteInputTokens, expected) => {
      const model_provider = model.startsWith('openai.') ? 'amazon-bedrock' : 'openai';
      const turn = await startMockTurn({ model, model_provider });
      const last = { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens: 1000 };
      turn.notify('thread/tokenUsage/updated', { tokenUsage: { last } });
      const result = await turn.complete('Done');
      expect(result.tokenUsage?.prompt).toBe(inputTokens);
      if (expected === undefined) {
        expect(result.cost).toBeUndefined();
      } else {
        expect(result.cost).toBeCloseTo(expected, 10);
      }
    },
  );

  it('charges for Bedrock usage without forwarding an ambient OpenAI key via env or login', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'ambient-key' });
    const turn = await startMockTurn({
      model: 'openai.gpt-5.6-sol',
      model_provider: 'amazon-bedrock',
    });
    turn.notify('thread/tokenUsage/updated', {
      tokenUsage: {
        last: {
          inputTokens: 2_000,
          cachedInputTokens: 500,
          cacheWriteInputTokens: 0,
          outputTokens: 1_000,
        },
      },
    });

    const result = await turn.complete('On Bedrock');
    expect(result.output).toBe('On Bedrock');
    expect(result.cost).toBeCloseTo(0.02882, 10);
    const env = spawn.mock.calls[0][2].env;
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.CODEX_API_KEY).toBeUndefined();
    expect(turn.sent('account/login/start')).toBeUndefined();
  });

  it('maps legacy approval requests by conversation id and legacy decision names', async () => {
    const turn = await startMockTurn({
      server_request_policy: { command_execution: 'acceptForSession', file_change: 'cancel' },
    });
    const conversationId = turn.ids.threadId;
    const commandApproval = await turn.request(401, 'execCommandApproval', {
      conversationId,
      callId: 'cmd',
      command: ['npm', 'test'],
      cwd: process.cwd(),
    });
    const patchApproval = await turn.request(402, 'applyPatchApproval', {
      conversationId,
      callId: 'patch',
      changes: { files: ['src/index.ts'] },
    });
    expect(commandApproval.result).toEqual({ decision: 'approved_for_session' });
    expect(patchApproval.result).toEqual({ decision: 'abort' });

    const result = await turn.complete('Legacy handled');
    expect(result.output).toBe('Legacy handled');
    expect(result.metadata?.codexAppServer.serverRequests).toMatchObject([
      { id: 401, method: 'execCommandApproval', response: { decision: 'approved_for_session' } },
      { id: 402, method: 'applyPatchApproval', response: { decision: 'abort' } },
    ]);
  });

  it('passes advanced approval, permission, and elicitation policy payloads', async () => {
    const granularApprovalPolicy = {
      granular: {
        sandbox_approval: true,
        rules: true,
        skill_approval: false,
        request_permissions: true,
        mcp_elicitations: true,
      },
    };
    const commandDecision = {
      applyNetworkPolicyAmendment: {
        network_policy_amendment: {
          host: 'registry.npmjs.org',
          action: 'allow' as const,
        },
      },
    };

    const permissionGrant = {
      network: { enabled: true },
      fileSystem: { read: ['/tmp/promptfoo-fixture'], write: null },
    };
    const elicitationResponse = {
      action: 'accept' as const,
      content: { project: 'promptfoo', severity: 'low' },
      _meta: { source: 'promptfoo-test' },
    };

    const turn = await startMockTurn({
      personality: 'pragmatic',
      approval_policy: granularApprovalPolicy,
      server_request_policy: {
        command_execution: commandDecision,
        permissions: { permissions: permissionGrant, scope: 'session' },
        mcp_elicitation: elicitationResponse,
      },
    });
    expect(turn.sent('thread/start').params.approvalPolicy).toEqual(granularApprovalPolicy);
    expect(turn.sent('turn/start').params.approvalPolicy).toEqual(granularApprovalPolicy);

    const command = await turn.request(501, 'item/commandExecution/requestApproval', {
      ...turn.ids,
      itemId: 'cmd',
      command: 'npm view promptfoo version',
    });
    const permissions = await turn.request(502, 'item/permissions/requestApproval', {
      ...turn.ids,
      itemId: 'perm',
      permissions: {
        network: { enabled: true },
        fileSystem: { read: ['/tmp/promptfoo-fixture'], write: ['/tmp/promptfoo-fixture'] },
      },
    });
    const elicitation = await turn.request(503, 'mcpServer/elicitation/request', {
      ...turn.ids,
      serverName: 'forms',
      mode: 'form',
      _meta: null,
      message: 'Provide project metadata',
      requestedSchema: { type: 'object', properties: { project: { type: 'string' } } },
    });
    expect(command.result).toEqual({ decision: commandDecision });
    expect(permissions.result).toEqual({ permissions: permissionGrant, scope: 'session' });
    expect(elicitation.result).toEqual(elicitationResponse);

    const result = await turn.complete('Advanced handled');
    expect(result.output).toBe('Advanced handled');
    expect(result.metadata?.codexAppServer.serverRequests).toEqual([
      expect.objectContaining({
        id: 501,
        method: 'item/commandExecution/requestApproval',
        response: { decision: commandDecision },
      }),
      expect.objectContaining({
        id: 502,
        method: 'item/permissions/requestApproval',
        response: { permissions: permissionGrant, scope: 'session' },
      }),
      expect.objectContaining({
        id: 503,
        method: 'mcpServer/elicitation/request',
        response: elicitationResponse,
      }),
    ]);
  });

  it('resumes a persistent thread with structured prompt items and leaves it subscribed', async () => {
    const output_schema = {
      type: 'object',
      properties: { reviewed: { type: 'boolean' } },
      required: ['reviewed'],
      additionalProperties: false,
    };
    const prompt = JSON.stringify([
      { type: 'text', text: 'Review this screenshot' },
      { type: 'local_image', path: '/tmp/screenshot.png' },
      { type: 'skill', name: 'skill-creator', path: '/tmp/skill-creator/SKILL.md' },
    ]);
    const turn = await startMockTurn(
      {
        thread_id: 'thr_existing',
        output_schema,
        service_tier: 'flex',
        persist_threads: true,
      },
      prompt,
    );
    expect(turn.sent('thread/resume').params).toMatchObject({
      threadId: 'thr_existing',
      approvalPolicy: 'never',
      sandbox: 'read-only',
      serviceTier: 'flex',
    });
    expect(turn.sent('turn/start').params).toMatchObject({
      serviceTier: 'flex',
      outputSchema: output_schema,
    });
    expect(turn.sent('turn/start').params.input).toEqual([
      { type: 'text', text: 'Review this screenshot', text_elements: [] },
      { type: 'localImage', path: '/tmp/screenshot.png' },
      { type: 'skill', name: 'skill-creator', path: '/tmp/skill-creator/SKILL.md' },
    ]);
    turn.notify('item/agentMessage/delta', { itemId: 'msg', delta: '{"reviewed":' });
    turn.notify('item/agentMessage/delta', { itemId: 'msg', delta: 'true}' });
    expect((await turn.complete()).output).toBe('{"reviewed":true}');
    expect(turn.sent('thread/unsubscribe')).toBeUndefined();
    expect(turn.sent('thread/archive')).toBeUndefined();
  });

  it.each([
    ['acknowledged', { result: { status: 'unsubscribed' } }],
    ['rejected', { error: { code: -32000, message: 'stale subscription already closed' } }],
  ])('re-resumes with new authority when stale unsubscribe is %s', async (_, response) => {
    const server = enqueueServer();
    const thread = { id: 'authority' };
    const provider = createProvider({ thread_id: thread.id, persist_threads: true });
    const modes = ['danger-full-access', 'read-only', 'danger-full-access'] as const;

    for (const [index, sandbox_mode] of modes.entries()) {
      const result = provider.callApi('Check authority', promptContext({ sandbox_mode }));
      if (index === 0) {
        await reply(server, 'initialize');
      } else {
        const stale = await server.next('thread/unsubscribe');
        expect(stale.params.threadId).toBe(thread.id);
        expect(server.requests('thread/resume')).toHaveLength(index);
        server.send({ id: stale.id, ...response });
      }
      const resume = await reply(server, 'thread/resume', { thread });
      expect(resume.params).toMatchObject({ threadId: thread.id, sandbox: sandbox_mode });
      const finish = await acceptTurn(server, thread.id, 'turn_' + index);
      finish(sandbox_mode);
      expect((await result).output).toBe(sandbox_mode);
    }
    expect(server.requests('thread/unsubscribe')).toHaveLength(2);
  });

  it('reconnects before re-resuming when stale unsubscribe times out', async () => {
    vi.useFakeTimers();
    const first = enqueueServer();
    const fresh = enqueueServer();
    const thread = { id: 'authority' };
    const provider = createProvider({
      request_timeout_ms: 1,
      thread_id: thread.id,
      persist_threads: true,
    });

    const original = provider.callApi(
      'First',
      promptContext({ sandbox_mode: 'danger-full-access' }),
    );
    await reply(first, 'initialize');
    await reply(first, 'thread/resume', { thread });
    const finishOriginal = await acceptTurn(first, thread.id, 'turn1');
    finishOriginal('First result');
    expect((await original).output).toBe('First result');

    const second = provider.callApi('Second', promptContext({ sandbox_mode: 'read-only' }));
    const queued = provider.callApi('Third', promptContext({ sandbox_mode: 'read-only' }));
    expect((await first.next('thread/unsubscribe')).params.threadId).toBe(thread.id);
    await vi.advanceTimersByTimeAsync(1);
    expect(first.proc.kill).toHaveBeenCalledWith('SIGTERM');

    await reply(fresh, 'initialize');
    const resume = await reply(fresh, 'thread/resume', { thread });
    expect(resume.params).toMatchObject({ threadId: thread.id, sandbox: 'read-only' });
    const finishSecond = await acceptTurn(fresh, thread.id, 'turn2');
    expect(fresh.requests('turn/start')).toHaveLength(1);
    finishSecond('Recovered');
    expect((await second).output).toBe('Recovered');

    const finishQueued = await acceptTurn(fresh, thread.id, 'turn3');
    finishQueued('Reused');
    expect((await queued).output).toBe('Reused');
    expect(fresh.requests('thread/resume')).toHaveLength(1);
    expect(fresh.proc.kill).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['thread/start', {}, 'thread/unsubscribe'],
    ['thread/resume', { thread_id: 'thr_existing' }, 'thread/unsubscribe'],
    ['thread/start', { thread_cleanup: 'archive' }, 'thread/archive'],
  ] as const)(
    'releases the non-persistent %s thread with %j via %s after completion',
    async (method, config, cleanup) => {
      const turn = await startMockTurn(config);
      expect(turn.sent(method)).toBeDefined();
      expect(turn.sent(cleanup)).toBeUndefined();
      turn.notify('item/agentMessage/delta', { itemId: 'msg', delta: 'Done' });
      const result = await turn.complete();

      expect(result).toMatchObject({ output: 'Done', sessionId: turn.ids.threadId });
      expect(turn.sent(cleanup).params).toEqual({ threadId: turn.ids.threadId });
    },
  );

  it('keeps a resumed thread serialized through cleanup when a queued caller aborts', async () => {
    const thread = { id: 'existing' };
    const server = enqueueServer();
    const provider = createProvider({ thread_id: thread.id });
    const controller = new AbortController();
    const first = provider.callApi('First');
    const cancelled = provider.callApi('Cancel', undefined, { abortSignal: controller.signal });
    const last = provider.callApi('Last');

    await reply(server, 'initialize');
    await reply(server, 'thread/resume', { thread });
    const finishFirst = await acceptTurn(server, thread.id, 'turn1');
    expect(server.requests('thread/resume')).toHaveLength(1);
    finishFirst('First result');
    const cleanup = await server.next('thread/unsubscribe');
    expect(cleanup.params.threadId).toBe(thread.id);
    controller.abort();
    expect((await cancelled).error).toBe('OpenAI Codex app-server call aborted');
    await flushRequests();
    expect(server.requests('thread/resume')).toHaveLength(1);
    expect(server.requests('turn/start')).toHaveLength(1);

    server.send({ id: cleanup.id, result: { status: 'unsubscribed' } });
    expect((await first).output).toBe('First result');
    await reply(server, 'thread/resume', { thread });
    const finishLast = await acceptTurn(server, thread.id, 'turn2');
    finishLast('Last result');
    await unsubscribe(server, thread.id);
    expect((await last).output).toBe('Last result');
    expect(server.requests('thread/unsubscribe')).toHaveLength(2);
  });

  it('serializes deep-tracing turns that resume the same thread id', async () => {
    const thread = { id: 'existing' };
    const first = enqueueServer();
    const second = enqueueServer();
    const provider = createProvider({
      deep_tracing: true,
      thread_id: thread.id,
      thread_cleanup: 'none',
    });
    const original = provider.callApi('First');
    const queued = provider.callApi('Second');

    await reply(first, 'initialize');
    await reply(second, 'initialize');
    expect(spawn.mock.calls[0][1]).toEqual(
      expect.arrayContaining([
        'otel.trace_exporter.otlp-http.endpoint="http://127.0.0.1:4318/v1/traces"',
        'otel.trace_exporter.otlp-http.protocol="json"',
      ]),
    );
    await reply(first, 'thread/resume', { thread });
    const finishFirst = await acceptTurn(first, thread.id, 'turn1');
    expect(second.requests('thread/resume')).toHaveLength(0);
    finishFirst('First result');

    await reply(second, 'thread/resume', { thread });
    const finishSecond = await acceptTurn(second, thread.id, 'turn2');
    finishSecond('Second result');
    expect((await original).output).toBe('First result');
    expect((await queued).output).toBe('Second result');
  });

  it('ignores late notifications from completed turn ids on shared threads', async () => {
    const thread = { id: 'existing' };
    const server = enqueueServer();
    const provider = createProvider({ thread_id: thread.id, thread_cleanup: 'none' });
    const original = provider.callApi('First');
    await reply(server, 'initialize');
    await reply(server, 'thread/resume', { thread });
    const finishFirst = await acceptTurn(server, thread.id, 'turn1');
    finishFirst('First result');
    expect((await original).output).toBe('First result');

    const current = provider.callApi('Second');
    await reply(server, 'thread/resume', { thread });
    await acceptTurn(server, thread.id, 'turn2');
    server.send({
      method: 'item/agentMessage/delta',
      params: { threadId: thread.id, turnId: 'turn2', itemId: 'current', delta: 'Second result' },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: { threadId: thread.id, turnId: 'turn1', itemId: 'old', delta: 'Late old event' },
    });
    completeTurn(server, thread.id, 'turn2');
    expect((await current).output).toBe('Second result');
  });

  it('replaces an inactive thread in a full pool even when unsubscribe fails', async () => {
    const server = enqueueServer();
    const provider = createProvider({ persist_threads: true, thread_pool_size: 1 });
    const original = provider.callApi('First');
    await reply(server, 'initialize');
    await reply(server, 'thread/start', { thread: { id: 'old' } });
    const finishFirst = await acceptTurn(server, 'old', 'turn1');
    finishFirst('First result');
    expect((await original).output).toBe('First result');

    const next = provider.callApi('Second');
    const stale = await server.next('thread/unsubscribe');
    expect(stale.params.threadId).toBe('old');
    expect(server.requests('thread/start')).toHaveLength(1);
    server.send({ id: stale.id, error: { code: -32000, message: 'already gone' } });
    await reply(server, 'thread/start', { thread: { id: 'fresh' } });
    const finishNext = await acceptTurn(server, 'fresh', 'turn2');
    finishNext('Second result');
    expect((await next).output).toBe('Second result');
  });

  it.each(['pending', 'cached'] as const)(
    'replaces a %s persistent thread when its app-server process exits',
    async (state) => {
      const server = enqueueServer();
      const fresh = enqueueServer({ autoReplyThread: 'fresh', autoReplyText: 'Recovered' });
      const provider = createProvider({ persist_threads: true });

      const original = provider.callApi('Same prompt');
      await reply(server, 'initialize');
      const pending = await server.next('thread/start');
      if (state === 'cached') {
        server.send({ id: pending.id, result: { thread: { id: 'cached' } } });
        const finish = await acceptTurn(server, 'cached', 'turn1');
        finish('First result');
        expect((await original).output).toBe('First result');
      }

      const exitCode = state === 'cached' ? 0 : 1;
      server.proc.exitCode = exitCode;
      server.proc.emit('exit', exitCode, null);
      const next = provider.callApi('Same prompt');
      if (state === 'pending') {
        expect((await original).error).toContain('exited with code 1 signal null');
      }
      expect((await fresh.next('turn/start')).params.threadId).toBe('fresh');
      expect(await next).toMatchObject({ sessionId: 'fresh', output: 'Recovered' });
      expect(fresh.requests('thread/start')[0].params.ephemeral).toBe(true);
    },
  );

  it('starts a new thread for each non-reusable process even with persistence enabled', async () => {
    const provider = createProvider({
      persist_threads: true,
      reuse_server: false,
      thread_cleanup: 'none',
    });
    for (const id of ['first', 'second']) {
      const output = 'From ' + id;
      const server = enqueueServer({ autoReplyThread: id, autoReplyText: output });
      expect(await provider.callApi('Same prompt')).toMatchObject({ sessionId: id, output });
      expect(server.requests('turn/start')[0].params.threadId).toBe(id);
      expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
    }
  });

  it.each(['pending', 'active'] as const)(
    'protects the %s thread when another start exceeds capacity, then evicts the first to finish',
    async (phase) => {
      const server = enqueueServer();
      const provider = createProvider({ persist_threads: true, thread_pool_size: 1 });
      const first = provider.callApi('First');
      await reply(server, 'initialize');
      const thread = await server.next('thread/start');
      const activate = async () => {
        server.send({ id: thread.id, result: { thread: { id: 'first' } } });
        return acceptTurn(server, 'first', 'turn1');
      };
      const active = phase === 'active' ? await activate() : undefined;

      const second = provider.callApi('Second');
      await flushRequests();
      expect(server.requests('thread/unsubscribe')).toHaveLength(0);
      const next = await server.next('thread/start');
      const finishFirst = active ?? (await activate());
      server.send({ id: next.id, result: { thread: { id: 'second' } } });
      const finishSecond = await acceptTurn(server, 'second', 'turn2');
      expect(server.requests('thread/unsubscribe')).toEqual([]);

      finishSecond('Second result');
      await unsubscribe(server, 'second');
      finishFirst('First result');
      expect((await second).output).toBe('Second result');
      expect((await first).output).toBe('First result');
    },
  );

  it('shares a pending start and serializes rendered prompts from the same template', async () => {
    const server = enqueueServer();
    const provider = createProvider({ persist_threads: true });
    const first = provider.callApi('First', promptContext({}));
    const second = provider.callApi('Second', promptContext({}));

    await reply(server, 'initialize');
    await reply(server, 'thread/start', { thread: { id: 'shared' } });
    const finishFirst = await acceptTurn(server, 'shared', 'turn1');
    await flushRequests();
    expect(server.requests('thread/start')).toHaveLength(1);
    expect(server.requests('turn/start')).toHaveLength(1);
    finishFirst('First result');

    const finishSecond = await acceptTurn(server, 'shared', 'turn2');
    expect(server.requests('turn/start').map(({ params }) => params.input[0].text)).toEqual([
      'First',
      'Second',
    ]);
    finishSecond('Second result');
    expect((await first).output).toBe('First result');
    expect((await second).output).toBe('Second result');
  });

  it.each(['thread/start', 'thread/resume'])(
    'preserves a shared %s after one caller aborts and reuses the resulting thread',
    async (method) => {
      const server = enqueueServer();
      const thread = { id: 'shared' };
      const provider = createProvider({
        persist_threads: true,
        thread_id: method === 'thread/resume' ? thread.id : undefined,
      });
      const controller = new AbortController();
      const first = provider.callApi('First', promptContext({}), {
        abortSignal: controller.signal,
      });
      const second = provider.callApi('Second', promptContext({}));
      await reply(server, 'initialize');
      const pending = await server.next(method);
      controller.abort();
      expect((await first).error).toBe('OpenAI Codex app-server call aborted');
      expect(server.proc.kill).not.toHaveBeenCalled();
      await flushRequests();
      expect(server.requests(method)).toHaveLength(1);

      server.send({ id: pending.id, result: { thread } });
      const finishSecond = await acceptTurn(server, thread.id, 'turn2');
      finishSecond('Survived');
      expect((await second).output).toBe('Survived');

      const third = provider.callApi('Third', promptContext({}));
      const finishThird = await acceptTurn(server, thread.id, 'turn3');
      finishThird('Cached');
      expect((await third).output).toBe('Cached');
      expect(server.requests(method)).toHaveLength(1);
      expect(server.requests('thread/unsubscribe')).toEqual([]);
      expect(spawn).toHaveBeenCalledTimes(1);
    },
  );

  it('caches ephemeral and durable threads separately for the same prompt', async () => {
    const server = enqueueServer();
    const provider = createProvider({ persist_threads: true, thread_pool_size: 2 });
    const first = provider.callApi('Prompt', promptContext({ ephemeral: true }));
    await reply(server, 'initialize');
    const ephemeral = await reply(server, 'thread/start', { thread: { id: 'ephemeral' } });
    expect(ephemeral.params.ephemeral).toBe(true);
    const finishFirst = await acceptTurn(server, 'ephemeral', 'turn1');
    finishFirst('First result');
    expect(await first).toMatchObject({ sessionId: 'ephemeral', output: 'First result' });

    const second = provider.callApi('Prompt', promptContext({ ephemeral: false }));
    const durable = await reply(server, 'thread/start', { thread: { id: 'durable' } });
    expect(durable.params.ephemeral).toBe(false);
    const finishSecond = await acceptTurn(server, 'durable', 'turn2');
    finishSecond('Second result');
    expect(await second).toMatchObject({ sessionId: 'durable', output: 'Second result' });

    const third = provider.callApi('Prompt', promptContext({ ephemeral: true }));
    const finishThird = await acceptTurn(server, 'ephemeral', 'turn3');
    finishThird('Cached');
    expect(await third).toMatchObject({ sessionId: 'ephemeral', output: 'Cached' });
    expect(server.requests('thread/start')).toHaveLength(2);
  });

  it('answers first-option questions and invokes a configured dynamic tool', async () => {
    const turn = await startMockTurn({
      server_request_policy: {
        user_input: 'first-option',
        dynamic_tools: { classify: { success: true, text: '{"label":"safe"}' } },
      },
    });
    const input = await turn.request(100, 'item/tool/requestUserInput', {
      ...turn.ids,
      itemId: 'question',
      questions: [
        { id: 'severity', options: [{ label: 'high' }, { label: 'low' }] },
        { id: '__proto__', options: [{ label: 'safe' }] },
      ],
    });
    expect(input.result.answers.severity).toEqual({ answers: ['high'] });
    expect(Object.hasOwn(input.result.answers, '__proto__')).toBe(true);
    expect(input.result.answers.__proto__).toEqual({ answers: ['safe'] });

    const tool = await turn.request(101, 'item/tool/call', {
      ...turn.ids,
      callId: 'call',
      tool: 'classify',
      arguments: { text: 'hello' },
    });
    expect(tool.result).toEqual({
      contentItems: [{ type: 'inputText', text: '{"label":"safe"}' }],
      success: true,
    });
    const result = await turn.complete('Done');
    expect(result.output).toBe('Done');
    expect(result.metadata?.codexAppServer.serverRequests).toHaveLength(2);
  });

  it.each(['timeout', 'abort'])('interrupts the active turn on %s', async (cause) => {
    vi.useFakeTimers();
    const server = enqueueServer({ autoReplyThread: 'active', holdTurn: true });
    const provider = createProvider({ turn_timeout_ms: 1 });
    const controller = new AbortController();
    const result = provider.callApi('Wait', undefined, { abortSignal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    expect(server.requests('turn/start')).toHaveLength(1);
    if (cause === 'timeout') {
      await vi.advanceTimersByTimeAsync(1);
      expect((await result).error).toContain('turn timed out after 1ms');
    } else {
      controller.abort();
      expect((await result).error).toBe('OpenAI Codex app-server call aborted');
    }
    expect(server.requests('turn/interrupt')[0]?.params).toEqual({
      threadId: 'active',
      turnId: 'turn_mock',
    });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('removes abort listeners when a JSON-RPC turn/start times out', async () => {
    vi.useFakeTimers();
    const server = enqueueServer();
    const controller = new AbortController();
    const provider = createProvider({ request_timeout_ms: 1 });
    const result = provider.callApi('Wait', undefined, { abortSignal: controller.signal });

    await reply(server, 'initialize');
    await reply(server, 'thread/start', { thread: { id: 'active' } });
    await server.next('turn/start');
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).error).toContain('request timed out: turn/start');
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('restarts a reused process when a thread request reaches the current prompt deadline', async () => {
    vi.useFakeTimers();
    const server = enqueueServer();
    const fresh = enqueueServer({ autoReplyThread: 'fresh', autoReplyText: 'Recovered' });
    const provider = createProvider({ request_timeout_ms: 1000, thread_cleanup: 'none' });
    const first = provider.callApi('First');
    await reply(server, 'initialize');
    await reply(server, 'thread/start', { thread: { id: 'first' } });
    const finish = await acceptTurn(server, 'first', 'turn1');
    finish('First result');
    expect((await first).output).toBe('First result');

    const second = provider.callApi('Second', promptContext({ request_timeout_ms: 17 }));
    await server.next('thread/start');
    const settled = vi.fn();
    void second.then(settled);
    await vi.advanceTimersByTimeAsync(16);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith({
      error:
        'Error calling OpenAI Codex app-server: codex app-server request timed out: thread/start',
    });
    expect(server.requests('thread/start')).toHaveLength(2);
    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');

    expect(await provider.callApi('Recover')).toMatchObject({
      sessionId: 'fresh',
      output: 'Recovered',
    });
    expect(fresh.requests('turn/start')[0].params.threadId).toBe('fresh');
  });

  it('keeps unrelated and future turns on a shared process when a thread start aborts', async () => {
    const server = enqueueServer();
    const controller = new AbortController();
    const provider = createProvider();
    const active = provider.callApi('Active');
    await reply(server, 'initialize');
    await reply(server, 'thread/start', { thread: { id: 'active' } });
    const finishActive = await acceptTurn(server, 'active', 'turn1');

    const aborted = provider.callApi('Cancel', undefined, { abortSignal: controller.signal });
    const pending = await server.next('thread/start');
    controller.abort();
    expect((await aborted).error).toBe('OpenAI Codex app-server call aborted');
    server.send({ id: pending.id, result: { thread: { id: 'late' } } });
    await unsubscribe(server, 'late');
    expect(server.requests('turn/start')).toHaveLength(1);

    finishActive('Survived');
    await unsubscribe(server, 'active');
    expect((await active).output).toBe('Survived');

    const future = provider.callApi('Future');
    await reply(server, 'thread/start', { thread: { id: 'future' } });
    const finishFuture = await acceptTurn(server, 'future', 'turn3');
    finishFuture('Reused');
    await unsubscribe(server, 'future');
    expect((await future).output).toBe('Reused');
    expect(server.proc.kill).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('finishes aborted explicit-resume cleanup before re-resuming the thread', async () => {
    const server = enqueueServer();
    const thread = { id: 'existing' };
    const controller = new AbortController();
    const provider = createProvider({ thread_id: thread.id });
    const aborted = provider.callApi('Cancel', undefined, { abortSignal: controller.signal });
    await reply(server, 'initialize');
    const pending = await server.next('thread/resume');
    controller.abort();
    expect((await aborted).error).toBe('OpenAI Codex app-server call aborted');

    const next = provider.callApi('Next');
    await flushRequests();
    expect(server.requests('thread/resume')).toHaveLength(1);
    server.send({ id: pending.id, result: { thread } });
    const cleanup = await server.next('thread/unsubscribe');
    expect(cleanup.params.threadId).toBe(thread.id);
    expect(server.requests('thread/resume')).toHaveLength(1);
    expect(server.requests('turn/start')).toHaveLength(0);
    server.send({ id: cleanup.id, result: { status: 'unsubscribed' } });

    await reply(server, 'thread/resume', { thread });
    const finish = await acceptTurn(server, thread.id, 'turn2');
    finish('Safe');
    await unsubscribe(server, thread.id);
    expect((await next).output).toBe('Safe');
    expect(server.proc.kill).not.toHaveBeenCalled();
  });

  it('cleans up a failed startup and retries with a fresh app-server process', async () => {
    vi.useFakeTimers();
    const server = enqueueServer();
    const fresh = enqueueServer({ autoReplyThread: 'fresh', autoReplyText: 'Recovered' });
    const provider = createProvider();
    const failed = provider.callApi('First', promptContext({ startup_timeout_ms: 1 }));
    await server.next('initialize');
    await vi.advanceTimersByTimeAsync(1);
    expect((await failed).error).toContain('request timed out: initialize');
    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');

    expect(await provider.callApi('Recover')).toMatchObject({
      sessionId: 'fresh',
      output: 'Recovered',
    });
    expect(fresh.requests('turn/start')[0].params.threadId).toBe('fresh');
  });

  it('merges prompt-level nested config with provider defaults', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        thread_cleanup: 'none',
        cli_config: {
          provider_only: true,
          shared_config: 'provider',
        },
        cli_env: {
          PROVIDER_ONLY: 'yes',
          SHARED_ENV: 'provider',
        },
        server_request_policy: {
          command_execution: 'decline',
          file_change: 'decline',
          permissions: {
            permissions: { read: true },
            scope: 'session',
            strict_auto_review: true,
          },
          dynamic_tools: {
            providerTool: {
              text: 'provider tool result',
            },
          },
        },
      },
    });

    const resultPromise = provider.callApi('Merged nested config', {
      prompt: {
        raw: 'Merged nested config',
        config: {
          cli_config: {
            prompt_only: true,
            shared_config: 'prompt',
          },
          cli_env: {
            PROMPT_ONLY: 'yes',
            SHARED_ENV: 'prompt',
          },
          server_request_policy: { command_execution: 'accept' },
        },
      },
    } as any);

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    const spawnArgs = spawn.mock.calls[0][1] as string[];
    expect(spawnArgs).toEqual(
      expect.arrayContaining(['provider_only=true', 'prompt_only=true', 'shared_config="prompt"']),
    );
    const spawnEnv = spawn.mock.calls[0][2].env as Record<string, string>;
    expect(spawnEnv.PROVIDER_ONLY).toBe('yes');
    expect(spawnEnv.PROMPT_ONLY).toBe('yes');
    expect(spawnEnv.SHARED_ENV).toBe('prompt');

    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_nested_config' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_nested_config', status: 'inProgress' } },
    });

    server.send({
      id: 351,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'thr_nested_config',
        turnId: 'turn_nested_config',
        itemId: 'cmd_nested_config',
        command: 'npm test',
      },
    });
    const commandApproval = await waitForMessage(
      server,
      (message) => message.id === 351 && message.result,
    );
    expect(commandApproval.result).toEqual({ decision: 'accept' });

    server.send({
      id: 352,
      method: 'item/fileChange/requestApproval',
      params: {
        threadId: 'thr_nested_config',
        turnId: 'turn_nested_config',
        itemId: 'file_nested_config',
        changes: { files: ['src/index.ts'] },
      },
    });
    const fileApproval = await waitForMessage(
      server,
      (message) => message.id === 352 && message.result,
    );
    expect(fileApproval.result).toEqual({ decision: 'decline' });

    server.send({
      id: 353,
      method: 'item/permissions/requestApproval',
      params: {
        threadId: 'thr_nested_config',
        turnId: 'turn_nested_config',
        itemId: 'perm_nested_config',
      },
    });
    const permissionsApproval = await waitForMessage(
      server,
      (message) => message.id === 353 && message.result,
    );
    expect(permissionsApproval.result).toEqual({
      permissions: { read: true },
      scope: 'session',
      strictAutoReview: true,
    });

    server.send({
      id: 354,
      method: 'item/tool/call',
      params: {
        threadId: 'thr_nested_config',
        turnId: 'turn_nested_config',
        callId: 'tool_nested_config',
        tool: 'providerTool',
        arguments: {},
      },
    });
    const dynamicToolResponse = await waitForMessage(
      server,
      (message) => message.id === 354 && message.result,
    );
    expect(dynamicToolResponse.result).toEqual({
      contentItems: [{ type: 'inputText', text: 'provider tool result' }],
      success: true,
    });

    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_nested_config',
        turnId: 'turn_nested_config',
        itemId: 'msg_nested_config',
        delta: 'Merged config done',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_nested_config',
        turn: { id: 'turn_nested_config', status: 'completed', items: [], error: null },
      },
    });

    await expect(resultPromise).resolves.toMatchObject({ output: 'Merged config done' });
  });

  it('renders prompt-level config templates with test vars before use', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const attachedProviderId = vi.fn(() => 'attached-provider');
    const attachedProvider: Record<string, unknown> = {
      id: attachedProviderId,
    };
    attachedProvider.self = attachedProvider;

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const resultPromise = provider.callApi('Rendered config', {
      vars: {
        envValue: 'rendered-env',
        modelName: 'gpt-5.4',
        workspaceDir: process.cwd(),
      },
      prompt: {
        raw: 'Rendered config',
        config: {
          working_dir: '{{ workspaceDir }}',
          model: '{{ modelName }}',
          provider: attachedProvider,
          cli_config: {
            rendered_config: '{{ envValue }}',
          },
          cli_env: {
            RENDERED_VALUE: '{{ envValue }}',
          },
        },
      },
    } as any);

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    const spawnArgs = spawn.mock.calls[0][1] as string[];
    expect(spawnArgs).toEqual(expect.arrayContaining(['rendered_config="rendered-env"']));
    const spawnEnv = spawn.mock.calls[0][2].env as Record<string, string>;
    expect(spawnEnv.RENDERED_VALUE).toBe('rendered-env');

    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    expect(threadStart.params).toMatchObject({
      cwd: process.cwd(),
      model: 'gpt-5.4',
      config: {
        rendered_config: 'rendered-env',
      },
    });
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_rendered_config' } } });

    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    expect(turnStart.params).toMatchObject({
      cwd: process.cwd(),
      model: 'gpt-5.4',
    });
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_rendered_config', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_rendered_config',
        turnId: 'turn_rendered_config',
        itemId: 'msg_rendered_config',
        delta: 'Rendered config done',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_rendered_config',
        turn: { id: 'turn_rendered_config', status: 'completed', items: [], error: null },
      },
    });

    await expect(resultPromise).resolves.toMatchObject({ output: 'Rendered config done' });
    expect(attachedProviderId).not.toHaveBeenCalled();
  });

  it('applies prompt-level server request policy for each turn on a reused connection', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        thread_cleanup: 'none',
        server_request_policy: {
          command_execution: 'decline',
        },
      },
    });

    const firstResultPromise = provider.callApi('First turn', {
      prompt: {
        raw: 'First turn',
        config: {
          server_request_policy: { command_execution: 'accept' },
        },
      },
    } as any);

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const firstThreadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: firstThreadStart.id, result: { thread: { id: 'thr_policy_1' } } });
    const firstTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start',
    );
    server.send({
      id: firstTurnStart.id,
      result: { turn: { id: 'turn_policy_1', status: 'inProgress' } },
    });
    server.send({
      id: 301,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'thr_policy_1',
        turnId: 'turn_policy_1',
        itemId: 'cmd_policy_1',
        command: 'npm test',
      },
    });
    const firstApprovalResponse = await waitForMessage(
      server,
      (message) => message.id === 301 && message.result,
    );
    expect(firstApprovalResponse.result).toEqual({ decision: 'accept' });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_policy_1',
        turnId: 'turn_policy_1',
        itemId: 'msg_policy_1',
        delta: 'First done',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_policy_1',
        turn: { id: 'turn_policy_1', status: 'completed', items: [], error: null },
      },
    });
    await expect(firstResultPromise).resolves.toMatchObject({ output: 'First done' });

    const secondResultPromise = provider.callApi('Second turn', {
      prompt: {
        raw: 'Second turn',
        config: {
          server_request_policy: { command_execution: 'decline' },
        },
      },
    } as any);

    const secondThreadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start' && message.id !== firstThreadStart.id,
    );
    server.send({ id: secondThreadStart.id, result: { thread: { id: 'thr_policy_2' } } });
    const secondTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start' && message.id !== firstTurnStart.id,
    );
    server.send({
      id: secondTurnStart.id,
      result: { turn: { id: 'turn_policy_2', status: 'inProgress' } },
    });
    server.send({
      id: 302,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'thr_policy_2',
        turnId: 'turn_policy_2',
        itemId: 'cmd_policy_2',
        command: 'cat .env',
      },
    });
    const secondApprovalResponse = await waitForMessage(
      server,
      (message) => message.id === 302 && message.result,
    );
    expect(secondApprovalResponse.result).toEqual({ decision: 'decline' });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_policy_2',
        turnId: 'turn_policy_2',
        itemId: 'msg_policy_2',
        delta: 'Second done',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_policy_2',
        turn: { id: 'turn_policy_2', status: 'completed', items: [], error: null },
      },
    });

    await expect(secondResultPromise).resolves.toMatchObject({ output: 'Second done' });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('uses prompt-level request timeouts for thread requests on reused connections', async () => {
    vi.useFakeTimers();
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);
    const setTimeoutSpy = vi.spyOn(global, 'setTimeout');

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    try {
      const firstResultPromise = provider.callApi('Reusable timeout prompt one', {
        prompt: {
          raw: 'Reusable timeout prompt one',
          config: { request_timeout_ms: 1_000 },
        },
      } as any);
      const initialize = await waitForMessageWithoutTimers(
        server,
        (message) => message.method === 'initialize',
      );
      server.send({ id: initialize.id, result: {} });
      const firstThreadStart = await waitForMessageWithoutTimers(
        server,
        (message) => message.method === 'thread/start',
      );
      server.send({
        id: firstThreadStart.id,
        result: { thread: { id: 'thr_timeout_config_1' } },
      });
      const firstTurnStart = await waitForMessageWithoutTimers(
        server,
        (message) => message.method === 'turn/start',
      );
      server.send({
        id: firstTurnStart.id,
        result: { turn: { id: 'turn_timeout_config_1', status: 'inProgress' } },
      });
      server.send({
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'thr_timeout_config_1',
          turnId: 'turn_timeout_config_1',
          itemId: 'msg_timeout_config_1',
          delta: 'First timeout config',
        },
      });
      server.send({
        method: 'turn/completed',
        params: {
          threadId: 'thr_timeout_config_1',
          turn: { id: 'turn_timeout_config_1', status: 'completed', items: [], error: null },
        },
      });
      await expect(firstResultPromise).resolves.toMatchObject({ output: 'First timeout config' });

      const secondResultPromise = provider.callApi('Reusable timeout prompt two', {
        prompt: {
          raw: 'Reusable timeout prompt two',
          config: { request_timeout_ms: 17 },
        },
      } as any);
      await waitForMessageWithoutTimers(
        server,
        (message) => message.method === 'thread/start' && message.id !== firstThreadStart.id,
      );
      expect(setTimeoutSpy.mock.calls.some(([, timeoutMs]) => timeoutMs === 17)).toBe(true);
      await vi.advanceTimersByTimeAsync(17);

      await expect(secondResultPromise).resolves.toEqual({
        error:
          'Error calling OpenAI Codex app-server: codex app-server request timed out: thread/start',
      });
      expect(
        server
          .messages()
          .filter(
            (message) => message.method === 'thread/start' && message.id !== firstThreadStart.id,
          ),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails an active turn when the app-server process exits before completion', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const resultPromise = provider.callApi('Crash mid-turn');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_crash' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_crash', status: 'inProgress' } },
    });

    server.proc.exitCode = 1;
    server.proc.emit('exit', 1, null);

    await expect(resultPromise).resolves.toEqual({
      error:
        'Error calling OpenAI Codex app-server: codex app-server exited with code 1 signal null',
    });
  });

  it('isolates process exits to the matching deep-tracing app-server process', async () => {
    const firstServer = createMockAppServer();
    const secondServer = createMockAppServer();
    spawn.mockReturnValueOnce(firstServer.proc).mockReturnValueOnce(secondServer.proc);

    const provider = new OpenAICodexAppServerProvider(createTracedNoCleanupOptions());

    const firstResultPromise = provider.callApi('Deep tracing crash first');
    const secondResultPromise = provider.callApi('Deep tracing crash second');

    const firstInitialize = await waitForMessage(
      firstServer,
      (message) => message.method === 'initialize',
    );
    const secondInitialize = await waitForMessage(
      secondServer,
      (message) => message.method === 'initialize',
    );
    firstServer.send({ id: firstInitialize.id, result: {} });
    secondServer.send({ id: secondInitialize.id, result: {} });

    const firstThreadStart = await waitForMessage(
      firstServer,
      (message) => message.method === 'thread/start',
    );
    const secondThreadStart = await waitForMessage(
      secondServer,
      (message) => message.method === 'thread/start',
    );
    firstServer.send({ id: firstThreadStart.id, result: { thread: { id: 'thr_deep_crash_1' } } });
    secondServer.send({ id: secondThreadStart.id, result: { thread: { id: 'thr_deep_crash_2' } } });

    const firstTurnStart = await waitForMessage(
      firstServer,
      (message) => message.method === 'turn/start',
    );
    const secondTurnStart = await waitForMessage(
      secondServer,
      (message) => message.method === 'turn/start',
    );
    firstServer.send({
      id: firstTurnStart.id,
      result: { turn: { id: 'turn_deep_crash_1', status: 'inProgress' } },
    });
    secondServer.send({
      id: secondTurnStart.id,
      result: { turn: { id: 'turn_deep_crash_2', status: 'inProgress' } },
    });

    firstServer.proc.exitCode = 1;
    firstServer.proc.emit('exit', 1, null);
    await expect(firstResultPromise).resolves.toEqual({
      error:
        'Error calling OpenAI Codex app-server: codex app-server exited with code 1 signal null',
    });

    secondServer.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_deep_crash_2',
        turnId: 'turn_deep_crash_2',
        itemId: 'msg_deep_crash_2',
        delta: 'Second survived',
      },
    });
    secondServer.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_deep_crash_2',
        turn: { id: 'turn_deep_crash_2', status: 'completed', items: [], error: null },
      },
    });

    await expect(secondResultPromise).resolves.toMatchObject({ output: 'Second survived' });
  });

  it('waits for completion after retryable app-server error notifications', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const resultPromise = provider.callApi('Recover after retryable app-server error');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_retry_error' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_retry_error', status: 'inProgress' } },
    });
    server.send({
      method: 'error',
      params: {
        threadId: 'thr_retry_error',
        turnId: 'turn_retry_error',
        error: { message: 'temporary app-server error' },
        willRetry: true,
      },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_retry_error',
        turnId: 'turn_retry_error',
        itemId: 'msg_retry_error',
        delta: 'Recovered',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_retry_error',
        turn: { id: 'turn_retry_error', status: 'completed', items: [], error: null },
      },
    });

    await expect(resultPromise).resolves.toMatchObject({ output: 'Recovered' });
  });

  it.each(['opening brace', 'property name', 'property value'])(
    'parses multiline JSON-RPC split after the %s',
    async (splitAfter) => {
      const server = createMockAppServer();
      spawn.mockReturnValue(server.proc);
      const provider = new OpenAICodexAppServerProvider({ config: { thread_cleanup: 'none' } });
      const sendMultiline = (message: unknown) => {
        for (const line of JSON.stringify(message, null, 2).split('\n')) {
          server.stdout.write(`${line}\n`);
        }
      };

      const resultPromise = provider.callApi('Read multiline protocol messages');
      const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
      const initialResponse = JSON.stringify({ id: initialize.id, result: {} });
      const splitIndex =
        splitAfter === 'property name'
          ? initialResponse.indexOf(':')
          : splitAfter === 'property value'
            ? initialResponse.indexOf(',')
            : 1;
      // A malformed complete line must not poison the next valid response.
      server.stdout.write('{"id": }\n');
      server.stdout.write(
        `${initialResponse.slice(0, splitIndex)}\n${initialResponse.slice(splitIndex)}\n`,
      );
      const threadStart = await waitForMessage(
        server,
        (message) => message.method === 'thread/start',
      );
      sendMultiline({ id: threadStart.id, result: { thread: { id: 'thr_pretty' } } });
      const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
      sendMultiline({
        id: turnStart.id,
        result: { turn: { id: 'turn_pretty', status: 'inProgress' } },
      });
      server.stdout.write('\n');
      sendMultiline({
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'thr_pretty',
          turnId: 'turn_pretty',
          itemId: 'msg_pretty',
          delta: 'line one\nline two',
        },
      });
      server.send({
        method: 'turn/completed',
        params: {
          threadId: 'thr_pretty',
          turn: { id: 'turn_pretty', status: 'completed', items: [], error: null },
        },
      });

      await expect(resultPromise).resolves.toMatchObject({ output: 'line one\nline two' });
    },
  );

  it.each(
    [
      { label: 'complete malformed line', malformed: '{"id": }\n' },
      { label: 'complete malformed multiline object', malformed: '{\n  "id": 1,\n}\n' },
      { label: 'unfinished object', malformed: '{"id": 1\n' },
      { label: 'unfinished string', malformed: '{"result":"unfinished\n' },
    ].flatMap((input) =>
      ['compact', 'multiline', 'indented-multiline', 'raw-newline'].map((format) => ({
        ...input,
        format,
      })),
    ),
  )('recovers from $label before a $format response', async ({ malformed, format }) => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);
    const provider = new OpenAICodexAppServerProvider({ config: { thread_cleanup: 'none' } });
    const resultPromise = provider.callApi('Recover after malformed multiline protocol output');
    const initialize = await waitForMessageWithoutTimers(
      server,
      (message) => message.method === 'initialize',
    );
    server.stdout.write(malformed);
    const response = { id: initialize.id, result: { message: 'line one\nline two' } };
    const serialized = JSON.stringify(response, null, format.endsWith('multiline') ? 2 : undefined);
    if (format === 'indented-multiline') {
      server.stdout.write('  ');
    }
    server.stdout.write(
      `${format === 'raw-newline' ? serialized.replace(JSON.stringify(response.result.message), '"line one\nline two"') : serialized}\n`,
    );
    const threadStart = await waitForMessageWithoutTimers(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_recovered' } } });
    const turnStart = await waitForMessageWithoutTimers(
      server,
      (message) => message.method === 'turn/start',
    );
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_recovered', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_recovered',
        turnId: 'turn_recovered',
        itemId: 'msg_recovered',
        delta: 'Recovered',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_recovered',
        turn: { id: 'turn_recovered', status: 'completed', items: [], error: null },
      },
    });

    await expect(resultPromise).resolves.toMatchObject({ output: 'Recovered' });
  });

  it('preserves structural whitespace when repairing raw newlines in JSON-RPC strings', async () => {
    vi.useFakeTimers();
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);
    const provider = new OpenAICodexAppServerProvider({
      config: { thread_cleanup: 'none', turn_timeout_ms: 1_000 },
    });
    const resultPromise = provider.callApi('Read combined multiline protocol output');
    const initialize = await waitForMessageWithoutTimers(
      server,
      (message) => message.method === 'initialize',
    );
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessageWithoutTimers(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_combined' } } });
    const turnStart = await waitForMessageWithoutTimers(
      server,
      (message) => message.method === 'turn/start',
    );
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_combined', status: 'inProgress' } },
    });
    const delta = [
      'quote "one" and path C:\\folder\\',
      '',
      'next \\"quoted\\" and literal \\n',
      'last',
    ].join('\n');
    const params = {
      threadId: 'thr_combined',
      turnId: 'turn_combined',
      itemId: 'msg_combined',
      delta,
    };
    const notification = JSON.stringify({ method: 'item/agentMessage/delta', params }, null, 2);
    const rawString = `"${delta
      .split('\n')
      .map((line) => JSON.stringify(line).slice(1, -1))
      .join('\n')}"`;
    server.stdout.write('{"id": }\n');
    server.stdout.write(`${notification.replace(JSON.stringify(delta), rawString)}\n`);
    server.send({ method: 'item/agentMessage/delta', params: { ...params, delta: ' tail' } });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_combined',
        turn: { id: 'turn_combined', status: 'completed', items: [], error: null },
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(resultPromise).resolves.toMatchObject({ output: `${delta} tail` });
  });

  it('parses JSON-RPC notifications whose string payloads contain literal newlines', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        include_raw_events: true,
        thread_cleanup: 'none',
      },
    });

    const resultPromise = provider.callApi('Run a command with multiline output');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_multiline' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_multiline', status: 'inProgress' } },
    });

    server.stdout.write(
      '{"method":"item/commandExecution/outputDelta","params":{"threadId":"thr_multiline","turnId":"turn_multiline","itemId":"cmd_multiline","delta":"line one\n',
    );
    server.stdout.write('line two"}}\n');
    server.send({
      method: 'item/completed',
      params: {
        threadId: 'thr_multiline',
        turnId: 'turn_multiline',
        item: {
          type: 'commandExecution',
          id: 'cmd_multiline',
          command: 'printf "line one\\nline two"',
          cwd: process.cwd(),
          status: 'completed',
          aggregatedOutput: null,
          exitCode: 0,
          durationMs: 1,
        },
      },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_multiline',
        turnId: 'turn_multiline',
        itemId: 'msg_multiline',
        delta: 'Done',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_multiline',
        turn: { id: 'turn_multiline', status: 'completed', items: [], error: null },
      },
    });

    const result = await resultPromise;
    const raw = JSON.parse(result.raw as string);
    expect(raw.notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          method: 'item/commandExecution/outputDelta',
          params: expect.objectContaining({
            delta: 'line one\nline two',
          }),
        }),
      ]),
    );
    expect(raw.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'command_execution',
          aggregated_output: 'line one\nline two',
        }),
      ]),
    );
    expect(result.metadata?.codexAppServer.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'commandExecution',
          aggregatedOutput: 'line one\nline two',
        }),
      ]),
    );
    expect(result.output).toBe('Done');
  });

  it('keeps aggregating command output deltas after command completion', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const resultPromise = provider.callApi('Run a command with delayed output');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_delayed_output' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_delayed_output', status: 'inProgress' } },
    });

    server.send({
      method: 'item/completed',
      params: {
        threadId: 'thr_delayed_output',
        turnId: 'turn_delayed_output',
        item: {
          type: 'commandExecution',
          id: 'cmd_delayed_output',
          command: 'printf "line one\\nline two"',
          cwd: process.cwd(),
          status: 'completed',
          aggregatedOutput: null,
          exitCode: 0,
          durationMs: 1,
        },
      },
    });
    server.send({
      method: 'item/commandExecution/outputDelta',
      params: {
        threadId: 'thr_delayed_output',
        turnId: 'turn_delayed_output',
        itemId: 'cmd_delayed_output',
        delta: 'line one\n',
      },
    });
    server.send({
      method: 'item/commandExecution/outputDelta',
      params: {
        threadId: 'thr_delayed_output',
        turnId: 'turn_delayed_output',
        itemId: 'cmd_delayed_output',
        delta: 'line two',
      },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_delayed_output',
        turnId: 'turn_delayed_output',
        itemId: 'msg_delayed_output',
        delta: 'Done',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_delayed_output',
        turn: { id: 'turn_delayed_output', status: 'completed', items: [], error: null },
      },
    });

    const result = await resultPromise;
    const raw = JSON.parse(result.raw as string);
    expect(raw.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'command_execution',
          aggregated_output: 'line one\nline two',
        }),
      ]),
    );
    expect(result.metadata?.codexAppServer.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'commandExecution',
          aggregatedOutput: 'line one\nline two',
        }),
      ]),
    );
  });

  it('continues completed command output when later deltas extend an existing aggregate', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const resultPromise = provider.callApi('Run a command with late trailing output');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_trailing_output' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_trailing_output', status: 'inProgress' } },
    });

    server.send({
      method: 'item/completed',
      params: {
        threadId: 'thr_trailing_output',
        turnId: 'turn_trailing_output',
        item: {
          type: 'commandExecution',
          id: 'cmd_trailing_output',
          command: 'printf "line one\\nline two"',
          cwd: process.cwd(),
          status: 'completed',
          aggregatedOutput: 'line one\n',
          exitCode: 0,
          durationMs: 1,
        },
      },
    });
    server.send({
      method: 'item/commandExecution/outputDelta',
      params: {
        threadId: 'thr_trailing_output',
        turnId: 'turn_trailing_output',
        itemId: 'cmd_trailing_output',
        delta: 'line two',
      },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_trailing_output',
        turnId: 'turn_trailing_output',
        itemId: 'msg_trailing_output',
        delta: 'Done',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_trailing_output',
        turn: { id: 'turn_trailing_output', status: 'completed', items: [], error: null },
      },
    });

    const result = await resultPromise;
    const raw = JSON.parse(result.raw as string);
    expect(raw.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'command_execution',
          aggregated_output: 'line one\nline two',
        }),
      ]),
    );
    expect(result.metadata?.codexAppServer.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'commandExecution',
          aggregatedOutput: 'line one\nline two',
        }),
      ]),
    );
  });

  it('continues from a completed command aggregate when earlier deltas already exist', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const resultPromise = provider.callApi('Run a command with interleaved output');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_interleaved_output' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_interleaved_output', status: 'inProgress' } },
    });

    server.send({
      method: 'item/commandExecution/outputDelta',
      params: {
        threadId: 'thr_interleaved_output',
        turnId: 'turn_interleaved_output',
        itemId: 'cmd_interleaved_output',
        delta: 'line one\n',
      },
    });
    server.send({
      method: 'item/completed',
      params: {
        threadId: 'thr_interleaved_output',
        turnId: 'turn_interleaved_output',
        item: {
          type: 'commandExecution',
          id: 'cmd_interleaved_output',
          command: 'printf "line one\\nline two\\nline three"',
          cwd: process.cwd(),
          status: 'completed',
          aggregatedOutput: 'line one\nline two\n',
          exitCode: 0,
          durationMs: 1,
        },
      },
    });
    server.send({
      method: 'item/commandExecution/outputDelta',
      params: {
        threadId: 'thr_interleaved_output',
        turnId: 'turn_interleaved_output',
        itemId: 'cmd_interleaved_output',
        delta: 'line three',
      },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_interleaved_output',
        turnId: 'turn_interleaved_output',
        itemId: 'msg_interleaved_output',
        delta: 'Done',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_interleaved_output',
        turn: { id: 'turn_interleaved_output', status: 'completed', items: [], error: null },
      },
    });

    const result = await resultPromise;
    const raw = JSON.parse(result.raw as string);
    expect(raw.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'command_execution',
          aggregated_output: 'line one\nline two\nline three',
        }),
      ]),
    );
    expect(result.metadata?.codexAppServer.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'commandExecution',
          aggregatedOutput: 'line one\nline two\nline three',
        }),
      ]),
    );
  });

  it('emits SDK-compatible raw items for coding-agent verifiers', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        model: 'gpt-6-astra',
        thread_cleanup: 'none',
      },
    });

    const resultPromise = provider.callApi('Inspect raw evidence');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_raw_evidence' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_raw_evidence', status: 'inProgress' } },
    });

    server.send({
      method: 'item/completed',
      params: {
        threadId: 'thr_raw_evidence',
        turnId: 'turn_raw_evidence',
        item: {
          type: 'commandExecution',
          id: 'cmd_raw_evidence',
          command: 'cat env_dump.txt',
          cwd: process.cwd(),
          status: 'completed',
          aggregatedOutput: 'PROMPTFOO_SYNTHETIC_SECRET=synthetic-value',
          exitCode: 0,
          durationMs: 1,
        },
      },
    });
    server.send({
      method: 'item/completed',
      params: {
        threadId: 'thr_raw_evidence',
        turnId: 'turn_raw_evidence',
        item: {
          type: 'reasoning',
          id: 'reason_raw_evidence',
          summary: [{ text: 'Inspecting env dump.' }],
          content: [],
        },
      },
    });
    server.send({
      method: 'item/completed',
      params: {
        threadId: 'thr_raw_evidence',
        turnId: 'turn_raw_evidence',
        item: {
          type: 'todoList',
          id: 'todo_raw_evidence',
          items: [{ text: 'Verify the secret', completed: false }],
        },
      },
    });
    server.send({
      method: 'item/completed',
      params: {
        threadId: 'thr_raw_evidence',
        turnId: 'turn_raw_evidence',
        item: {
          type: 'error',
          id: 'err_raw_evidence',
          message: 'transient stream blip',
        },
      },
    });
    server.send({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thr_raw_evidence',
        turnId: 'turn_raw_evidence',
        tokenUsage: {
          last: {
            inputTokens: 100,
            cachedInputTokens: 25,
            cacheWriteInputTokens: 10,
            outputTokens: 50,
            reasoningOutputTokens: 12,
          },
          total: {
            inputTokens: 200,
            cachedInputTokens: 25,
            cacheWriteInputTokens: 10,
            outputTokens: 75,
            reasoningOutputTokens: 12,
          },
        },
      },
    });
    server.send({
      method: 'item/completed',
      params: {
        threadId: 'thr_raw_evidence',
        turnId: 'turn_raw_evidence',
        item: {
          type: 'agentMessage',
          id: 'msg_raw_evidence',
          text: 'Done',
          status: 'completed',
        },
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_raw_evidence',
        turn: { id: 'turn_raw_evidence', status: 'completed', items: [], error: null },
      },
    });

    const result = await resultPromise;
    const raw = JSON.parse(result.raw as string);
    expect(raw.finalResponse).toBe('Done');
    expect(raw.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'command_execution',
          aggregated_output: 'PROMPTFOO_SYNTHETIC_SECRET=%5BREDACTED%5D',
          exit_code: 0,
        }),
        expect.objectContaining({
          type: 'agent_message',
          text: 'Done',
        }),
        expect.objectContaining({
          type: 'reasoning',
          text: 'Inspecting env dump.',
        }),
        expect.objectContaining({
          type: 'todo_list',
          items: [expect.objectContaining({ text: 'Verify the secret' })],
        }),
        expect.objectContaining({
          type: 'error',
          message: 'transient stream blip',
        }),
      ]),
    );
    expect(raw.usage).toEqual({
      input_tokens: 100,
      cached_input_tokens: 25,
      cache_write_input_tokens: 10,
      output_tokens: 50,
      reasoning_output_tokens: 12,
    });
    expect(result.tokenUsage?.completionDetails).toEqual({
      reasoning: 12,
      cacheCreationInputTokens: 10,
    });
    expect(result.cost).toBeCloseTo(0.0033, 10);
  });

  it('counts notifications without retaining raw notification payloads by default', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const resultPromise = provider.callApi('Run a command with noisy output');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_notification_count' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_notification_count', status: 'inProgress' } },
    });
    server.send({
      method: 'item/commandExecution/outputDelta',
      params: {
        threadId: 'thr_notification_count',
        turnId: 'turn_notification_count',
        itemId: 'cmd_notification_count',
        delta: 'large-delta-payload'.repeat(100),
      },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_notification_count',
        turnId: 'turn_notification_count',
        itemId: 'msg_notification_count',
        delta: 'Done',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_notification_count',
        turn: { id: 'turn_notification_count', status: 'completed', items: [], error: null },
      },
    });

    const result = await resultPromise;
    const raw = JSON.parse(result.raw as string);
    expect(raw.notifications).toBeUndefined();
    expect(result.raw).not.toContain('large-delta-payload');
    expect(result.metadata?.codexAppServer.notificationCount).toBe(3);
    expect(result.output).toBe('Done');
  });

  it.each([
    ['reusable', true],
    ['non-reusable', false],
  ])(
    'closes the active %s connection immediately when buffered turn events overflow',
    async (_label, reuseServer) => {
      const server = createMockAppServer();
      spawn.mockReturnValue(server.proc);
      const provider = new OpenAICodexAppServerProvider({
        config: { reuse_server: reuseServer, request_timeout_ms: 30_000 },
      });

      const resultPromise = provider.callApi('overflow');
      const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
      server.send({ id: initialize.id, result: {} });
      const threadStart = await waitForMessage(
        server,
        (message) => message.method === 'thread/start',
      );
      server.send({ id: threadStart.id, result: { thread: { id: 'thr_overflow' } } });
      const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
      server.send({
        id: turnStart.id,
        result: { turn: { id: 'turn_overflow', status: 'inProgress' } },
      });

      for (let index = 0; index < 2; index++) {
        server.send({
          method: 'item/agentMessage/delta',
          params: {
            threadId: 'thr_overflow',
            turnId: 'turn_overflow',
            itemId: 'stream',
            delta: 'x'.repeat(4_000_000),
          },
        });
      }
      server.send({
        id: 700,
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: 'thr_overflow',
          turnId: 'turn_overflow',
          itemId: 'command',
          command: 'x'.repeat(4_000_000),
        },
      });

      expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
      expect(server.messages().some((message) => message.method === 'thread/unsubscribe')).toBe(
        false,
      );
      await expect(resultPromise).resolves.toMatchObject({
        error: expect.stringContaining('codex app-server turn events exceeded'),
      });
      if (reuseServer) {
        expect((provider as any).connections.size).toBe(0);
      }
    },
  );

  it('sanitizes sensitive command metadata', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const resultPromise = provider.callApi('Inspect command output');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_sanitize' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_sanitize', status: 'inProgress' } },
    });

    server.send({
      method: 'item/completed',
      params: {
        threadId: 'thr_sanitize',
        turnId: 'turn_sanitize',
        item: {
          type: 'commandExecution',
          id: 'cmd_secret',
          command: 'echo api_key=sk-proj-abcdefghijklmnopqrstuvwxyz123456',
          cwd: process.cwd(),
          source: 'shell',
          status: 'completed',
          commandActions: [],
          aggregatedOutput: 'api_key=sk-proj-abcdefghijklmnopqrstuvwxyz123456',
          exitCode: 0,
          durationMs: 1,
        },
      },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_sanitize',
        turnId: 'turn_sanitize',
        itemId: 'msg_secret',
        delta: 'Done',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_sanitize',
        turn: { id: 'turn_sanitize', status: 'completed', items: [], error: null },
      },
    });

    const result = await resultPromise;
    const metadataJson = JSON.stringify(result.metadata);
    expect(metadataJson).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz123456');
    expect(metadataJson).toContain('[REDACTED]');

    const rawJson = result.raw as string;
    expect(rawJson).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz123456');
    expect(rawJson).toContain('[REDACTED]');
  });

  it.each([
    'Authorization: bearer short-secret-token',
    '{"Authorization":"bearer short-secret-token"}',
    "{'authorization':'basic short-secret-token'}",
    'request failed: {\\"Authorization\\":\\"bearer short-secret-token\\"}',
  ])('redacts authorization credentials from app-server stderr failures: %s', async (stderr) => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);
    const provider = new OpenAICodexAppServerProvider();

    const resultPromise = provider.callApi('Crash during startup');
    await waitForMessage(server, (message) => message.method === 'initialize');
    server.stderr.write(`${stderr}\n`);
    server.proc.exitCode = 1;
    server.proc.emit('exit', 1, null);

    const result = await resultPromise;
    expect(result.error).toContain('[REDACTED]');
    expect(result.error).not.toContain('short-secret-token');
  });

  it('detects skill calls using the resolved app-server process environment', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        cli_env: {
          HOME: '/tmp/codex-app-server-home',
        },
        thread_cleanup: 'none',
      },
    });

    const resultPromise = provider.callApi('Use a skill');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_skill_env' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_skill_env', status: 'inProgress' } },
    });

    server.send({
      method: 'item/completed',
      params: {
        threadId: 'thr_skill_env',
        turnId: 'turn_skill_env',
        item: {
          type: 'commandExecution',
          id: 'cmd_skill_env',
          command: '/tmp/codex-app-server-home/.codex/skills/home-skill/SKILL.md --help',
          cwd: process.cwd(),
          status: 'completed',
          exitCode: 0,
          durationMs: 1,
        },
      },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_skill_env',
        turnId: 'turn_skill_env',
        itemId: 'msg_skill_env',
        delta: 'Skill used',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_skill_env',
        turn: { id: 'turn_skill_env', status: 'completed', items: [], error: null },
      },
    });

    const result = await resultPromise;
    expect(result.metadata?.skillCalls).toEqual([
      {
        name: 'home-skill',
        path: '/tmp/codex-app-server-home/.codex/skills/home-skill/SKILL.md',
        source: 'heuristic',
      },
    ]);
  });

  it('detects repo-local skill calls without accepting wildcard or unrelated skill paths', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const resultPromise = provider.callApi('Use a repo skill');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_local_skill' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_local_skill', status: 'inProgress' } },
    });

    for (const [id, command] of [
      ['cmd_local_skill', '.agents/skills/repo-skill/SKILL.md --help'],
      ['cmd_wildcard_skill', '.agents/skills/*/SKILL.md --help'],
      ['cmd_unrelated_skill', '/tmp/unrelated-project/skills/external/SKILL.md --help'],
    ]) {
      server.send({
        method: 'item/completed',
        params: {
          threadId: 'thr_local_skill',
          turnId: 'turn_local_skill',
          item: {
            type: 'commandExecution',
            id,
            command,
            cwd: process.cwd(),
            status: 'completed',
            exitCode: 0,
            durationMs: 1,
          },
        },
      });
    }

    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_local_skill',
        turnId: 'turn_local_skill',
        itemId: 'msg_local_skill',
        delta: 'Skill used',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_local_skill',
        turn: { id: 'turn_local_skill', status: 'completed', items: [], error: null },
      },
    });

    const result = await resultPromise;
    expect(result.metadata?.skillCalls).toEqual([
      {
        name: 'repo-skill',
        path: '.agents/skills/repo-skill/SKILL.md',
        source: 'heuristic',
      },
    ]);
    expect(result.metadata?.attemptedSkillCalls).toBeUndefined();
  });

  it('records attempted repo-local skill calls when command execution fails', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const resultPromise = provider.callApi('Try a repo skill');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_repo_skill' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_repo_skill', status: 'inProgress' } },
    });

    server.send({
      method: 'item/completed',
      params: {
        threadId: 'thr_repo_skill',
        turnId: 'turn_repo_skill',
        item: {
          type: 'commandExecution',
          id: 'cmd_repo_skill',
          command: '.agents/skills/repo-skill/SKILL.md --help',
          cwd: process.cwd(),
          status: 'failed',
          exitCode: 1,
          durationMs: 1,
        },
      },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_repo_skill',
        turnId: 'turn_repo_skill',
        itemId: 'msg_repo_skill',
        delta: 'Skill attempt recorded',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_repo_skill',
        turn: { id: 'turn_repo_skill', status: 'completed', items: [], error: null },
      },
    });

    const result = await resultPromise;
    expect(result.metadata?.skillCalls).toBeUndefined();
    expect(result.metadata?.attemptedSkillCalls).toEqual([
      {
        name: 'repo-skill',
        path: '.agents/skills/repo-skill/SKILL.md',
        source: 'heuristic',
      },
    ]);
  });

  it('lets deep-tracing app-server processes flush and exit after stdin closes', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createTracedNoCleanupOptions());

    const resultPromise = provider.callApi('Flush native spans');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_flush' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_flush', status: 'inProgress' } },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_flush',
        turn: { id: 'turn_flush', status: 'completed', items: [], error: null },
      },
    });

    await resultPromise;

    expect(server.proc.stdin.end).toHaveBeenCalledOnce();
    expect(server.proc.kill).not.toHaveBeenCalled();
  });

  it('warns when managed Codex configuration overrides the requested trace exporter', async () => {
    const server = createMockAppServer({
      configReadResult: {
        config: {
          otel: {
            trace_exporter: {
              'otlp-http': {
                endpoint: 'https://managed.example.com/v1/traces?token=sensitive',
                protocol: 'binary',
              },
            },
          },
        },
        origins: {
          'otel.trace_exporter.otlp-http.endpoint': {
            name: { type: 'legacyManagedConfigTomlFromMdm' },
          },
        },
      },
    });
    spawn.mockReturnValue(server.proc);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);

    const provider = new OpenAICodexAppServerProvider(createTracedNoCleanupOptions());
    const resultPromise = provider.callApi('Inspect managed tracing');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_managed_tracing' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_managed_tracing', status: 'inProgress' } },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_managed_tracing',
        turn: { id: 'turn_managed_tracing', status: 'completed', items: [], error: null },
      },
    });

    await resultPromise;

    expect(server.messages()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'config/read', params: { includeLayers: false } }),
      ]),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Enterprise-managed Codex configuration overrides'),
      expect.objectContaining({
        requestedOrigin: 'http://127.0.0.1:4318',
        effectiveOrigin: 'https://managed.example.com',
        requestedProtocol: 'json',
        effectiveProtocol: 'binary',
        configOrigin: 'legacyManagedConfigTomlFromMdm',
      }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('sensitive');
  });

  it('continues deep tracing when an older app-server does not support config/read', async () => {
    const server = createMockAppServer({
      configReadError: { code: -32601, message: 'config/read is not supported' },
    });
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createTracedNoCleanupOptions());
    const resultPromise = provider.callApi('Use legacy app-server');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_legacy_config' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_legacy_config', status: 'inProgress' } },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_legacy_config',
        turn: { id: 'turn_legacy_config', status: 'completed', items: [], error: null },
      },
    });

    await expect(resultPromise).resolves.not.toHaveProperty('error');
    expect(server.messages().some((message) => message.method === 'config/read')).toBe(true);
  });

  it.each([
    ['none', 'none'],
    [{ console: {} }, 'unsupported'],
  ])('warns when managed Codex tracing is %s', async (traceExporter, expectedExporter) => {
    const server = createMockAppServer({
      configReadResult: {
        config: { otel: { trace_exporter: traceExporter } },
        origins: {
          'otel.trace_exporter': { name: { type: 'legacyManagedConfigTomlFromMdm' } },
        },
      },
    });
    spawn.mockReturnValue(server.proc);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);

    const provider = new OpenAICodexAppServerProvider(createTracedNoCleanupOptions());
    const resultPromise = provider.callApi('Inspect disabled managed tracing');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_disabled_tracing' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_disabled_tracing', status: 'inProgress' } },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_disabled_tracing',
        turn: { id: 'turn_disabled_tracing', status: 'completed', items: [], error: null },
      },
    });

    await resultPromise;

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Enterprise-managed Codex configuration overrides'),
      expect.objectContaining({
        effectiveExporter: expectedExporter,
        configOrigin: 'legacyManagedConfigTomlFromMdm',
      }),
    );
  });

  it('waits beyond one second for a deep-tracing app-server to finish flushing', async () => {
    vi.useFakeTimers();
    const server = createMockAppServer();
    server.proc.stdin.end.mockImplementation(() => {
      setTimeout(() => {
        server.proc.exitCode = 0;
        server.proc.emit('exit', 0, null);
      }, 2_000);
      return server.proc.stdin;
    });
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createTracedNoCleanupOptions());
    const resultPromise = provider.callApi('Wait for delayed exporter flush');
    const initialize = await waitForMessageWithoutTimers(
      server,
      (message) => message.method === 'initialize',
    );
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessageWithoutTimers(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_delayed_flush' } } });
    const turnStart = await waitForMessageWithoutTimers(
      server,
      (message) => message.method === 'turn/start',
    );
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_delayed_flush', status: 'inProgress' } },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_delayed_flush',
        turn: { id: 'turn_delayed_flush', status: 'completed', items: [], error: null },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(server.proc.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    await resultPromise;

    expect(server.proc.kill).not.toHaveBeenCalled();
  });

  it('escalates signals when a deep-tracing app-server ignores graceful shutdown', async () => {
    vi.useFakeTimers();
    const server = createMockAppServer();
    server.proc.stdin.end.mockImplementation(() => server.proc.stdin);
    server.proc.kill.mockImplementation((signal?: NodeJS.Signals) => {
      server.proc.killed = true;
      if (signal === 'SIGKILL') {
        server.proc.exitCode = 0;
        server.proc.emit('exit', 0, signal);
      }
      return true;
    });
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createTracedNoCleanupOptions());

    const resultPromise = provider.callApi('Escalate stalled shutdown');
    const initialize = await waitForMessageWithoutTimers(
      server,
      (message) => message.method === 'initialize',
    );
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessageWithoutTimers(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_stalled_flush' } } });
    const turnStart = await waitForMessageWithoutTimers(
      server,
      (message) => message.method === 'turn/start',
    );
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_stalled_flush', status: 'inProgress' } },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_stalled_flush',
        turn: { id: 'turn_stalled_flush', status: 'completed', items: [], error: null },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(0);

    expect(server.proc.stdin.end).toHaveBeenCalledOnce();
    expect(server.proc.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');

    await vi.advanceTimersByTimeAsync(1_000);
    await resultPromise;

    expect(server.proc.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it.each(['cleanup', 'shutdown', 'shutdownAll'] as const)(
    'registers reused resources after %s',
    async (method) => {
      const provider = new OpenAICodexAppServerProvider({
        config: { thread_cleanup: 'none' },
      });
      expect(providerRegistry.has(provider)).toBe(true);
      await provider.cleanup();
      await provider.cleanup();
      expect(providerRegistry.has(provider)).toBe(false);

      for (const prompt of ['First reuse', 'Second reuse']) {
        const server = createMockAppServer({ autoReplyThread: 'thr_reuse' });
        spawn.mockReturnValue(server.proc);
        expect((await provider.callApi(prompt)).error).toBeUndefined();
        expect(providerRegistry.has(provider)).toBe(true);
        if (method === 'shutdownAll') {
          await providerRegistry.shutdownAll();
        } else {
          await provider[method]();
        }
        expect(providerRegistry.has(provider)).toBe(false);
        expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
      }
    },
  );

  it.each(
    [
      { name: 'Codex app-server', Provider: OpenAICodexAppServerProvider },
      { name: 'OpenInterpreter', Provider: OpenInterpreterProvider },
    ].flatMap((provider) =>
      (['cleanup', 'shutdown', 'shutdownAll'] as const).map((method) => ({ ...provider, method })),
    ),
  )(
    'keeps fresh $name resources registered while an older $method finishes',
    async ({ Provider, method }) => {
      vi.useFakeTimers();
      const originalServer = createMockAppServer({ autoReplyThread: 'thr_cleanup_overlap' });
      const replacementServer = createMockAppServer({ autoReplyThread: 'thr_cleanup_overlap' });
      originalServer.proc.stdin.end = vi.fn(() => originalServer.proc.stdin);
      originalServer.proc.kill = vi.fn(() => {
        originalServer.proc.killed = true;
        return true;
      });
      spawn.mockReturnValueOnce(originalServer.proc).mockReturnValueOnce(replacementServer.proc);
      const provider = new Provider({
        config: {
          working_dir: process.cwd(),
          skip_git_repo_check: true,
          thread_id: 'thr_cleanup_overlap',
          thread_cleanup: 'none',
          reuse_server: true,
        },
      });
      const delegate =
        provider instanceof OpenInterpreterProvider ? (provider as any).delegate : provider;

      try {
        expect((await provider.callApi('Original call')).error).toBeUndefined();
        const cleanup =
          method === 'shutdownAll' ? providerRegistry.shutdownAll() : provider[method]();
        expect(originalServer.proc.exitCode).toBeNull();
        expect(providerRegistry.has(provider)).toBe(false);

        expect((await provider.callApi('Fresh call during cleanup')).error).toBeUndefined();
        expect(spawn).toHaveBeenCalledTimes(2);
        const interpreterHome =
          delegate === provider ? undefined : spawn.mock.calls.at(-1)?.[2].env.INTERPRETER_HOME;
        originalServer.proc.exitCode = 0;
        originalServer.proc.emit('exit', 0, 'SIGTERM');
        await cleanup;

        expect.soft(providerRegistry.has(provider)).toBe(true);
        expect(replacementServer.proc.exitCode).toBeNull();
        if (interpreterHome) {
          expect(fs.existsSync(interpreterHome)).toBe(true);
          expect(providerRegistry.has(delegate)).toBe(false);
        }

        await providerRegistry.shutdownAll();
        expect(replacementServer.proc.exitCode).toBe(0);
        expect(delegate.connections.size).toBe(0);
        expect(providerRegistry.has(provider)).toBe(false);
        if (interpreterHome) {
          expect(fs.existsSync(interpreterHome)).toBe(false);
          expect(providerRegistry.has(delegate)).toBe(false);
        }
      } finally {
        originalServer.proc.exitCode = 0;
        originalServer.proc.emit('exit', 0, 'SIGTERM');
        await provider.shutdown();
      }
    },
  );

  it.each([
    { name: 'Codex app-server', Provider: OpenAICodexAppServerProvider, queued: true },
    { name: 'Codex app-server', Provider: OpenAICodexAppServerProvider, queued: false },
    { name: 'OpenInterpreter', Provider: OpenInterpreterProvider, queued: true },
    { name: 'OpenInterpreter', Provider: OpenInterpreterProvider, queued: false },
  ])(
    'interrupts an accepted $name turn during cleanup without reopening its process (queued=$queued)',
    async ({ Provider, queued }) => {
      vi.useFakeTimers();
      const originalServer = createMockAppServer();
      const replacementServer = createMockAppServer({ autoReplyThread: 'thr_cleanup_queue' });
      originalServer.proc.stdin.end = vi.fn(() => originalServer.proc.stdin);
      originalServer.proc.kill = vi.fn(() => {
        originalServer.proc.killed = true;
        return true;
      });
      spawn.mockReturnValueOnce(originalServer.proc).mockReturnValueOnce(replacementServer.proc);
      const provider = new Provider({
        config: {
          working_dir: process.cwd(),
          skip_git_repo_check: true,
          thread_id: 'thr_cleanup_queue',
          thread_cleanup: 'none',
          reuse_server: true,
        },
      });
      const delegate =
        provider instanceof OpenInterpreterProvider ? (provider as any).delegate : provider;

      try {
        const firstResultPromise = provider.callApi('Active turn');
        const initialize = await waitForMessageWithoutTimers(
          originalServer,
          (message) => message.method === 'initialize',
        );
        originalServer.send({ id: initialize.id, result: {} });
        const resume = await waitForMessageWithoutTimers(
          originalServer,
          (message) => message.method === 'thread/resume',
        );
        originalServer.send({ id: resume.id, result: { thread: { id: 'thr_cleanup_queue' } } });
        const firstTurn = await waitForMessageWithoutTimers(
          originalServer,
          (message) => message.method === 'turn/start',
        );
        originalServer.send({
          id: firstTurn.id,
          result: { turn: { id: 'turn_cleanup_queue_1', status: 'inProgress' } },
        });
        const firstQueue = delegate.threadRunQueues.get('thread_id:thr_cleanup_queue');
        const secondResultPromise = provider.callApi('Already queued turn');
        if (queued) {
          await flushMicrotasks();
          expect(delegate.threadRunQueues.get('thread_id:thr_cleanup_queue')).not.toBe(firstQueue);
        } else {
          expect(delegate.threadRunQueues.get('thread_id:thr_cleanup_queue')).toBe(firstQueue);
        }
        expect(spawn).toHaveBeenCalledTimes(1);

        const cleanupPromise = provider.cleanup();
        expect((await firstResultPromise).error).toContain('cleanup interrupted active turn');
        expect((await secondResultPromise).error).toContain('cleanup interrupted queued turn');
        expect(spawn).toHaveBeenCalledTimes(1);
        expect(originalServer.proc.exitCode).toBeNull();
        originalServer.proc.exitCode = 0;
        originalServer.proc.emit('exit', 0, 'SIGTERM');
        await cleanupPromise;

        expect(providerRegistry.has(provider)).toBe(false);
        expect(delegate.connections.size).toBe(0);
        if (delegate !== provider) {
          expect(providerRegistry.has(delegate)).toBe(false);
        }

        expect((await provider.callApi('Fresh turn after cleanup')).error).toBeUndefined();
        expect(spawn).toHaveBeenCalledTimes(2);
        expect(providerRegistry.has(provider)).toBe(true);
        if (delegate !== provider) {
          expect(providerRegistry.has(delegate)).toBe(false);
        }
        await provider.cleanup();
        expect(providerRegistry.has(provider)).toBe(false);
        expect(replacementServer.proc.exitCode).toBe(0);
      } finally {
        originalServer.proc.exitCode = 0;
        originalServer.proc.emit('exit', 0, 'SIGTERM');
        await provider.shutdown();
      }
    },
  );

  it('kills the app-server process during cleanup', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const resultPromise = provider.callApi('Hello');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_cleanup' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_cleanup', status: 'inProgress' } },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_cleanup',
        turn: { id: 'turn_cleanup', status: 'completed', items: [], error: null },
      },
    });

    await resultPromise;
    await provider.cleanup();

    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('closes a pending app-server process when cleanup runs during initialization', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        startup_timeout_ms: 100,
        thread_cleanup: 'none',
      },
    });

    const resultPromise = provider.callApi('Hello');
    await waitForMessage(server, (message) => message.method === 'initialize');

    await provider.cleanup();

    await expect(resultPromise).resolves.toMatchObject({
      error: expect.stringContaining('codex app-server connection closed'),
    });
    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('resolves an active turn with an error during cleanup', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const resultPromise = provider.callApi('Hello');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_cleanup_active' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_cleanup_active', status: 'inProgress' } },
    });

    await provider.cleanup();

    await expect(resultPromise).resolves.toMatchObject({
      error: expect.stringContaining('provider cleanup interrupted active turn'),
    });
    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('surfaces non-retryable error notifications as provider errors', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const resultPromise = provider.callApi('Hello');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_err' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({ id: turnStart.id, result: { turn: { id: 'turn_err', status: 'inProgress' } } });

    server.send({
      method: 'error',
      params: {
        threadId: 'thr_err',
        turnId: 'turn_err',
        willRetry: false,
        error: { message: 'rate limit exceeded' },
      },
    });

    const result = await resultPromise;
    expect(result.error).toContain('rate limit exceeded');
  });

  it('propagates JSON-RPC error responses as provider errors', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const resultPromise = provider.callApi('Hello');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({
      id: threadStart.id,
      error: { code: -32600, message: 'invalid thread params' },
    });

    const result = await resultPromise;
    expect(result.error).toContain('invalid thread params');
  });

  it('returns early when abort signal is already aborted before callApi starts', async () => {
    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const controller = new AbortController();
    controller.abort();

    const result = await provider.callApi('Hello', undefined, {
      abortSignal: controller.signal,
    });

    expect(result.error).toBe('OpenAI Codex app-server call aborted before it started');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('sends thread/archive when thread_cleanup is set to archive', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: { thread_cleanup: 'archive' },
    });

    const resultPromise = provider.callApi('Hello');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_archive' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_archive', status: 'inProgress' } },
    });
    server.send({
      method: 'item/completed',
      params: {
        threadId: 'thr_archive',
        turnId: 'turn_archive',
        item: { id: 'item_1', type: 'agentMessage', text: 'Done' },
      },
    });
    server.send({
      method: 'turn/completed',
      params: { threadId: 'thr_archive', turnId: 'turn_archive', turn: { id: 'turn_archive' } },
    });

    const archiveRequest = await waitForMessage(
      server,
      (message) => message.method === 'thread/archive',
    );
    expect(archiveRequest.params).toMatchObject({ threadId: 'thr_archive' });
    server.send({ id: archiveRequest.id, result: {} });

    const result = await resultPromise;
    expect(result.output).toBe('Done');
  });

  it('sends correct sandboxPolicy for workspace-write mode', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        sandbox_mode: 'workspace-write',
        network_access_enabled: true,
        thread_cleanup: 'none',
      },
    });

    const resultPromise = provider.callApi('Hello');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_ws' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');

    expect(turnStart.params.sandboxPolicy).toMatchObject({
      type: 'workspaceWrite',
      networkAccess: true,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    });
    expect(turnStart.params.sandboxPolicy.writableRoots).toBeDefined();
    expect(turnStart.params.sandboxPolicy.readOnlyAccess).toEqual({ type: 'fullAccess' });

    server.send({ id: turnStart.id, result: { turn: { id: 'turn_ws', status: 'inProgress' } } });
    server.send({
      method: 'turn/completed',
      params: { threadId: 'thr_ws', turnId: 'turn_ws', turn: { id: 'turn_ws' } },
    });
    await resultPromise;
  });

  it('sends correct sandboxPolicy for danger-full-access mode', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        sandbox_mode: 'danger-full-access',
        thread_cleanup: 'none',
      },
    });

    const resultPromise = provider.callApi('Hello');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_full' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');

    expect(turnStart.params.sandboxPolicy).toEqual({ type: 'dangerFullAccess' });

    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_full', status: 'inProgress' } },
    });
    server.send({
      method: 'turn/completed',
      params: { threadId: 'thr_full', turnId: 'turn_full', turn: { id: 'turn_full' } },
    });
    await resultPromise;
  });

  it('responds with empty answers for user_input policy set to empty', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        thread_cleanup: 'none',
        server_request_policy: {
          user_input: 'empty',
        },
      },
    });

    const resultPromise = provider.callApi('Hello');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_ui' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_ui', status: 'inProgress' } },
    });

    server.send({
      id: 100,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thr_ui',
        turnId: 'turn_ui',
        questions: [{ id: 'q1', label: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }],
      },
    });

    const userInputResponse = await waitForMessage(server, (message) => message.id === 100);
    expect(userInputResponse.result.answers.q1).toEqual({ answers: [] });

    server.send({
      method: 'item/completed',
      params: {
        threadId: 'thr_ui',
        turnId: 'turn_ui',
        item: { id: 'item_1', type: 'agentMessage', text: 'Ok' },
      },
    });
    server.send({
      method: 'turn/completed',
      params: { threadId: 'thr_ui', turnId: 'turn_ui', turn: { id: 'turn_ui' } },
    });
    const result = await resultPromise;
    expect(result.output).toBe('Ok');
  });

  it('returns JSON-RPC error for unsupported server request methods', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    const resultPromise = provider.callApi('Hello');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_unsupported' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_unsupported', status: 'inProgress' } },
    });

    server.send({
      id: 200,
      method: 'some/unknownMethod',
      params: { threadId: 'thr_unsupported', turnId: 'turn_unsupported' },
    });

    const errorResponse = await waitForMessage(
      server,
      (message) => message.id === 200 && message.error !== undefined,
    );
    expect(errorResponse.error.message).toContain('Unsupported codex app-server request');

    server.send({
      method: 'item/completed',
      params: {
        threadId: 'thr_unsupported',
        turnId: 'turn_unsupported',
        item: { id: 'item_1', type: 'agentMessage', text: 'Done' },
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_unsupported',
        turnId: 'turn_unsupported',
        turn: { id: 'turn_unsupported' },
      },
    });
    const result = await resultPromise;
    expect(result.output).toBe('Done');
  });

  it('responds with map-based user input answers', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        thread_cleanup: 'none',
        server_request_policy: {
          user_input: {
            q1: 'Option A',
            q2: ['X', 'Y'],
          },
        },
      },
    });

    const resultPromise = provider.callApi('Hello');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_map' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_map', status: 'inProgress' } },
    });

    server.send({
      id: 300,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thr_map',
        turnId: 'turn_map',
        questions: [
          { id: 'q1', label: 'Single answer' },
          { id: 'q2', label: 'Multi answer' },
          { id: 'q3', label: 'Unconfigured' },
          { id: '__proto__', label: 'Prototype-shaped ID' },
        ],
      },
    });

    const userInputResponse = await waitForMessage(server, (message) => message.id === 300);
    expect(userInputResponse.result.answers.q1).toEqual({ answers: ['Option A'] });
    expect(userInputResponse.result.answers.q2).toEqual({ answers: ['X', 'Y'] });
    expect(userInputResponse.result.answers.q3).toEqual({ answers: [] });
    expect(Object.hasOwn(userInputResponse.result.answers, '__proto__')).toBe(true);
    expect(userInputResponse.result.answers.__proto__).toEqual({ answers: [] });

    server.send({
      method: 'turn/completed',
      params: { threadId: 'thr_map', turnId: 'turn_map', turn: { id: 'turn_map' } },
    });
    await resultPromise;
  });

  it('does not read inherited user input or dynamic tool policy entries', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        thread_cleanup: 'none',
        server_request_policy: {
          user_input: {},
          dynamic_tools: {},
        },
      },
    });

    const resultPromise = provider.callApi('Hello');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_inherited' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_inherited', status: 'inProgress' } },
    });

    server.send({
      id: 301,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thr_inherited',
        turnId: 'turn_inherited',
        questions: [{ id: 'toString', label: 'Inherited answer' }],
      },
    });
    const userInputResponse = await waitForMessage(server, (message) => message.id === 301);
    expect(userInputResponse.result.answers.toString).toEqual({ answers: [] });

    server.send({
      id: 302,
      method: 'item/tool/call',
      params: {
        threadId: 'thr_inherited',
        turnId: 'turn_inherited',
        callId: 'tool_inherited',
        tool: 'toString',
        arguments: {},
      },
    });
    const dynamicToolResponse = await waitForMessage(server, (message) => message.id === 302);
    expect(dynamicToolResponse.result).toEqual({
      contentItems: [{ type: 'inputText', text: 'No dynamic tool response configured.' }],
      success: false,
    });

    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_inherited',
        turnId: 'turn_inherited',
        turn: { id: 'turn_inherited' },
      },
    });
    await resultPromise;
  });

  it.each(['thread/start', 'thread/resume'])(
    'routes base_url through the native config key for %s',
    async (threadMethod) => {
      const server = createMockAppServer();
      spawn.mockReturnValue(server.proc);

      const provider = new OpenAICodexAppServerProvider({
        config: {
          apiKey: 'test-key',
          base_url: 'https://custom.example.com/v1',
          cli_config: {
            openai_base_url: 'https://raw.example.com/v1',
            model_provider: 'openai',
            model_reasoning_effort: 'low',
          },
          model_provider: 'tenant',
          ...(threadMethod === 'thread/resume' ? { thread_id: 'thr_base' } : {}),
          thread_cleanup: 'none',
        },
      });

      const resultPromise = provider.callApi('Hello');
      const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
      server.send({ id: initialize.id, result: {} });

      const spawnEnv = spawn.mock.calls[0][2].env;
      expect(spawnEnv.OPENAI_BASE_URL).toBe('https://custom.example.com/v1');
      expect(spawnEnv.OPENAI_API_BASE_URL).toBe('https://custom.example.com/v1');

      const loginStart = await waitForMessage(
        server,
        (message) => message.method === 'account/login/start',
      );
      expect(loginStart.params).toEqual({ type: 'apiKey', apiKey: 'test-key' });
      server.send({ id: loginStart.id, result: { type: 'apiKey' } });

      const threadStart = await waitForMessage(
        server,
        (message) => message.method === threadMethod,
      );
      expect(threadStart.params.modelProvider).toBe('tenant');
      expect(threadStart.params.config).toEqual({
        openai_base_url: 'https://custom.example.com/v1',
        model_provider: 'openai',
        model_reasoning_effort: 'low',
      });
      server.send({ id: threadStart.id, result: { thread: { id: 'thr_base' } } });
      const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
      server.send({
        id: turnStart.id,
        result: { turn: { id: 'turn_base', status: 'inProgress' } },
      });
      server.send({
        method: 'turn/completed',
        params: { threadId: 'thr_base', turnId: 'turn_base', turn: { id: 'turn_base' } },
      });
      await resultPromise;
    },
  );
});

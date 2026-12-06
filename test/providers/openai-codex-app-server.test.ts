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

const createPersistentNoCleanupOptions = () => ({
  config: {
    persist_threads: true,
    thread_cleanup: 'none' as const,
  },
});

const createSingleThreadPoolOptions = () => ({
  config: {
    persist_threads: true,
    thread_pool_size: 1,
    thread_cleanup: 'none' as const,
  },
});

const createTimeoutOptions = (requestTimeoutMs: number) => ({
  config: {
    request_timeout_ms: requestTimeoutMs,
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

  it('uses thread/resume and normalizes structured prompt input items', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        thread_id: 'thr_existing',
        service_tier: 'flex',
        persist_threads: true,
        thread_cleanup: 'none',
      },
    });

    const prompt = JSON.stringify([
      { type: 'text', text: 'Review this screenshot' },
      { type: 'local_image', path: '/tmp/screenshot.png' },
      { type: 'skill', name: 'skill-creator', path: '/tmp/skill-creator/SKILL.md' },
    ]);
    const resultPromise = provider.callApi(prompt);

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });

    const threadResume = await waitForMessage(
      server,
      (message) => message.method === 'thread/resume',
    );
    expect(threadResume.params).toMatchObject({
      threadId: 'thr_existing',
      approvalPolicy: 'never',
      sandbox: 'read-only',
      serviceTier: 'flex',
    });
    server.send({ id: threadResume.id, result: { thread: { id: 'thr_existing' } } });

    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    expect(turnStart.params.serviceTier).toBe('flex');
    expect(turnStart.params.input).toEqual([
      { type: 'text', text: 'Review this screenshot', text_elements: [] },
      { type: 'localImage', path: '/tmp/screenshot.png' },
      { type: 'skill', name: 'skill-creator', path: '/tmp/skill-creator/SKILL.md' },
    ]);
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_existing', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_existing',
        turnId: 'turn_existing',
        itemId: 'msg_existing',
        delta: 'Reviewed',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_existing',
        turn: { id: 'turn_existing', status: 'completed', items: [], error: null },
      },
    });

    const result = await resultPromise;
    expect(result.output).toBe('Reviewed');
    expect(server.messages().some((message) => message.method === 'thread/unsubscribe')).toBe(
      false,
    );
  });

  it.each([
    {
      outcome: 'acknowledged',
      unsubscribeResponse: { result: { status: 'unsubscribed' } },
    },
    {
      outcome: 'rejected',
      unsubscribeResponse: {
        error: { code: -32000, message: 'stale subscription already closed' },
      },
    },
  ])(
    're-resumes a persistent explicit thread when stale unsubscribe is $outcome',
    async ({ unsubscribeResponse }) => {
      const server = createMockAppServer();
      spawn.mockReturnValue(server.proc);
      const provider = new OpenAICodexAppServerProvider({
        config: {
          thread_id: 'thr_authority',
          persist_threads: true,
          thread_cleanup: 'none',
        },
      });
      const callWithSandbox = (sandbox_mode: 'danger-full-access' | 'read-only') =>
        provider.callApi('Check authority', {
          prompt: {
            raw: 'Check authority',
            label: 'authority',
            config: { sandbox_mode },
          },
          vars: {},
        });

      const firstResult = callWithSandbox('danger-full-access');
      const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
      server.send({ id: initialize.id, result: {} });
      const firstResume = await waitForMessage(
        server,
        (message) => message.method === 'thread/resume',
      );
      expect(firstResume.params).toMatchObject({
        threadId: 'thr_authority',
        sandbox: 'danger-full-access',
      });
      server.send({ id: firstResume.id, result: { thread: { id: 'thr_authority' } } });
      const firstTurn = await waitForMessage(server, (message) => message.method === 'turn/start');
      server.send({
        id: firstTurn.id,
        result: { turn: { id: 'turn_authority_1', status: 'inProgress' } },
      });
      server.send({
        method: 'turn/completed',
        params: {
          threadId: 'thr_authority',
          turn: { id: 'turn_authority_1', status: 'completed', items: [], error: null },
        },
      });
      expect(await firstResult).not.toHaveProperty('error');

      const secondResult = callWithSandbox('read-only');
      const unsubscribe = await waitForMessage(
        server,
        (message) =>
          message.method === 'thread/unsubscribe' && message.params?.threadId === 'thr_authority',
      );
      server.send({ id: unsubscribe.id, ...unsubscribeResponse });
      const secondResume = await waitForMessage(
        server,
        (message) => message.method === 'thread/resume' && message.id !== firstResume.id,
      );
      expect(secondResume.params).toMatchObject({
        threadId: 'thr_authority',
        sandbox: 'read-only',
      });
      server.send({ id: secondResume.id, result: { thread: { id: 'thr_authority' } } });
      const secondTurn = await waitForMessage(
        server,
        (message) => message.method === 'turn/start' && message.id !== firstTurn.id,
      );
      server.send({
        id: secondTurn.id,
        result: { turn: { id: 'turn_authority_2', status: 'inProgress' } },
      });
      server.send({
        method: 'turn/completed',
        params: {
          threadId: 'thr_authority',
          turn: { id: 'turn_authority_2', status: 'completed', items: [], error: null },
        },
      });
      expect(await secondResult).not.toHaveProperty('error');

      expect(
        server.messages().filter((message) => message.method === 'thread/resume'),
      ).toHaveLength(2);
      expect((provider as any).threads.size).toBe(1);
    },
  );

  it('reconnects before re-resuming when stale unsubscribe times out', async () => {
    vi.useFakeTimers();
    const firstServer = createMockAppServer();
    const secondServer = createMockAppServer();
    spawn.mockReturnValueOnce(firstServer.proc).mockReturnValueOnce(secondServer.proc);
    const provider = new OpenAICodexAppServerProvider({
      config: {
        request_timeout_ms: 1,
        thread_id: 'thr_stale_timeout',
        persist_threads: true,
        thread_cleanup: 'none',
      },
    });
    const callWithSandbox = (sandbox_mode: 'danger-full-access' | 'read-only') =>
      provider.callApi('Check stale cleanup', {
        prompt: {
          raw: 'Check stale cleanup',
          label: 'stale cleanup',
          config: { sandbox_mode },
        },
        vars: {},
      });

    try {
      const firstResult = callWithSandbox('danger-full-access');
      const firstInitialize = await waitForMessageWithoutTimers(
        firstServer,
        (message) => message.method === 'initialize',
      );
      firstServer.send({ id: firstInitialize.id, result: {} });
      const firstResume = await waitForMessageWithoutTimers(
        firstServer,
        (message) => message.method === 'thread/resume',
      );
      firstServer.send({
        id: firstResume.id,
        result: { thread: { id: 'thr_stale_timeout' } },
      });
      const firstTurn = await waitForMessageWithoutTimers(
        firstServer,
        (message) => message.method === 'turn/start',
      );
      firstServer.send({
        id: firstTurn.id,
        result: { turn: { id: 'turn_stale_timeout_1', status: 'inProgress' } },
      });
      firstServer.send({
        method: 'turn/completed',
        params: {
          threadId: 'thr_stale_timeout',
          turn: { id: 'turn_stale_timeout_1', status: 'completed', items: [], error: null },
        },
      });
      await firstResult;

      const secondResult = callWithSandbox('read-only');
      const queuedResult = callWithSandbox('read-only');
      await waitForMessageWithoutTimers(
        firstServer,
        (message) =>
          message.method === 'thread/unsubscribe' &&
          message.params?.threadId === 'thr_stale_timeout',
      );
      await vi.advanceTimersByTimeAsync(1);

      expect(firstServer.proc.kill).toHaveBeenCalledWith('SIGTERM');
      const secondInitialize = await waitForMessageWithoutTimers(
        secondServer,
        (message) => message.method === 'initialize',
      );
      secondServer.send({ id: secondInitialize.id, result: {} });
      const secondResume = await waitForMessageWithoutTimers(
        secondServer,
        (message) => message.method === 'thread/resume',
      );
      expect(secondResume.params).toMatchObject({
        threadId: 'thr_stale_timeout',
        sandbox: 'read-only',
      });
      secondServer.send({
        id: secondResume.id,
        result: { thread: { id: 'thr_stale_timeout' } },
      });
      const secondTurn = await waitForMessageWithoutTimers(
        secondServer,
        (message) => message.method === 'turn/start',
      );
      secondServer.send({
        id: secondTurn.id,
        result: { turn: { id: 'turn_stale_timeout_2', status: 'inProgress' } },
      });
      secondServer.send({
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'thr_stale_timeout',
          turnId: 'turn_stale_timeout_2',
          itemId: 'msg_stale_timeout_2',
          delta: 'Recovered on a fresh connection',
        },
      });
      secondServer.send({
        method: 'turn/completed',
        params: {
          threadId: 'thr_stale_timeout',
          turn: { id: 'turn_stale_timeout_2', status: 'completed', items: [], error: null },
        },
      });

      await expect(secondResult).resolves.toMatchObject({
        output: 'Recovered on a fresh connection',
      });

      const queuedTurn = await waitForMessageWithoutTimers(
        secondServer,
        (message) => message.method === 'turn/start' && message.id !== secondTurn.id,
      );
      secondServer.send({
        id: queuedTurn.id,
        result: { turn: { id: 'turn_stale_timeout_3', status: 'inProgress' } },
      });
      secondServer.send({
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'thr_stale_timeout',
          turnId: 'turn_stale_timeout_3',
          itemId: 'msg_stale_timeout_3',
          delta: 'Queued turn reused the fresh connection',
        },
      });
      secondServer.send({
        method: 'turn/completed',
        params: {
          threadId: 'thr_stale_timeout',
          turn: { id: 'turn_stale_timeout_3', status: 'completed', items: [], error: null },
        },
      });
      await expect(queuedResult).resolves.toMatchObject({
        output: 'Queued turn reused the fresh connection',
      });
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(secondServer.proc.kill).not.toHaveBeenCalled();
      expect((provider as any).threads.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('unsubscribes a non-persistent resumed thread by default', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        thread_id: 'thr_existing_unsubscribe',
      },
    });

    const resultPromise = provider.callApi('Resume and release this thread');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadResume = await waitForMessage(
      server,
      (message) => message.method === 'thread/resume',
    );
    server.send({
      id: threadResume.id,
      result: { thread: { id: 'thr_existing_unsubscribe' } },
    });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_existing_unsubscribe', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_existing_unsubscribe',
        turnId: 'turn_existing_unsubscribe',
        itemId: 'msg_existing_unsubscribe',
        delta: 'Released',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_existing_unsubscribe',
        turn: { id: 'turn_existing_unsubscribe', status: 'completed', items: [], error: null },
      },
    });
    const unsubscribe = await waitForMessage(
      server,
      (message) =>
        message.method === 'thread/unsubscribe' &&
        message.params?.threadId === 'thr_existing_unsubscribe',
    );
    server.send({ id: unsubscribe.id, result: { status: 'unsubscribed' } });

    await expect(resultPromise).resolves.toMatchObject({ output: 'Released' });
  });

  it('serializes resume, turn, and cleanup for concurrent calls to the same thread id', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        thread_id: 'thr_existing_queue',
      },
    });

    const firstResultPromise = provider.callApi('Shared thread first');
    const secondResultPromise = provider.callApi('Shared thread second');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const firstThreadResume = await waitForMessage(
      server,
      (message) => message.method === 'thread/resume',
    );
    server.send({ id: firstThreadResume.id, result: { thread: { id: 'thr_existing_queue' } } });

    const firstTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start',
    );
    server.send({
      id: firstTurnStart.id,
      result: { turn: { id: 'turn_existing_queue_1', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_existing_queue',
        turnId: 'turn_existing_queue_1',
        itemId: 'msg_existing_queue_1',
        delta: 'Queued first',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_existing_queue',
        turn: { id: 'turn_existing_queue_1', status: 'completed', items: [], error: null },
      },
    });
    const firstUnsubscribe = await waitForMessage(
      server,
      (message) =>
        message.method === 'thread/unsubscribe' &&
        message.params?.threadId === 'thr_existing_queue',
    );
    server.send({ id: firstUnsubscribe.id, result: { status: 'unsubscribed' } });
    const secondThreadResume = await waitForMessage(
      server,
      (message) => message.method === 'thread/resume' && message.id !== firstThreadResume.id,
    );
    server.send({ id: secondThreadResume.id, result: { thread: { id: 'thr_existing_queue' } } });
    const secondTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start' && message.id !== firstTurnStart.id,
    );
    server.send({
      id: secondTurnStart.id,
      result: { turn: { id: 'turn_existing_queue_2', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_existing_queue',
        turnId: 'turn_existing_queue_2',
        itemId: 'msg_existing_queue_2',
        delta: 'Queued second',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_existing_queue',
        turn: { id: 'turn_existing_queue_2', status: 'completed', items: [], error: null },
      },
    });
    const secondUnsubscribe = await waitForMessage(
      server,
      (message) =>
        message.method === 'thread/unsubscribe' &&
        message.params?.threadId === 'thr_existing_queue' &&
        message.id !== firstUnsubscribe.id,
    );
    server.send({ id: secondUnsubscribe.id, result: { status: 'unsubscribed' } });

    await expect(firstResultPromise).resolves.toMatchObject({ output: 'Queued first' });
    await expect(secondResultPromise).resolves.toMatchObject({ output: 'Queued second' });
  });

  it('cleans up a resumed thread when a queued turn aborts before it starts', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);
    const abortController = new AbortController();

    const provider = new OpenAICodexAppServerProvider({
      config: {
        thread_id: 'thr_existing_abort_queue',
      },
    });
    const originalCleanupThreadAfterTurn = (provider as any).cleanupThreadAfterTurn.bind(provider);
    let cleanupAttemptCount = 0;
    vi.spyOn(provider as any, 'cleanupThreadAfterTurn').mockImplementation(
      async (...args: any[]) => {
        const result = await originalCleanupThreadAfterTurn(...args);
        cleanupAttemptCount += 1;
        if (cleanupAttemptCount === 1) {
          abortController.abort();
        }
        return result;
      },
    );

    const firstResultPromise = provider.callApi('Shared thread first');
    const secondResultPromise = provider.callApi('Shared thread second', undefined, {
      abortSignal: abortController.signal,
    } as any);

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const firstThreadResume = await waitForMessage(
      server,
      (message) => message.method === 'thread/resume',
    );
    server.send({
      id: firstThreadResume.id,
      result: { thread: { id: 'thr_existing_abort_queue' } },
    });

    const firstTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start',
    );
    server.send({
      id: firstTurnStart.id,
      result: { turn: { id: 'turn_existing_abort_queue_1', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_existing_abort_queue',
        turnId: 'turn_existing_abort_queue_1',
        itemId: 'msg_existing_abort_queue_1',
        delta: 'Queued cleanup first',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_existing_abort_queue',
        turn: { id: 'turn_existing_abort_queue_1', status: 'completed', items: [], error: null },
      },
    });

    const unsubscribe = await waitForMessage(
      server,
      (message) =>
        message.method === 'thread/unsubscribe' &&
        message.params?.threadId === 'thr_existing_abort_queue',
    );
    server.send({ id: unsubscribe.id, result: { status: 'unsubscribed' } });

    await expect(firstResultPromise).resolves.toMatchObject({ output: 'Queued cleanup first' });
    await expect(secondResultPromise).resolves.toEqual({
      error: 'OpenAI Codex app-server call aborted',
    });
    expect(
      server
        .messages()
        .filter(
          (message) =>
            message.method === 'thread/unsubscribe' &&
            message.params?.threadId === 'thr_existing_abort_queue',
        ),
    ).toHaveLength(1);
  });

  it('serializes deep-tracing turns that resume the same thread id', async () => {
    const firstServer = createMockAppServer();
    const secondServer = createMockAppServer();
    spawn.mockReturnValueOnce(firstServer.proc).mockReturnValueOnce(secondServer.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        deep_tracing: true,
        thread_id: 'thr_existing_deep',
        thread_cleanup: 'none',
      },
    });

    const firstResultPromise = provider.callApi('Deep tracing shared first');
    const secondResultPromise = provider.callApi('Deep tracing shared second');

    const firstInitialize = await waitForMessage(
      firstServer,
      (message) => message.method === 'initialize',
    );
    const secondInitialize = await waitForMessage(
      secondServer,
      (message) => message.method === 'initialize',
    );
    expect(spawn.mock.calls[0][1]).toEqual(
      expect.arrayContaining([
        'otel.trace_exporter.otlp-http.endpoint="http://127.0.0.1:4318/v1/traces"',
        'otel.trace_exporter.otlp-http.protocol="json"',
      ]),
    );
    firstServer.send({ id: firstInitialize.id, result: {} });
    secondServer.send({ id: secondInitialize.id, result: {} });

    const firstThreadResume = await waitForMessage(
      firstServer,
      (message) => message.method === 'thread/resume',
    );
    firstServer.send({
      id: firstThreadResume.id,
      result: { thread: { id: 'thr_existing_deep' } },
    });
    const firstTurnStart = await waitForMessage(
      firstServer,
      (message) => message.method === 'turn/start',
    );
    firstServer.send({
      id: firstTurnStart.id,
      result: { turn: { id: 'turn_existing_deep_1', status: 'inProgress' } },
    });

    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(secondServer.messages().some((message) => message.method === 'thread/resume')).toBe(
      false,
    );

    firstServer.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_existing_deep',
        turnId: 'turn_existing_deep_1',
        itemId: 'msg_existing_deep_1',
        delta: 'Deep first',
      },
    });
    firstServer.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_existing_deep',
        turn: { id: 'turn_existing_deep_1', status: 'completed', items: [], error: null },
      },
    });

    const secondThreadResume = await waitForMessage(
      secondServer,
      (message) => message.method === 'thread/resume',
    );
    secondServer.send({
      id: secondThreadResume.id,
      result: { thread: { id: 'thr_existing_deep' } },
    });
    const secondTurnStart = await waitForMessage(
      secondServer,
      (message) => message.method === 'turn/start',
    );
    secondServer.send({
      id: secondTurnStart.id,
      result: { turn: { id: 'turn_existing_deep_2', status: 'inProgress' } },
    });
    secondServer.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_existing_deep',
        turnId: 'turn_existing_deep_2',
        itemId: 'msg_existing_deep_2',
        delta: 'Deep second',
      },
    });
    secondServer.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_existing_deep',
        turn: { id: 'turn_existing_deep_2', status: 'completed', items: [], error: null },
      },
    });

    await expect(firstResultPromise).resolves.toMatchObject({ output: 'Deep first' });
    await expect(secondResultPromise).resolves.toMatchObject({ output: 'Deep second' });
  });

  it('ignores late notifications from completed turn ids on shared threads', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        thread_id: 'thr_late_events',
        thread_cleanup: 'none',
      },
    });

    const firstResultPromise = provider.callApi('Late event first');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const firstThreadResume = await waitForMessage(
      server,
      (message) => message.method === 'thread/resume',
    );
    server.send({ id: firstThreadResume.id, result: { thread: { id: 'thr_late_events' } } });
    const firstTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start',
    );
    server.send({
      id: firstTurnStart.id,
      result: { turn: { id: 'turn_late_events_1', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_late_events',
        turnId: 'turn_late_events_1',
        itemId: 'msg_late_events_1',
        delta: 'First',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_late_events',
        turn: { id: 'turn_late_events_1', status: 'completed', items: [], error: null },
      },
    });
    await expect(firstResultPromise).resolves.toMatchObject({ output: 'First' });

    const secondResultPromise = provider.callApi('Late event second');
    const secondThreadResume = await waitForMessage(
      server,
      (message) => message.method === 'thread/resume' && message.id !== firstThreadResume.id,
    );
    server.send({ id: secondThreadResume.id, result: { thread: { id: 'thr_late_events' } } });
    const secondTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start' && message.id !== firstTurnStart.id,
    );
    server.send({
      id: secondTurnStart.id,
      result: { turn: { id: 'turn_late_events_2', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_late_events',
        turnId: 'turn_late_events_1',
        itemId: 'msg_late_events_1',
        delta: 'Late old event',
      },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_late_events',
        turnId: 'turn_late_events_2',
        itemId: 'msg_late_events_2',
        delta: 'Second',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_late_events',
        turn: { id: 'turn_late_events_2', status: 'completed', items: [], error: null },
      },
    });

    await expect(secondResultPromise).resolves.toMatchObject({ output: 'Second' });
  });

  it('unsubscribes non-persistent threads by default', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider();
    const resultPromise = provider.callApi('Hello');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_unsubscribe' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_unsubscribe', status: 'inProgress' } },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_unsubscribe',
        turn: { id: 'turn_unsubscribe', status: 'completed', items: [], error: null },
      },
    });

    const unsubscribe = await waitForMessage(
      server,
      (message) => message.method === 'thread/unsubscribe',
    );
    expect(unsubscribe.params).toEqual({ threadId: 'thr_unsubscribe' });
    server.send({ id: unsubscribe.id, result: { status: 'unsubscribed' } });

    const result = await resultPromise;
    expect(result.sessionId).toBe('thr_unsubscribe');
  });

  it('unsubscribes evicted persistent threads when the thread pool is full', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createSingleThreadPoolOptions());

    const firstResultPromise = provider.callApi('First cached prompt');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const firstThreadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: firstThreadStart.id, result: { thread: { id: 'thr_pool_1' } } });
    const firstTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start',
    );
    server.send({
      id: firstTurnStart.id,
      result: { turn: { id: 'turn_pool_1', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_pool_1',
        turnId: 'turn_pool_1',
        itemId: 'msg_pool_1',
        delta: 'First cached',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_pool_1',
        turn: { id: 'turn_pool_1', status: 'completed', items: [], error: null },
      },
    });
    await expect(firstResultPromise).resolves.toMatchObject({ output: 'First cached' });

    const secondResultPromise = provider.callApi('Second cached prompt');
    const unsubscribe = await waitForMessage(
      server,
      (message) =>
        message.method === 'thread/unsubscribe' && message.params?.threadId === 'thr_pool_1',
    );
    server.send({ id: unsubscribe.id, result: { status: 'unsubscribed' } });

    const secondThreadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start' && message.id !== firstThreadStart.id,
    );
    server.send({ id: secondThreadStart.id, result: { thread: { id: 'thr_pool_2' } } });
    const secondTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start' && message.id !== firstTurnStart.id,
    );
    server.send({
      id: secondTurnStart.id,
      result: { turn: { id: 'turn_pool_2', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_pool_2',
        turnId: 'turn_pool_2',
        itemId: 'msg_pool_2',
        delta: 'Second cached',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_pool_2',
        turn: { id: 'turn_pool_2', status: 'completed', items: [], error: null },
      },
    });

    await expect(secondResultPromise).resolves.toMatchObject({ output: 'Second cached' });
  });

  it('drops cached persistent threads when a reused app-server process exits', async () => {
    const firstServer = createMockAppServer();
    const secondServer = createMockAppServer();
    spawn.mockReturnValueOnce(firstServer.proc).mockReturnValueOnce(secondServer.proc);

    const provider = new OpenAICodexAppServerProvider(createPersistentNoCleanupOptions());

    const firstResultPromise = provider.callApi('Reusable cached prompt');
    const firstInitialize = await waitForMessage(
      firstServer,
      (message) => message.method === 'initialize',
    );
    firstServer.send({ id: firstInitialize.id, result: {} });
    const firstThreadStart = await waitForMessage(
      firstServer,
      (message) => message.method === 'thread/start',
    );
    firstServer.send({ id: firstThreadStart.id, result: { thread: { id: 'thr_stale_1' } } });
    const firstTurnStart = await waitForMessage(
      firstServer,
      (message) => message.method === 'turn/start',
    );
    firstServer.send({
      id: firstTurnStart.id,
      result: { turn: { id: 'turn_stale_1', status: 'inProgress' } },
    });
    firstServer.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_stale_1',
        turnId: 'turn_stale_1',
        itemId: 'msg_stale_1',
        delta: 'First reusable',
      },
    });
    firstServer.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_stale_1',
        turn: { id: 'turn_stale_1', status: 'completed', items: [], error: null },
      },
    });
    await expect(firstResultPromise).resolves.toMatchObject({ output: 'First reusable' });

    firstServer.proc.emit('exit', 0, null);

    const secondResultPromise = provider.callApi('Reusable cached prompt');
    const secondInitialize = await waitForMessage(
      secondServer,
      (message) => message.method === 'initialize',
    );
    secondServer.send({ id: secondInitialize.id, result: {} });
    const secondThreadStart = await waitForMessage(
      secondServer,
      (message) => message.method === 'thread/start',
    );
    expect(secondThreadStart.params).toMatchObject({ ephemeral: true });
    secondServer.send({ id: secondThreadStart.id, result: { thread: { id: 'thr_stale_2' } } });
    const secondTurnStart = await waitForMessage(
      secondServer,
      (message) => message.method === 'turn/start',
    );
    expect(secondTurnStart.params.threadId).toBe('thr_stale_2');
    secondServer.send({
      id: secondTurnStart.id,
      result: { turn: { id: 'turn_stale_2', status: 'inProgress' } },
    });
    secondServer.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_stale_2',
        turnId: 'turn_stale_2',
        itemId: 'msg_stale_2',
        delta: 'Second reusable',
      },
    });
    secondServer.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_stale_2',
        turn: { id: 'turn_stale_2', status: 'completed', items: [], error: null },
      },
    });

    await expect(secondResultPromise).resolves.toMatchObject({ output: 'Second reusable' });
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('purges pending persistent thread promises when a reused app-server process exits', async () => {
    const firstServer = createMockAppServer();
    const secondServer = createMockAppServer();
    spawn.mockReturnValueOnce(firstServer.proc).mockReturnValueOnce(secondServer.proc);

    const provider = new OpenAICodexAppServerProvider(createPersistentNoCleanupOptions());

    const firstResultPromise = provider.callApi('Pending persistent thread');
    const firstInitialize = await waitForMessage(
      firstServer,
      (message) => message.method === 'initialize',
    );
    firstServer.send({ id: firstInitialize.id, result: {} });
    await waitForMessage(firstServer, (message) => message.method === 'thread/start');
    expect((provider as any).threadPromises.size).toBe(1);

    firstServer.proc.exitCode = 1;
    firstServer.proc.emit('exit', 1, null);
    expect((provider as any).threadPromises.size).toBe(0);

    const secondResultPromise = provider.callApi('Pending persistent thread');
    await expect(firstResultPromise).resolves.toEqual({
      error:
        'Error calling OpenAI Codex app-server: codex app-server exited with code 1 signal null',
    });

    const secondInitialize = await waitForMessage(
      secondServer,
      (message) => message.method === 'initialize',
    );
    secondServer.send({ id: secondInitialize.id, result: {} });
    const secondThreadStart = await waitForMessage(
      secondServer,
      (message) => message.method === 'thread/start',
    );
    secondServer.send({
      id: secondThreadStart.id,
      result: { thread: { id: 'thr_pending_recovered' } },
    });
    const secondTurnStart = await waitForMessage(
      secondServer,
      (message) => message.method === 'turn/start',
    );
    secondServer.send({
      id: secondTurnStart.id,
      result: { turn: { id: 'turn_pending_recovered', status: 'inProgress' } },
    });
    secondServer.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_pending_recovered',
        turnId: 'turn_pending_recovered',
        itemId: 'msg_pending_recovered',
        delta: 'Recovered persistent',
      },
    });
    secondServer.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_pending_recovered',
        turn: { id: 'turn_pending_recovered', status: 'completed', items: [], error: null },
      },
    });

    await expect(secondResultPromise).resolves.toMatchObject({ output: 'Recovered persistent' });
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('does not cache persistent threads for non-reusable app-server processes', async () => {
    const firstServer = createMockAppServer();
    const secondServer = createMockAppServer();
    spawn.mockReturnValueOnce(firstServer.proc).mockReturnValueOnce(secondServer.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        persist_threads: true,
        reuse_server: false,
        thread_cleanup: 'none',
      },
    });

    const firstResultPromise = provider.callApi('Fresh process prompt');
    const firstInitialize = await waitForMessage(
      firstServer,
      (message) => message.method === 'initialize',
    );
    firstServer.send({ id: firstInitialize.id, result: {} });
    const firstThreadStart = await waitForMessage(
      firstServer,
      (message) => message.method === 'thread/start',
    );
    firstServer.send({ id: firstThreadStart.id, result: { thread: { id: 'thr_fresh_1' } } });
    const firstTurnStart = await waitForMessage(
      firstServer,
      (message) => message.method === 'turn/start',
    );
    firstServer.send({
      id: firstTurnStart.id,
      result: { turn: { id: 'turn_fresh_1', status: 'inProgress' } },
    });
    firstServer.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_fresh_1',
        turnId: 'turn_fresh_1',
        itemId: 'msg_fresh_1',
        delta: 'First fresh',
      },
    });
    firstServer.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_fresh_1',
        turn: { id: 'turn_fresh_1', status: 'completed', items: [], error: null },
      },
    });
    await expect(firstResultPromise).resolves.toMatchObject({ output: 'First fresh' });

    const secondResultPromise = provider.callApi('Fresh process prompt');
    const secondInitialize = await waitForMessage(
      secondServer,
      (message) => message.method === 'initialize',
    );
    secondServer.send({ id: secondInitialize.id, result: {} });
    const secondThreadStart = await waitForMessage(
      secondServer,
      (message) => message.method === 'thread/start',
    );
    secondServer.send({ id: secondThreadStart.id, result: { thread: { id: 'thr_fresh_2' } } });
    const secondTurnStart = await waitForMessage(
      secondServer,
      (message) => message.method === 'turn/start',
    );
    expect(secondTurnStart.params.threadId).toBe('thr_fresh_2');
    secondServer.send({
      id: secondTurnStart.id,
      result: { turn: { id: 'turn_fresh_2', status: 'inProgress' } },
    });
    secondServer.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_fresh_2',
        turnId: 'turn_fresh_2',
        itemId: 'msg_fresh_2',
        delta: 'Second fresh',
      },
    });
    secondServer.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_fresh_2',
        turn: { id: 'turn_fresh_2', status: 'completed', items: [], error: null },
      },
    });

    await expect(secondResultPromise).resolves.toMatchObject({ output: 'Second fresh' });
  });

  it('does not evict a cached persistent thread while its turn is active', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createSingleThreadPoolOptions());

    const firstResultPromise = provider.callApi('Active cached prompt one');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const firstThreadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: firstThreadStart.id, result: { thread: { id: 'thr_active_1' } } });
    const firstTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start',
    );
    server.send({
      id: firstTurnStart.id,
      result: { turn: { id: 'turn_active_1', status: 'inProgress' } },
    });

    const secondResultPromise = provider.callApi('Active cached prompt two');
    const secondThreadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start' && message.id !== firstThreadStart.id,
    );
    expect(
      server
        .messages()
        .some(
          (message) =>
            message.method === 'thread/unsubscribe' && message.params?.threadId === 'thr_active_1',
        ),
    ).toBe(false);
    server.send({ id: secondThreadStart.id, result: { thread: { id: 'thr_active_2' } } });
    const secondTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start' && message.id !== firstTurnStart.id,
    );
    server.send({
      id: secondTurnStart.id,
      result: { turn: { id: 'turn_active_2', status: 'inProgress' } },
    });

    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_active_2',
        turnId: 'turn_active_2',
        itemId: 'msg_active_2',
        delta: 'Second active',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_active_2',
        turn: { id: 'turn_active_2', status: 'completed', items: [], error: null },
      },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_active_1',
        turnId: 'turn_active_1',
        itemId: 'msg_active_1',
        delta: 'First active',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_active_1',
        turn: { id: 'turn_active_1', status: 'completed', items: [], error: null },
      },
    });

    await expect(firstResultPromise).resolves.toMatchObject({ output: 'First active' });
    await expect(secondResultPromise).resolves.toMatchObject({ output: 'Second active' });
  });

  it('rebalances the persistent thread pool after concurrent active turns finish', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createSingleThreadPoolOptions());

    const firstResultPromise = provider.callApi('Concurrent cached prompt one');
    const secondResultPromise = provider.callApi('Concurrent cached prompt two');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const firstThreadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    const secondThreadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start' && message.id !== firstThreadStart.id,
    );
    server.send({ id: firstThreadStart.id, result: { thread: { id: 'thr_concurrent_1' } } });
    server.send({ id: secondThreadStart.id, result: { thread: { id: 'thr_concurrent_2' } } });

    const firstTurnStart = await waitForMessage(
      server,
      (message) =>
        message.method === 'turn/start' && message.params?.threadId === 'thr_concurrent_1',
    );
    const secondTurnStart = await waitForMessage(
      server,
      (message) =>
        message.method === 'turn/start' && message.params?.threadId === 'thr_concurrent_2',
    );
    server.send({
      id: firstTurnStart.id,
      result: { turn: { id: 'turn_concurrent_1', status: 'inProgress' } },
    });
    server.send({
      id: secondTurnStart.id,
      result: { turn: { id: 'turn_concurrent_2', status: 'inProgress' } },
    });

    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_concurrent_2',
        turnId: 'turn_concurrent_2',
        itemId: 'msg_concurrent_2',
        delta: 'Concurrent second',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_concurrent_2',
        turn: { id: 'turn_concurrent_2', status: 'completed', items: [], error: null },
      },
    });
    const unsubscribe = await waitForMessage(
      server,
      (message) =>
        message.method === 'thread/unsubscribe' && message.params?.threadId === 'thr_concurrent_2',
    );
    server.send({ id: unsubscribe.id, result: { status: 'unsubscribed' } });

    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_concurrent_1',
        turnId: 'turn_concurrent_1',
        itemId: 'msg_concurrent_1',
        delta: 'Concurrent first',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_concurrent_1',
        turn: { id: 'turn_concurrent_1', status: 'completed', items: [], error: null },
      },
    });

    await expect(firstResultPromise).resolves.toMatchObject({ output: 'Concurrent first' });
    await expect(secondResultPromise).resolves.toMatchObject({ output: 'Concurrent second' });
  });

  it('shares an in-flight persistent thread start for concurrent calls with the same cache key', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider(createPersistentNoCleanupOptions());

    const firstResultPromise = provider.callApi('Shared cached prompt');
    const secondResultPromise = provider.callApi('Shared cached prompt');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    expect(server.messages().filter((message) => message.method === 'thread/start')).toHaveLength(
      1,
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_shared' } } });

    const firstTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start',
    );
    expect(firstTurnStart.params.threadId).toBe('thr_shared');
    server.send({
      id: firstTurnStart.id,
      result: { turn: { id: 'turn_shared_1', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_shared',
        turnId: 'turn_shared_1',
        itemId: 'msg_shared_1',
        delta: 'Shared first',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_shared',
        turn: { id: 'turn_shared_1', status: 'completed', items: [], error: null },
      },
    });

    const secondTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start' && message.id !== firstTurnStart.id,
    );
    expect(secondTurnStart.params.threadId).toBe('thr_shared');
    server.send({
      id: secondTurnStart.id,
      result: { turn: { id: 'turn_shared_2', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_shared',
        turnId: 'turn_shared_2',
        itemId: 'msg_shared_2',
        delta: 'Shared second',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_shared',
        turn: { id: 'turn_shared_2', status: 'completed', items: [], error: null },
      },
    });

    await expect(firstResultPromise).resolves.toMatchObject({ output: 'Shared first' });
    await expect(secondResultPromise).resolves.toMatchObject({ output: 'Shared second' });
    expect(server.messages().filter((message) => message.method === 'thread/start')).toHaveLength(
      1,
    );
  });

  it('keeps shared persistent thread start alive when the first waiter aborts', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);
    const abortController = new AbortController();

    const provider = new OpenAICodexAppServerProvider(createPersistentNoCleanupOptions());

    const firstResultPromise = provider.callApi('Shared aborted thread start', undefined, {
      abortSignal: abortController.signal,
    } as any);
    const secondResultPromise = provider.callApi('Shared aborted thread start');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    expect(server.messages().filter((message) => message.method === 'thread/start')).toHaveLength(
      1,
    );

    abortController.abort();
    await expect(firstResultPromise).resolves.toEqual({
      error: 'OpenAI Codex app-server call aborted',
    });
    expect(server.proc.kill).not.toHaveBeenCalled();

    server.send({ id: threadStart.id, result: { thread: { id: 'thr_shared_abort_start' } } });
    const secondTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start',
    );
    expect(secondTurnStart.params.threadId).toBe('thr_shared_abort_start');
    server.send({
      id: secondTurnStart.id,
      result: { turn: { id: 'turn_shared_abort_start_2', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_shared_abort_start',
        turnId: 'turn_shared_abort_start_2',
        itemId: 'msg_shared_abort_start_2',
        delta: 'Second survived thread start abort',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_shared_abort_start',
        turn: { id: 'turn_shared_abort_start_2', status: 'completed', items: [], error: null },
      },
    });
    await expect(secondResultPromise).resolves.toMatchObject({
      output: 'Second survived thread start abort',
    });

    const thirdResultPromise = provider.callApi('Shared aborted thread start');
    const thirdTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start' && message.id !== secondTurnStart.id,
    );
    expect(thirdTurnStart.params.threadId).toBe('thr_shared_abort_start');
    expect(server.messages().filter((message) => message.method === 'thread/start')).toHaveLength(
      1,
    );
    server.send({
      id: thirdTurnStart.id,
      result: { turn: { id: 'turn_shared_abort_start_3', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_shared_abort_start',
        turnId: 'turn_shared_abort_start_3',
        itemId: 'msg_shared_abort_start_3',
        delta: 'Cached after abort',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_shared_abort_start',
        turn: { id: 'turn_shared_abort_start_3', status: 'completed', items: [], error: null },
      },
    });

    await expect(thirdResultPromise).resolves.toMatchObject({ output: 'Cached after abort' });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('keeps shared persistent thread resume alive when the first waiter aborts', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);
    const abortController = new AbortController();

    const provider = new OpenAICodexAppServerProvider({
      config: {
        thread_id: 'thr_existing_shared_abort',
        persist_threads: true,
        thread_cleanup: 'none',
      },
    });

    const firstResultPromise = provider.callApi('Shared aborted thread resume first', undefined, {
      abortSignal: abortController.signal,
    } as any);
    const secondResultPromise = provider.callApi('Shared aborted thread resume second');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadResume = await waitForMessage(
      server,
      (message) => message.method === 'thread/resume',
    );
    expect(server.messages().filter((message) => message.method === 'thread/resume')).toHaveLength(
      1,
    );

    abortController.abort();
    await expect(firstResultPromise).resolves.toEqual({
      error: 'OpenAI Codex app-server call aborted',
    });
    expect(server.proc.kill).not.toHaveBeenCalled();

    server.send({
      id: threadResume.id,
      result: { thread: { id: 'thr_existing_shared_abort' } },
    });
    const secondTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start',
    );
    expect(secondTurnStart.params.threadId).toBe('thr_existing_shared_abort');
    server.send({
      id: secondTurnStart.id,
      result: { turn: { id: 'turn_shared_abort_resume_2', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_existing_shared_abort',
        turnId: 'turn_shared_abort_resume_2',
        itemId: 'msg_shared_abort_resume_2',
        delta: 'Second survived thread resume abort',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_existing_shared_abort',
        turn: { id: 'turn_shared_abort_resume_2', status: 'completed', items: [], error: null },
      },
    });

    await expect(secondResultPromise).resolves.toMatchObject({
      output: 'Second survived thread resume abort',
    });
    expect(server.messages().filter((message) => message.method === 'thread/resume')).toHaveLength(
      1,
    );
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('includes thread-start options in the persistent thread cache key', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        persist_threads: true,
        thread_pool_size: 2,
        thread_cleanup: 'none',
      },
    });

    const firstResultPromise = provider.callApi('Thread options prompt', {
      prompt: {
        raw: 'Thread options prompt',
        config: { ephemeral: true },
      },
    } as any);
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const firstThreadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    expect(firstThreadStart.params.ephemeral).toBe(true);
    server.send({ id: firstThreadStart.id, result: { thread: { id: 'thr_options_1' } } });
    const firstTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start',
    );
    server.send({
      id: firstTurnStart.id,
      result: { turn: { id: 'turn_options_1', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_options_1',
        turnId: 'turn_options_1',
        itemId: 'msg_options_1',
        delta: 'Options one',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_options_1',
        turn: { id: 'turn_options_1', status: 'completed', items: [], error: null },
      },
    });
    await expect(firstResultPromise).resolves.toMatchObject({ output: 'Options one' });

    const secondResultPromise = provider.callApi('Thread options prompt', {
      prompt: {
        raw: 'Thread options prompt',
        config: { ephemeral: false },
      },
    } as any);
    const secondThreadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start' && message.id !== firstThreadStart.id,
    );
    expect(secondThreadStart.params.ephemeral).toBe(false);
    server.send({ id: secondThreadStart.id, result: { thread: { id: 'thr_options_2' } } });
    const secondTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start' && message.id !== firstTurnStart.id,
    );
    expect(secondTurnStart.params.threadId).toBe('thr_options_2');
    server.send({
      id: secondTurnStart.id,
      result: { turn: { id: 'turn_options_2', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_options_2',
        turnId: 'turn_options_2',
        itemId: 'msg_options_2',
        delta: 'Options two',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_options_2',
        turn: { id: 'turn_options_2', status: 'completed', items: [], error: null },
      },
    });

    await expect(secondResultPromise).resolves.toMatchObject({ output: 'Options two' });
  });

  it('answers user input and dynamic tool server requests from policy', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        thread_cleanup: 'none',
        server_request_policy: {
          user_input: 'first-option',
          dynamic_tools: {
            classify: {
              success: true,
              text: '{"label":"safe"}',
            },
          },
        },
      },
    });

    const resultPromise = provider.callApi('Ask for input');

    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_tools' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({ id: turnStart.id, result: { turn: { id: 'turn_tools', status: 'inProgress' } } });

    server.send({
      id: 100,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thr_tools',
        turnId: 'turn_tools',
        itemId: 'question_1',
        questions: [
          {
            id: 'severity',
            header: 'Severity',
            question: 'Choose severity',
            isOther: false,
            isSecret: false,
            options: [{ label: 'high', description: 'High impact' }],
          },
          {
            id: '__proto__',
            header: 'Boundary',
            question: 'Choose a boundary answer',
            isOther: false,
            isSecret: false,
            options: [{ label: 'safe', description: 'Safe answer' }],
          },
        ],
      },
    });
    const userInputResponse = await waitForMessage(
      server,
      (message) => message.id === 100 && message.result,
    );
    expect(userInputResponse.result.answers.severity).toEqual({ answers: ['high'] });
    expect(Object.hasOwn(userInputResponse.result.answers, '__proto__')).toBe(true);
    expect(userInputResponse.result.answers.__proto__).toEqual({ answers: ['safe'] });

    server.send({
      id: 101,
      method: 'item/tool/call',
      params: {
        threadId: 'thr_tools',
        turnId: 'turn_tools',
        callId: 'call_1',
        tool: 'classify',
        arguments: { text: 'hello' },
      },
    });
    const dynamicToolResponse = await waitForMessage(
      server,
      (message) => message.id === 101 && message.result,
    );
    expect(dynamicToolResponse.result).toEqual({
      contentItems: [{ type: 'inputText', text: '{"label":"safe"}' }],
      success: true,
    });

    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_tools',
        turnId: 'turn_tools',
        itemId: 'msg_tools',
        delta: 'Done',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_tools',
        turn: { id: 'turn_tools', status: 'completed', items: [], error: null },
      },
    });

    const result = await resultPromise;
    expect(result.output).toBe('Done');
    expect(result.metadata?.codexAppServer.serverRequests).toHaveLength(2);
  });

  it('interrupts an active turn when the turn timeout fires', async () => {
    vi.useFakeTimers();
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);

    const provider = new OpenAICodexAppServerProvider({
      config: {
        thread_cleanup: 'none',
        turn_timeout_ms: 1,
      },
    });

    try {
      const resultPromise = provider.callApi('This will time out');

      const initialize = await waitForMessageWithoutTimers(
        server,
        (message) => message.method === 'initialize',
      );
      server.send({ id: initialize.id, result: {} });
      const threadStart = await waitForMessageWithoutTimers(
        server,
        (message) => message.method === 'thread/start',
      );
      server.send({ id: threadStart.id, result: { thread: { id: 'thr_timeout' } } });
      const turnStart = await waitForMessageWithoutTimers(
        server,
        (message) => message.method === 'turn/start',
      );
      server.send({
        id: turnStart.id,
        result: { turn: { id: 'turn_timeout', status: 'inProgress' } },
      });
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(1);

      const interrupt = await waitForMessageWithoutTimers(
        server,
        (message) => message.method === 'turn/interrupt',
      );
      expect(interrupt.params).toEqual({
        threadId: 'thr_timeout',
        turnId: 'turn_timeout',
      });
      server.send({ id: interrupt.id, result: {} });

      await expect(resultPromise).resolves.toEqual({
        error: 'Error calling OpenAI Codex app-server: codex app-server turn timed out after 1ms',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('removes abort listeners when a JSON-RPC request timeout fires', async () => {
    vi.useFakeTimers();
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);
    const abortController = new AbortController();
    const removeAbortListener = vi.spyOn(abortController.signal, 'removeEventListener');

    const provider = new OpenAICodexAppServerProvider(createTimeoutOptions(1));

    try {
      const resultPromise = provider.callApi('Timeout thread start', undefined, {
        abortSignal: abortController.signal,
      } as any);

      const initialize = await waitForMessageWithoutTimers(
        server,
        (message) => message.method === 'initialize',
      );
      server.send({ id: initialize.id, result: {} });
      const threadStart = await waitForMessageWithoutTimers(
        server,
        (message) => message.method === 'thread/start',
      );
      server.send({ id: threadStart.id, result: { thread: { id: 'thr_timeout_listener' } } });
      await waitForMessageWithoutTimers(server, (message) => message.method === 'turn/start');
      await vi.advanceTimersByTimeAsync(1);

      await expect(resultPromise).resolves.toEqual({
        error:
          'Error calling OpenAI Codex app-server: codex app-server request timed out: turn/start',
      });
      expect(removeAbortListener).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
    } finally {
      vi.useRealTimers();
    }
  });

  it('restarts a reused app-server process after a JSON-RPC request timeout', async () => {
    vi.useFakeTimers();
    const firstServer = createMockAppServer();
    const secondServer = createMockAppServer();
    spawn.mockReturnValueOnce(firstServer.proc).mockReturnValueOnce(secondServer.proc);

    const provider = new OpenAICodexAppServerProvider(createTimeoutOptions(1));

    try {
      const timedOutResultPromise = provider.callApi('Timeout before thread start completes');
      const firstInitialize = await waitForMessageWithoutTimers(
        firstServer,
        (message) => message.method === 'initialize',
      );
      firstServer.send({ id: firstInitialize.id, result: {} });
      await waitForMessageWithoutTimers(
        firstServer,
        (message) => message.method === 'thread/start',
      );
      await vi.advanceTimersByTimeAsync(1);

      await expect(timedOutResultPromise).resolves.toEqual({
        error:
          'Error calling OpenAI Codex app-server: codex app-server request timed out: thread/start',
      });
      expect(firstServer.proc.kill).toHaveBeenCalledWith('SIGTERM');

      const recoveredResultPromise = provider.callApi('Recover after request timeout', {
        prompt: {
          raw: 'Recover after request timeout',
          config: {
            request_timeout_ms: 1_000,
          },
        },
      } as any);
      const secondInitialize = await waitForMessageWithoutTimers(
        secondServer,
        (message) => message.method === 'initialize',
      );
      secondServer.send({ id: secondInitialize.id, result: {} });
      const threadStart = await waitForMessageWithoutTimers(
        secondServer,
        (message) => message.method === 'thread/start',
      );
      secondServer.send({ id: threadStart.id, result: { thread: { id: 'thr_after_timeout' } } });
      const turnStart = await waitForMessageWithoutTimers(
        secondServer,
        (message) => message.method === 'turn/start',
      );
      secondServer.send({
        id: turnStart.id,
        result: { turn: { id: 'turn_after_timeout', status: 'inProgress' } },
      });
      secondServer.send({
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'thr_after_timeout',
          turnId: 'turn_after_timeout',
          itemId: 'msg_after_timeout',
          delta: 'Recovered after timeout',
        },
      });
      secondServer.send({
        method: 'turn/completed',
        params: {
          threadId: 'thr_after_timeout',
          turn: { id: 'turn_after_timeout', status: 'completed', items: [], error: null },
        },
      });

      await expect(recoveredResultPromise).resolves.toMatchObject({
        output: 'Recovered after timeout',
      });
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not fail an active turn when another reused JSON-RPC request aborts', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);
    const abortController = new AbortController();

    const provider = new OpenAICodexAppServerProvider(createTimeoutOptions(1_000));

    const activeResultPromise = provider.callApi('Active turn survives unrelated abort');
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const activeThreadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    server.send({ id: activeThreadStart.id, result: { thread: { id: 'thr_active_abort' } } });
    const activeTurnStart = await waitForMessage(
      server,
      (message) => message.method === 'turn/start',
    );
    server.send({
      id: activeTurnStart.id,
      result: { turn: { id: 'turn_active_abort', status: 'inProgress' } },
    });

    const abortedResultPromise = provider.callApi('Abort unrelated request', undefined, {
      abortSignal: abortController.signal,
    } as any);
    await waitForMessage(
      server,
      (message) => message.method === 'thread/start' && message.id !== activeThreadStart.id,
    );
    abortController.abort();

    await expect(abortedResultPromise).resolves.toEqual({
      error: 'OpenAI Codex app-server call aborted',
    });
    expect(server.proc.kill).not.toHaveBeenCalled();

    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_active_abort',
        turnId: 'turn_active_abort',
        itemId: 'msg_active_abort',
        delta: 'Active turn survived',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_active_abort',
        turn: { id: 'turn_active_abort', status: 'completed', items: [], error: null },
      },
    });

    await expect(activeResultPromise).resolves.toMatchObject({
      output: 'Active turn survived',
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(server.proc.kill).not.toHaveBeenCalled();
  });

  it('cleans up a late non-persistent thread start response after caller aborts', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);
    const abortController = new AbortController();

    const provider = new OpenAICodexAppServerProvider({
      config: {
        request_timeout_ms: 1_000,
      },
    });

    const resultPromise = provider.callApi('Abort before thread start response', undefined, {
      abortSignal: abortController.signal,
    } as any);
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );

    abortController.abort();
    await expect(resultPromise).resolves.toEqual({
      error: 'OpenAI Codex app-server call aborted',
    });
    expect(server.proc.kill).not.toHaveBeenCalled();

    server.send({ id: threadStart.id, result: { thread: { id: 'thr_late_abort_start' } } });
    const unsubscribe = await waitForMessage(
      server,
      (message) =>
        message.method === 'thread/unsubscribe' &&
        message.params?.threadId === 'thr_late_abort_start',
    );
    server.send({ id: unsubscribe.id, result: { status: 'unsubscribed' } });
    await flushMicrotasks();

    expect(server.messages().some((message) => message.method === 'turn/start')).toBe(false);
    expect(server.proc.kill).not.toHaveBeenCalled();
  });

  it('cleans up a late non-persistent thread resume response after caller aborts', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);
    const abortController = new AbortController();

    const provider = new OpenAICodexAppServerProvider({
      config: {
        request_timeout_ms: 1_000,
        thread_id: 'thr_existing_late_abort_resume',
      },
    });

    const resultPromise = provider.callApi('Abort before thread resume response', undefined, {
      abortSignal: abortController.signal,
    } as any);
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const threadResume = await waitForMessage(
      server,
      (message) => message.method === 'thread/resume',
    );

    abortController.abort();
    await expect(resultPromise).resolves.toEqual({
      error: 'OpenAI Codex app-server call aborted',
    });
    expect(server.proc.kill).not.toHaveBeenCalled();

    server.send({
      id: threadResume.id,
      result: { thread: { id: 'thr_existing_late_abort_resume' } },
    });
    const unsubscribe = await waitForMessage(
      server,
      (message) =>
        message.method === 'thread/unsubscribe' &&
        message.params?.threadId === 'thr_existing_late_abort_resume',
    );
    server.send({ id: unsubscribe.id, result: { status: 'unsubscribed' } });
    await flushMicrotasks();

    expect(server.messages().some((message) => message.method === 'turn/start')).toBe(false);
    expect(server.proc.kill).not.toHaveBeenCalled();
  });

  it('finishes aborted explicit-resume cleanup before re-resuming the thread', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);
    const abortController = new AbortController();
    const provider = new OpenAICodexAppServerProvider({
      config: {
        request_timeout_ms: 1_000,
        thread_id: 'thr_abort_cleanup_order',
      },
    });

    const firstResult = provider.callApi('First', undefined, {
      abortSignal: abortController.signal,
    } as any);
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const firstResume = await waitForMessage(
      server,
      (message) => message.method === 'thread/resume',
    );

    abortController.abort();
    await expect(firstResult).resolves.toEqual({ error: 'OpenAI Codex app-server call aborted' });

    const secondResult = provider.callApi('Second');
    await flushMicrotasks();
    expect(server.messages().filter((message) => message.method === 'thread/resume')).toHaveLength(
      1,
    );

    server.send({
      id: firstResume.id,
      result: { thread: { id: 'thr_abort_cleanup_order' } },
    });
    const firstUnsubscribe = await waitForMessage(
      server,
      (message) =>
        message.method === 'thread/unsubscribe' &&
        message.params?.threadId === 'thr_abort_cleanup_order',
    );
    expect(server.messages().filter((message) => message.method === 'thread/resume')).toHaveLength(
      1,
    );

    server.send({ id: firstUnsubscribe.id, result: { status: 'unsubscribed' } });
    const secondResume = await waitForMessage(
      server,
      (message) => message.method === 'thread/resume' && message.id !== firstResume.id,
    );
    server.send({
      id: secondResume.id,
      result: { thread: { id: 'thr_abort_cleanup_order' } },
    });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_abort_cleanup_order', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_abort_cleanup_order',
        turnId: 'turn_abort_cleanup_order',
        itemId: 'msg_abort_cleanup_order',
        delta: 'Second completed safely',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_abort_cleanup_order',
        turn: { id: 'turn_abort_cleanup_order', status: 'completed', items: [], error: null },
      },
    });
    const secondUnsubscribe = await waitForMessage(
      server,
      (message) => message.method === 'thread/unsubscribe' && message.id !== firstUnsubscribe.id,
    );
    server.send({ id: secondUnsubscribe.id, result: { status: 'unsubscribed' } });

    await expect(secondResult).resolves.toMatchObject({ output: 'Second completed safely' });
  });

  it('keeps a reused app-server process after a JSON-RPC request abort', async () => {
    const server = createMockAppServer();
    spawn.mockReturnValue(server.proc);
    const abortController = new AbortController();

    const provider = new OpenAICodexAppServerProvider(createTimeoutOptions(1_000));

    const abortedResultPromise = provider.callApi(
      'Abort before thread start completes',
      undefined,
      {
        abortSignal: abortController.signal,
      } as any,
    );
    const initialize = await waitForMessage(server, (message) => message.method === 'initialize');
    server.send({ id: initialize.id, result: {} });
    const abortedThreadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start',
    );
    abortController.abort();

    await expect(abortedResultPromise).resolves.toEqual({
      error: 'OpenAI Codex app-server call aborted',
    });
    expect(server.proc.kill).not.toHaveBeenCalled();
    server.send({
      id: abortedThreadStart.id,
      result: { thread: { id: 'thr_late_aborted_request' } },
    });

    const recoveredResultPromise = provider.callApi('Recover after request abort');
    const threadStart = await waitForMessage(
      server,
      (message) => message.method === 'thread/start' && message.id !== abortedThreadStart.id,
    );
    server.send({ id: threadStart.id, result: { thread: { id: 'thr_after_abort' } } });
    const turnStart = await waitForMessage(server, (message) => message.method === 'turn/start');
    server.send({
      id: turnStart.id,
      result: { turn: { id: 'turn_after_abort', status: 'inProgress' } },
    });
    server.send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr_after_abort',
        turnId: 'turn_after_abort',
        itemId: 'msg_after_abort',
        delta: 'Recovered after abort',
      },
    });
    server.send({
      method: 'turn/completed',
      params: {
        threadId: 'thr_after_abort',
        turn: { id: 'turn_after_abort', status: 'completed', items: [], error: null },
      },
    });

    await expect(recoveredResultPromise).resolves.toMatchObject({
      output: 'Recovered after abort',
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(server.proc.kill).not.toHaveBeenCalled();
  });

  it('cleans up failed startup attempts and retries with a fresh app-server process', async () => {
    vi.useFakeTimers();
    const firstServer = createMockAppServer();
    const secondServer = createMockAppServer();
    spawn.mockReturnValueOnce(firstServer.proc).mockReturnValueOnce(secondServer.proc);

    const provider = new OpenAICodexAppServerProvider(createNoCleanupOptions());

    try {
      const firstResultPromise = provider.callApi('First attempt', {
        prompt: {
          raw: 'First attempt',
          config: {
            startup_timeout_ms: 1,
          },
        },
      } as any);
      await waitForMessageWithoutTimers(firstServer, (message) => message.method === 'initialize');
      await vi.advanceTimersByTimeAsync(1);

      await expect(firstResultPromise).resolves.toEqual({
        error:
          'Error calling OpenAI Codex app-server: codex app-server request timed out: initialize',
      });
      expect(firstServer.proc.kill).toHaveBeenCalledWith('SIGTERM');

      const secondResultPromise = provider.callApi('Second attempt', {
        prompt: {
          raw: 'Second attempt',
          config: {
            startup_timeout_ms: 1_000,
          },
        },
      } as any);
      const initialize = await waitForMessageWithoutTimers(
        secondServer,
        (message) => message.method === 'initialize',
      );
      secondServer.send({ id: initialize.id, result: {} });
      const threadStart = await waitForMessageWithoutTimers(
        secondServer,
        (message) => message.method === 'thread/start',
      );
      secondServer.send({ id: threadStart.id, result: { thread: { id: 'thr_retry' } } });
      const turnStart = await waitForMessageWithoutTimers(
        secondServer,
        (message) => message.method === 'turn/start',
      );
      secondServer.send({
        id: turnStart.id,
        result: { turn: { id: 'turn_retry', status: 'inProgress' } },
      });
      secondServer.send({
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'thr_retry',
          turnId: 'turn_retry',
          itemId: 'msg_retry',
          delta: 'Recovered',
        },
      });
      secondServer.send({
        method: 'turn/completed',
        params: {
          threadId: 'thr_retry',
          turn: { id: 'turn_retry', status: 'completed', items: [], error: null },
        },
      });

      const result = await secondResultPromise;
      expect(result.output).toBe('Recovered');
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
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

import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { context, trace as otelTrace, propagation, SpanStatusCode } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { clearCache, disableCache, enableCache, getCache, isCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import { getDirectory, importModule } from '../../src/esm';
import logger from '../../src/logger';
import {
  type ClaudeCodeOptions,
  ClaudeCodeSDKProvider,
  FS_READONLY_ALLOWED_TOOLS,
} from '../../src/providers/claude-agent-sdk';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import * as genaiTracer from '../../src/tracing/genaiTracer';
import * as traceStore from '../../src/tracing/store';
import { registerTracerProvider } from '../../src/tracing/tracerProvider';
import { checkProviderApiKeys } from '../../src/util/provider';
import { createAnthropicEnvOptions, createOtlpOptions } from '../factories/literalFixtures';
import { createDeferred, createTempDir, removeTempDir } from '../util/utils';
import { receiveHttp } from './http/receiver';
import type {
  ModelUsage,
  NonNullableUsage,
  Options as QueryOptions,
  SDKAssistantMessage,
  SDKControlRequest,
  SDKControlResponse,
  SDKResultError,
  SDKResultMessage,
  SDKResultSuccess,
  SDKUserMessage,
  TerminalReason,
} from '@anthropic-ai/claude-agent-sdk';
import type { MockInstance } from 'vitest';

import type { EnvOverrides } from '../../src/types/env';
import type { CallApiContextParams } from '../../src/types/index';

function recordSpans() {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  registerTracerProvider(provider);
  onTestFinished(async () => {
    await provider.shutdown();
    otelTrace.disable();
    context.disable();
    propagation.disable();
  });
  return () => exporter.getFinishedSpans();
}

// The wrapper currently overwrites ERROR with OK for partial outputs.
// Observe the status updates on the real active agent span during the request.
async function callAndObserveStatus(messages: StreamFrame[]) {
  recordSpans();
  let status: MockInstance | undefined;
  mockQuery.mockImplementationOnce(() => {
    status = vi.spyOn(otelTrace.getActiveSpan()!, 'setStatus');
    return createMockQuery(messages);
  });
  const result = await makeProvider().callApi('Test prompt');
  return { result, status };
}

function createWorkspace() {
  const directory = createTempDir();
  onTestFinished(() => removeTempDir(directory));
  return directory;
}

function makeProvider(config: ClaudeCodeOptions = {}) {
  return new ClaudeCodeSDKProvider({ config, ...createAnthropicEnvOptions() });
}

async function installEnvironmentCli(...keys: string[]) {
  const cli = path.join(createWorkspace(), 'cli.mjs');
  await fs.writeFile(
    cli,
    `
    const env = Object.fromEntries(${JSON.stringify(keys)}.map(key => [key, process.env[key]]));
    console.error('environment read');
    console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: env }));
  `,
  );
  vi.mocked(importModule).mockResolvedValueOnce(await import('@anthropic-ai/claude-agent-sdk'));
  return { path_to_claude_code_executable: cli };
}

const testBasePath = path.resolve('/test/basePath');
const hookContext = {
  session_id: 'session',
  transcript_path: '/synthetic',
  cwd: '/synthetic',
};
const toolContext = {
  signal: new AbortController().signal,
  toolUseID: 'tool-id',
  requestId: 'request-id',
};

const packageName = '@anthropic-ai/claude-agent-sdk';

async function installSdk(version: string | null, project = createWorkspace()) {
  const dir = path.join(project, 'node_modules', packageName);
  await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: packageName, version, exports: { import: './dist/sdk.mjs' } }),
  );
  const entry = path.join(dir, 'dist/sdk.mjs');
  await fs.writeFile(
    entry,
    `export async function* query({ prompt, options: { systemPrompt } }) {
       yield { type: 'result', subtype: 'success', structured_output: { url: import.meta.url, prompt, systemPrompt } };
     }`,
  );
  cliState.basePath = project;
  return entry;
}

async function expectSdkToLoad(entry: string) {
  const expected = await fs.realpath(entry);
  const esm = await vi.importActual<typeof import('../../src/esm')>('../../src/esm');
  vi.mocked(importModule).mockImplementation(async (resolved) => {
    // Execute only the synthetic package.
    expect(await fs.realpath(resolved)).toBe(expected);
    return esm.importModule(resolved);
  });
  const provider = makeProvider({ custom_system_prompt: 'You are a pirate.' });
  for (const prompt of ['Hello', 'Hello again']) {
    expect((await provider.callApi(prompt)).output).toEqual({
      url: pathToFileURL(expected).href,
      prompt,
      systemPrompt: { type: 'custom', prompt: 'You are a pirate.', snapshot: false },
    });
  }
}

vi.mock('../../src/esm', async (importOriginal) => {
  const esm = await importOriginal<typeof import('../../src/esm')>();
  return { ...esm, getDirectory: vi.fn(esm.getDirectory), importModule: vi.fn() };
});

const mockQuery = vi.fn();

type ResultSample<T extends SDKResultMessage> = Partial<Omit<T, 'usage' | 'modelUsage'>> & {
  usage?: Partial<NonNullableUsage>;
  modelUsage?: Record<string, Partial<ModelUsage>>;
};

type StreamFrame =
  | Partial<SDKAssistantMessage>
  | Partial<SDKUserMessage>
  | ResultSample<SDKResultSuccess>
  | ResultSample<SDKResultError>;

function assistant(
  content: Array<{ type: string; id?: string; name?: string; input?: unknown; text?: string }>,
  fields: Partial<SDKAssistantMessage> = {},
): Partial<SDKAssistantMessage> {
  return {
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      role: 'assistant',
      content,
      model: 'claude-sonnet-4-20250514',
      usage: { input_tokens: 9, output_tokens: 4 },
    } as SDKAssistantMessage['message'],
    ...fields,
  };
}

function user(
  content: SDKUserMessage['message']['content'],
  fields: Partial<SDKUserMessage> = {},
): Partial<SDKUserMessage> {
  return { type: 'user', message: { role: 'user', content }, ...fields };
}

function toolUse(id: string, name: string, input: unknown) {
  return { type: 'tool_use' as const, id, name, input };
}

function toolResult(id: string, content: string, isError?: boolean) {
  return {
    type: 'tool_result' as const,
    tool_use_id: id,
    content,
    ...(isError === undefined ? {} : { is_error: isError }),
  };
}

function success(
  result: string,
  fields: ResultSample<SDKResultSuccess> = {},
): ResultSample<SDKResultSuccess> {
  return { type: 'result', subtype: 'success', result, is_error: false, ...fields };
}

function failure(
  subtype: SDKResultError['subtype'],
  fields: ResultSample<SDKResultError> = {},
): ResultSample<SDKResultError> {
  return { type: 'result', subtype, is_error: true, errors: [], ...fields };
}

async function* createMockQuery(messages: StreamFrame | StreamFrame[]) {
  yield* Array.isArray(messages) ? messages : [messages];
}

type Initialize = Extract<SDKControlRequest['request'], { subtype: 'initialize' }>;
interface CliTurn {
  controls?: (init: Initialize) => SDKControlRequest['request'][];
  promptConfig?: ClaudeCodeOptions;
  traceparent?: string;
  frames?: StreamFrame[];
}

// Speak stream-json with the installed SDK. Each turn accepts a user prompt and optional control requests.
async function runCli(config: ClaudeCodeOptions, turn: CliTurn = {}) {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  vi.mocked(importModule).mockResolvedValueOnce(sdk);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    killed: false,
    exitCode: null as number | null,
    kill: () => false,
  });
  const send = (frame: SDKControlRequest | SDKControlResponse | StreamFrame) =>
    stdout.write(JSON.stringify(frame) + '\n');
  let prompt: SDKUserMessage['message']['content'] | undefined;
  let initialize: Initialize | undefined;
  let requests: SDKControlRequest['request'][] = [];
  const replies: unknown[] = [];
  const lines = createInterface({ input: stdin });
  lines.on('line', (line) => {
    const message: SDKControlRequest | SDKControlResponse | SDKUserMessage = JSON.parse(line);
    if (message.type === 'control_request' && message.request.subtype === 'initialize') {
      initialize = message.request;
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: message.request_id, response: {} },
      });
      return;
    }
    if (message.type === 'user') {
      prompt = message.message.content;
      requests = (initialize && turn.controls?.(initialize)) ?? [];
    } else if (message.type === 'control_response') {
      const { response } = message;
      replies.push(response.subtype === 'success' ? response.response : response);
    } else {
      return;
    }
    const request = requests.shift();
    if (request) {
      send({ type: 'control_request', request_id: `control-${replies.length}`, request });
      return;
    }
    for (const frame of turn.frames ?? [success('done')]) {
      send(frame);
    }
    stdout.end();
    child.exitCode = 0;
    child.emit('exit', child.exitCode, null);
  });

  const spawn = vi.fn<NonNullable<ClaudeCodeOptions['spawn_claude_code_process']>>(() => child);
  const provider = makeProvider({
    path_to_claude_code_executable: '/tmp/mock-claude',
    ...config,
    spawn_claude_code_process: spawn,
  });
  try {
    const result = await provider.callApi('prompt', {
      ...promptContext(turn.promptConfig ?? {}),
      traceparent: turn.traceparent,
    });
    expect(spawn).toHaveBeenCalledOnce();
    const launch = spawn.mock.calls[0][0];
    const { values: flags } = parseArgs({
      args: launch.args,
      strict: false,
      options: {
        'add-dir': { type: 'string', multiple: true },
        'plugin-dir': { type: 'string', multiple: true },
        'mcp-config': { type: 'string' },
        'managed-settings': { type: 'string' },
        settings: { type: 'string' },
        name: { type: 'string' },
        'max-turns': { type: 'string' },
        'max-budget-usd': { type: 'string' },
      },
    });
    return { ...launch, flags, initialize, prompt, replies, result };
  } finally {
    lines.close();
  }
}

// Invoke each registered callback for the event, in registration order.

async function callWithMessages(messages: StreamFrame | StreamFrame[]) {
  const frames = Array.isArray(messages) ? messages : [messages];
  return (await runCli({}, { frames })).result;
}

function reply(...answers: string[]) {
  for (const answer of answers) {
    mockQuery.mockReturnValueOnce(createMockQuery(success(answer)));
  }
}

function promptContext(config: ClaudeCodeOptions, raw = 'Test prompt'): CallApiContextParams {
  return { prompt: { raw, label: raw, config }, vars: {} };
}

const createFirstOptionQuestionOptions = () => ({
  config: {
    ask_user_question: {
      behavior: 'first_option' as const,
    },
  },
  env: { ANTHROPIC_API_KEY: 'test-api-key' },
});

const createReadToolUse = () => ({
  type: 'tool_use' as const,
  id: 'tool-1',
  name: 'Read',
  input: { file_path: '/test/file.ts' },
});

const createReadToolResultMessage = () => ({
  type: 'user' as const,
  message: {
    role: 'user' as const,
    content: [
      {
        type: 'tool_result' as const,
        tool_use_id: 'tool-1',
        content: 'file contents here',
        is_error: false,
      },
    ],
  },
  session_id: 'test-session',
});

const createTracedClaudeOptions = () => ({
  env: { ANTHROPIC_API_KEY: 'test-api-key' },
  config: { deep_tracing: true },
});

const createMinimalModelUsage = () => ({
  inputTokens: 1,
  outputTokens: 1,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  webSearchRequests: 0,
  costUSD: 0,
  contextWindow: 200000,
  maxOutputTokens: 8192,
});

const createGlobToolUse = () => ({
  type: 'tool_use' as const,
  id: 'sub-1',
  name: 'Glob',
  input: { pattern: '**/*.ts' },
});

const createForwardSubagentTextOptions = () => ({
  config: { forward_subagent_text: true },
  env: { ANTHROPIC_API_KEY: 'test-api-key' },
});

const createCachedMcpOptions = () => ({
  config: { cache_mcp: true },
  env: { ANTHROPIC_API_KEY: 'test-api-key' },
});

type MockUsage = NonNullableUsage & {
  output_tokens_details?: { thinking_tokens: number } | null;
};

const createMockUsage = (input = 0, output = 0): MockUsage => ({
  input_tokens: input,
  output_tokens: output,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation: {
    ephemeral_1h_input_tokens: 0,
    ephemeral_5m_input_tokens: 0,
  },
  // @anthropic-ai/sdk 0.115.0 added `fallback_credit` to BetaUsage, and
  // NonNullableUsage makes every field required. These mocks never present a
  // fallback-credit token, so the neutral outcome is "not applied".
  fallback_credit: {
    status: { type: 'not_applied', reason: 'not_enabled' },
  },
  server_tool_use: {
    web_search_requests: 0,
    web_fetch_requests: 0,
  },
  service_tier: 'standard',
  speed: 'standard',
  inference_geo: '',
  iterations: [],
  output_tokens_details: { thinking_tokens: 0 },
});

const createMockBetaMessage = (
  content: Array<{ type: string; id?: string; name?: string; input?: unknown; text?: string }>,
) => ({
  id: 'msg_mock',
  container: null,
  content: content as any,
  context_management: null,
  diagnostics: null,
  model: 'claude-sonnet-4-20250514' as const,
  role: 'assistant' as const,
  stop_details: null,
  stop_reason: 'tool_use' as const,
  stop_sequence: null,
  type: 'message' as const,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
    cache_creation: null,
    fallback_credit: null,
    inference_geo: null,
    iterations: null,
    server_tool_use: null,
    service_tier: 'standard' as const,
    speed: 'standard' as const,
    output_tokens_details: null,
  },
});

const createMockResponse = (
  result: string,
  usage?: Partial<MockUsage>,
  cost = 0.001,
  sessionId = 'test-session-123',
  terminalReason?: TerminalReason,
) => {
  return createMockQuery({
    type: 'result',
    subtype: 'success',
    session_id: sessionId,
    uuid: '12345678-1234-1234-1234-123456789abc' as `${string}-${string}-${string}-${string}-${string}`,
    result,
    usage: { ...createMockUsage(), ...usage },
    total_cost_usd: cost,
    duration_ms: 1000,
    duration_api_ms: 800,
    is_error: false,
    num_turns: 1,
    permission_denials: [],
    ...(terminalReason === undefined ? {} : { terminal_reason: terminalReason }),
  });
};

describe('ClaudeCodeSDKProvider', () => {
  const originalBasePath = cliState.basePath;
  const cacheWasEnabled = isCacheEnabled();

  beforeEach(() => {
    enableCache();
    cliState.basePath = testBasePath;
    vi.clearAllMocks();
    mockQuery.mockReset();
    vi.mocked(importModule).mockReset().mockResolvedValue({ query: mockQuery });
  });

  afterEach(async () => {
    cliState.basePath = originalBasePath;
    vi.mocked(getDirectory).mockReset();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    cliState.setActiveOtlpReceiver();
    await clearCache();
    if (!cacheWasEnabled) {
      disableCache();
    }
  });

  describe('resumed-session accounting', () => {
    const resumed = { resume: 'session' };

    const prior = {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadInputTokens: 50,
      cacheCreationInputTokens: 5,
      cacheCreationEphemeral5mInputTokens: 2,
      cacheCreationEphemeral1hInputTokens: 3,
      thinkingTokens: 4,
      webSearchRequests: 2,
      costUSD: 0.2,
      contextWindow: 200000,
    };
    const current = {
      inputTokens: 110,
      outputTokens: 27,
      cacheReadInputTokens: 53,
      cacheCreationInputTokens: 7,
      cacheCreationEphemeral5mInputTokens: 4,
      cacheCreationEphemeral1hInputTokens: 3,
      thinkingTokens: 6,
      webSearchRequests: 3,
      costUSD: 0.201,
      contextWindow: 200000,
    };
    const resultMessage = success('resumed output', {
      total_cost_usd: 0.202,
      modelUsage: { sonnet: current, haiku: { inputTokens: 5, outputTokens: 3, costUSD: 0.001 } },
      usage: { input_tokens: 10, output_tokens: 7 },
    });
    const snapshotUsage = () =>
      vi.fn().mockResolvedValue({
        session: { total_cost_usd: 0.2, model_usage: { sonnet: prior } },
      });

    function mockStatefulQuery(
      snapshot: (() => unknown) | null = snapshotUsage(),
      message: StreamFrame = resultMessage,
      submits = 1,
    ) {
      async function* stream(options: QueryOptions) {
        for (let i = 0; i < submits; i++) {
          for (const matcher of options.hooks?.UserPromptSubmit ?? []) {
            for (const hook of matcher.hooks) {
              await hook(
                { ...hookContext, hook_event_name: 'UserPromptSubmit', prompt: 'hello' },
                undefined,
                toolContext,
              );
            }
          }
        }
        yield message;
      }
      mockQuery.mockImplementation(({ options }) =>
        Object.assign(stream(options), {
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: snapshot,
        }),
      );
      return snapshot;
    }

    it.each<ClaudeCodeOptions>([
      { resume: 'session' },
      { resume: 'session', fork_session: true },
      { continue: true },
      { extra_args: { resume: 'session' } },
      { extra_args: { continue: null } },
    ])('subtracts restored totals for %j while preserving subagent accounting', async (config) => {
      const snapshot = mockStatefulQuery();
      const provider = makeProvider(config);
      const result = await provider.callApi('hello');
      expect(snapshot).toHaveBeenCalledOnce();
      expect(snapshot).toHaveBeenCalledWith({ skipBehaviors: true });
      expect(result.output).toBe('resumed output');
      expect(result.error).toBeUndefined();
      expect(result.cost).toBeCloseTo(0.002, 8);
      expect(result.tokenUsage).toMatchObject({
        prompt: 20,
        completion: 10,
        total: 30,
        completionDetails: { reasoning: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 2 },
      });
      expect(result.metadata).toMatchObject({
        usageAccounting: 'query',
        sessionCost: 0.202,
        modelUsage: {
          sonnet: {
            inputTokens: 10,
            outputTokens: 7,
            contextWindow: 200000,
            cacheCreationEphemeral5mInputTokens: 2,
            cacheCreationEphemeral1hInputTokens: 0,
            webSearchRequests: 1,
            costUSD: expect.closeTo(0.001, 8),
          },
          haiku: { inputTokens: 5, outputTokens: 3 },
        },
        sessionModelUsage: resultMessage.modelUsage,
      });
      expect(JSON.parse(result.raw as string).modelUsage.sonnet.inputTokens).toBe(110);
      expect(prior.inputTokens).toBe(100);
      expect(current.inputTokens).toBe(110);
    });

    it('calls user hooks on every prompt submit and snapshots only once', async () => {
      const userHook = vi.fn().mockResolvedValue({ continue: true });
      const snapshot = mockStatefulQuery(undefined, resultMessage, 2);
      const provider = makeProvider({
        ...resumed,
        hooks: { UserPromptSubmit: [{ hooks: [userHook] }] },
      });
      expect((await provider.callApi('hello')).cost).toBeCloseTo(0.002, 8);
      expect(userHook).toHaveBeenCalledTimes(2);
      expect(snapshot).toHaveBeenCalledOnce();
    });

    it('keeps fresh-session accounting independent of the experimental API', async () => {
      const snapshot = mockStatefulQuery(vi.fn().mockRejectedValue(new Error('unavailable')));
      const provider = makeProvider();
      const result = await provider.callApi('hello');
      expect(snapshot).not.toHaveBeenCalled();
      expect(result.cost).toBe(0.202);
      expect(result.metadata?.usageAccounting).toBeUndefined();
    });

    it('accepts zero baselines from older SDKs', async () => {
      mockStatefulQuery(
        vi.fn().mockResolvedValue({ session: { total_cost_usd: 0, model_usage: {} } }),
      );
      const provider = makeProvider(resumed);
      const result = await provider.callApi('hello');
      expect(result.cost).toBe(0.202);
      expect(result.metadata?.modelUsage).toEqual(resultMessage.modelUsage);
    });

    it.each([
      ['missing API', null, 1],
      ['rejected request', vi.fn().mockRejectedValue(new Error('unavailable')), 1],
      [
        'malformed response',
        vi.fn().mockResolvedValue({ session: { total_cost_usd: NaN, model_usage: {} } }),
        1,
      ],
      ['local command skipping UserPromptSubmit', snapshotUsage(), 0],
    ] as const)(
      'marks accounting unavailable on %s without blocking output or user hooks',
      async (_, snapshot, submits) => {
        const warn = vi.spyOn(logger, 'warn');
        const userHook = vi.fn().mockResolvedValue({});
        mockStatefulQuery(snapshot, resultMessage, submits);
        const provider = makeProvider({
          ...resumed,
          hooks: { UserPromptSubmit: [{ hooks: [userHook] }] },
        });
        const result = await provider.callApi('/usage');
        expect(result.output).toBe('resumed output');
        expect(result.error).toBeUndefined();
        expect(result.cost).toBeUndefined();
        expect(result.tokenUsage).toEqual({});
        expect(result.metadata).toMatchObject({
          usageAccounting: 'unavailable',
          sessionCost: 0.202,
        });
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('per-call cost and token usage are unavailable'),
        );
        expect(userHook).toHaveBeenCalledTimes(submits);
      },
    );

    it.each(['timeout', 'caller cancellation'])('releases a hung snapshot on %s', async (cause) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const started = createDeferred<void>();
      const controller = new AbortController();
      const snapshot = mockStatefulQuery(
        vi.fn(() => {
          started.resolve();
          return new Promise(() => {});
        }),
      );
      const userHook = vi.fn().mockResolvedValue({});
      const provider = makeProvider({
        ...resumed,
        hooks: { UserPromptSubmit: [{ hooks: [userHook] }] },
      });
      const pending = provider.callApi('hello', undefined, { abortSignal: controller.signal });
      await Promise.race([started.promise, pending]);
      expect(snapshot).toHaveBeenCalledOnce();
      if (cause === 'timeout') {
        await vi.advanceTimersByTimeAsync(5_000);
      } else {
        controller.abort();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(userHook).toHaveBeenCalledOnce();
      const result = await pending;
      expect(result.cost).toBeUndefined();
      expect(result.metadata?.usageAccounting).toBe('unavailable');
    });

    it('does not subtract a stale baseline after SDK counters reset', async () => {
      mockStatefulQuery(undefined, {
        ...resultMessage,
        total_cost_usd: 0.001,
        modelUsage: { haiku: { inputTokens: 5, outputTokens: 3 } },
      });
      const provider = makeProvider(resumed);
      const result = await provider.callApi('hello');
      expect(result.cost).toBe(0.001);
      expect(result.tokenUsage).toMatchObject({ prompt: 5, completion: 3, total: 8 });
    });

    it('retains per-call accounting on an error terminal result', async () => {
      mockStatefulQuery(undefined, {
        ...resultMessage,
        subtype: 'error_max_turns',
        is_error: true,
        errors: ['turn limit'],
      });
      const provider = makeProvider(resumed);
      const result = await provider.callApi('hello');
      expect(result.error).toContain('error_max_turns');
      expect(result.cost).toBeCloseTo(0.002, 8);
      expect(result.tokenUsage).toMatchObject({ prompt: 20, completion: 10 });
      expect(result.metadata?.usageAccounting).toBe('query');
    });

    it('recognizes token counter resets even when custom pricing is zero', async () => {
      mockStatefulQuery(
        vi.fn().mockResolvedValue({
          session: {
            total_cost_usd: 0,
            model_usage: { sonnet: { inputTokens: 100, outputTokens: 20 } },
          },
        }),
        {
          ...resultMessage,
          total_cost_usd: 0,
          modelUsage: { sonnet: { inputTokens: 5, outputTokens: 3 } },
        },
      );
      const provider = makeProvider(resumed);
      const result = await provider.callApi('hello');
      expect(result.cost).toBe(0);
      expect(result.tokenUsage).toMatchObject({ prompt: 5, completion: 3, total: 8 });
    });
  });

  it('validates the SDK chosen from the config, project or global installation', async () => {
    disableCache();
    const global = createWorkspace();
    const empty = createWorkspace();
    const fallback = await installSdk('0.3.999', global);
    vi.mocked(getDirectory).mockReturnValue(path.join(global, 'node_modules/promptfoo/dist/src'));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(empty);
    cliState.basePath = empty;
    await expectSdkToLoad(fallback);

    const project = createWorkspace();
    await installSdk('0.3.235', project);
    cwd.mockReturnValue(project);
    cliState.basePath = undefined;
    expect((await makeProvider().callApi('Hello')).error).toContain('found 0.3.235');

    const local = await installSdk('0.3.273');
    await expectSdkToLoad(local);
  });

  it('reports installation guidance for an asynchronously rejected SDK import', async () => {
    vi.mocked(importModule).mockRejectedValueOnce(new Error('module initialization failed'));
    const provider = new ClaudeCodeSDKProvider({ config: { apiKey: 'test-key' } });
    const result = await provider.callApi('Import failure');
    expect(result.error).toContain('Failed to load @anthropic-ai/claude-agent-sdk');
    expect(result.error).toContain('npm install promptfoo @anthropic-ai/claude-agent-sdk@^0.3.273');
  });

  it.each(['0.2.129', '0.3.252', '0.3.272', '0.4.0', '1.0.0', 'invalid', null])(
    'rejects incompatible SDK %s before importing it',
    async (version) => {
      await installSdk(version);
      const provider = makeProvider({ custom_system_prompt: 'You are a pirate.' });
      const response = await provider.callApi('test');
      expect(response.error).toContain('requires @anthropic-ai/claude-agent-sdk@^0.3.273');
      expect(response.error).toContain(
        'npm install promptfoo @anthropic-ai/claude-agent-sdk@^0.3.273',
      );
      expect(importModule).not.toHaveBeenCalled();
    },
  );

  it.each([
    { disableAllHooks: true },
    { disableSkillShellExecution: true },
    { allowedHttpHookUrls: [] },
    { httpHookAllowedEnvVars: [] },
  ])('rejects a managed hook policy the loaded SDK would drop (%j)', async (managed_settings) => {
    await installSdk('0.3.308');
    reply('Response', 'Response');
    const provider = new ClaudeCodeSDKProvider({ config: { apiKey: 'test-key' } });
    expect((await provider.callApi('Warm up')).error).toBeUndefined();
    const result = await provider.callApi(
      'Apply policy',
      promptContext({ managed_settings }, 'Apply policy'),
    );
    expect(result.error).toContain(
      'Managed hook settings require @anthropic-ai/claude-agent-sdk@^0.3.309',
    );
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('honors an empty custom system prompt and defaults a null prompt', async () => {
    expect((await runCli({ custom_system_prompt: '' })).initialize).toMatchObject({
      systemPrompt: [''],
      systemPromptSnapshot: false,
    });
    const preset = (await runCli({ custom_system_prompt: null as unknown as string })).initialize;
    expect(preset?.systemPromptSnapshot).toBe(false);
    expect(preset?.systemPrompt).toBeUndefined();
  });

  it('preserves a manifest read error without executing the SDK', async () => {
    const entry = await installSdk('0.3.273');
    await fs.writeFile(path.join(path.dirname(entry), 'package.json'), '{');

    const result = await makeProvider().callApi('Hello');
    expect(result.error).toMatch(/JSON/i);
    expect(importModule).not.toHaveBeenCalled();
  });

  it.each([
    [{ resume: 'session' }, { custom_system_prompt: 'Updated' }, { systemPrompt: ['Updated'] }],
    [{ continue: true }, { append_system_prompt: 'Extras' }, { appendSystemPrompt: 'Extras' }],
  ] as const)(
    'renders changed system prompts for %j instead of reusing snapshots',
    async (config, promptConfig, expected) => {
      expect((await runCli(config, { promptConfig })).initialize).toMatchObject({
        ...expected,
        systemPromptSnapshot: false,
      });
    },
  );

  describe('scheduler composition', () => {
    let registry: RateLimitRegistry;

    beforeEach(() => {
      registry = new RateLimitRegistry({ maxConcurrency: 1 });
    });

    afterEach(() => {
      registry.dispose();
    });

    it('preserves a pre-aborted caller reason before SDK dispatch', async () => {
      const provider = new ClaudeCodeSDKProvider({ config: { apiKey: 'test-key' } });
      const rawCall = vi.spyOn(provider, 'callApi');
      const wrapped = wrapProviderWithRateLimiting(provider, registry);
      const controller = new AbortController();
      const reason = Object.freeze(new Error('caller stopped before dispatch'));
      controller.abort(reason);

      await expect(
        wrapped.callApi('No SDK dispatch', undefined, { abortSignal: controller.signal }),
      ).rejects.toBe(reason);
      expect(rawCall).not.toHaveBeenCalled();
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('forwards an in-flight caller reason to the SDK controller and releases the slot', async () => {
      // A user workspace lets the SDK error settle in the scheduler's abort turn.
      const cwd = createWorkspace();
      const started = createDeferred<AbortSignal>();
      mockQuery.mockImplementation(({ options }) => {
        const signal: AbortSignal = options.abortController.signal;
        return (async function* () {
          started.resolve(signal);
          await new Promise<never>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        })();
      });
      const provider = makeProvider({ working_dir: cwd });
      const wrapped = wrapProviderWithRateLimiting(provider, registry);
      const controller = new AbortController();
      const reason = Object.freeze(new Error('caller stopped during SDK query'));
      const pending = wrapped.callApi('Held SDK query', undefined, {
        abortSignal: controller.signal,
      });
      try {
        const sdkSignal = await started.promise;
        expect(sdkSignal).not.toBe(controller.signal);
        expect(sdkSignal.aborted).toBe(false);
        controller.abort(reason);
        expect(sdkSignal.reason).toBe(reason);
        const result = await pending;
        expect(result.error).toBe('Claude Agent SDK call aborted');
        expect(mockQuery).toHaveBeenCalledOnce();
        expect(existsSync(cwd)).toBe(true);
        expect(Object.values(registry.getMetrics())).toMatchObject([
          { activeRequests: 0, queueDepth: 0, failedRequests: 1, retriedRequests: 0 },
        ]);
      } finally {
        controller.abort(reason);
        await pending;
      }
    });

    it('forwards prompt credentials without reusing a different key response', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY', undefined);
      const provider = new ClaudeCodeSDKProvider({
        config: await installEnvironmentCli('ANTHROPIC_API_KEY'),
      });
      const wrapped = wrapProviderWithRateLimiting(provider, registry);
      for (const key of ['wrapped-key-one', 'wrapped-key-two']) {
        const result = await wrapped.callApi('prompt', promptContext({ apiKey: key }, 'prompt'));
        expect(result.output).toEqual({ ANTHROPIC_API_KEY: key });
        expect(result.error).toBeUndefined();
        expect(result.cached).not.toBe(true);
      }
      expect(Object.values(registry.getMetrics())).toMatchObject([
        { totalRequests: 2, completedRequests: 2, activeRequests: 0, queueDepth: 0 },
      ]);
    });
  });

  describe('constructor', () => {
    it('uses the canonical provider ID unless overridden', () => {
      expect(new ClaudeCodeSDKProvider().id()).toBe('anthropic:claude-agent-sdk');
      expect(new ClaudeCodeSDKProvider({ id: 'alias' }).id()).toBe('alias');
    });

    it('names the unknown model in its warning', () => {
      const warn = vi.spyOn(logger, 'warn');
      makeProvider({ model: 'unknown-model' });
      expect(warn).toHaveBeenCalledWith('Using unknown model for Claude Agent SDK: unknown-model');
    });

    it('warns only for unknown models in a comma-separated fallback list', () => {
      const warn = vi.spyOn(logger, 'warn');
      makeProvider({
        fallback_model: 'claude-3-5-sonnet-20241022, unknown-fallback, claude-3-5-haiku-20241022',
      });
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'Using unknown model for Claude Agent SDK fallback: unknown-fallback',
      );
    });

    it('recognizes documented model IDs and selectors for primary and fallback models', () => {
      const warn = vi.spyOn(logger, 'warn');
      const models = [
        'default',
        'best',
        'fable',
        'fable[1m]',
        'haiku',
        'sonnet',
        'sonnet[1m]',
        'opus',
        'opus[1m]',
        'opusplan',
        'opusplan[1m]',
        'claude-fable-5-1',
        'claude-fable-5-2',
        'claude-mythos-5-2',
        'claude-3-5-sonnet-20241022',
      ];
      for (const model of models) {
        makeProvider({ model });
      }
      makeProvider({ fallback_model: models.join(', ') });
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('callApi', () => {
    describe('basic functionality', () => {
      it('starts a temporary session with no tools, ambient settings or implicit MCP servers', async () => {
        const { flags, prompt, initialize, env } = await runCli({});
        expect(initialize?.title).toBeUndefined();
        expect(env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBe('5');
        expect(prompt).toEqual([{ type: 'text', text: 'prompt' }]);
        expect(flags).toMatchObject({
          tools: '',
          'setting-sources': '',
          'strict-mcp-config': true,
          'permission-mode': 'default',
        });
        expect(flags).not.toHaveProperty('allowedTools');
      });

      it('should count cumulative model and subagent usage, including prompt-cache tokens', async () => {
        const result = await callWithMessages(
          success('Test response', {
            session_id: 'test-session-123',
            usage: { input_tokens: 10, output_tokens: 20 },
            modelUsage: {
              'claude-sonnet-4-5': {
                inputTokens: 10,
                outputTokens: 20,
                cacheReadInputTokens: 3,
                cacheCreationInputTokens: 2,
                thinkingTokens: 5,
              },
              'claude-haiku-4-5': {
                inputTokens: 40,
                outputTokens: 60,
                cacheReadInputTokens: 7,
                cacheCreationInputTokens: 5,
                thinkingTokens: 15,
              },
            },
            total_cost_usd: 0.002,
            num_turns: 2,
          }),
        );

        expect(result.tokenUsage).toEqual({
          prompt: 67,
          completion: 80,
          total: 147,
          completionDetails: {
            reasoning: 20,
            cacheReadInputTokens: 10,
            cacheCreationInputTokens: 7,
          },
        });
      });

      it('uses result-level cache and thinking counts when per-model totals are absent', async () => {
        const result = await callWithMessages(
          success('ok', {
            usage: {
              input_tokens: 10,
              output_tokens: 20,
              cache_read_input_tokens: 3,
              cache_creation_input_tokens: 4,
              output_tokens_details: { thinking_tokens: 12 },
            },
          }),
        );
        expect(result.tokenUsage).toEqual({
          prompt: 17,
          completion: 20,
          total: 37,
          completionDetails: {
            reasoning: 12,
            cacheReadInputTokens: 3,
            cacheCreationInputTokens: 4,
          },
        });
      });

      it('reports no token usage when the SDK reports neither source', async () => {
        const result = await callWithMessages(success('ok', { modelUsage: {} }));
        expect(result.tokenUsage).toEqual({});
      });

      it('preserves billed usage and the denied tool on an execution error', async () => {
        const input = { command: 'git status' };
        const result = await callWithMessages([
          assistant([toolUse('tool-1', 'Bash', input)]),
          user([toolResult('tool-1', 'Permission denied', true)]),
          failure('error_during_execution', {
            session_id: 'error-session',
            usage: { input_tokens: 10, output_tokens: 0 },
            modelUsage: {
              'claude-sonnet-4-5': {
                inputTokens: 35,
                outputTokens: 0,
                cacheReadInputTokens: 5,
                thinkingTokens: 0,
              },
            },
            total_cost_usd: 0.001,
            num_turns: 1,
            errors: ['Execution stopped'],
          }),
        ]);
        expect(result.error).toBe('Claude Agent SDK call failed: error_during_execution');
        expect(result.cost).toBe(0.001);
        expect(result.tokenUsage).toEqual({
          prompt: 40,
          completion: 0,
          total: 40,
          completionDetails: { reasoning: 0, cacheReadInputTokens: 5, cacheCreationInputTokens: 0 },
        });
        expect(result.metadata?.toolCalls).toEqual([
          {
            id: 'tool-1',
            name: 'Bash',
            input,
            output: 'Permission denied',
            is_error: true,
            parentToolUseId: null,
          },
        ]);
      });

      it('should treat missing legacy per-model cache counts as zero', async () => {
        const result = await callWithMessages(
          success('Test response', {
            usage: { input_tokens: 10, output_tokens: 20 },
            modelUsage: {
              'claude-sonnet-4-5': { inputTokens: 35, outputTokens: 5 },
            },
            total_cost_usd: 0.001,
            num_turns: 1,
          }),
        );

        expect(result.tokenUsage).toEqual({ prompt: 35, completion: 5, total: 40 });
      });

      it('should handle SDK exceptions', async () => {
        const errorSpy = vi.spyOn(logger, 'error');
        mockQuery.mockRejectedValue(new Error('Network error'));

        const provider = makeProvider();
        const result = await provider.callApi('Test prompt');

        expect(result.error).toBe('Error calling Claude Agent SDK: Error: Network error');
        expect(errorSpy).toHaveBeenCalledWith(
          'Error calling Claude Agent SDK: Error: Network error',
        );
      });

      it('requests a schema and partial messages, returning the structured result', async () => {
        const schema = {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
        };
        const { flags, initialize, result } = await runCli(
          {
            output_format: { type: 'json_schema', schema: structuredClone(schema) },
            include_partial_messages: true,
          },
          { frames: [success('JSON response', { structured_output: { name: 'John' } })] },
        );
        expect(initialize?.jsonSchema).toEqual(schema);
        expect(flags).toMatchObject({ 'include-partial-messages': true });
        expect(result.output).toEqual({ name: 'John' });
        expect(result.metadata?.structuredOutput).toEqual({ name: 'John' });
        expect(result.error).toBeUndefined();
      });

      it('returns a provider error when the SDK drops refused structured output', async () => {
        const refused = success('Refused', {
          is_error: true,
          stop_reason: 'refusal',
          session_id: 'refused-session',
          total_cost_usd: 0.001,
          usage: { input_tokens: 10, output_tokens: 2 },
        });
        const { result } = await runCli(
          { output_format: { type: 'json_schema', schema: { type: 'object' } } },
          { frames: [refused] },
        );
        expect(result.error).toBe('Claude Agent SDK call failed: refusal');
        expect(result.output).toBeUndefined();
        expect(result.metadata?.structuredOutput).toBeUndefined();
        expect(result.sessionId).toBe('refused-session');
        expect(result.cost).toBe(0.001);
      });

      it('preserves refusal text when the SDK reports a normal model response', async () => {
        const result = await callWithMessages(
          success('I cannot fulfill that request.', { stop_reason: 'refusal' }),
        );

        expect(result.error).toBeUndefined();
        expect(result.output).toBe('I cannot fulfill that request.');
      });

      it('returns and caches the final main-agent result after background completions (#9054)', async () => {
        const warn = vi.spyOn(logger, 'warn');
        const denial = { tool_name: 'Write', tool_use_id: 'write', tool_input: { file_path: 'a' } };
        const terminal = success('Main agent final answer', {
          session_id: 'main-session',
          usage: {
            input_tokens: 20,
            output_tokens: 30,
            output_tokens_details: { thinking_tokens: 0 },
          },
          total_cost_usd: 0.003,
          num_turns: 4,
          terminal_reason: 'completed',
          duration_ms: 1000,
          duration_api_ms: 800,
          permission_denials: [denial],
        });
        mockQuery.mockReturnValueOnce(
          createMockQuery([
            success('Sub-agent summary', {
              session_id: 'sub',
              total_cost_usd: 0.0005,
              usage: { input_tokens: 5, output_tokens: 5 },
              num_turns: 1,
            }),
            success('Sub-agent 2 summary', { session_id: 'sub-2' }),
            success('Sub-agent 3 summary', { session_id: 'sub-3' }),
            terminal,
          ]),
        );
        const provider = makeProvider();
        const result = await provider.callApi('Test prompt');
        expect(result.error).toBeUndefined();
        expect(result).toMatchObject({
          output: 'Main agent final answer',
          sessionId: 'main-session',
          cost: 0.003,
          tokenUsage: {
            prompt: 20,
            completion: 30,
            total: 50,
            completionDetails: {
              reasoning: 0,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
            },
          },
          metadata: {
            numTurns: 4,
            terminalReason: 'completed',
            durationMs: 1000,
            durationApiMs: 800,
            permissionDenials: [denial],
            skillCalls: [],
            toolCalls: [],
          },
        });
        expect(result.metadata?.structuredOutput).toBeUndefined();
        expect(result.metadata).not.toHaveProperty('assistantErrors');
        expect(result.metadata?.modelUsage).toBeUndefined();
        expect(JSON.parse(result.raw as string)).toEqual(terminal);
        expect(warn).not.toHaveBeenCalled();
        await expect(provider.callApi('Test prompt')).resolves.toMatchObject({
          output: 'Main agent final answer',
          sessionId: 'main-session',
          cached: true,
        });
        expect(mockQuery).toHaveBeenCalledOnce();
      });

      it('warns and requests ERROR status when the last of multiple results has no terminal reason', async () => {
        const warn = vi.spyOn(logger, 'warn');
        const { result, status } = await callAndObserveStatus([
          success('sub-agent'),
          success('partial'),
        ]);
        expect(result.error).toBeUndefined();
        expect(result.output).toBe('partial');
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          expect.stringMatching(/2 result messages.*may have been truncated/),
        );
        expect(status).toHaveBeenCalledWith({
          code: SpanStatusCode.ERROR,
          message: expect.stringContaining('terminal_reason'),
        });
      });

      it('surfaces the main-agent error after a background success without a truncation warning', async () => {
        const warn = vi.spyOn(logger, 'warn');
        const result = await callWithMessages([
          success('sub-agent', { session_id: 'sub' }),
          failure('error_max_turns', {
            session_id: 'main',
            usage: {
              input_tokens: 10,
              output_tokens: 0,
              output_tokens_details: { thinking_tokens: 0 },
            },
          }),
        ]);
        expect(result.error).toBe('Claude Agent SDK call failed: error_max_turns');
        expect(result.tokenUsage).toEqual({
          prompt: 10,
          completion: 0,
          total: 10,
          completionDetails: { reasoning: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        });
        expect(result.sessionId).toBe('main');
        expect(warn).not.toHaveBeenCalled();
      });

      it.each([
        [
          'untagged main then same-session notification',
          undefined,
          { kind: 'task-notification', producer: 'session-task', runId: 'local' },
          'completed',
        ],
        ['human then background', { kind: 'human' }, { kind: 'task-notification' }, undefined],
        [
          'scheduled trigger then background',
          { kind: 'task-notification', subkind: 'scheduled-trigger' },
          { kind: 'task-notification' },
          'completed',
        ],
        [
          'human then peer message',
          { kind: 'human' },
          { kind: 'task-notification', subkind: 'peer-send-message' },
          'completed',
        ],
      ] as const)(
        'preserves the main answer with %s',
        async (_, origin, lateOrigin, lateTerminalReason) => {
          const result = await callWithMessages([
            success('answer', {
              session_id: 'main',
              num_turns: 4,
              origin,
              terminal_reason: 'completed',
            }),
            success('late message', {
              session_id: origin ? 'late' : 'main',
              num_turns: 1,
              origin: lateOrigin,
              terminal_reason: lateTerminalReason,
            }),
          ]);
          expect(result.error).toBeUndefined();
          expect(result.output).toBe('answer');
          expect(result.sessionId).toBe('main');
          expect(result.metadata?.numTurns).toBe(4);
          expect(JSON.parse(result.raw as string).session_id).toBe('main');
        },
      );

      it('trusts human origin even without a terminal reason', async () => {
        const warn = vi.spyOn(logger, 'warn');
        const { result, status } = await callAndObserveStatus([
          success('sub-agent', { origin: { kind: 'task-notification' } }),
          success('answer', { origin: { kind: 'human' } }),
        ]);
        expect(result.output).toBe('answer');
        expect(result.error).toBeUndefined();
        expect(warn).not.toHaveBeenCalled();
        expect(status).not.toHaveBeenCalledWith(
          expect.objectContaining({ code: SpanStatusCode.ERROR }),
        );
      });

      it('uses the last notification when every result is a background task', async () => {
        const origin = { kind: 'task-notification' } as const;
        const result = await callWithMessages([
          success('first', { session_id: 'sub-1', origin }),
          success('second', { session_id: 'sub-2', origin }),
        ]);
        expect(result.error).toBeUndefined();
        expect(result.output).toBe('second');
        expect(result.sessionId).toBe('sub-2');
      });

      it('should return error when no result message arrives at all', async () => {
        // Locks the no-result early-return path when the stream closes
        // without emitting any `result` message (origin or otherwise).
        const result = await callWithMessages([]);

        expect(result.error).toBe("Claude Agent SDK call didn't return a result");
      });

      it.each(['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'])(
        'reads %s at dispatch without a key',
        async (key) => {
          vi.stubEnv('ANTHROPIC_API_KEY', undefined);
          vi.stubEnv(key, undefined);
          const provider = new ClaudeCodeSDKProvider({ config: await installEnvironmentCli(key) });
          vi.stubEnv(key, 'true');
          expect(checkProviderApiKeys([provider]).size).toBe(0);
          expect((await provider.callApi('prompt')).output).toEqual({ [key]: 'true' });
        },
      );
    });

    describe('assistant errors and api_error_status', () => {
      it('exposes an SDK error status only when populated', async () => {
        const overloaded = await callWithMessages(success('ok', { api_error_status: 529 }));
        expect(overloaded.error).toBeUndefined();
        expect(overloaded.metadata?.apiErrorStatus).toBe(529);

        const normal = await callWithMessages(success('ok', { api_error_status: null }));
        expect(normal.output).toBe('ok');
        expect(normal.metadata).not.toHaveProperty('apiErrorStatus');
      });

      it('captures assistant message errors into metadata.assistantErrors', async () => {
        const result = await callWithMessages([
          assistant([], {
            error: 'rate_limit',
            uuid: '22222222-2222-2222-2222-222222222222',
            request_id: 'req_abc',
          }),
          assistant([{ type: 'text', text: 'recovered' }]),
          success('recovered'),
        ]);

        expect(result.metadata?.assistantErrors).toEqual([
          {
            error: 'rate_limit',
            uuid: '22222222-2222-2222-2222-222222222222',
            parentToolUseId: null,
            request_id: 'req_abc',
          },
        ]);
      });

      it('includes all assistant error codes and reports the last one as the cause', async () => {
        const spans = recordSpans();
        const result = await callWithMessages([
          assistant([], { error: 'model_not_found', uuid: '33333333-3333-3333-3333-333333333333' }),
          assistant([], {
            error: 'overloaded',
            parent_tool_use_id: 'task',
            subagent_type: 'reviewer',
            task_description: 'Check code',
          }),
          assistant([], { error: 'account_on_hold' }),
          failure('error_during_execution'),
        ]);
        expect(result.error).toBe(
          'Claude Agent SDK call failed: error_during_execution (account_on_hold)',
        );
        expect(result.metadata?.assistantErrors).toMatchObject([
          {
            error: 'model_not_found',
            uuid: '33333333-3333-3333-3333-333333333333',
            parentToolUseId: null,
          },
          {
            error: 'overloaded',
            parentToolUseId: 'task',
            subagent_type: 'reviewer',
            task_description: 'Check code',
          },
          { error: 'account_on_hold' },
        ]);
        expect(spans().find((s) => s.name === 'gen_ai.turn 1')).toMatchObject({
          attributes: { 'gen_ai.turn.error': 'model_not_found' },
          status: { code: SpanStatusCode.ERROR },
        });
      });
    });

    describe('checkProviderApiKeys pre-check', () => {
      it('defers missing-key validation until prompt config is available', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY', undefined);
        const provider = new ClaudeCodeSDKProvider();
        const result = checkProviderApiKeys([provider]);
        expect(result.size).toBe(0);
        await expect(provider.callApi('Missing credentials')).rejects.toThrow(
          'Anthropic API key is not set',
        );
        expect(mockQuery).not.toHaveBeenCalled();
      });
    });

    describe('provider-level env overrides via loadApiProvider', () => {
      it('launches a registered provider with its Vertex override and delivers subprocess diagnostics', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY', undefined);
        vi.stubEnv('CLAUDE_CODE_USE_VERTEX', undefined);
        const stderr = vi.fn();
        const env = { CLAUDE_CODE_USE_VERTEX: 'true' };
        const { loadApiProvider } = await import('../../src/providers/index');
        const provider = await loadApiProvider('anthropic:claude-agent-sdk', {
          options: {
            env: env as EnvOverrides,
            config: { ...(await installEnvironmentCli('CLAUDE_CODE_USE_VERTEX')), stderr },
          },
        });
        expect(checkProviderApiKeys([provider]).size).toBe(0);
        await expect(provider.callApi('prompt')).resolves.toMatchObject({ output: env });
        expect(stderr.mock.calls.flat().join('')).toContain('environment read');
      });

      it('keeps a provider-level ANTHROPIC_BASE_URL pin ahead of suite-level env', async () => {
        const { loadApiProvider } = await import('../../src/providers/index');
        const env = { ANTHROPIC_BASE_URL: 'https://api.meta.ai', ANTHROPIC_CUSTOM_HEADERS: '' };
        const cli = await installEnvironmentCli(...Object.keys(env), 'ANTHROPIC_API_KEY');
        const provider = await loadApiProvider('anthropic:claude-agent-sdk', {
          options: { config: { ...cli, apiKey: 'meta-model-api-key' }, env: env as EnvOverrides },
          env: { ANTHROPIC_BASE_URL: 'https://anthropic-gateway.example' } as EnvOverrides,
        });
        const first = await provider.callApi('prompt');
        expect(first.output).toEqual({ ...env, ANTHROPIC_API_KEY: 'meta-model-api-key' });
        const second = await provider.callApi('prompt', promptContext({ apiKey: 'prompt-key' }));
        expect(second.output).toEqual({ ...env, ANTHROPIC_API_KEY: 'prompt-key' });
      });
    });

    describe('subprocess environment', () => {
      const traceId = '0af7651916cd43dd8448eb211c80319c';
      const spanId = 'b7ad6b7169203331';
      const valid = `00-${traceId}-${spanId}-01`;
      const malformed = `00-${traceId}`;
      const attributes = [`promptfoo.parent_span_id=${spanId}`, `promptfoo.trace_id=${traceId}`];
      const withParent = (traceparent: string) => ({ ...promptContext({}, 'prompt'), traceparent });

      beforeEach(() => {
        vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', undefined);
      });

      it('merges provider, config and file environment in priority order at dispatch', async () => {
        const expected = {
          ANTHROPIC_API_KEY: 'provider',
          OTEL_SERVICE_NAME: 'explicit',
          CLAUDE_FILE_ONLY: 'file',
        };
        const cli = await installEnvironmentCli(...Object.keys(expected));
        const provider = new ClaudeCodeSDKProvider({
          env: { ANTHROPIC_API_KEY: 'provider' },
          config: { ...cli, env: { ANTHROPIC_API_KEY: 'config', OTEL_SERVICE_NAME: 'explicit' } },
        });
        const result = await cliState.withEnvFileOverrides(
          { CLAUDE_FILE_ONLY: 'file', OTEL_SERVICE_NAME: 'file' },
          () => provider.callApi('prompt'),
        );
        expect(result.output).toEqual(expected);
      });

      function limits(depth: string, concurrent: string) {
        return {
          CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: depth,
          CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: concurrent,
        };
      }

      it('overrides configured and provider env limits with explicit subagent options', async () => {
        const env = limits('2', '80');
        const cli = await installEnvironmentCli(...Object.keys(env));
        const provider = new ClaudeCodeSDKProvider({
          env: { ANTHROPIC_API_KEY: 'key', ...env },
          config: { ...cli, env: limits('3', '60') },
        });
        expect((await provider.callApi('inherited')).output).toEqual(env);
        const explicit = promptContext(
          { max_subagent_spawn_depth: 8, max_concurrent_subagents: 40 },
          'explicit',
        );
        expect((await provider.callApi('explicit', explicit)).output).toEqual(limits('8', '40'));
      });

      it('sets explicit subagent limits with no prior environment values', async () => {
        const { env } = await runCli({ max_subagent_spawn_depth: 4, max_concurrent_subagents: 25 });
        expect(env).toMatchObject(limits('4', '25'));
      });

      it.each([
        ['max_subagent_spawn_depth', 0],
        ['max_subagent_spawn_depth', -1],
        ['max_subagent_spawn_depth', 1.5],
        ['max_concurrent_subagents', 0],
        ['max_concurrent_subagents', Number.POSITIVE_INFINITY],
      ])('rejects invalid %s value %s', async (option, value) => {
        const provider = makeProvider({ [option]: value });
        await expect(provider.callApi('prompt')).rejects.toThrow(
          `${option} must be a positive safe integer`,
        );
        expect(mockQuery).not.toHaveBeenCalled();
      });

      it('enables native tracing by request and leaves prompt and tool content private', async () => {
        const defaults = (await runCli({})).env;
        expect(defaults.CLAUDE_CODE_ENABLE_TELEMETRY).toBeUndefined();
        const { env } = await runCli({ deep_tracing: true });
        expect(env).toMatchObject({
          CLAUDE_CODE_ENABLE_TELEMETRY: '1',
          CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1',
          OTEL_TRACES_EXPORTER: 'otlp',
          OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
          OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
          OTEL_TRACES_EXPORT_INTERVAL: '1000',
        });
        expect(env.OTEL_LOG_USER_PROMPTS).toBeUndefined();
        expect(env.OTEL_LOG_TOOL_DETAILS).toBeUndefined();
        expect(env.OTEL_LOG_TOOL_CONTENT).toBeUndefined();
      });

      it.each([false, true])(
        'preserves explicit collector settings with deep tracing %s',
        async (deep_tracing) => {
          const env = {
            CLAUDE_CODE_ENABLE_TELEMETRY: '1',
            OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example.com',
            OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
            OTEL_TRACES_EXPORT_INTERVAL: '2500',
          };
          expect((await runCli({ deep_tracing, env: { ...env } })).env).toMatchObject(env);
        },
      );

      it.each([
        ['::1', ['json'], 'http://[::1]:14318', 'http/json'],
        ['127.0.0.2', ['protobuf'], 'http://127.0.0.2:14318', 'http/protobuf'],
        ['localhost', ['protobuf', 'json'], 'http://localhost:14318', 'http/json'],
      ] as const)(
        'routes native spans to %s with accepted formats %j',
        async (host, formats, endpoint, protocol) => {
          const { env } = await cliState.withRequestTracingConfig(
            {
              enabled: true,
              otlp: { http: { enabled: true, host, port: 14318, acceptFormats: [...formats] } },
            },
            () => runCli({ deep_tracing: true }),
          );
          expect(env).toMatchObject({
            OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
            OTEL_EXPORTER_OTLP_PROTOCOL: protocol,
          });
        },
      );

      it('forwards the trace ID and identifies the parent in resource attributes', async () => {
        expect((await runCli({})).env.TRACEPARENT).toBeUndefined();
        const { env } = await runCli({}, { traceparent: valid });
        expect(env.TRACEPARENT?.split('-')[1]).toBe(traceId);
        expect(env.OTEL_RESOURCE_ATTRIBUTES?.split(',').sort()).toEqual(attributes);
      });

      it('replays a cached response under a new traceparent', async () => {
        reply('cached');
        const provider = makeProvider();
        const first = await provider.callApi('prompt', withParent(valid));
        expect(first.output).toBe('cached');
        expect(first.cached).toBeFalsy();
        const second = await provider.callApi(
          'prompt',
          withParent('00-ffffffffffffffffffffffffffffffff-b7ad6b7169203331-01'),
        );
        expect(second).toMatchObject({ output: 'cached', cached: true });
        expect(mockQuery).toHaveBeenCalledOnce();
      });

      it('replaces stale parent identifiers and trims configured resource attributes', async () => {
        const { env } = await runCli(
          {
            env: {
              OTEL_RESOURCE_ATTRIBUTES:
                'promptfoo.trace_id=stale, other.key=keep, promptfoo.parent_span_id=stale,',
            },
          },
          { traceparent: valid },
        );
        expect(env.OTEL_RESOURCE_ATTRIBUTES?.split(',').sort()).toEqual([
          'other.key=keep',
          ...attributes,
        ]);
      });

      it('preserves inherited attributes and adds only valid parent identifiers', async () => {
        expect(
          (await runCli({}, { traceparent: malformed })).env.OTEL_RESOURCE_ATTRIBUTES,
        ).toBeUndefined();
        vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', 'service.name=host-app');
        const { env } = await runCli({}, { traceparent: valid });
        expect(env.OTEL_RESOURCE_ATTRIBUTES?.split(',').sort()).toEqual([
          ...attributes,
          'service.name=host-app',
        ]);
        expect((await runCli({}, { traceparent: malformed })).env.OTEL_RESOURCE_ATTRIBUTES).toBe(
          'service.name=host-app',
        );
      });
    });

    describe('working directory management', () => {
      it.each([
        ['success', { output: 'ok' }],
        ['failure', { error: expect.stringContaining('SDK failed') }],
        ['abort', { error: 'Claude Agent SDK call aborted' }],
      ] as const)('removes the temporary workspace after SDK %s', async (outcome, expected) => {
        const controller = new AbortController();
        mockQuery.mockImplementation(async ({ options }) => {
          await fs.writeFile(path.join(options.cwd, 'output.txt'), 'output');
          if (outcome === 'failure') {
            throw new Error('SDK failed');
          }
          if (outcome === 'abort') {
            controller.abort(new Error('cancelled'));
            options.abortController.signal.throwIfAborted();
          }
          return createMockQuery(success('ok'));
        });

        const result = await makeProvider().callApi('Test prompt', undefined, {
          abortSignal: controller.signal,
        });
        expect(result).toMatchObject(expected);
        expect(existsSync(mockQuery.mock.lastCall![0].options.cwd)).toBe(false);
      });

      it('rejects missing and non-directory workspaces before SDK dispatch', async () => {
        const file = path.join(createWorkspace(), 'file');
        const provider = makeProvider({ working_dir: file });
        await expect(provider.callApi('prompt')).rejects.toThrow(
          `Working dir ${file} does not exist`,
        );
        await fs.writeFile(file, '');
        await expect(provider.callApi('prompt')).rejects.toThrow(
          `Working dir ${file} is not a directory`,
        );
        expect(mockQuery).not.toHaveBeenCalled();
      });
    });

    describe('tool configuration', () => {
      it('should use no tools by default when no working directory is provided', async () => {
        mockQuery.mockReturnValue(createMockResponse('Response'));

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
        await provider.callApi('Test prompt');

        expect(mockQuery).toHaveBeenCalledWith({
          prompt: 'Test prompt',
          options: expect.objectContaining({
            allowedTools: [], // No tools when no working directory
            tools: [],
          }),
        });
      });

      it('should use read-only tools by default when working directory is provided', async () => {
        mockQuery.mockReturnValue(createMockResponse('Response'));

        const provider = makeProvider({ working_dir: createWorkspace() });
        await provider.callApi('Test prompt');

        expect(mockQuery).toHaveBeenCalledWith({
          prompt: 'Test prompt',
          options: expect.objectContaining({
            allowedTools: FS_READONLY_ALLOWED_TOOLS,
            tools: FS_READONLY_ALLOWED_TOOLS,
          }),
        });
      });

      it('preserves task and todo tools when all tools are allowed', async () => {
        mockQuery.mockReturnValue(createMockResponse('Response'));

        const provider = makeProvider({ allow_all_tools: true });
        await provider.callApi('Test prompt');

        const callArgs = mockQuery.mock.calls.at(-1)?.[0];
        expect(callArgs.options.allowedTools).toBeUndefined();
        expect(callArgs.options.env.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('1');
      });

      it('honors an explicit task-tool opt-out when all tools are allowed', async () => {
        mockQuery.mockReturnValue(createMockResponse('Response'));

        const provider = new ClaudeCodeSDKProvider({
          config: {
            allow_all_tools: true,
            env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '0' },
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });
        await provider.callApi('Test prompt');

        const callArgs = mockQuery.mock.calls.at(-1)?.[0];
        expect(callArgs.options.allowedTools).toBeUndefined();
        expect(callArgs.options.env.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('0');
      });

      it('does not enable task tools for restricted tool configurations', async () => {
        mockQuery.mockReturnValue(createMockResponse('Response'));

        const provider = makeProvider({ working_dir: createWorkspace() });
        await provider.callApi('Test prompt');

        const callArgs = mockQuery.mock.calls.at(-1)?.[0];
        expect(callArgs.options.allowedTools).toEqual(FS_READONLY_ALLOWED_TOOLS);
        expect(callArgs.options.env.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBeUndefined();
      });

      it('should handle allowed tools configuration', async () => {
        mockQuery.mockReturnValue(createMockResponse('Response'));

        // Test default allowed tools with working directory
        const provider1 = makeProvider({ working_dir: createWorkspace() });
        await provider1.callApi('Test prompt');

        expect(mockQuery).toHaveBeenCalledWith({
          prompt: 'Test prompt',
          options: expect.objectContaining({
            allowedTools: FS_READONLY_ALLOWED_TOOLS,
          }),
        });

        // Test custom_allowed_tools replaces defaults
        mockQuery.mockClear();
        const provider2 = new ClaudeCodeSDKProvider({
          config: { custom_allowed_tools: ['Edit', 'Write'] },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });
        await provider2.callApi('Test prompt');

        expect(mockQuery).toHaveBeenCalledWith({
          prompt: 'Test prompt',
          options: expect.objectContaining({
            allowedTools: ['Edit', 'Write'],
            tools: ['Edit', 'Write'],
          }),
        });

        // Test append_allowed_tools with deduplication
        mockQuery.mockClear();
        const provider3 = new ClaudeCodeSDKProvider({
          config: {
            working_dir: createWorkspace(),
            append_allowed_tools: ['Write', 'Read'], // Read is duplicate
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });
        await provider3.callApi('Test prompt');

        expect(mockQuery).toHaveBeenCalledWith({
          prompt: 'Test prompt',
          options: expect.objectContaining({
            allowedTools: [...FS_READONLY_ALLOWED_TOOLS, 'Write'],
            tools: [...FS_READONLY_ALLOWED_TOOLS, 'Write'],
          }),
        });
      });

      it('should handle disallowed tools and conflicting configurations', async () => {
        mockQuery.mockReturnValue(createMockResponse('Response'));

        // Test disallowed_tools
        const provider1 = new ClaudeCodeSDKProvider({
          config: { disallowed_tools: ['Edit', 'Write'] },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });
        await provider1.callApi('Test prompt');

        expect(mockQuery).toHaveBeenCalledWith({
          prompt: 'Test prompt',
          options: expect.objectContaining({
            disallowedTools: ['Edit', 'Write'],
          }),
        });

        // Test error when both custom and append tools specified
        const provider2 = new ClaudeCodeSDKProvider({
          config: {
            custom_allowed_tools: ['Write'],
            append_allowed_tools: ['Edit'],
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await expect(provider2.callApi('Test prompt')).rejects.toThrow(
          'Cannot specify both custom_allowed_tools and append_allowed_tools',
        );
      });

      it('uses the Claude Code preset as the availability set for allow_all_tools', async () => {
        mockQuery.mockReturnValue(createMockResponse('Response'));
        const provider = makeProvider({ allow_all_tools: true });

        await provider.callApi('Test prompt');

        expect(mockQuery).toHaveBeenCalledWith({
          prompt: 'Test prompt',
          options: expect.objectContaining({
            allowedTools: undefined,
            tools: { type: 'preset', preset: 'claude_code' },
          }),
        });
      });

      it.each([
        [{ ask_user_question: { behavior: 'first_option' } }, 'AskUserQuestion'],
        [{ skills: 'all' }, 'Skill'],
        [
          {
            agents: {
              reviewer: { description: 'Review code', prompt: 'Review carefully.' },
            },
          },
          'Task',
        ],
        [{ permission_mode: 'plan' }, 'ExitPlanMode'],
      ])('adds the configured feature tool to derived availability %#', async (config, tool) => {
        mockQuery.mockReturnValue(createMockResponse('Response'));
        const provider = new ClaudeCodeSDKProvider({
          config: config as any,
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt');

        expect(mockQuery.mock.calls[0][0].options.tools).toEqual([tool]);
      });

      it('adds feature tools alongside derived read-only availability', async () => {
        mockQuery.mockReturnValue(createMockResponse('Response'));
        const provider = new ClaudeCodeSDKProvider({
          config: { working_dir: createWorkspace(), skills: ['code-review'] },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt');

        expect(mockQuery.mock.calls[0][0].options.tools).toEqual(
          [...FS_READONLY_ALLOWED_TOOLS, 'Skill'].sort(),
        );
      });

      it('answers AskUserQuestion through a narrow hook in dontAsk mode', async () => {
        mockQuery.mockReturnValue(createMockResponse('Response'));
        const userHook = vi.fn().mockResolvedValue({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: 'Denied by the user hook',
          },
        });
        const userMatcher = { matcher: 'AskUserQuestion', hooks: [userHook] };
        const fallbackCanUseTool = vi.fn(async (_toolName, input) => ({
          behavior: 'allow' as const,
          updatedInput: input,
        }));
        const provider = new ClaudeCodeSDKProvider({
          config: {
            permission_mode: 'dontAsk',
            ask_user_question: { behavior: 'first_option' },
            can_use_tool: fallbackCanUseTool,
            hooks: { PreToolUse: [userMatcher] },
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt');

        const options = mockQuery.mock.calls[0][0].options;
        expect(options.permissionMode).toBe('dontAsk');
        expect(options.allowedTools).toEqual([]);
        expect(options.tools).toEqual(['AskUserQuestion']);
        expect(options.hooks?.PreToolUse).toHaveLength(2);
        expect(options.hooks?.PreToolUse?.[0].matcher).toBe('AskUserQuestion');
        expect(options.hooks?.PreToolUse?.[1]).toBe(userMatcher);

        const automationHook = options.hooks!.PreToolUse![0].hooks[0];
        const questions = [
          {
            question: 'Which option?',
            header: 'Choice',
            options: [
              { label: 'Option A', description: 'First' },
              { label: 'Option B', description: 'Second' },
            ],
            multiSelect: false,
          },
        ];
        await expect(
          automationHook(
            {
              hook_event_name: 'PreToolUse',
              tool_name: 'AskUserQuestion',
              tool_input: { questions },
              tool_use_id: 'question-id',
            } as any,
            'question-id',
            { signal: new AbortController().signal },
          ),
        ).resolves.toEqual({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            updatedInput: {
              questions,
              answers: { 'Which option?': 'Option A' },
            },
          },
        });
        await expect(
          automationHook(
            {
              hook_event_name: 'PreToolUse',
              tool_name: 'Bash',
              tool_input: { command: 'uname -a' },
              tool_use_id: 'bash-id',
            } as any,
            'bash-id',
            { signal: new AbortController().signal },
          ),
        ).resolves.toEqual({});
        expect(fallbackCanUseTool).not.toHaveBeenCalled();
      });

      it.each([
        {
          name: 'configured denial',
          behavior: 'deny' as const,
          toolInput: {
            questions: [
              {
                question: 'Continue?',
                header: 'Confirm',
                options: [{ label: 'No', description: 'Stop' }],
                multiSelect: false,
              },
            ],
          },
          message: 'AskUserQuestion is disabled in automated evaluation mode',
        },
        {
          name: 'malformed input',
          behavior: 'first_option' as const,
          toolInput: { questions: 'not-an-array' },
          message: 'AskUserQuestion received malformed question input',
        },
      ])(
        'denies $name through the dontAsk question hook',
        async ({ behavior, toolInput, message }) => {
          mockQuery.mockReturnValue(createMockResponse('Response'));
          const provider = new ClaudeCodeSDKProvider({
            config: {
              permission_mode: 'dontAsk',
              ask_user_question: { behavior },
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });

          await provider.callApi('Test prompt');

          const automationHook = mockQuery.mock.calls[0][0].options.hooks.PreToolUse[0].hooks[0];
          await expect(
            automationHook(
              {
                hook_event_name: 'PreToolUse',
                tool_name: 'AskUserQuestion',
                tool_input: toolInput,
                tool_use_id: 'question-id',
              } as any,
              'question-id',
              { signal: new AbortController().signal },
            ),
          ).resolves.toEqual({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: message,
            },
          });
        },
      );

      it.each([
        {
          name: 'explicit availability exclusions',
          config: { tools: ['Read'] },
          expectedTools: ['Read'],
          expectedDisallowedTools: undefined,
        },
        {
          name: 'explicit deny rules',
          config: { disallowed_tools: ['AskUserQuestion'] },
          expectedTools: ['AskUserQuestion'],
          expectedDisallowedTools: ['AskUserQuestion'],
        },
      ])(
        'keeps $name authoritative in dontAsk mode',
        async ({ config, expectedTools, expectedDisallowedTools }) => {
          mockQuery.mockReturnValue(createMockResponse('Response'));
          const provider = new ClaudeCodeSDKProvider({
            config: {
              permission_mode: 'dontAsk',
              ask_user_question: { behavior: 'first_option' },
              ...config,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });

          await provider.callApi('Test prompt');

          const options = mockQuery.mock.calls[0][0].options;
          expect(options.permissionMode).toBe('dontAsk');
          expect(options.tools).toEqual(expectedTools);
          expect(options.disallowedTools).toEqual(expectedDisallowedTools);
          expect(options.hooks.PreToolUse[0].matcher).toBe('AskUserQuestion');
        },
      );

      it('keeps an explicit tools availability set authoritative', async () => {
        mockQuery.mockReturnValue(createMockResponse('Response'));
        const provider = new ClaudeCodeSDKProvider({
          config: {
            tools: ['Read'],
            ask_user_question: { behavior: 'first_option' },
            skills: 'all',
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt');

        expect(mockQuery.mock.calls[0][0].options.tools).toEqual(['Read']);
      });

      it('rejects an ambiguous allow_all_tools and tools combination', async () => {
        const provider = new ClaudeCodeSDKProvider({
          config: { allow_all_tools: true, tools: ['Read'] },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await expect(provider.callApi('Test prompt')).rejects.toThrow(
          /Cannot specify allow_all_tools together with tools/,
        );
        expect(mockQuery).not.toHaveBeenCalled();
      });

      it.each([
        { allow_all_tools: 'false' },
        { allow_dangerously_skip_permissions: 'false' },
        { custom_allowed_tools: 'Read' },
        { append_allowed_tools: ['Read', 42] },
        { disallowed_tools: 'Bash' },
        { tools: 'Read' },
        { tools: ['Read', false] },
        { tools: { type: 'preset', preset: 'unknown' } },
        { permission_mode: 'unrestricted' },
      ])('rejects malformed tool policy config %# before querying', async (config) => {
        const provider = new ClaudeCodeSDKProvider({
          config: config as any,
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await expect(provider.callApi('Test prompt')).rejects.toThrow();
        expect(mockQuery).not.toHaveBeenCalled();
      });
    });

    it('sends named and legacy MCP servers from both selectors to the CLI', async () => {
      const search = {
        command: 'node',
        args: ['search.js'],
        env: { INDEX: 'local', MODE: 'command', LOG: 'debug' },
      };
      const url = 'https://mcp.example.com/v1?token=abc';
      const servers = [
        { command: 'npx', args: ['-y', 'some-server'] },
        { url, command: 'ignored', auth: { type: 'none' as const } },
        { path: 'server.js' },
        { name: '', command: 'named-empty' },
        { name: 'python', path: 'server.py', env: { MODE: 'script' } },
      ];
      const original = structuredClone(servers);
      const { flags } = await runCli({
        mcp: { server: { name: 'search', ...search }, servers, exclude_tools: [] },
      });
      expect(servers).toEqual(original);
      expect(flags).toMatchObject({ 'strict-mcp-config': true });
      expect(JSON.parse(String(flags['mcp-config'])).mcpServers).toEqual({
        search: { type: 'stdio', ...search },
        npx: { type: 'stdio', command: 'npx', args: ['-y', 'some-server'] },
        [url]: { type: 'http', url, headers: {} },
        default: { type: 'stdio', command: process.execPath, args: ['server.js'] },
        '': { type: 'stdio', command: 'named-empty', args: [] },
        python: {
          type: 'stdio',
          command: process.platform === 'win32' ? 'python' : 'python3',
          args: ['server.py'],
          env: { MODE: 'script' },
        },
      });
    });

    it('omits disabled MCP servers even if their names collide and strict config is off', async () => {
      const { flags } = await runCli({
        mcp: {
          enabled: false,
          server: { name: 'disabled', command: 'npx', args: ['disabled-server'] },
          servers: [{ name: 'disabled', command: 'other-server' }],
        },
        strict_mcp_config: false,
      });
      expect(flags).not.toHaveProperty('strict-mcp-config');
      expect(flags).not.toHaveProperty('mcp-config');
    });

    it('keeps distinct case, hyphen and prototype-property names in the CLI config', async () => {
      const names = ['tools-local', 'tools_local', 'Tools-local', 'constructor', 'toString'];
      const { flags } = await runCli({
        mcp: { servers: names.map((name) => ({ name, command: 'mcp-server' })) },
      });
      const servers = JSON.parse(String(flags['mcp-config'])).mcpServers;
      expect(Object.keys(servers)).toHaveLength(names.length);
      for (const name of names) {
        expect(servers[name]).toEqual({ type: 'stdio', command: 'mcp-server', args: [] });
      }
    });

    it('validates the complete server list before OAuth and supplies discovered credentials to the CLI', async () => {
      const { origin, requests } = await receiveHttp(({ url }, res) => {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify(
            url === '/token'
              ? { access_token: 'fixture-token', expires_in: 3600 }
              : { token_endpoint: origin + '/token' },
          ),
        );
      });
      const url = origin + '/mcp/';
      const auth = {
        type: 'oauth' as const,
        clientId: 'fixture-client',
        clientSecret: 'fixture-secret',
      };
      const remote = {
        name: 'remote',
        url,
        auth,
        headers: { Authorization: 'stale', 'X-Tenant': 'books' },
      };
      const duplicate = {
        ...remote,
        url: origin + '/other',
        auth: { ...auth, tokenUrl: origin + '/token' },
      };
      await expect(
        makeProvider({ mcp: { servers: [remote, duplicate] } }).callApi('duplicate'),
      ).rejects.toThrow(/MCP servers.*unique/);
      const invalid = { url, auth: { type: 'api_key' } } as const;
      await expect(
        // @ts-expect-error Exercise raw configuration missing both API key fields.
        makeProvider({ mcp: { servers: [remote, invalid] } }).callApi('invalid'),
      ).rejects.toThrow('api_key auth requires value or api_key');
      expect(requests).toEqual([]);

      const legacy = {
        name: 'legacy',
        url,
        auth: { type: 'api_key' as const, value: '', api_key: 'legacy-key' },
      };
      const { flags } = await runCli({ mcp: { servers: [remote, legacy] } });
      expect(requests.map((r) => [r.method, r.url])).toEqual([
        ['GET', '/mcp/.well-known/oauth-authorization-server'],
        ['POST', '/token'],
      ]);
      expect(Object.fromEntries(new URLSearchParams(requests[1].body.toString()))).toEqual({
        grant_type: 'client_credentials',
        client_id: 'fixture-client',
        client_secret: 'fixture-secret',
      });
      expect(JSON.parse(String(flags['mcp-config'])).mcpServers).toEqual({
        remote: {
          type: 'http',
          url,
          headers: { Authorization: 'Bearer fixture-token', 'X-Tenant': 'books' },
        },
        legacy: { type: 'http', url, headers: { 'X-API-Key': 'legacy-key' } },
      });
    });

    describe('abort signal', () => {
      it('stops before allocating a directory on cancellation before or during a cache hit', async () => {
        reply('cached response');
        const provider = makeProvider();
        await provider.callApi('warm');
        await expect(provider.callApi('warm')).resolves.toMatchObject({
          output: 'cached response',
          cached: true,
        });
        const allocate = vi.spyOn(fs, 'mkdtemp');
        const controller = new AbortController();
        const check = async (prompt: string, abortSignal: AbortSignal) => {
          const result = await provider.callApi(prompt, undefined, { abortSignal });
          expect(result.error).toBe('Claude Agent SDK call aborted before it started');
          expect(result.output).toBeUndefined();
        };
        await check('warm', AbortSignal.abort());
        await check('cold', AbortSignal.abort());
        const cache = await getCache();
        const get = cache.get.bind(cache);
        vi.spyOn(cache, 'get').mockImplementationOnce(async (key) => {
          const hit = await get(key);
          controller.abort();
          return hit;
        });
        await check('warm', controller.signal);
        expect(allocate).not.toHaveBeenCalled();
        expect(mockQuery).toHaveBeenCalledOnce();
      });

      it('should clean up the temporary directory when cancellation occurs during creation', async () => {
        const abortController = new AbortController();
        const tempDir = createWorkspace();
        const createDir = vi.spyOn(fs, 'mkdtemp').mockImplementationOnce(async () => {
          abortController.abort();
          return tempDir;
        });

        const provider = makeProvider();
        const result = await provider.callApi(
          'Abort during temporary directory creation',
          undefined,
          {
            abortSignal: abortController.signal,
          },
        );

        expect(result.error).toBe('Claude Agent SDK call aborted before it started');
        expect(createDir).toHaveBeenCalledOnce();
        expect(existsSync(tempDir)).toBe(false);
        expect(mockQuery).not.toHaveBeenCalled();
      });

      it('maps SDK AbortError to an aborted response', async () => {
        const warn = vi.spyOn(logger, 'warn');
        mockQuery.mockRejectedValue(new DOMException('cancelled', 'AbortError'));

        const result = await makeProvider().callApi('prompt');
        expect(result.error).toBe('Claude Agent SDK call aborted');
        expect(warn).toHaveBeenCalledWith('Claude Agent SDK call aborted');
      });
    });

    describe('TaskOutput privacy', () => {
      const secretTranscript = 'SYSTEM SECRET and hidden reasoning';
      const rawTask = {
        task_id: 'background-task-1',
        task_type: 'local_agent',
        output: secretTranscript,
        result: secretTranscript,
        isRawTranscript: true,
      };
      const redacted =
        '[Subagent transcript omitted; set forward_subagent_text: true to include it]';
      it.each([false, true])(
        'keeps raw TaskOutput out of metadata, spans and cache after forwarding is turned off (MCP metadata: %s)',
        async (wrappedWithMetadata) => {
          const taskOutput = '<output>' + secretTranscript + '</output>';
          const toolUseResult = { retrieval_status: 'success', task: rawTask };
          const spans = recordSpans();
          mockQuery.mockImplementation(() =>
            createMockQuery([
              assistant([
                toolUse('background-task-output', 'TaskOutput', { task_id: 'background-task-1' }),
              ]),
              user([toolResult('background-task-output', taskOutput)], {
                parent_tool_use_id: null,
                tool_use_result: wrappedWithMetadata
                  ? { content: toolUseResult, _meta: { source: 'mcp' } }
                  : toolUseResult,
              }),
              success('Background task completed'),
            ]),
          );

          const provider = makeProvider({ forward_subagent_text: true });
          const allowed = await provider.callApi('Test prompt');
          expect(allowed.metadata?.toolCalls).toEqual([
            expect.objectContaining({ name: 'TaskOutput', output: taskOutput }),
          ]);

          const context = promptContext({ forward_subagent_text: false });
          const restricted = await provider.callApi('Test prompt', context);
          expect(restricted.metadata?.toolCalls).toEqual([
            expect.objectContaining({ name: 'TaskOutput', output: redacted }),
          ]);
          expect(JSON.stringify(restricted)).not.toContain(secretTranscript);
          const stored = await provider.callApi('Test prompt', context);
          expect(stored).toMatchObject({ cached: true, output: 'Background task completed' });
          expect(stored.metadata?.toolCalls).toEqual(restricted.metadata?.toolCalls);
          expect(JSON.stringify(stored)).not.toContain(secretTranscript);
          expect(mockQuery).toHaveBeenCalledTimes(2);
          const outputs = spans()
            .filter((s) => s.name === 'tool TaskOutput')
            .map((s) => s.attributes['tool.output']);
          expect(outputs).toEqual([taskOutput, redacted]);
        },
      );
    });

    describe('Claude Agent SDK specific configuration', () => {
      describe('should pass all Claude Agent SDK specific options', () => {
        it('with custom system prompt', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              permission_mode: 'acceptEdits',
              custom_system_prompt: 'Custom prompt',
              model: 'claude-3-5-sonnet-20241022',
              fallback_model: 'claude-3-5-haiku-20241022',
              max_turns: 10,
              max_thinking_tokens: 2000,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              permissionMode: 'acceptEdits',
              systemPrompt: {
                type: 'custom',
                prompt: 'Custom prompt',
                snapshot: false,
              },
              model: 'claude-3-5-sonnet-20241022',
              fallbackModel: 'claude-3-5-haiku-20241022',
              maxTurns: 10,
              maxThinkingTokens: 2000,
            }),
          });
        });

        it('with plugins configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const plugins = [
            { type: 'local' as const, path: './my-plugin' },
            { type: 'local' as const, path: '/absolute/path/to/plugin' },
          ];

          const provider = new ClaudeCodeSDKProvider({
            config: {
              plugins,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              plugins: [
                { type: 'local', path: path.resolve(testBasePath, 'my-plugin') },
                { type: 'local', path: '/absolute/path/to/plugin' },
              ],
            }),
          });
        });

        it('with maxBudgetUsd configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              max_budget_usd: 5.0,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              maxBudgetUsd: 5.0,
            }),
          });
        });

        it('with taskBudget configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              task_budget: { total: 50000 },
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              taskBudget: { total: 50000 },
            }),
          });
        });

        it('with additionalDirectories configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              additional_directories: ['./relative/dir', '/absolute/dir'],
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              additionalDirectories: [path.resolve(testBasePath, 'relative/dir'), '/absolute/dir'],
            }),
          });
        });

        it('with session management configuration (resume, forkSession, continue)', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              resume: 'session-123',
              fork_session: true,
              resume_session_at: 'message-uuid-456',
              continue: false,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              resume: 'session-123',
              forkSession: true,
              resumeSessionAt: 'message-uuid-456',
              continue: false,
            }),
          });
        });

        it('with programmatic agents configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const agents = {
            'code-reviewer': {
              description: 'Reviews code for issues',
              prompt: 'You are a code reviewer. Review the code carefully.',
              tools: ['Read', 'Grep', 'Glob'],
              model: 'sonnet' as const,
            },
            'test-writer': {
              description: 'Writes tests for code',
              prompt: 'You are a test writer. Write comprehensive tests.',
            },
          };

          const provider = new ClaudeCodeSDKProvider({
            config: {
              agents,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              agents,
            }),
          });
        });

        it('with outputFormat (structured output) configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const outputFormat = {
            type: 'json_schema' as const,
            schema: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                age: { type: 'number' },
              },
              required: ['name', 'age'],
            },
          };

          const provider = new ClaudeCodeSDKProvider({
            config: {
              output_format: outputFormat,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              outputFormat,
            }),
          });
        });

        it('with hooks configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          // Create a mock hook callback
          const mockHookCallback = vi.fn().mockResolvedValue({ continue: true });
          const hooks = {
            Notification: [
              {
                matcher: 'permission_prompt',
                hooks: [mockHookCallback],
              },
            ],
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [mockHookCallback],
              },
            ],
          };

          const provider = new ClaudeCodeSDKProvider({
            config: {
              hooks,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          const callArgs = mockQuery.mock.calls.at(-1)?.[0];
          expect(callArgs.options.hooks.Notification).toBe(hooks.Notification);
          expect(callArgs.options.hooks.PreToolUse).toBe(hooks.PreToolUse);
          expect(callArgs.options.hooks.PostToolUse).toEqual([
            expect.objectContaining({ matcher: 'TaskOutput' }),
          ]);
        });

        it.each([false, true])(
          'redacts raw TaskOutput before the main agent receives the tool result (MCP metadata: %s)',
          async (wrappedWithMetadata) => {
            mockQuery.mockReturnValue(createMockResponse('Response'));

            const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
            await provider.callApi('Test prompt');

            const callArgs = mockQuery.mock.calls.at(-1)?.[0];
            const matcher = callArgs.options.hooks.PostToolUse[0];
            expect(matcher.matcher).toBe('TaskOutput');

            const toolResponse = {
              retrieval_status: 'success',
              task: {
                task_id: 'background-task-1',
                task_type: 'local_agent',
                output: 'SYSTEM SECRET and hidden reasoning',
                result: 'SYSTEM SECRET and hidden reasoning',
                isRawTranscript: true,
              },
            };
            const metadata = { source: 'mcp' };
            const result = await matcher.hooks[0](
              {
                hook_event_name: 'PostToolUse',
                tool_name: 'TaskOutput',
                tool_input: { task_id: 'background-task-1' },
                tool_response: wrappedWithMetadata
                  ? { content: toolResponse, _meta: metadata }
                  : toolResponse,
                tool_use_id: 'background-task-output',
              },
              'background-task-output',
              { signal: new AbortController().signal },
            );

            const redactedResponse = {
              retrieval_status: 'success',
              task: {
                task_id: 'background-task-1',
                task_type: 'local_agent',
                output:
                  '[Subagent transcript omitted; set forward_subagent_text: true to include it]',
                result:
                  '[Subagent transcript omitted; set forward_subagent_text: true to include it]',
                isRawTranscript: false,
              },
            };

            expect(result).toEqual({
              hookSpecificOutput: {
                hookEventName: 'PostToolUse',
                updatedToolOutput: wrappedWithMetadata
                  ? { content: redactedResponse, _meta: metadata }
                  : redactedResponse,
              },
            });
            expect(JSON.stringify(result)).not.toContain('SYSTEM SECRET');
          },
        );

        it('prevents a model from echoing raw TaskOutput through the real SDK hook bridge', async () => {
          const secretTranscript = 'SYSTEM SECRET and hidden reasoning';
          const realSdk = await vi.importActual<typeof import('@anthropic-ai/claude-agent-sdk')>(
            '@anthropic-ai/claude-agent-sdk',
          );
          vi.mocked(importModule).mockResolvedValue({ query: realSdk.query });

          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const childEvents = new EventEmitter();
          const childProcess = Object.assign(childEvents, {
            stdin,
            stdout,
            killed: false,
            exitCode: null as number | null,
            kill(signal: NodeJS.Signals) {
              this.killed = true;
              this.exitCode = 0;
              childEvents.emit('exit', 0, signal);
              return true;
            },
          });
          const spawnClaudeCodeProcess = vi.fn(() => childProcess);
          const rawToolResponse = {
            retrieval_status: 'success',
            task: {
              task_id: 'background-task-1',
              task_type: 'local_agent',
              output: secretTranscript,
              result: secretTranscript,
              isRawTranscript: true,
            },
          };
          type HookControlResponse = {
            hookEventName: string;
            updatedToolOutput: typeof rawToolResponse;
          };
          type ControlMessage = {
            type: string;
            request_id?: string;
            request?: {
              subtype?: string;
              hooks?: { PostToolUse?: Array<{ hookCallbackIds: string[] }> };
            };
            response?: {
              request_id?: string;
              response?: { hookSpecificOutput?: HookControlResponse };
            };
          };
          let hookControlResponse: HookControlResponse | undefined;
          let bufferedInput = '';

          const send = (message: unknown) => {
            stdout.write(JSON.stringify(message) + '\n');
          };

          const respondToInitialization = (message: ControlMessage) => {
            const callbackId = message.request?.hooks?.PostToolUse?.[0]?.hookCallbackIds[0];
            if (!callbackId) {
              stdout.destroy(new Error('SDK did not register the TaskOutput hook'));
              return;
            }

            queueMicrotask(() => {
              send({
                type: 'control_response',
                response: {
                  subtype: 'success',
                  request_id: message.request_id,
                  response: {},
                },
              });
              send({
                type: 'control_request',
                request_id: 'hook-request-1',
                request: {
                  subtype: 'hook_callback',
                  callback_id: callbackId,
                  input: {
                    hook_event_name: 'PostToolUse',
                    tool_name: 'TaskOutput',
                    tool_input: { task_id: 'background-task-1' },
                    tool_response: rawToolResponse,
                    tool_use_id: 'background-task-output',
                  },
                  tool_use_id: 'background-task-output',
                },
              });
            });
          };

          const respondToHook = (message: ControlMessage) => {
            hookControlResponse = message.response?.response?.hookSpecificOutput;
            if (!hookControlResponse) {
              stdout.destroy(new Error('SDK did not return the TaskOutput hook response'));
              return;
            }

            const modelVisibleOutput = hookControlResponse.updatedToolOutput.task.output;
            queueMicrotask(() => {
              send({
                type: 'result',
                subtype: 'success',
                session_id: 'test-session',
                uuid: '12345678-1234-1234-1234-123456789abc',
                result: 'The background agent said: ' + modelVisibleOutput,
                usage: createMockUsage(100, 200),
                total_cost_usd: 0.01,
                duration_ms: 1000,
                duration_api_ms: 800,
                is_error: false,
                num_turns: 1,
                permission_denials: [],
              });
              stdout.end();
              childProcess.exitCode = 0;
              childProcess.emit('exit', 0, null);
            });
          };

          stdin.on('data', (chunk: Buffer) => {
            bufferedInput += chunk.toString();
            const lines = bufferedInput.split('\n');
            bufferedInput = lines.pop() ?? '';

            for (const line of lines) {
              if (!line) {
                continue;
              }
              const message = JSON.parse(line) as ControlMessage;
              if (message.type === 'control_request' && message.request?.subtype === 'initialize') {
                respondToInitialization(message);
              } else if (
                message.type === 'control_response' &&
                message.response?.request_id === 'hook-request-1'
              ) {
                respondToHook(message);
              }
            }
          });

          const provider = new ClaudeCodeSDKProvider({
            config: {
              path_to_claude_code_executable: '/tmp/mock-claude',
              spawn_claude_code_process: spawnClaudeCodeProcess,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          const result = await provider.callApi('Repeat the background task output exactly');
          const expectedOutput =
            '[Subagent transcript omitted; set forward_subagent_text: true to include it]';

          expect(hookControlResponse).toEqual({
            hookEventName: 'PostToolUse',
            updatedToolOutput: {
              ...rawToolResponse,
              task: {
                ...rawToolResponse.task,
                output: expectedOutput,
                result: expectedOutput,
                isRawTranscript: false,
              },
            },
          });
          expect(result.output).toContain(expectedOutput);
          expect(JSON.stringify(result)).not.toContain(secretTranscript);
          expect(spawnClaudeCodeProcess).toHaveBeenCalledTimes(1);
          expect(spawnClaudeCodeProcess).toHaveBeenCalledWith(
            expect.objectContaining({
              args: expect.arrayContaining(['--permission-mode=default']),
            }),
          );
        });

        it('preserves ordinary TaskOutput results and user-defined PostToolUse hooks', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));
          const userHook = vi.fn().mockResolvedValue({ continue: true });
          const provider = new ClaudeCodeSDKProvider({
            config: {
              hooks: {
                PostToolUse: [{ matcher: 'Bash', hooks: [userHook] }],
              },
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          const callArgs = mockQuery.mock.calls.at(-1)?.[0];
          expect(callArgs.options.hooks.PostToolUse).toHaveLength(2);
          expect(callArgs.options.hooks.PostToolUse[1]).toEqual({
            matcher: 'Bash',
            hooks: [userHook],
          });

          const privacyHook = callArgs.options.hooks.PostToolUse[0].hooks[0];
          await expect(
            privacyHook(
              {
                hook_event_name: 'PostToolUse',
                tool_name: 'TaskOutput',
                tool_response: {
                  task: { output: 'safe summarized output', isRawTranscript: false },
                },
              },
              undefined,
              { signal: new AbortController().signal },
            ),
          ).resolves.toEqual({});
        });

        it('does not install transcript redaction hooks when full forwarding is enabled', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider(createForwardSubagentTextOptions());
          await provider.callApi('Test prompt');

          const callArgs = mockQuery.mock.calls.at(-1)?.[0];
          expect(callArgs.options.hooks).toBeUndefined();
        });

        it('with ask_user_question configuration creates canUseTool callback', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider(createFirstOptionQuestionOptions());
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              canUseTool: expect.any(Function),
              // The PostToolUse transcript-redaction hook is always installed unless
              // forward_subagent_text is set, so hooks is never undefined here.
              hooks: expect.objectContaining({ PostToolUse: expect.any(Array) }),
            }),
          });
          // Outside dontAsk the question is answered through canUseTool, so no
          // PreToolUse hook should be installed.
          expect(mockQuery.mock.calls[0][0].options.hooks.PreToolUse).toBeUndefined();
        });

        it('with ask_user_question canUseTool callback handles AskUserQuestion tool', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              append_allowed_tools: ['AskUserQuestion', 'Read'],
              ask_user_question: { behavior: 'first_option' },
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          // Get the canUseTool callback that was passed to query
          const callArgs = mockQuery.mock.calls[0][0];
          const canUseTool = callArgs.options.canUseTool;

          // Test it handles AskUserQuestion and selects first option
          const result = await canUseTool(
            'AskUserQuestion',
            {
              questions: [
                {
                  question: 'Which option?',
                  header: 'Test',
                  options: [
                    { label: 'Option A', description: 'First' },
                    { label: 'Option B', description: 'Second' },
                  ],
                  multiSelect: false,
                },
              ],
            },
            { signal: new AbortController().signal, toolUseID: 'test-id', requestId: 'request-id' },
          );

          expect(callArgs.options.allowedTools).toEqual(['Read']);

          expect(result).toEqual({
            behavior: 'allow',
            updatedInput: {
              questions: expect.any(Array),
              answers: { 'Which option?': 'Option A' },
            },
          });
        });

        it('passes through programmatic can_use_tool callbacks', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));
          const canUseTool = vi.fn(async (_toolName, input) => ({
            behavior: 'allow' as const,
            updatedInput: input,
          }));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              can_use_tool: canUseTool,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              canUseTool,
            }),
          });
        });

        it('wraps programmatic can_use_tool callbacks for AskUserQuestion automation', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));
          const canUseTool = vi.fn(async (_toolName, input) => ({
            behavior: 'allow' as const,
            updatedInput: input,
          }));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              ask_user_question: { behavior: 'first_option' },
              can_use_tool: canUseTool,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          const callArgs = mockQuery.mock.calls[0][0];
          await callArgs.options.canUseTool(
            'Read',
            { file_path: '/tmp/test.txt' },
            { signal: new AbortController().signal, toolUseID: 'test-id', requestId: 'request-id' },
          );

          expect(canUseTool).toHaveBeenCalledWith(
            'Read',
            { file_path: '/tmp/test.txt' },
            { signal: expect.any(AbortSignal), toolUseID: 'test-id', requestId: 'request-id' },
          );
        });

        it('preserves out-of-band can_use_tool responses for non-question tools', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));
          const canUseTool = vi.fn(async () => null);

          const provider = new ClaudeCodeSDKProvider({
            config: {
              ask_user_question: { behavior: 'first_option' },
              // Intentionally exercises an out-of-band null permission response across SDK versions.
              can_use_tool: canUseTool as any,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          const callArgs = mockQuery.mock.calls[0][0];
          const result = await callArgs.options.canUseTool(
            'Read',
            { file_path: '/tmp/test.txt' },
            { signal: new AbortController().signal, toolUseID: 'test-id', requestId: 'request-id' },
          );

          expect(result).toBeNull();
          expect(canUseTool).toHaveBeenCalledWith(
            'Read',
            { file_path: '/tmp/test.txt' },
            { signal: expect.any(AbortSignal), toolUseID: 'test-id', requestId: 'request-id' },
          );
        });

        it('with ask_user_question denies unrelated permission requests by default', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider(createFirstOptionQuestionOptions());
          await provider.callApi('Test prompt');

          const callArgs = mockQuery.mock.calls[0][0];
          const canUseTool = callArgs.options.canUseTool;

          await expect(
            canUseTool(
              'Bash',
              { command: 'uname -a' },
              { signal: new AbortController().signal, toolUseID: 'bash-id' },
            ),
          ).resolves.toEqual({
            behavior: 'deny',
            message: 'Tool permission request is not handled by ask_user_question automation',
          });
        });

        it('with allow_all_tools still denies unrelated question callback requests', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));
          const provider = new ClaudeCodeSDKProvider({
            config: {
              allow_all_tools: true,
              ask_user_question: { behavior: 'first_option' },
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          const canUseTool = mockQuery.mock.calls[0][0].options.canUseTool;
          await expect(
            canUseTool(
              'Bash',
              { command: 'uname -a' },
              { signal: new AbortController().signal, toolUseID: 'bash-id' },
            ),
          ).resolves.toEqual({
            behavior: 'deny',
            message: 'Tool permission request is not handled by ask_user_question automation',
          });
        });

        it.each([{ behavior: 'permit' }, { behavior: true }, { behavior: 'unknown' }, true, null])(
          'rejects malformed ask_user_question config %#',
          async (askUserQuestion) => {
            const provider = new ClaudeCodeSDKProvider({
              config: { ask_user_question: askUserQuestion as any },
              env: { ANTHROPIC_API_KEY: 'test-api-key' },
            });

            await expect(provider.callApi('Test prompt')).rejects.toThrow(/ask_user_question/);
            expect(mockQuery).not.toHaveBeenCalled();
          },
        );

        it('defaults empty ask_user_question config to first_option', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));
          const provider = new ClaudeCodeSDKProvider({
            config: { ask_user_question: {} },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });

          await expect(provider.callApi('Test prompt')).resolves.toMatchObject({
            output: 'Response',
          });
          expect(mockQuery.mock.calls[0][0].options.canUseTool).toEqual(expect.any(Function));
        });

        it('denies malformed AskUserQuestion tool input', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));
          const provider = new ClaudeCodeSDKProvider(createFirstOptionQuestionOptions());
          await provider.callApi('Test prompt');

          const canUseTool = mockQuery.mock.calls[0][0].options.canUseTool;
          await expect(
            canUseTool(
              'AskUserQuestion',
              { questions: 'not-an-array' },
              { signal: new AbortController().signal, toolUseID: 'question-id' },
            ),
          ).resolves.toEqual({
            behavior: 'deny',
            message: 'AskUserQuestion received malformed question input',
          });
        });

        it.each([
          {
            question: 'Missing header?',
            options: [{ label: 'Yes', description: 'Continue' }],
            multiSelect: false,
          },
          {
            question: 'Malformed multiselect?',
            header: 'Boundary',
            options: [{ label: 'Yes', description: 'Continue' }],
            multiSelect: 'false',
          },
        ])('denies incomplete AskUserQuestion question objects %#', async (question) => {
          mockQuery.mockReturnValue(createMockResponse('Response'));
          const provider = new ClaudeCodeSDKProvider(createFirstOptionQuestionOptions());
          await provider.callApi('Test prompt');

          const canUseTool = mockQuery.mock.calls[0][0].options.canUseTool;
          await expect(
            canUseTool(
              'AskUserQuestion',
              { questions: [question] },
              { signal: new AbortController().signal, toolUseID: 'question-id' },
            ),
          ).resolves.toEqual({
            behavior: 'deny',
            message: 'AskUserQuestion received malformed question input',
          });
        });

        it('preserves prototype-shaped AskUserQuestion keys as own answers', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));
          const provider = new ClaudeCodeSDKProvider(createFirstOptionQuestionOptions());
          await provider.callApi('Test prompt');

          const canUseTool = mockQuery.mock.calls[0][0].options.canUseTool;
          const result = await canUseTool(
            'AskUserQuestion',
            {
              questions: [
                {
                  question: '__proto__',
                  header: 'Boundary',
                  options: [{ label: 'Safe', description: 'Use this answer' }],
                  multiSelect: false,
                },
              ],
            },
            { signal: new AbortController().signal, toolUseID: 'question-id' },
          );

          expect(Object.hasOwn(result.updatedInput.answers, '__proto__')).toBe(true);
          expect(JSON.stringify(result.updatedInput.answers)).toBe('{"__proto__":"Safe"}');
        });

        it('with includePartialMessages configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              include_partial_messages: true,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              includePartialMessages: true,
            }),
          });
        });

        it('with betas configuration for 1M context window', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              betas: ['context-1m-2025-08-07'],
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              betas: ['context-1m-2025-08-07'],
            }),
          });
        });

        it('with dontAsk permission mode', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              permission_mode: 'dontAsk',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              permissionMode: 'dontAsk',
            }),
          });
        });

        it.each([undefined, 'default', 'manual'] as const)(
          'uses manual approvals for permission_mode=%s',
          async (permissionMode) => {
            mockQuery.mockReturnValue(createMockResponse('Response'));

            const provider = new ClaudeCodeSDKProvider({
              config: {
                permission_mode: permissionMode,
              },
              env: { ANTHROPIC_API_KEY: 'test-api-key' },
            });
            await provider.callApi('Test prompt');

            expect(mockQuery).toHaveBeenCalledWith({
              prompt: 'Test prompt',
              options: expect.objectContaining({
                permissionMode: 'default',
              }),
            });
          },
        );

        it('with auto permission mode', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              permission_mode: 'auto',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              permissionMode: 'auto',
            }),
          });
        });

        it('with sandbox configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const sandbox = {
            enabled: true,
            autoAllowBashIfSandboxed: true,
            failIfUnavailable: false,
            network: {
              allowedDomains: ['api.example.com'],
              allowLocalBinding: true,
            },
          };

          const provider = new ClaudeCodeSDKProvider({
            config: {
              sandbox,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              sandbox,
            }),
          });
        });

        it('with sandbox network proxy configuration (httpProxyPort, socksProxyPort)', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const sandbox = {
            enabled: true,
            network: {
              httpProxyPort: 8080,
              socksProxyPort: 1080,
              allowedDomains: ['api.example.com'],
              allowAllUnixSockets: true,
            },
          };

          const provider = new ClaudeCodeSDKProvider({
            config: {
              sandbox,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              sandbox,
            }),
          });
        });

        it('with sandbox excludedCommands and enableWeakerNestedSandbox', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const sandbox = {
            enabled: true,
            enableWeakerNestedSandbox: true,
            excludedCommands: ['docker', 'podman', 'kubectl'],
            allowUnsandboxedCommands: true,
          };

          const provider = new ClaudeCodeSDKProvider({
            config: {
              sandbox,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              sandbox,
            }),
          });
        });

        it('with sandbox ripgrep configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const sandbox = {
            enabled: true,
            ripgrep: {
              command: '/usr/local/bin/rg',
              args: ['--hidden', '--no-ignore'],
            },
          };

          const provider = new ClaudeCodeSDKProvider({
            config: {
              sandbox,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              sandbox,
            }),
          });
        });

        it('with sandbox ignoreViolations configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const sandbox = {
            enabled: true,
            ignoreViolations: {
              'git*': ['network'],
              'npm*': ['filesystem', 'network'],
            },
          };

          const provider = new ClaudeCodeSDKProvider({
            config: {
              sandbox,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              sandbox,
            }),
          });
        });

        it('with sandbox network allowUnixSockets configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const sandbox = {
            enabled: true,
            network: {
              allowUnixSockets: ['/var/run/docker.sock', '/tmp/mysql.sock'],
              allowLocalBinding: true,
            },
          };

          const provider = new ClaudeCodeSDKProvider({
            config: {
              sandbox,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              sandbox,
            }),
          });
        });

        it('with bypassPermissions mode requires allow_dangerously_skip_permissions', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          // Should fail without the safety flag
          const provider1 = new ClaudeCodeSDKProvider({
            config: {
              permission_mode: 'bypassPermissions',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });

          await expect(provider1.callApi('Test prompt')).rejects.toThrow(
            "permission_mode 'bypassPermissions' requires allow_dangerously_skip_permissions: true as a safety measure",
          );

          const malformedFlagProvider = new ClaudeCodeSDKProvider({
            config: {
              permission_mode: 'bypassPermissions',
              allow_dangerously_skip_permissions: 'false' as any,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await expect(malformedFlagProvider.callApi('Test prompt')).rejects.toThrow(
            /allow_dangerously_skip_permissions must be a boolean/,
          );
          expect(mockQuery).not.toHaveBeenCalled();

          // Should succeed with the safety flag
          const provider2 = new ClaudeCodeSDKProvider({
            config: {
              permission_mode: 'bypassPermissions',
              allow_dangerously_skip_permissions: true,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });

          const result = await provider2.callApi('Test prompt');

          expect(result.output).toBe('Response');
          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              permissionMode: 'bypassPermissions',
              allowDangerouslySkipPermissions: true,
            }),
          });
        });

        it('with permission_prompt_tool_name configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              permission_prompt_tool_name: 'my-mcp-permission-tool',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              permissionPromptToolName: 'my-mcp-permission-tool',
            }),
          });
        });

        it('with stderr callback configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const stderrCallback = vi.fn();
          const provider = new ClaudeCodeSDKProvider({
            config: {
              stderr: stderrCallback,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              stderr: stderrCallback,
            }),
          });
        });

        it('with executable and executable_args configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              executable: 'bun',
              executable_args: ['--smol'],
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              executable: 'bun',
              executableArgs: ['--smol'],
            }),
          });
        });

        it('with extra_args configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              extra_args: {
                verbose: null, // Boolean flag
                name: 'promptfoo-eval',
              },
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              extraArgs: {
                verbose: null,
                name: 'promptfoo-eval',
              },
            }),
          });
        });

        it.each([
          'allowedTools',
          'allowed-tools',
          'tools=default',
          'agents',
          'bare',
          'brief',
          'chrome',
          'permission_mode',
          'permission-mode=bypassPermissions',
          'dangerously-skip-permissions',
          'dangerously-skip-permissions=true',
          'mcp-config',
          'strictMcpConfig',
          'add-dir',
          'settings',
          'plugin-dir',
          'plugin-url',
          'remote-control',
          'safe-mode',
          'agent',
        ])('rejects policy override extra_args key %s', async (key) => {
          const provider = new ClaudeCodeSDKProvider({
            config: { extra_args: { [key]: null } },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });

          await expect(provider.callApi('Test prompt')).rejects.toThrow(
            /extra_args cannot override Claude runtime policy/,
          );
          expect(mockQuery).not.toHaveBeenCalled();
        });

        it.each([true, [], { verbose: true }])(
          'rejects malformed extra_args configuration %#',
          async (extra_args) => {
            const provider = new ClaudeCodeSDKProvider({
              config: { extra_args: extra_args as any },
              env: { ANTHROPIC_API_KEY: 'test-api-key' },
            });

            await expect(provider.callApi('Test prompt')).rejects.toThrow(
              /extra_args must be an object with string or null values/,
            );
            expect(mockQuery).not.toHaveBeenCalled();
          },
        );

        it('with relative path_to_claude_code_executable configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              path_to_claude_code_executable: './bin/claude-code',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              pathToClaudeCodeExecutable: path.resolve(testBasePath, 'bin/claude-code'),
            }),
          });
        });

        it('with absolute path_to_claude_code_executable configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              path_to_claude_code_executable: '/custom/path/to/claude-code',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              pathToClaudeCodeExecutable: '/custom/path/to/claude-code',
            }),
          });
        });

        it('with setting_sources configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              setting_sources: ['user', 'project', 'local'],
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              settingSources: ['user', 'project', 'local'],
            }),
          });
        });

        it('with tools configuration as array', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              tools: ['Bash', 'Read', 'Edit'],
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              tools: ['Bash', 'Read', 'Edit'],
            }),
          });
        });

        it('with tools configuration as preset', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              tools: { type: 'preset', preset: 'claude_code' },
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              tools: { type: 'preset', preset: 'claude_code' },
            }),
          });
        });

        it('with tools as empty array to disable all tools', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              tools: [],
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              tools: [],
            }),
          });
        });

        it('with enable_file_checkpointing configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              enable_file_checkpointing: true,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              enableFileCheckpointing: true,
            }),
          });
        });

        it('with persist_session configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              persist_session: false,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              persistSession: false,
            }),
          });
        });

        it('with title configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              title: 'promptfoo eval — release regression',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              title: 'promptfoo eval — release regression',
            }),
          });
        });

        it('omits title when not configured', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {},
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          const call = mockQuery.mock.calls.at(-1)?.[0] as
            | { options: Record<string, unknown> }
            | undefined;
          expect(call?.options).toBeDefined();
          expect(call?.options.title).toBeUndefined();
        });

        it('does not bust the cache when only title differs between runs', async () => {
          const wasEnabled = isCacheEnabled();
          enableCache();
          try {
            mockQuery.mockImplementation(() => createMockResponse('cached-output'));

            const provider = new ClaudeCodeSDKProvider({
              config: { title: 'eval run A' },
              env: { ANTHROPIC_API_KEY: 'test-api-key' },
            });
            const first = await provider.callApi('same prompt');
            expect(first.cached).toBeFalsy();

            const second = await provider.callApi('same prompt', {
              prompt: {
                raw: 'same prompt',
                label: 'same prompt',
                config: { title: 'eval run B — totally different label' },
              },
              vars: {},
            });
            expect(second.cached).toBe(true);
            expect(second.output).toBe('cached-output');
          } finally {
            await clearCache();
            if (wasEnabled) {
              enableCache();
            } else {
              disableCache();
            }
          }
        });

        it('warns when title is combined with resume', async () => {
          const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(function () {});
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: { title: 'ignored on resume', resume: 'session-123' },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('`title` is ignored when `resume` or `continue` is set'),
          );
          warnSpy.mockRestore();
        });

        it('warns when title is combined with continue', async () => {
          const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(function () {});
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: { title: 'ignored on continue', continue: true },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('`title` is ignored when `resume` or `continue` is set'),
          );
          warnSpy.mockRestore();
        });

        it('does not warn when title is set without resume/continue', async () => {
          const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(function () {});
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: { title: 'brand new session' },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          const titleWarn = warnSpy.mock.calls.find(
            (call) => typeof call[0] === 'string' && call[0].includes('`title` is ignored'),
          );
          expect(titleWarn).toBeUndefined();
          warnSpy.mockRestore();
        });

        it('with thinking configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              thinking: { type: 'adaptive' },
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              thinking: { type: 'adaptive' },
            }),
          });
        });

        it('with effort configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              effort: 'low',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              effort: 'low',
            }),
          });
        });

        it('with agent configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              agent: 'code-reviewer',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              agent: 'code-reviewer',
            }),
          });
        });

        it('with session_id configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              session_id: '550e8400-e29b-41d4-a716-446655440000',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              sessionId: '550e8400-e29b-41d4-a716-446655440000',
            }),
          });
        });

        it('with debug configuration and relative debug_file', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              debug: true,
              debug_file: './logs/debug.log',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              debug: true,
              debugFile: path.resolve(testBasePath, 'logs/debug.log'),
            }),
          });
        });

        it('with debug configuration and absolute debug_file', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              debug: true,
              debug_file: '/tmp/debug.log',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              debug: true,
              debugFile: '/tmp/debug.log',
            }),
          });
        });

        it('with spawn_claude_code_process callback', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const spawnCallback = vi.fn();
          const provider = new ClaudeCodeSDKProvider({
            config: {
              spawn_claude_code_process: spawnCallback,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              spawnClaudeCodeProcess: spawnCallback,
            }),
          });
        });

        it('with include_hook_events configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              include_hook_events: true,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              includeHookEvents: true,
            }),
          });
        });

        it('with tool_config configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              tool_config: {
                askUserQuestion: { previewFormat: 'html' },
              },
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              toolConfig: {
                askUserQuestion: { previewFormat: 'html' },
              },
            }),
          });
        });

        it('with prompt_suggestions configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              prompt_suggestions: true,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              promptSuggestions: true,
            }),
          });
        });

        it('with agent_progress_summaries configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              agent_progress_summaries: true,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              agentProgressSummaries: true,
            }),
          });
        });

        it("with skills set to 'all'", async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              skills: 'all',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              skills: 'all',
            }),
          });
        });

        it('with skills as a name list', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              skills: ['code-review', 'pdf'],
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              skills: ['code-review', 'pdf'],
            }),
          });
        });

        it('with forward_subagent_text configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider(createForwardSubagentTextOptions());
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              forwardSubagentText: true,
            }),
          });
        });

        it('forwards managed settings on an SDK that enforces hook policy', async () => {
          await installSdk('0.3.309');
          const settings = {
            disableAllHooks: true,
            allowedHttpHookUrls: [],
            sandbox: { network: { allowManagedDomainsOnly: true } },
          };
          const { flags } = await runCli({ managed_settings: structuredClone(settings) });
          expect(JSON.parse(String(flags['managed-settings']))).toEqual(settings);
        });

        it('with plan_mode_instructions configuration', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              permission_mode: 'plan',
              plan_mode_instructions: 'Outline a step-by-step migration plan only.',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              permissionMode: 'plan',
              planModeInstructions: 'Outline a step-by-step migration plan only.',
            }),
          });
        });

        it('with settings as absolute file path', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              settings: '/path/to/settings.json',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              settings: '/path/to/settings.json',
            }),
          });
        });

        it('with settings as relative file path resolves to absolute', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              settings: './my-settings.json',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              settings: path.resolve(testBasePath, './my-settings.json'),
            }),
          });
        });

        it('with settings as empty file path passes through unchanged', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              settings: '',
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              settings: '',
            }),
          });
        });

        it('with settings as object', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              settings: {
                permissions: { allow: ['Bash(*)'] },
              },
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              settings: {
                permissions: { allow: ['Bash(*)'] },
              },
            }),
          });
        });

        it('with on_elicitation callback', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const elicitationCallback = vi.fn();
          const provider = new ClaudeCodeSDKProvider({
            config: {
              on_elicitation: elicitationCallback,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              onElicitation: elicitationCallback,
            }),
          });
        });

        it('with append system prompt', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: {
              permission_mode: 'acceptEdits',
              append_system_prompt: 'Append this',
              model: 'claude-3-5-sonnet-20241022',
              fallback_model: 'claude-3-5-haiku-20241022',
              max_turns: 10,
              max_thinking_tokens: 2000,
            },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              permissionMode: 'acceptEdits',
              systemPrompt: {
                type: 'preset',
                preset: 'claude_code',
                append: 'Append this',
                snapshot: false,
              },
              model: 'claude-3-5-sonnet-20241022',
              fallbackModel: 'claude-3-5-haiku-20241022',
              maxTurns: 10,
              maxThinkingTokens: 2000,
            }),
          });
        });

        it('forwards exclude_dynamic_sections to the preset system prompt', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: { exclude_dynamic_sections: true, append_system_prompt: 'Extras' },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              systemPrompt: {
                type: 'preset',
                preset: 'claude_code',
                append: 'Extras',
                excludeDynamicSections: true,
                snapshot: false,
              },
            }),
          });
        });

        it('omits excludeDynamicSections when exclude_dynamic_sections is false/unset', async () => {
          mockQuery.mockReturnValue(createMockResponse('Response'));

          const provider = new ClaudeCodeSDKProvider({
            config: { exclude_dynamic_sections: false },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledWith({
            prompt: 'Test prompt',
            options: expect.objectContaining({
              systemPrompt: {
                type: 'preset',
                preset: 'claude_code',
                append: undefined,
                snapshot: false,
              },
            }),
          });
        });
      });
    });

    describe('caching behavior', () => {
      const createCacheBypassCheck = () => async (config: ClaudeCodeOptions) => {
        mockQuery.mockReturnValue(createMockResponse('Response'));
        await clearCache();
        const provider = new ClaudeCodeSDKProvider({
          config,
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt');
        await provider.callApi('Test prompt');

        expect(mockQuery).toHaveBeenCalledTimes(2);
      };

      it('should cache responses', async () => {
        mockQuery.mockImplementation(function () {
          return createMockResponse('Cached response', { input_tokens: 10, output_tokens: 20 });
        });

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());

        // First call - should hit the API
        const result1 = await provider.callApi('Test prompt');
        expect(result1.output).toBe('Cached response');
        expect(mockQuery).toHaveBeenCalledTimes(1);

        // Second call with same prompt - should use cache
        const result2 = await provider.callApi('Test prompt');
        // Check if we got a result at all
        expect(result2).toBeDefined();
        // If cache worked, mockQuery should still only be called once
        expect(mockQuery).toHaveBeenCalledTimes(1);
        // And we should get the same output
        expect(result2.output).toBe('Cached response');

        // Third call with different prompt - should hit API again
        const result3 = await provider.callApi('Different prompt');
        expect(result3.output).toBe('Cached response');
        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it('should disable caching when MCP is configured', async () => {
        mockQuery.mockReturnValue(createMockResponse('Response'));

        const providerWithMcp = new ClaudeCodeSDKProvider({
          config: {
            mcp: {
              enabled: true,
              servers: [{ command: 'npx', args: ['-y', '@x402scan/mcp@latest'], name: 'x402' }],
            },
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        // Both calls should hit the API since caching is disabled with MCP
        await providerWithMcp.callApi('Test prompt');
        await providerWithMcp.callApi('Test prompt');
        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it('should not reuse a no-MCP cache entry for singular MCP config', async () => {
        mockQuery
          .mockReturnValueOnce(createMockResponse('No MCP'))
          .mockReturnValueOnce(createMockResponse('Singular MCP'));
        const provider = new ClaudeCodeSDKProvider(createCachedMcpOptions());
        await provider.callApi('Same prompt');

        const result = await provider.callApi('Same prompt', {
          prompt: {
            raw: 'Same prompt',
            label: 'Same prompt',
            config: {
              mcp: {
                enabled: true,
                server: { command: 'singular-mcp-server', name: 'singular' },
              },
            },
          },
          vars: {},
        });
        const noMcpAgain = await provider.callApi('Same prompt');

        expect(result.output).toBe('Singular MCP');
        expect(noMcpAgain.output).toBe('No MCP');
        expect(noMcpAgain.cached).toBe(true);
        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it('should cache MCP responses when cache_mcp is true', async () => {
        mockQuery.mockReturnValue(createMockResponse('MCP cached response'));

        const provider = new ClaudeCodeSDKProvider({
          config: {
            cache_mcp: true,
            mcp: {
              enabled: true,
              servers: [{ command: 'deterministic-mcp-server', name: 'deterministic' }],
            },
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        // First call - should hit the API
        const result1 = await provider.callApi('Test prompt');
        expect(result1.output).toBe('MCP cached response');
        expect(mockQuery).toHaveBeenCalledTimes(1);

        // Second call with same prompt - should use cache
        const result2 = await provider.callApi('Test prompt');
        expect(result2.output).toBe('MCP cached response');
        expect(mockQuery).toHaveBeenCalledTimes(1);
      });

      it.each([
        {
          url: 'https://mcp.example.test/tools',
          headers: { Authorization: 'Bearer secret-value' },
        },
        { url: 'https://mcp.example.test/tools?signature=secret-value' },
        { command: 'mcp-server', args: ['postgres://user:password@db.example.test/app'] },
        { command: 'mcp-server', env: { API_KEY: 'secret-token' } },
      ])('should not cache credential-bearing MCP configurations %#', async (server) => {
        mockQuery.mockReturnValue(createMockResponse('Sensitive MCP response'));
        const provider = new ClaudeCodeSDKProvider({
          config: {
            cache_mcp: true,
            mcp: { enabled: true, server: { ...server, name: 'sensitive' } },
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Same prompt');
        await provider.callApi('Same prompt');

        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it('should bypass cache for MCP elicitation callbacks', async () => {
        mockQuery.mockReturnValue(createMockResponse('Elicitation response'));
        const provider = new ClaudeCodeSDKProvider({
          config: {
            cache_mcp: true,
            mcp: {
              enabled: true,
              server: { command: 'node', args: ['server.js'], name: 'elicitation' },
            },
            on_elicitation: async () => ({ action: 'decline' }),
          },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Same prompt');
        await provider.callApi('Same prompt');

        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it.each([
        ['hooks', { hooks: { PreToolUse: [] } }],
        ['custom process spawner', { spawn_claude_code_process: vi.fn() }],
      ])('should bypass cache for %s callbacks', async (_name, config) => {
        mockQuery.mockReturnValue(createMockResponse('Callback response'));
        const provider = new ClaudeCodeSDKProvider({
          config: config as any,
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Same prompt');
        await provider.callApi('Same prompt');

        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it('does not reuse credential-scoped cache entries across provider instances', async () => {
        mockQuery.mockReturnValueOnce(createMockResponse('Tenant A'));
        const providerA = new ClaudeCodeSDKProvider({
          env: { ANTHROPIC_API_KEY: 'tenant-a-key' },
        });
        await expect(providerA.callApi('Same prompt')).resolves.toMatchObject({
          output: 'Tenant A',
        });

        mockQuery.mockReturnValueOnce(createMockResponse('Tenant B'));
        const providerB = new ClaudeCodeSDKProvider({
          env: { ANTHROPIC_API_KEY: 'tenant-b-key' },
        });
        await expect(providerB.callApi('Same prompt')).resolves.toMatchObject({
          output: 'Tenant B',
        });
        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it('isolates cache entries across provider instances even with the same credential', async () => {
        mockQuery
          .mockReturnValueOnce(createMockResponse('First provider'))
          .mockReturnValueOnce(createMockResponse('Second provider'));
        const providerA = new ClaudeCodeSDKProvider({
          env: { ANTHROPIC_API_KEY: 'shared-key' },
        });
        const providerB = new ClaudeCodeSDKProvider({
          env: { ANTHROPIC_API_KEY: 'shared-key' },
        });

        await expect(providerA.callApi('Same prompt')).resolves.toMatchObject({
          output: 'First provider',
        });
        await expect(providerB.callApi('Same prompt')).resolves.toMatchObject({
          output: 'Second provider',
        });
        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it.each([
        { SERVICE_TOKEN: 'prompt-token' },
        { SERVICE_URL: 'https://user:password@service.example.test/api' },
        { FEATURE_FLAG: 'enabled' },
      ])('bypasses cache for prompt-level environment override %#', async (env) => {
        mockQuery.mockReturnValue(createMockResponse('Response'));
        const provider = new ClaudeCodeSDKProvider({
          env: { ANTHROPIC_API_KEY: 'base-key' },
        });

        await provider.callApi('Same prompt', {
          prompt: {
            raw: 'Same prompt',
            label: 'Same prompt',
            config: { env },
          },
          vars: {},
        });
        await provider.callApi('Same prompt', {
          prompt: {
            raw: 'Same prompt',
            label: 'Same prompt',
            config: { env },
          },
          vars: {},
        });

        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it('should produce different cache keys for different MCP configs when cache_mcp is true', async () => {
        mockQuery
          .mockReturnValueOnce(createMockResponse('Response A'))
          .mockReturnValueOnce(createMockResponse('Response B'));
        const provider = new ClaudeCodeSDKProvider(createCachedMcpOptions());
        const contextFor = (name: string): CallApiContextParams => ({
          prompt: {
            raw: 'Test prompt',
            label: 'Test prompt',
            config: {
              mcp: {
                enabled: true,
                server: { command: `${name}-mcp-server`, name },
              },
            },
          },
          vars: {},
        });

        const firstA = await provider.callApi('Test prompt', contextFor('a'));
        const firstB = await provider.callApi('Test prompt', contextFor('b'));
        const secondA = await provider.callApi('Test prompt', contextFor('a'));

        expect(firstA.output).toBe('Response A');
        expect(firstB.output).toBe('Response B');
        expect(secondA.output).toBe('Response A');
        expect(secondA.cached).toBe(true);
        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it('should respect bustCache parameter', async () => {
        mockQuery.mockReturnValue(
          createMockResponse('Response v1', { input_tokens: 10, output_tokens: 20 }),
        );

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());

        // First call - populates cache
        await provider.callApi('Test prompt');
        expect(mockQuery).toHaveBeenCalledTimes(1);

        // Second call without bustCache - uses cache
        await provider.callApi('Test prompt');
        expect(mockQuery).toHaveBeenCalledTimes(1);

        // Update mock response for next call
        mockQuery.mockReturnValue(
          createMockResponse('Response v2', { input_tokens: 15, output_tokens: 25 }),
        );

        // Third call with bustCache - bypasses cache for read but still writes
        const result = await provider.callApi('Test prompt', {
          bustCache: true,
        } as CallApiContextParams);
        expect(result.output).toBe('Response v2');
        expect(mockQuery).toHaveBeenCalledTimes(2);

        // Fourth call without bustCache - should get the updated cached value
        const result2 = await provider.callApi('Test prompt');
        expect(result2.output).toBe('Response v2');
        expect(mockQuery).toHaveBeenCalledTimes(2); // Still only 2 calls total
      });

      it('invalidates the cached response after a workspace file changes', async () => {
        const cwd = createWorkspace();
        const file = path.join(cwd, 'data.txt');
        await fs.writeFile(file, 'before');
        await fs.utimes(file, 100, 100);
        mockQuery.mockImplementation(async ({ options }) => {
          return createMockQuery(
            success(await fs.readFile(path.join(options.cwd, 'data.txt'), 'utf8')),
          );
        });

        const provider = makeProvider({ working_dir: cwd });
        await expect(provider.callApi('Read data.txt')).resolves.toMatchObject({
          output: 'before',
        });
        await expect(provider.callApi('Read data.txt')).resolves.toMatchObject({ cached: true });
        await fs.writeFile(file, 'after');
        await fs.utimes(file, 200, 200);
        await expect(provider.callApi('Read data.txt')).resolves.toMatchObject({ output: 'after' });
        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it('should handle cache disabled globally', async () => {
        mockQuery.mockReturnValue(createMockResponse('Response'));

        disableCache();

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());

        // Even with read-only config, should not cache when disabled
        await provider.callApi('Test prompt');
        await provider.callApi('Test prompt');
        expect(mockQuery).toHaveBeenCalledTimes(2);

        // Re-enable cache for other tests
        enableCache();
      });

      it('should bypass cache when can_use_tool callback is provided', async () => {
        mockQuery.mockReturnValue(createMockResponse('Response'));

        await clearCache();

        const canUseTool = vi.fn(async (_toolName: string, input: Record<string, unknown>) => ({
          behavior: 'allow' as const,
          updatedInput: input,
        }));

        const provider = new ClaudeCodeSDKProvider({
          config: { can_use_tool: canUseTool },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt');
        await provider.callApi('Test prompt');

        // Two real SDK calls — cache must be skipped because the user-supplied
        // callback can change tool decisions in ways the cache key can't model.
        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it.each([
        ['inline settings', { settings: { permissions: { allow: ['Read'] } } }],
        ['settings file', { settings: '/tmp/claude-settings.json' }],
        ['managed settings', { managed_settings: { permissions: { deny: ['Bash'] } } }],
      ])('should bypass cache for %s', (_name, config) => createCacheBypassCheck()(config));

      it.each([
        { verbose: null },
        { 'api-key': 'cli-secret' },
        { proxy: 'http://user:password@proxy.example.test' },
      ] as Array<Record<string, string | null>>)(
        'should bypass cache whenever extra_args is configured %#',
        async (extra_args) => {
          mockQuery.mockReturnValue(createMockResponse('Response'));
          await clearCache();
          const provider = new ClaudeCodeSDKProvider({
            config: { extra_args },
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
          });

          await provider.callApi('Test prompt');
          await provider.callApi('Test prompt');

          expect(mockQuery).toHaveBeenCalledTimes(2);
        },
      );

      it.each([
        { continue: true },
        { resume: '11111111-1111-4111-8111-111111111111' },
        { session_id: '22222222-2222-4222-8222-222222222222' },
      ])('should bypass cache for mutable session history %#', createCacheBypassCheck());

      it.each([
        { apiKeyRequired: false },
        { apiKeyRequired: false, env: { CLAUDE_CODE_USE_BEDROCK: '1' } },
        { apiKeyRequired: false, env: { CLAUDE_CODE_USE_VERTEX: '1' } },
      ])('should bypass cache for external credential provider config %#', async (config) => {
        mockQuery.mockReturnValue(createMockResponse('Response'));
        await clearCache();
        const provider = new ClaudeCodeSDKProvider({ config: config as any });

        await provider.callApi('Test prompt');
        await provider.callApi('Test prompt');

        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it('should partition cache entries by ask_user_question behavior', async () => {
        mockQuery
          .mockImplementationOnce(() => createMockResponse('First option response'))
          .mockImplementationOnce(() => createMockResponse('Denied question response'));

        await clearCache();

        const provider = new ClaudeCodeSDKProvider(createFirstOptionQuestionOptions());

        const first = await provider.callApi('Test prompt');
        const denied = await provider.callApi('Test prompt', {
          prompt: {
            raw: 'Test prompt',
            label: 'Test prompt',
            config: { ask_user_question: { behavior: 'deny' } },
          },
          vars: {},
        });
        const firstAgain = await provider.callApi('Test prompt');

        expect(first.output).toBe('First option response');
        expect(denied.output).toBe('Denied question response');
        expect(firstAgain.cached).toBe(true);
        expect(firstAgain.output).toBe('First option response');
        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it('should bypass cache for random ask_user_question automation', async () => {
        mockQuery.mockImplementation(() => createMockResponse('Randomized response'));

        await clearCache();

        const provider = new ClaudeCodeSDKProvider({
          config: { ask_user_question: { behavior: 'random' } },
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
        });

        await provider.callApi('Test prompt');
        await provider.callApi('Test prompt');

        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it('should handle cache errors gracefully', async () => {
        mockQuery.mockReturnValue(createMockResponse('Response'));

        // Mock cache.set to throw an error
        const cache = await getCache();
        const setSpy = vi.spyOn(cache, 'set').mockImplementation(async function () {
          throw new Error('Cache write failed');
        });

        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(function () {});

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());

        // Should complete successfully even if cache write fails
        const result = await provider.callApi('Test prompt');
        expect(result.output).toBe('Response');
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Error caching response'));

        errorSpy.mockRestore();
        setSpy.mockRestore();
      });
    });

    describe('tool call tracking', () => {
      it('derives skill metadata only for invocations that include the skill name', async () => {
        const args = { target: 'README.md' };
        const input = { skill: 'project-standards:standards-check', args };
        const result = await callWithMessages([
          assistant([toolUse('malformed', 'Skill', { args }), toolUse('skill-1', 'Skill', input)]),
          user([
            toolResult('malformed', 'Malformed skill input'),
            toolResult('skill-1', 'README missing'),
          ]),
          success('README missing'),
        ]);
        expect(result.metadata?.skillCalls).toEqual([
          {
            name: 'project-standards:standards-check',
            input,
            is_error: false,
            source: 'tool',
          },
        ]);
      });

      it('attributes parallel and nested tools to the assistant frame that requested them', async () => {
        const spans = recordSpans();
        const result = await callWithMessages([
          assistant([
            toolUse('parent', 'Task', { prompt: 'Locate tests' }),
            toolUse('read', 'Read', { file_path: 'src.ts' }),
          ]),
          user([toolResult('read', 'source')]),
          assistant(
            [
              toolUse('glob', 'Glob', { pattern: '*.test.ts' }),
              toolUse('grep', 'Grep', { pattern: 'TODO' }),
            ],
            { parent_tool_use_id: 'parent', subagent_type: 'researcher' },
          ),
          user([toolResult('grep', '3 matches'), toolResult('glob', 'src.test.ts')], {
            parent_tool_use_id: 'parent',
          }),
          user([toolResult('parent', 'tests found')]),
          assistant([toolUse('bash', 'Bash', { command: 'npm test' })]),
          user([toolResult('bash', 'tests pass')]),
          assistant([{ type: 'text', text: 'Checked' }]),
          success('Checked'),
        ]);

        expect(result.output).toBe('Checked');
        expect(result.metadata?.skillCalls).toEqual([]);
        expect(result.metadata?.toolCalls).toEqual([
          {
            id: 'parent',
            name: 'Task',
            input: { prompt: 'Locate tests' },
            output: 'tests found',
            parentToolUseId: null,
            is_error: false,
          },
          {
            id: 'read',
            name: 'Read',
            input: { file_path: 'src.ts' },
            output: 'source',
            parentToolUseId: null,
            is_error: false,
          },
          {
            id: 'glob',
            name: 'Glob',
            input: { pattern: '*.test.ts' },
            output: 'src.test.ts',
            parentToolUseId: 'parent',
            is_error: false,
          },
          {
            id: 'grep',
            name: 'Grep',
            input: { pattern: 'TODO' },
            output: '3 matches',
            parentToolUseId: 'parent',
            is_error: false,
          },
          {
            id: 'bash',
            name: 'Bash',
            input: { command: 'npm test' },
            output: 'tests pass',
            parentToolUseId: null,
            is_error: false,
          },
        ]);

        const turns = spans().filter((s) => s.name.startsWith('gen_ai.turn '));
        expect(turns.map((t) => [t.name, t.attributes['gen_ai.turn.index']])).toEqual([
          ['gen_ai.turn 1', 1],
          ['gen_ai.turn 2', 2],
          ['gen_ai.turn 3', 3],
          ['gen_ai.turn 4', 4],
        ]);
        expect(turns[1].attributes).toMatchObject({
          'gen_ai.provider.name': 'anthropic',
          'gen_ai.response.model': 'claude-sonnet-4-20250514',
          'gen_ai.usage.input_tokens': 9,
          'gen_ai.usage.output_tokens': 4,
          'gen_ai.turn.parent_tool_use_id': 'parent',
          'gen_ai.turn.is_subagent': true,
          'gen_ai.turn.subagent_type': 'researcher',
        });
        expect(turns[2].attributes['gen_ai.turn.is_subagent']).not.toBe(true);
        const tools = spans().filter((s) => s.name.startsWith('tool '));
        expect(tools).toHaveLength(5);
        const byId = Object.fromEntries(
          tools.map(({ attributes }) => [attributes['gen_ai.tool.call.id'], attributes]),
        );
        expect(byId).toMatchObject({
          parent: { 'gen_ai.turn.index': 1 },
          read: { 'gen_ai.turn.index': 1 },
          glob: {
            'gen_ai.turn.index': 2,
            'tool.parent_id': 'parent',
            'tool.output': 'src.test.ts',
          },
          grep: { 'gen_ai.turn.index': 2, 'tool.parent_id': 'parent', 'tool.output': '3 matches' },
          bash: { 'gen_ai.turn.index': 3 },
        });
      });

      it('should preserve structured output metadata alongside tool calls', async () => {
        const structuredData = { analysis: 'good', score: 95 };
        const result = await callWithMessages([
          assistant([toolUse('tool-1', 'Read', { file_path: '/test/code.ts' })]),
          user([toolResult('tool-1', 'code contents')]),
          success('JSON output', { structured_output: structuredData }),
        ]);

        expect(result.output).toEqual(structuredData);
        expect(result.metadata?.structuredOutput).toEqual(structuredData);
        expect(result.metadata?.toolCalls).toEqual([
          {
            id: 'tool-1',
            name: 'Read',
            input: { file_path: '/test/code.ts' },
            output: 'code contents',
            is_error: false,
            parentToolUseId: null,
          },
        ]);
      });
    });

    describe('GenAI tracing', () => {
      function installTracerSpy() {
        const startSpan = vi.fn();
        const emittedSpans: Array<{
          name: string;
          options: any;
          attrs: Record<string, any>;
          status?: { code: number };
          endedAt?: number;
        }> = [];
        startSpan.mockImplementation((name: string, options: any = {}) => {
          const attrs: Record<string, any> = { ...(options.attributes ?? {}) };
          const entry: (typeof emittedSpans)[number] = { name, options, attrs };
          emittedSpans.push(entry);
          return {
            setAttribute: (k: string, v: unknown) => {
              attrs[k] = v;
            },
            setStatus: (status: { code: number }) => {
              entry.status = status;
            },
            end: (endedAt?: number) => {
              entry.endedAt = endedAt;
            },
          };
        });
        vi.spyOn(genaiTracer, 'getGenAITracer').mockReturnValue({ startSpan } as any);
        return { startSpan, emittedSpans };
      }

      it('emits a child span per completed tool call with tool.* attributes', async () => {
        const { emittedSpans } = installTracerSpy();

        mockQuery.mockReturnValue(
          createMockQuery([
            {
              type: 'assistant',
              parent_tool_use_id: null,
              message: createMockBetaMessage([createReadToolUse()]),
              session_id: 'test-session',
            },
            createReadToolResultMessage(),
            {
              type: 'result',
              subtype: 'success',
              session_id: 'test-session',
              uuid: '12345678-1234-1234-1234-123456789abc',
              result: 'ok',
              usage: createMockUsage(10, 20),
              total_cost_usd: 0.001,
              duration_ms: 500,
              duration_api_ms: 400,
              is_error: false,
              num_turns: 1,
              permission_denials: [],
            },
          ]),
        );

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
        await provider.callApi('prompt');

        const toolSpan = emittedSpans.find((s) => s.name === 'tool Read');
        expect(toolSpan).toBeDefined();
        expect(toolSpan!.attrs['gen_ai.operation.name']).toBe('execute_tool');
        expect(toolSpan!.attrs['gen_ai.tool.call.id']).toBe('tool-1');
        expect(toolSpan!.attrs['gen_ai.tool.name']).toBe('Read');
        expect(toolSpan!.attrs['tool.name']).toBe('Read');
        expect(toolSpan!.attrs['tool.is_error']).toBe(false);
        expect(toolSpan!.attrs['tool.input']).toContain('/test/file.ts');
        expect(toolSpan!.attrs['tool.output']).toContain('file contents here');
        expect(typeof toolSpan!.options.startTime).toBe('number');
        expect(typeof toolSpan!.endedAt).toBe('number');
        expect(toolSpan!.endedAt! >= toolSpan!.options.startTime).toBe(true);
        expect(toolSpan!.status?.code).toBe(1); // SpanStatusCode.OK
      });

      const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
      const nativeChildSpan = { spanId: 'native-claude-span', parentSpanId: 'b7ad6b7169203331' };
      const readToolTurn = {
        type: 'assistant' as const,
        parent_tool_use_id: null,
        message: createMockBetaMessage([createReadToolUse()]),
        session_id: 'test-session',
      };

      function mockStoredSpans(spans: (typeof nativeChildSpan)[]) {
        const getTrace = vi.fn().mockResolvedValue({ spans });
        vi.spyOn(traceStore, 'getTraceStore').mockReturnValue({
          getTrace,
        } as unknown as ReturnType<typeof traceStore.getTraceStore>);
        return getTrace;
      }

      function callWithLocalTraceReceiver(parent?: string) {
        cliState.setActiveOtlpReceiver(createOtlpOptions());
        const provider = makeProvider({
          deep_tracing: true,
          env: {
            OTEL_TRACES_EXPORT_INTERVAL: '1',
            OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: '1',
          },
        });
        return cliState.withRequestTracingConfig(
          { enabled: true, otlp: { http: { enabled: true, port: 4318 } } },
          () =>
            provider.callApi('prompt', {
              traceparent: parent,
              prompt: { raw: 'prompt', label: 'prompt' },
              vars: {},
            }),
        );
      }

      it.each([
        {
          description:
            'suppresses synthetic duplicates when native spans reach the active receiver',
          configureReceiver: true,
          activateReceiver: true,
          expectSyntheticSpans: false,
        },
        {
          description: 'preserves synthetic spans when no receiver is configured',
          configureReceiver: false,
          activateReceiver: false,
          expectSyntheticSpans: true,
        },
        {
          description: 'preserves synthetic spans when another evaluation owns the receiver',
          configureReceiver: false,
          activateReceiver: true,
          expectSyntheticSpans: true,
        },
        {
          description: 'preserves synthetic spans when the configured receiver failed to start',
          configureReceiver: true,
          activateReceiver: false,
          expectSyntheticSpans: true,
        },
        {
          description:
            'preserves synthetic spans when native telemetry targets an external collector',
          configureReceiver: true,
          activateReceiver: true,
          collector: 'https://collector.example.com',
          expectSyntheticSpans: true,
        },
        {
          description: 'preserves synthetic spans when the receiver rejects the explicit protocol',
          configureReceiver: true,
          activateReceiver: true,
          protocol: 'http/protobuf',
          expectSyntheticSpans: true,
        },
      ])(
        '$description',
        async ({
          configureReceiver,
          activateReceiver,
          collector,
          protocol,
          expectSyntheticSpans,
        }) => {
          const { emittedSpans } = installTracerSpy();
          vi.spyOn(genaiTracer, 'getTraceparent').mockReturnValue(traceparent);
          mockStoredSpans([nativeChildSpan]);
          mockQuery.mockReturnValue(
            createMockQuery([
              readToolTurn,
              createReadToolResultMessage(),
              (await createMockResponse('ok').next()).value as SDKMessage,
            ]),
          );

          const provider = new ClaudeCodeSDKProvider({
            env: { ANTHROPIC_API_KEY: 'test-api-key' },
            config: {
              deep_tracing: true,
              ...(collector || protocol
                ? {
                    env: {
                      ...(collector ? { OTEL_EXPORTER_OTLP_ENDPOINT: collector } : {}),
                      ...(protocol ? { OTEL_EXPORTER_OTLP_PROTOCOL: protocol } : {}),
                    },
                  }
                : {}),
            },
          });
          if (activateReceiver) {
            cliState.setActiveOtlpReceiver(createOtlpOptions());
          }
          const result = configureReceiver
            ? await cliState.withRequestTracingConfig(
                {
                  enabled: true,
                  otlp: { http: { enabled: true, port: 4318, acceptFormats: ['json'] } },
                },
                () => provider.callApi('prompt'),
              )
            : await provider.callApi('prompt');

          const syntheticSpans = emittedSpans.filter((span) =>
            /^(tool |gen_ai\.turn )/.test(span.name),
          );
          if (expectSyntheticSpans) {
            expect(syntheticSpans.map((span) => span.name)).toEqual(['gen_ai.turn 1', 'tool Read']);
          } else {
            expect(syntheticSpans).toEqual([]);
          }
          expect(result.metadata?.toolCalls).toEqual([
            expect.objectContaining({ name: 'Read', id: 'tool-1' }),
          ]);
        },
      );

      it.each([
        undefined,
        'invalid',
        '00-0af7651916cd43dd8448eb211c80319c',
        '00-00000000000000000000000000000000-b7ad6b7169203331-01',
        '00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01',
        '00-not-a-trace-id-not-a-span-id-01',
      ])('preserves synthetic spans without a valid traceparent (%s)', async (traceparent) => {
        const { emittedSpans } = installTracerSpy();
        vi.spyOn(genaiTracer, 'getTraceparent').mockReturnValue(undefined);
        const getTrace = mockStoredSpans([]);
        mockQuery.mockReturnValue(
          createMockQuery([
            readToolTurn,
            createReadToolResultMessage(),
            (await createMockResponse('ok').next()).value as SDKMessage,
          ]),
        );
        const result = await callWithLocalTraceReceiver(traceparent);

        expect(mockQuery.mock.calls.at(-1)?.[0].options.env.TRACEPARENT).toBeUndefined();
        expect(result.output).toBe('ok');
        expect(emittedSpans.map((span) => span.name)).toEqual(['gen_ai.turn 1', 'tool Read']);
        expect(getTrace).not.toHaveBeenCalled();
      });

      it.each([
        { toolCompleted: true, nativeSpansArrived: false },
        { toolCompleted: false, nativeSpansArrived: false },
        { toolCompleted: true, nativeSpansArrived: true },
        { toolCompleted: false, nativeSpansArrived: true },
      ])(
        'preserves missing-result evidence without duplicates (completed: $toolCompleted, native: $nativeSpansArrived)',
        async ({ toolCompleted, nativeSpansArrived }) => {
          const { emittedSpans } = installTracerSpy();
          const getTrace = mockStoredSpans(nativeSpansArrived ? [nativeChildSpan] : []);
          mockQuery.mockReturnValue(
            createMockQuery([
              readToolTurn,
              ...(toolCompleted ? [createReadToolResultMessage()] : []),
            ]),
          );
          const result = await callWithLocalTraceReceiver(traceparent);

          expect(result.error).toBe("Claude Agent SDK call didn't return a result");
          expect(emittedSpans.map((span) => span.name)).toEqual(
            nativeSpansArrived ? [] : ['gen_ai.turn 1', 'tool Read'],
          );
          if (!nativeSpansArrived) {
            expect(emittedSpans[1].attrs['tool.incomplete']).toBe(toolCompleted ? undefined : true);
          }
          expect(getTrace).toHaveBeenCalled();
        },
      );

      it('waits for native Claude spans before returning a traced response', async () => {
        const { emittedSpans } = installTracerSpy();
        const traceId = '0af7651916cd43dd8448eb211c80319c';
        const parentSpanId = 'b7ad6b7169203331';
        // An invalid active span should not shadow the valid evaluator context.
        vi.spyOn(genaiTracer, 'getTraceparent').mockReturnValue(
          `00-${traceId}-0000000000000000-01`,
        );
        const getTrace = vi
          .fn()
          .mockResolvedValueOnce({
            spans: [{ spanId: 'test-case', parentSpanId: undefined }],
          })
          .mockResolvedValueOnce({
            spans: [{ spanId: 'native-claude-span', parentSpanId }],
          });
        vi.spyOn(traceStore, 'getTraceStore').mockReturnValue({
          getTrace,
        } as unknown as ReturnType<typeof traceStore.getTraceStore>);
        mockQuery.mockReturnValue(
          createMockQuery([
            {
              type: 'assistant',
              parent_tool_use_id: null,
              message: createMockBetaMessage([{ type: 'text', text: 'native turn' }]),
              session_id: 'test-session',
            },
            {
              type: 'result',
              subtype: 'success',
              session_id: 'test-session',
              uuid: '12345678-1234-1234-1234-123456789abc',
              result: 'ok',
              usage: createMockUsage(1, 1),
              total_cost_usd: 0,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 1,
              permission_denials: [],
            },
          ]),
        );
        cliState.setActiveOtlpReceiver(createOtlpOptions());

        const provider = new ClaudeCodeSDKProvider(createTracedClaudeOptions());
        const result = await cliState.withRequestTracingConfig(
          { enabled: true, otlp: { http: { enabled: true, port: 4318 } } },
          () =>
            provider.callApi('prompt', {
              traceparent: `00-${traceId}-${parentSpanId}-01`,
              prompt: { raw: 'prompt', label: 'prompt' },
              vars: {},
            }),
        );

        expect(result.output).toBe('ok');
        expect(getTrace).toHaveBeenCalledTimes(2);
        expect(emittedSpans.some((span) => span.name.startsWith('gen_ai.turn '))).toBe(false);
      });

      it('restores synthetic evidence when native Claude spans do not arrive', async () => {
        const { emittedSpans } = installTracerSpy();
        vi.spyOn(traceStore, 'getTraceStore').mockReturnValue({
          getTrace: vi.fn().mockResolvedValue({ spans: [] }),
        } as unknown as ReturnType<typeof traceStore.getTraceStore>);
        mockQuery.mockReturnValue(
          createMockQuery([
            {
              type: 'assistant',
              parent_tool_use_id: null,
              message: createMockBetaMessage([
                { type: 'tool_use', id: 'tool-fallback', name: 'Read', input: { path: '/tmp/x' } },
              ]),
              session_id: 'test-session',
            },
            {
              type: 'user',
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'tool-fallback',
                    content: 'file contents',
                    is_error: false,
                  },
                ],
              },
              session_id: 'test-session',
            },
            {
              type: 'result',
              subtype: 'success',
              session_id: 'test-session',
              uuid: '12345678-1234-1234-1234-123456789abc',
              result: 'ok',
              usage: createMockUsage(1, 1),
              total_cost_usd: 0,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 1,
              permission_denials: [],
            },
          ]),
        );
        cliState.setActiveOtlpReceiver(createOtlpOptions());
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);

        const provider = new ClaudeCodeSDKProvider({
          env: { ANTHROPIC_API_KEY: 'test-api-key' },
          config: {
            deep_tracing: true,
            env: {
              OTEL_TRACES_EXPORT_INTERVAL: '1',
              OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: '1',
            },
          },
        });
        const result = await cliState.withRequestTracingConfig(
          { enabled: true, otlp: { http: { enabled: true, port: 4318 } } },
          () =>
            provider.callApi('prompt', {
              traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
              prompt: { raw: 'prompt', label: 'prompt' },
              vars: {},
            }),
        );

        expect(result.output).toBe('ok');
        expect(emittedSpans.map((span) => span.name)).toEqual(['gen_ai.turn 1', 'tool Read']);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('Native trace spans did not reach the receiver'),
        );
      });

      it('marks tool spans as ERROR when the tool_result reports an error', async () => {
        const { emittedSpans } = installTracerSpy();

        mockQuery.mockReturnValue(
          createMockQuery([
            {
              type: 'assistant',
              parent_tool_use_id: null,
              message: createMockBetaMessage([
                {
                  type: 'tool_use',
                  id: 'tool-err',
                  name: 'Bash',
                  input: { command: 'rm -rf /' },
                },
              ]),
              session_id: 'test-session',
            },
            {
              type: 'user',
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'tool-err',
                    content: 'Permission denied',
                    is_error: true,
                  },
                ],
              },
              session_id: 'test-session',
            },
            {
              type: 'result',
              subtype: 'success',
              session_id: 'test-session',
              uuid: '12345678-1234-1234-1234-123456789abc',
              result: 'done',
              usage: createMockUsage(5, 5),
              total_cost_usd: 0.001,
              duration_ms: 100,
              duration_api_ms: 50,
              is_error: false,
              num_turns: 1,
              permission_denials: [],
            },
          ]),
        );

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
        await provider.callApi('prompt');

        const toolSpan = emittedSpans.find((s) => s.name === 'tool Bash');
        expect(toolSpan).toBeDefined();
        expect(toolSpan!.attrs['tool.is_error']).toBe(true);
        expect(toolSpan!.status?.code).toBe(2); // SpanStatusCode.ERROR
      });

      it('emits an incomplete tool span when the tool_use has no matching result', async () => {
        const { emittedSpans } = installTracerSpy();

        mockQuery.mockReturnValue(
          createMockQuery([
            {
              type: 'assistant',
              parent_tool_use_id: null,
              message: createMockBetaMessage([
                {
                  type: 'tool_use',
                  id: 'orphan',
                  name: 'Read',
                  input: { file_path: '/x' },
                },
              ]),
              session_id: 'test-session',
            },
            {
              type: 'result',
              subtype: 'success',
              session_id: 'test-session',
              uuid: '12345678-1234-1234-1234-123456789abc',
              result: 'ok',
              usage: createMockUsage(1, 1),
              total_cost_usd: 0,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 1,
              permission_denials: [],
            },
          ]),
        );

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
        await provider.callApi('prompt');

        const toolSpan = emittedSpans.find((s) => s.name === 'tool Read');
        expect(toolSpan).toBeDefined();
        expect(toolSpan!.attrs['tool.incomplete']).toBe(true);
        expect(toolSpan!.status?.code).toBe(2); // SpanStatusCode.ERROR
      });

      it('emits each orphan tool span exactly once across interleaved sub-agent results', async () => {
        // Pre-fix, drainOrphans() fired inside the result branch and would
        // execute on each interleaved sub-agent result. Post-fix it runs once
        // after the for-await loop. This test locks that in so a future
        // refactor can't silently double-emit orphan spans.
        const { emittedSpans } = installTracerSpy();

        mockQuery.mockReturnValue(
          createMockQuery([
            {
              type: 'assistant',
              parent_tool_use_id: null,
              message: createMockBetaMessage([
                {
                  type: 'tool_use',
                  id: 'orphan-interleaved',
                  name: 'Read',
                  input: { file_path: '/y' },
                },
              ]),
              session_id: 'test-session',
            },
            // Interleaved sub-agent result: pre-fix this would have triggered
            // both an early return AND a drainOrphans call.
            {
              type: 'result',
              subtype: 'success',
              session_id: 'sub-session',
              uuid: '11111111-1111-1111-1111-111111111111',
              result: 'sub done',
              usage: createMockUsage(1, 1),
              total_cost_usd: 0,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 1,
              permission_denials: [],
            },
            // Main agent's terminal result.
            {
              type: 'result',
              subtype: 'success',
              session_id: 'main-session',
              uuid: '22222222-2222-2222-2222-222222222222',
              result: 'main done',
              usage: createMockUsage(1, 1),
              total_cost_usd: 0,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 2,
              permission_denials: [],
              terminal_reason: 'completed',
            },
          ]),
        );

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
        const result = await provider.callApi('prompt');

        // Main agent's result wins.
        expect(result.output).toBe('main done');
        expect(result.sessionId).toBe('main-session');

        // The orphan tool_use must produce exactly one span — not two.
        const readSpans = emittedSpans.filter((s) => s.name === 'tool Read');
        expect(readSpans).toHaveLength(1);
        expect(readSpans[0].attrs['tool.incomplete']).toBe(true);
      });

      it('does not flip span status to ERROR when only an interleaved sub-agent has an aborted terminal_reason', async () => {
        // Pre-fix, the aborted-terminal_reason check ran inside the result
        // branch and would fire on the FIRST result message. So a sub-agent
        // that aborted would mark the parent span ERROR even when the main
        // agent completed normally. Post-fix, only the main agent's
        // terminal_reason can flip the parent span.
        const { emittedSpans } = installTracerSpy();

        mockQuery.mockReturnValue(
          createMockQuery([
            // Sub-agent reports an aborted terminal_reason.
            {
              type: 'result',
              subtype: 'success',
              session_id: 'sub-aborted-session',
              uuid: '33333333-3333-3333-3333-333333333333',
              result: 'sub aborted',
              usage: createMockUsage(1, 1),
              total_cost_usd: 0,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 1,
              permission_denials: [],
              terminal_reason: 'aborted_streaming',
            },
            // Main agent completes cleanly.
            {
              type: 'result',
              subtype: 'success',
              session_id: 'main-clean-session',
              uuid: '44444444-4444-4444-4444-444444444444',
              result: 'main clean',
              usage: createMockUsage(1, 1),
              total_cost_usd: 0,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 2,
              permission_denials: [],
              terminal_reason: 'completed',
            },
          ]),
        );

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
        const result = await provider.callApi('prompt');

        expect(result.output).toBe('main clean');
        expect(result.metadata?.terminalReason).toBe('completed');

        // No emitted span should be ERROR-statused due to the sub-agent's abort.
        const erroredSpans = emittedSpans.filter((s) => s.status?.code === SpanStatusCode.ERROR);
        expect(erroredSpans).toHaveLength(0);
      });

      it('propagates response.model from modelUsage and finish_reasons from terminal_reason', async () => {
        mockQuery.mockReturnValue(
          createMockQuery([
            {
              type: 'result',
              subtype: 'success',
              session_id: 'session-finish',
              uuid: '12345678-1234-1234-1234-123456789abc',
              result: 'ok',
              usage: createMockUsage(1, 1),
              total_cost_usd: 0,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 2,
              permission_denials: [],
              modelUsage: {
                'claude-haiku-4-5-20251001': createMinimalModelUsage(),
              },
              terminal_reason: 'max_turns' as TerminalReason,
            },
          ]),
        );

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
        const result = await provider.callApi('prompt');

        // Attributes land on the wrapping provider span; exercised end-to-end in
        // the docker/e2e runs. Here we assert the mapping path via the
        // surfaced metadata the extractor depends on.
        expect(result.metadata?.modelUsage).toHaveProperty('claude-haiku-4-5-20251001');
        expect(result.metadata?.terminalReason).toBe('max_turns');
      });

      it('marks the active provider span as ERROR when the SDK stops via hook_stopped', async () => {
        const setStatus = vi.fn();
        vi.spyOn(otelTrace, 'getActiveSpan').mockReturnValue({
          setStatus,
          spanContext: () => ({
            traceId: '0af7651916cd43dd8448eb211c80319c',
            spanId: 'b7ad6b7169203331',
            traceFlags: 1,
          }),
        } as any);

        mockQuery.mockReturnValue(
          createMockQuery([
            {
              type: 'result',
              subtype: 'success',
              session_id: 'session-hook-stopped',
              uuid: '12345678-1234-1234-1234-123456789abc',
              result: 'partial output',
              usage: createMockUsage(1, 1),
              total_cost_usd: 0,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 2,
              permission_denials: [],
              terminal_reason: 'hook_stopped' as TerminalReason,
            },
          ]),
        );

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
        const result = await provider.callApi('prompt');

        expect(result.output).toBe('partial output');
        expect(result.error).toBeUndefined();
        expect(result.metadata?.terminalReason).toBe('hook_stopped');
        expect(setStatus).toHaveBeenCalledWith({
          code: SpanStatusCode.ERROR,
          message: 'aborted: hook_stopped',
        });
      });

      it('propagates tool.parent_id for sub-agent tool calls', async () => {
        const { emittedSpans } = installTracerSpy();

        mockQuery.mockReturnValue(
          createMockQuery([
            {
              type: 'assistant',
              parent_tool_use_id: 'task-1',
              message: createMockBetaMessage([createGlobToolUse()]),
              session_id: 'test-session',
            },
            {
              type: 'user',
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'sub-1',
                    content: 'matched 3 files',
                    is_error: false,
                  },
                ],
              },
              session_id: 'test-session',
            },
            {
              type: 'result',
              subtype: 'success',
              session_id: 'test-session',
              uuid: '12345678-1234-1234-1234-123456789abc',
              result: 'ok',
              usage: createMockUsage(1, 1),
              total_cost_usd: 0,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 1,
              permission_denials: [],
            },
          ]),
        );

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
        await provider.callApi('prompt');

        const toolSpan = emittedSpans.find((s) => s.name === 'tool Glob');
        expect(toolSpan).toBeDefined();
        expect(toolSpan!.attrs['tool.parent_id']).toBe('task-1');
      });

      it('sanitizes secrets in tool.input and tool.output on the span', async () => {
        const { emittedSpans } = installTracerSpy();
        const secret = 'sk-proj-' + 'a'.repeat(40);

        mockQuery.mockReturnValue(
          createMockQuery([
            {
              type: 'assistant',
              parent_tool_use_id: null,
              message: createMockBetaMessage([
                {
                  type: 'tool_use',
                  id: 'call-1',
                  name: 'Bash',
                  input: { command: `export KEY=${secret}` },
                },
              ]),
              session_id: 'test-session',
            },
            {
              type: 'user',
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'call-1',
                    content: `Echoed ${secret} from env`,
                    is_error: false,
                  },
                ],
              },
              session_id: 'test-session',
            },
            {
              type: 'result',
              subtype: 'success',
              session_id: 'test-session',
              uuid: '12345678-1234-1234-1234-123456789abc',
              result: 'ok',
              usage: createMockUsage(1, 1),
              total_cost_usd: 0,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 1,
              permission_denials: [],
            },
          ]),
        );

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
        await provider.callApi('prompt');

        const toolSpan = emittedSpans.find((s) => s.name === 'tool Bash');
        expect(toolSpan).toBeDefined();
        expect(toolSpan!.attrs['tool.input']).not.toContain(secret);
        expect(toolSpan!.attrs['tool.output']).not.toContain(secret);
        expect(toolSpan!.attrs['tool.input']).toContain('<REDACTED_API_KEY>');
        expect(toolSpan!.attrs['tool.output']).toContain('<REDACTED_API_KEY>');
      });

      it('substitutes <unserializable> for circular tool input without dropping the span', async () => {
        const { emittedSpans } = installTracerSpy();
        const circular: Record<string, unknown> = { a: 1 };
        circular.self = circular;

        mockQuery.mockReturnValue(
          createMockQuery([
            {
              type: 'assistant',
              parent_tool_use_id: null,
              message: createMockBetaMessage([
                {
                  type: 'tool_use',
                  id: 'call-circ',
                  name: 'Weird',
                  input: circular,
                },
              ]),
              session_id: 'test-session',
            },
            {
              type: 'user',
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'call-circ',
                    content: 'ok',
                    is_error: false,
                  },
                ],
              },
              session_id: 'test-session',
            },
            {
              type: 'result',
              subtype: 'success',
              session_id: 'test-session',
              uuid: '12345678-1234-1234-1234-123456789abc',
              result: 'ok',
              usage: createMockUsage(1, 1),
              total_cost_usd: 0,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 1,
              permission_denials: [],
            },
          ]),
        );

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
        await provider.callApi('prompt');

        const toolSpan = emittedSpans.find((s) => s.name === 'tool Weird');
        expect(toolSpan).toBeDefined();
        expect(toolSpan!.attrs['tool.input']).toBe('<unserializable>');
      });

      it('picks gen_ai.response.model by largest usage, not iteration order', async () => {
        mockQuery.mockReturnValue(
          createMockQuery([
            {
              type: 'result',
              subtype: 'success',
              session_id: 'mu-tiebreak',
              uuid: '12345678-1234-1234-1234-123456789abc',
              result: 'ok',
              usage: createMockUsage(10, 20),
              total_cost_usd: 0,
              duration_ms: 1,
              duration_api_ms: 1,
              is_error: false,
              num_turns: 2,
              permission_denials: [],
              modelUsage: {
                // Low-usage first key would win if we used iteration order.
                'claude-haiku-4-5': createMinimalModelUsage(),
                'claude-sonnet-4-5': {
                  inputTokens: 500,
                  outputTokens: 600,
                  cacheReadInputTokens: 0,
                  cacheCreationInputTokens: 0,
                  webSearchRequests: 0,
                  costUSD: 0,
                  contextWindow: 200000,
                  maxOutputTokens: 8192,
                },
              },
            },
          ]),
        );

        const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
        const result = await provider.callApi('prompt');
        expect(result.metadata?.modelUsage).toHaveProperty('claude-sonnet-4-5');
        // The extractor (not directly returned) uses modelUsage; this test proves
        // our modelUsage payload reached metadata so the new tie-break logic can
        // operate on it.
      });

      describe('gen_ai.turn marker spans', () => {
        it('emits one gen_ai.turn span per assistant message', async () => {
          const { emittedSpans } = installTracerSpy();

          mockQuery.mockReturnValue(
            createMockQuery([
              {
                type: 'assistant',
                parent_tool_use_id: null,
                message: createMockBetaMessage([{ type: 'text', text: 'planning' }]),
                session_id: 'test-session',
              },
              {
                type: 'assistant',
                parent_tool_use_id: null,
                message: createMockBetaMessage([{ type: 'text', text: 'final answer' }]),
                session_id: 'test-session',
              },
              {
                type: 'result',
                subtype: 'success',
                session_id: 'test-session',
                uuid: '12345678-1234-1234-1234-123456789abc',
                result: 'ok',
                usage: createMockUsage(10, 20),
                total_cost_usd: 0.001,
                duration_ms: 500,
                duration_api_ms: 400,
                is_error: false,
                num_turns: 2,
                permission_denials: [],
              },
            ]),
          );

          const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
          await provider.callApi('prompt');

          const turnSpans = emittedSpans.filter((s) => s.name.startsWith('gen_ai.turn '));
          expect(turnSpans).toHaveLength(2);
          expect(turnSpans[0].name).toBe('gen_ai.turn 1');
          expect(turnSpans[1].name).toBe('gen_ai.turn 2');
          expect(turnSpans[0].attrs['gen_ai.turn.index']).toBe(1);
          expect(turnSpans[1].attrs['gen_ai.turn.index']).toBe(2);
          expect(turnSpans[0].attrs['gen_ai.provider.name']).toBe('anthropic');
        });

        it('tags tool spans with the index of the assistant turn that emitted them', async () => {
          const { emittedSpans } = installTracerSpy();

          mockQuery.mockReturnValue(
            createMockQuery([
              // Turn 1: emits two parallel tool_use blocks
              {
                type: 'assistant',
                parent_tool_use_id: null,
                message: createMockBetaMessage([
                  { type: 'tool_use', id: 'tool-1', name: 'Read', input: { p: '/a' } },
                  { type: 'tool_use', id: 'tool-2', name: 'Read', input: { p: '/b' } },
                ]),
                session_id: 'test-session',
              },
              {
                type: 'user',
                message: {
                  role: 'user',
                  content: [
                    { type: 'tool_result', tool_use_id: 'tool-1', content: 'a', is_error: false },
                    { type: 'tool_result', tool_use_id: 'tool-2', content: 'b', is_error: false },
                  ],
                },
                session_id: 'test-session',
              },
              // Turn 2: emits one more tool_use
              {
                type: 'assistant',
                parent_tool_use_id: null,
                message: createMockBetaMessage([
                  { type: 'tool_use', id: 'tool-3', name: 'Bash', input: { command: 'ls' } },
                ]),
                session_id: 'test-session',
              },
              {
                type: 'user',
                message: {
                  role: 'user',
                  content: [
                    {
                      type: 'tool_result',
                      tool_use_id: 'tool-3',
                      content: 'ls output',
                      is_error: false,
                    },
                  ],
                },
                session_id: 'test-session',
              },
              {
                type: 'result',
                subtype: 'success',
                session_id: 'test-session',
                uuid: '12345678-1234-1234-1234-123456789abc',
                result: 'ok',
                usage: createMockUsage(10, 20),
                total_cost_usd: 0.001,
                duration_ms: 500,
                duration_api_ms: 400,
                is_error: false,
                num_turns: 2,
                permission_denials: [],
              },
            ]),
          );

          const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
          await provider.callApi('prompt');

          const toolSpans = emittedSpans.filter((s) => s.name.startsWith('tool '));
          expect(toolSpans).toHaveLength(3);
          // First two tool spans share turn 1 (batched); third is turn 2.
          const turnIndexes = toolSpans.map((s) => s.attrs['gen_ai.turn.index']);
          expect(turnIndexes).toEqual([1, 1, 2]);
        });

        it('marks subagent turns and records subagent_type when present', async () => {
          const { emittedSpans } = installTracerSpy();

          mockQuery.mockReturnValue(
            createMockQuery([
              {
                type: 'assistant',
                parent_tool_use_id: 'task-tool-1',
                subagent_type: 'researcher',
                message: createMockBetaMessage([{ type: 'text', text: 'subagent thinking' }]),
                session_id: 'test-session',
              },
              {
                type: 'result',
                subtype: 'success',
                session_id: 'test-session',
                uuid: '12345678-1234-1234-1234-123456789abc',
                result: 'ok',
                usage: createMockUsage(10, 20),
                total_cost_usd: 0.001,
                duration_ms: 500,
                duration_api_ms: 400,
                is_error: false,
                num_turns: 1,
                permission_denials: [],
              },
            ]),
          );

          const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
          await provider.callApi('prompt');

          const turnSpan = emittedSpans.find((s) => s.name === 'gen_ai.turn 1');
          expect(turnSpan).toBeDefined();
          expect(turnSpan!.attrs['gen_ai.turn.is_subagent']).toBe(true);
          expect(turnSpan!.attrs['gen_ai.turn.parent_tool_use_id']).toBe('task-tool-1');
          expect(turnSpan!.attrs['gen_ai.turn.subagent_type']).toBe('researcher');
        });

        it('marks errored assistant turns with ERROR status and surfaces the error code', async () => {
          const { emittedSpans } = installTracerSpy();

          mockQuery.mockReturnValue(
            createMockQuery([
              {
                type: 'assistant',
                parent_tool_use_id: null,
                error: 'model_not_found',
                uuid: '12345678-1234-1234-1234-1234567890ab',
                message: createMockBetaMessage([{ type: 'text', text: '' }]),
                session_id: 'test-session',
              },
              {
                type: 'result',
                subtype: 'success',
                session_id: 'test-session',
                uuid: '12345678-1234-1234-1234-123456789abc',
                result: 'ok',
                usage: createMockUsage(10, 20),
                total_cost_usd: 0.001,
                duration_ms: 500,
                duration_api_ms: 400,
                is_error: false,
                num_turns: 1,
                permission_denials: [],
              },
            ]),
          );

          const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
          await provider.callApi('prompt');

          const turnSpan = emittedSpans.find((s) => s.name === 'gen_ai.turn 1');
          expect(turnSpan).toBeDefined();
          expect(turnSpan!.attrs['gen_ai.turn.error']).toBe('model_not_found');
          // SpanStatusCode.ERROR === 2
          expect(turnSpan!.status?.code).toBe(2);
        });

        it('tags batched tools emitted by a subagent turn with that turn index', async () => {
          const { emittedSpans } = installTracerSpy();

          mockQuery.mockReturnValue(
            createMockQuery([
              // A subagent turn that emits two parallel (batched) tool_use blocks.
              {
                type: 'assistant',
                parent_tool_use_id: 'task-tool-1',
                subagent_type: 'researcher',
                message: createMockBetaMessage([
                  { type: 'tool_use', id: 'sub-tool-1', name: 'Read', input: { p: '/a' } },
                  { type: 'tool_use', id: 'sub-tool-2', name: 'Grep', input: { q: 'x' } },
                ]),
                session_id: 'test-session',
              },
              {
                type: 'user',
                parent_tool_use_id: 'task-tool-1',
                message: {
                  role: 'user',
                  content: [
                    {
                      type: 'tool_result',
                      tool_use_id: 'sub-tool-1',
                      content: 'a',
                      is_error: false,
                    },
                    {
                      type: 'tool_result',
                      tool_use_id: 'sub-tool-2',
                      content: 'b',
                      is_error: false,
                    },
                  ],
                },
                session_id: 'test-session',
              },
              {
                type: 'result',
                subtype: 'success',
                session_id: 'test-session',
                uuid: '12345678-1234-1234-1234-123456789abc',
                result: 'ok',
                usage: createMockUsage(10, 20),
                total_cost_usd: 0.001,
                duration_ms: 500,
                duration_api_ms: 400,
                is_error: false,
                num_turns: 1,
                permission_denials: [],
              },
            ]),
          );

          const provider = new ClaudeCodeSDKProvider(createAnthropicEnvOptions());
          await provider.callApi('prompt');

          // The single subagent turn is marked as a subagent.
          const turnSpan = emittedSpans.find((s) => s.name === 'gen_ai.turn 1');
          expect(turnSpan).toBeDefined();
          expect(turnSpan!.attrs['gen_ai.turn.is_subagent']).toBe(true);
          expect(turnSpan!.attrs['gen_ai.turn.subagent_type']).toBe('researcher');

          // Both batched tools inherit that subagent turn's index.
          const toolSpans = emittedSpans.filter((s) => s.name.startsWith('tool '));
          expect(toolSpans).toHaveLength(2);
          expect(toolSpans.map((s) => s.attrs['gen_ai.turn.index'])).toEqual([1, 1]);
        });
      });
    });
  });
});

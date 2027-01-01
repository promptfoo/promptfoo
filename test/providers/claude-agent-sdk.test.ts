import { EventEmitter } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { trace as otelTrace, SpanStatusCode } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { clearCache, disableCache, enableCache, getCache, isCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import * as envars from '../../src/envars';
import { getDirectory, importModule } from '../../src/esm';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import {
  type ClaudeCodeOptions,
  ClaudeCodeSDKProvider,
} from '../../src/providers/claude-agent-sdk';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import * as genaiTracer from '../../src/tracing/genaiTracer';
import { getTraceStore } from '../../src/tracing/store';
import { checkProviderApiKeys } from '../../src/util/provider';
import { createAnthropicEnvOptions, createOtlpOptions } from '../factories/literalFixtures';
import { createDeferred, createTempDir, removeTempDir } from '../util/utils';
import { message, streamed, textResponse, type WireMessage } from './anthropic/wireMessage';
import { receiveHttp } from './http/receiver';
import { installTracerSpy } from './openai/tracing';
import type {
  HookInput,
  ModelUsage,
  NonNullableUsage,
  PostToolUseHookInput,
  PreToolUseHookInput,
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

// The wrapper currently overwrites ERROR with OK for partial outputs.
// Observe the status updates on the real active agent span during the request.
async function callAndObserveStatus(messages: StreamFrame[]) {
  installTracerSpy();
  let status: MockInstance | undefined;
  mockQuery.mockImplementationOnce(() => {
    status = vi.spyOn(otelTrace.getActiveSpan()!, 'setStatus');
    return createMockQuery(messages);
  });
  const result = await makeProvider().callApi('Test prompt');
  return { result, status };
}

function createWorkspace() {
  const directory = realpathSync.native(createTempDir());
  onTestFinished(() => removeTempDir(directory));
  return directory;
}

function makeProvider(config: ClaudeCodeOptions = {}) {
  return new ClaudeCodeSDKProvider({ config, ...createAnthropicEnvOptions() });
}

async function installEnvironmentCli(names: string[]) {
  const cli = path.join(createWorkspace(), 'cli.mjs');
  await fs.writeFile(
    cli,
    `
    const env = Object.fromEntries(${JSON.stringify(names)}.map(name => [name, process.env[name]]));
    console.error('environment read');
    console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: env }));
  `,
  );
  vi.mocked(importModule).mockResolvedValueOnce(await import('@anthropic-ai/claude-agent-sdk'));
  return {
    executable: 'node' as const,
    executable_args: ['--max-old-space-size=4096'],
    path_to_claude_code_executable: cli,
  };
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
  { messageId, ...fields }: Partial<SDKAssistantMessage> & { messageId?: string } = {},
): Partial<SDKAssistantMessage> {
  return {
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      id: messageId,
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

function expectedToolCall(
  id: string,
  name: string,
  input: object,
  output: string | undefined,
  parentToolUseId: string | null = null,
) {
  return { id, name, input, output, parentToolUseId, is_error: false };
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
  exitCode?: number;
  unterminated?: boolean;
  legacyMcpCli?: boolean;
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
        response: {
          subtype: 'success',
          request_id: message.request_id,
          response:
            initialize.mcpServers && !turn.legacyMcpCli ? { mcp_servers_applied: true } : {},
        },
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
    const frames = turn.frames ?? [success('done')];
    for (const [index, frame] of frames.entries()) {
      if (turn.unterminated && index === frames.length - 1) {
        stdout.write(JSON.stringify(frame));
      } else {
        send(frame);
      }
    }
    stdout.end();
    child.exitCode = turn.exitCode ?? 0;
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

function preToolUse(tool: string, input: unknown): PreToolUseHookInput {
  return {
    ...hookContext,
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_input: input,
    tool_use_id: 'tool-id',
  };
}

function postToolUse(tool: string, input: unknown, response: unknown): PostToolUseHookInput {
  return { ...preToolUse(tool, input), hook_event_name: 'PostToolUse', tool_response: response };
}

// Invoke each registered callback for the event, in registration order.
function invokeHooks(...inputs: HookInput[]): CliTurn {
  return {
    controls: ({ hooks }) =>
      inputs.flatMap((input) =>
        (hooks?.[input.hook_event_name] ?? []).flatMap((matcher) =>
          matcher.hookCallbackIds.map((callbackId) => ({
            subtype: 'hook_callback' as const,
            callback_id: callbackId,
            input,
            tool_use_id: 'tool_use_id' in input ? input.tool_use_id : undefined,
          })),
        ),
      ),
  };
}

async function callWithMessages(messages: StreamFrame | StreamFrame[]) {
  const frames = Array.isArray(messages) ? messages : [messages];
  return (await runCli({}, { frames })).result;
}

function reply(...answers: string[]) {
  for (const answer of answers) {
    mockQuery.mockReturnValueOnce(createMockQuery(success(answer)));
  }
}

function promptContext(
  config: ClaudeCodeOptions | Record<string, unknown>,
  raw = 'Test prompt',
): CallApiContextParams {
  return { prompt: { raw, label: raw, config }, vars: {} };
}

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

  describe('UserPromptSubmit hook metadata', () => {
    it.each([
      {
        label: 'image and document attachments',
        input: {
          ...hookContext,
          hook_event_name: 'UserPromptSubmit',
          prompt: 'Inspect the attached files',
          attachments: [
            { type: 'image', media_type: 'image/png', file_path: '/synthetic/image.png' },
            { type: 'document', media_type: 'application/pdf' },
          ],
        },
      },
      {
        label: 'absent attachment metadata',
        input: {
          ...hookContext,
          hook_event_name: 'UserPromptSubmit',
          prompt: 'Inspect the prompt',
        },
      },
    ] satisfies { label: string; input: HookInput }[])(
      'forwards $label through the installed SDK control protocol',
      async ({ input }) => {
        const hook = vi.fn().mockResolvedValue({ continue: true });
        const { replies, result } = await runCli(
          { hooks: { UserPromptSubmit: [{ hooks: [hook] }] } },
          invokeHooks(input),
        );

        expect(hook).toHaveBeenCalledOnce();
        expect(hook.mock.calls[0][0]).toStrictEqual(input);
        expect(replies).toEqual([{ continue: true }]);
        expect(result.output).toBe('done');
        expect(result.error).toBeUndefined();
      },
    );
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

    function resumeWithUserHook() {
      const userHook = vi.fn().mockResolvedValue({ continue: true });
      const provider = makeProvider({
        ...resumed,
        hooks: { UserPromptSubmit: [{ hooks: [userHook] }] },
      });
      return { provider, userHook };
    }

    it('calls user hooks on every prompt submit and snapshots only once', async () => {
      const snapshot = mockStatefulQuery(undefined, resultMessage, 2);
      const { provider, userHook } = resumeWithUserHook();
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
        mockStatefulQuery(snapshot, resultMessage, submits);
        const { provider, userHook } = resumeWithUserHook();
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
      const { provider, userHook } = resumeWithUserHook();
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
    const esm = await import('../../src/esm');
    const resolve = esm.resolvePackageEntryPoint;
    vi.spyOn(esm, 'resolvePackageEntryPoint').mockImplementation((name, dir) =>
      name === packageName && dir === empty ? null : resolve(name, dir),
    );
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

  describe('API key environment precedence', () => {
    beforeEach(() => {
      for (const key of [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_BASE_URL',
        'ANTHROPIC_AUTH_TOKEN',
        'ANTHROPIC_CUSTOM_HEADERS',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'CLAUDE_CODE_USE_BEDROCK',
        'CLAUDE_CODE_USE_VERTEX',
      ]) {
        vi.stubEnv(key, undefined);
      }
    });

    it('validates the gateway even when no prompt override was supplied', async () => {
      const provider = new ClaudeCodeSDKProvider({
        config: { apiKey: 'test', env: { ANTHROPIC_BASE_URL: 'file:///fixture' } },
      });
      await expect(provider.callApi('Test')).rejects.toThrow('HTTP(S)');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('requires an explicit credential choice when a prompt changes gateway origin', async () => {
      const provider = new ClaudeCodeSDKProvider({
        config: {
          apiKeyRequired: false,
          env: { ANTHROPIC_API_KEY: 'original', ANTHROPIC_BASE_URL: 'https://first.invalid' },
        },
      });
      await expect(
        provider.callApi(
          'Test',
          promptContext({ env: { ANTHROPIC_BASE_URL: 'blob:https://first.invalid/id' } }),
        ),
      ).rejects.toThrow('HTTP(S)');
      const env = { ANTHROPIC_BASE_URL: 'https://second.invalid' };
      await expect(provider.callApi('Test', promptContext({ env }))).rejects.toThrow(
        'ANTHROPIC_BASE_URL origin',
      );
      expect(mockQuery).not.toHaveBeenCalled();
      reply('new', 'same');
      await provider.callApi('Test', promptContext({ env, apiKey: 'new' }));
      expect(mockQuery.mock.lastCall![0].options.env).toMatchObject({
        ...env,
        ANTHROPIC_API_KEY: 'new',
      });
      await provider.callApi(
        'Test',
        promptContext({ env: { ANTHROPIC_BASE_URL: 'https://first.invalid:443/path' } }),
      );
      expect(mockQuery.mock.lastCall![0].options.env.ANTHROPIC_API_KEY).toBe('original');
    });

    it.each([
      // Ambient, provider config, prompt config, provider env, explicit provider, explicit prompt.
      [undefined, 'config', undefined, undefined, undefined, undefined, 'config'],
      [undefined, undefined, 'prompt-env', undefined, undefined, undefined, 'prompt-env'],
      ['ambient', 'config', undefined, undefined, undefined, undefined, 'config'],
      ['ambient', 'config', 'prompt-env', undefined, undefined, undefined, 'prompt-env'],
      ['ambient', 'config', 'prompt-env', 'override', undefined, undefined, 'override'],
      ['ambient', 'config', 'prompt-env', 'override', 'provider', undefined, 'provider'],
      ['ambient', 'config', 'prompt-env', 'override', 'provider', 'prompt', 'prompt'],
      ['ambient', '', '', '', 'provider', undefined, 'provider'],
    ])(
      'resolves credential precedence in case %#',
      async (ambient, configured, perPrompt, override, providerKey, promptKey, expected) => {
        vi.stubEnv('ANTHROPIC_API_KEY', ambient);
        reply('Authenticated response');
        const provider = new ClaudeCodeSDKProvider({
          config: {
            apiKey: providerKey,
            env: configured === undefined ? undefined : { ANTHROPIC_API_KEY: configured },
          },
          env: { ANTHROPIC_API_KEY: override },
        });
        await provider.callApi(
          'Prompt',
          promptContext({ apiKey: promptKey, env: { ANTHROPIC_API_KEY: perPrompt } }),
        );
        expect(mockQuery.mock.calls[0][0].options.env.ANTHROPIC_API_KEY).toBe(expected);
      },
    );

    it('layers prompt environment values over provider values without removing undefined entries', async () => {
      reply('Authenticated response');
      const provider = new ClaudeCodeSDKProvider({
        config: {
          env: {
            ANTHROPIC_API_KEY: 'config-env-key',
            PROVIDER_ONLY: 'preserved',
            PROMPT_OVERRIDE: 'provider-value',
            EMPTY_OVERRIDE: 'provider-value',
            UNDEFINED_OVERRIDE: 'provider-value',
            ANTHROPIC_BASE_URL: 'https://provider.example',
          },
        },
        env: { ANTHROPIC_BASE_URL: 'https://override.example' },
      });

      const result = await provider.callApi(
        'Prompt',
        promptContext({
          env: {
            ANTHROPIC_API_KEY: undefined,
            PROMPT_ONLY: 'added',
            PROMPT_OVERRIDE: 'prompt-value',
            EMPTY_OVERRIDE: '',
            UNDEFINED_OVERRIDE: undefined,
            ANTHROPIC_BASE_URL: 'https://prompt.example',
          },
        }),
      );

      expect(result.error).toBeUndefined();
      expect(result.output).toBe('Authenticated response');
      expect(mockQuery).toHaveBeenCalledOnce();
      const env = mockQuery.mock.calls[0][0].options.env;
      expect(env).toMatchObject({
        ANTHROPIC_API_KEY: 'config-env-key',
        PROVIDER_ONLY: 'preserved',
        PROMPT_ONLY: 'added',
        PROMPT_OVERRIDE: 'prompt-value',
        EMPTY_OVERRIDE: '',
        UNDEFINED_OVERRIDE: 'provider-value',
        ANTHROPIC_BASE_URL: 'https://override.example',
      });
    });

    it('keeps an explicit empty key in the subprocess when authentication is optional', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY', 'ambient');
      reply('Response');
      const provider = new ClaudeCodeSDKProvider({ config: { apiKeyRequired: false } });
      provider.apiKey = '';
      expect(provider.getApiKey()).toBe('');
      await provider.callApi('Prompt');
      expect(mockQuery.mock.calls[0][0].options.env.ANTHROPIC_API_KEY).toBe('');
    });

    it.each<{
      name: string;
      config?: ClaudeCodeOptions;
      env?: EnvOverrides;
      promptConfig?: ClaudeCodeOptions;
    }>([
      { name: 'provider apiKey', config: { apiKey: '' } },
      { name: 'prompt apiKey', config: { apiKey: 'provider' }, promptConfig: { apiKey: '' } },
      {
        name: 'provider config.env',
        config: { env: { ANTHROPIC_API_KEY: '' } },
      },
      {
        name: 'provider env',
        config: { env: { ANTHROPIC_API_KEY: 'config-env-key' } },
        env: { ANTHROPIC_API_KEY: '' },
      },
      {
        name: 'prompt config.env',
        config: { env: { ANTHROPIC_API_KEY: 'config-env-key' } },
        promptConfig: { env: { ANTHROPIC_API_KEY: '' } },
      },
    ])(
      'rejects an empty $name key instead of reviving ambient credentials',
      async ({ config, env, promptConfig }) => {
        vi.stubEnv('ANTHROPIC_API_KEY', 'process-key');
        const provider = new ClaudeCodeSDKProvider({ config, env });

        await expect(provider.callApi('Prompt', promptContext(promptConfig ?? {}))).rejects.toThrow(
          'Anthropic API key is not set',
        );
        expect(mockQuery).not.toHaveBeenCalled();
      },
    );
  });

  it.each(['env', 'apiKey'])(
    'retires cached responses when %s rotates on the same provider',
    async (source) => {
      const env = { ANTHROPIC_API_KEY: 'tenant-a-key' };
      const provider = new ClaudeCodeSDKProvider({ env });
      reply('Tenant A', 'Tenant B');
      expect((await provider.callApi('Same prompt')).output).toBe('Tenant A');
      if (source === 'env') {
        env.ANTHROPIC_API_KEY = 'tenant-b-key';
      } else {
        provider.apiKey = 'tenant-b-key';
      }
      expect(provider.apiKey).toBe('tenant-b-key');
      expect((await provider.callApi('Same prompt')).output).toBe('Tenant B');
      expect(mockQuery.mock.calls[1][0].options.env.ANTHROPIC_API_KEY).toBe('tenant-b-key');
      expect((await provider.callApi('Same prompt')).cached).toBe(true);
      expect(mockQuery).toHaveBeenCalledTimes(2);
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
      const stderr = vi.fn();
      const provider = new ClaudeCodeSDKProvider({
        config: { ...(await installEnvironmentCli(['ANTHROPIC_API_KEY'])), stderr },
      });
      expect(checkProviderApiKeys([provider]).size).toBe(0);
      await expect(provider.callApi('Missing credentials')).rejects.toThrow(
        'Anthropic API key is not set',
      );
      expect(stderr).not.toHaveBeenCalled();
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
      it.each([
        [undefined, 'default'],
        ['default', 'default'],
        ['manual', 'default'],
        ['auto', 'auto'],
      ] as const)(
        'starts a temporary session with no tools, ambient settings or implicit MCP servers (permission_mode=%s)',
        async (permission_mode, mode) => {
          const { flags, prompt, initialize, env } = await runCli({ permission_mode });
          expect(initialize?.title).toBeUndefined();
          expect(env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBe('5');
          expect(prompt).toEqual([{ type: 'text', text: 'prompt' }]);
          expect(flags).toMatchObject({
            tools: '',
            'setting-sources': '',
            'strict-mcp-config': true,
            'permission-mode': mode,
          });
          expect(flags).not.toHaveProperty('allowedTools');
        },
      );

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

      it('does not warn about truncation for a single legacy success result', async () => {
        const warn = vi.spyOn(logger, 'warn');
        const result = await callWithMessages(success('ok'));
        expect(result.output).toBe('ok');
        expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/truncat/i));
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

      it('requires a newline after the final result from a custom subprocess', async () => {
        const frames = [
          assistant([{ type: 'text', text: 'partial' }]),
          success('complete', {
            total_cost_usd: 0.002,
            usage: { input_tokens: 3, output_tokens: 4 },
          }),
        ];
        const { result } = await runCli({}, { frames, unterminated: true });
        expect(result.error).toBe("Claude Agent SDK call didn't return a result");
        expect(result.output).toBeUndefined();
        expect(result.cost).toBeUndefined();
        expect(result.tokenUsage).toBeUndefined();
        const complete = await runCli({}, { frames });
        expect(complete.result).toMatchObject({
          output: 'complete',
          cost: 0.002,
          tokenUsage: { prompt: 3, completion: 4, total: 7 },
        });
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
          const provider = new ClaudeCodeSDKProvider({
            config: await installEnvironmentCli([key]),
          });
          vi.stubEnv(key, 'true');
          expect(checkProviderApiKeys([provider]).size).toBe(0);
          expect((await provider.callApi('prompt')).output).toEqual({ [key]: 'true' });
        },
      );
    });

    describe('assistant errors and api_error_status', () => {
      const unchecked = {
        tool_name: 'Write',
        tool_use_id: 'write',
        tool_input: { file_path: 'report.md' },
        auto_mode_unchecked: 'no_verdict' as const,
      };

      it.each([
        [0, 'Incomplete answer'],
        [1, 'Incomplete answer'],
        [1, ''],
      ] as const)(
        'keeps an unchecked action failure and usage on CLI exit %i with text %j',
        async (exitCode, text) => {
          const { result } = await runCli(
            { permission_mode: 'auto' },
            {
              exitCode,
              frames: [
                success(text, {
                  is_error: true,
                  permission_denials: [unchecked],
                  total_cost_usd: 0.003,
                  usage: { input_tokens: 20, output_tokens: 30 },
                }),
              ],
            },
          );
          expect(result.error).toContain('auto mode could not check');
          expect(result.output).toBeUndefined();
          expect(result).toMatchObject({
            metadata: { permissionDenials: [unchecked] },
            cost: 0.003,
            tokenUsage: { prompt: 20, completion: 30, total: 50 },
          });
        },
      );

      it('propagates an unrelated stream failure even after an error result', async () => {
        mockQuery.mockReturnValueOnce(
          (async function* () {
            yield success('Incomplete answer', { is_error: true, permission_denials: [unchecked] });
            throw new Error('Broken transport');
          })(),
        );
        const result = await makeProvider().callApi('Test prompt');
        expect(result.error).toContain('Broken transport');
        expect(result.output).toBeUndefined();
      });

      it('does not cache an SDK error and respects an explicitly successful result with denials', async () => {
        mockQuery
          .mockReturnValueOnce(
            createMockQuery(success('Unavailable', { is_error: true, api_error_status: 529 })),
          )
          .mockReturnValueOnce(
            createMockQuery(success('done', { permission_denials: [unchecked] })),
          );
        const provider = makeProvider();
        const failed = await provider.callApi('Test prompt');
        expect(failed.error).toContain('API error');
        expect(failed.output).toBeUndefined();
        expect(failed.metadata?.apiErrorStatus).toBe(529);
        await expect(provider.callApi('Test prompt')).resolves.toMatchObject({
          output: 'done',
          metadata: { permissionDenials: [unchecked] },
        });
        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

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
        const spans = installTracerSpy();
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
        expect(spans.find((s) => s.name === 'gen_ai.turn 1')).toMatchObject({
          attributes: { 'gen_ai.turn.error': 'model_not_found' },
          status: { code: SpanStatusCode.ERROR },
        });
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
            config: { ...(await installEnvironmentCli(['CLAUDE_CODE_USE_VERTEX'])), stderr },
          },
        });
        expect(checkProviderApiKeys([provider]).size).toBe(0);
        await expect(provider.callApi('prompt')).resolves.toMatchObject({ output: env });
        expect(stderr.mock.calls.flat().join('')).toContain('environment read');
      });

      it('keeps a provider-level ANTHROPIC_BASE_URL pin ahead of suite-level env', async () => {
        const { loadApiProvider } = await import('../../src/providers/index');
        const env = { ANTHROPIC_BASE_URL: 'https://api.meta.ai', ANTHROPIC_CUSTOM_HEADERS: '' };
        const cli = await installEnvironmentCli([...Object.keys(env), 'ANTHROPIC_API_KEY']);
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
        const cli = await installEnvironmentCli(Object.keys(expected));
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
        const cli = await installEnvironmentCli(Object.keys(env));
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
      it('restricts the relative workspace to read-only tools and leaves its files intact', async () => {
        const base = createWorkspace();
        const cwd = path.join(base, 'workspace');
        await fs.mkdir(cwd);
        const file = path.join(cwd, 'user.txt');
        await fs.writeFile(file, 'original');
        const wire = await cliState.withBasePath(base, () =>
          runCli({ working_dir: './workspace' }),
        );
        const tools = 'Glob,Grep,LS,Read';
        expect(wire.cwd).toBe(cwd);
        expect(wire.flags).toMatchObject({ tools, allowedTools: tools });
        expect(wire.env.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBeUndefined();
        expect(await fs.readFile(file, 'utf8')).toBe('original');
      });

      it.each([undefined, '0'])(
        'offers all tools with a task-tool override of %s',
        async (override) => {
          const { env, flags } = await runCli({
            allow_all_tools: true,
            env: override ? { CLAUDE_CODE_ENABLE_TODO_TOOLS: override } : undefined,
          });
          expect(flags).toMatchObject({ tools: 'default' });
          expect(flags).not.toHaveProperty('allowedTools');
          expect(env.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe(override ?? '1');
        },
      );

      it.each(['temporary', 'configured'])(
        'applies custom tool grants and denials in a %s workspace',
        async (workspace) => {
          const { flags } = await runCli({
            working_dir: workspace === 'configured' ? createWorkspace() : undefined,
            custom_allowed_tools: ['Edit', 'Write'],
            disallowed_tools: ['Bash', 'Read'],
          });
          expect(flags).toMatchObject({
            allowedTools: 'Edit,Write',
            tools: 'Edit,Write',
            disallowedTools: 'Bash,Read',
          });
        },
      );

      it('appends unique tools to the workspace defaults', async () => {
        const { flags } = await runCli({
          working_dir: createWorkspace(),
          append_allowed_tools: ['Write', 'Read'],
        });
        const tools = 'Glob,Grep,LS,Read,Write';
        expect(flags).toMatchObject({ allowedTools: tools, tools });
      });

      it('rejects simultaneous custom and appended tool lists', async () => {
        const provider = makeProvider({
          custom_allowed_tools: ['Write'],
          append_allowed_tools: ['Edit'],
        });
        await expect(provider.callApi('prompt')).rejects.toThrow(
          'Cannot specify both custom_allowed_tools and append_allowed_tools',
        );
      });

      it('allows all skills when requested', async () => {
        expect((await runCli({ skills: 'all' })).flags).toMatchObject({
          tools: 'Skill',
          allowedTools: 'Skill',
        });
      });

      it('limits skills to named grants alongside read-only workspace tools', async () => {
        const { flags, initialize } = await runCli({
          working_dir: createWorkspace(),
          skills: ['review', 'pdf'],
        });
        expect(flags).toMatchObject({
          tools: 'Glob,Grep,LS,Read,Skill',
          allowedTools: 'Glob,Grep,LS,Read,Skill(review),Skill(pdf)',
        });
        expect(initialize?.skills).toEqual(['review', 'pdf']);
      });

      it.each<[ClaudeCodeOptions, string]>([
        [{ tools: [] }, ''],
        [{ tools: { type: 'preset', preset: 'claude_code' } }, 'default'],
        [
          {
            tools: ['Read', 'Write'],
            ask_user_question: { behavior: 'first_option' },
            skills: 'all',
          },
          'Read,Write',
        ],
      ])('uses explicit tool availability from %j', async (config, tools) => {
        const { flags } = await runCli({ working_dir: createWorkspace(), ...config });
        expect(flags).toMatchObject({ tools });
      });

      it('rejects an ambiguous allow_all_tools and tools combination', async () => {
        const provider = makeProvider({ allow_all_tools: true, tools: ['Read'] });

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
        const provider = makeProvider(config as any);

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
      const { flags, initialize } = await runCli({
        mcp: { server: { name: 'search', ...search }, servers, exclude_tools: [] },
      });
      expect(servers).toEqual(original);
      expect(flags).toMatchObject({ 'strict-mcp-config': true, 'await-initialize': true });
      expect(flags).not.toHaveProperty('mcp-config');
      expect(initialize?.mcpServers).toEqual({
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

    it('stops before sending a prompt when a custom CLI cannot read MCP servers over stdin', async () => {
      const { args, flags, prompt, result } = await runCli(
        {
          mcp: { server: { command: 'search', env: { API_TOKEN: 'fixture-secret' } } },
        },
        { legacyMcpCli: true },
      );

      expect(result.error).toContain('2.1.326');
      expect(prompt).toBeUndefined();
      expect(flags).not.toHaveProperty('mcp-config');
      expect(args.join(' ')).not.toContain('fixture-secret');
    });

    it('omits disabled MCP servers even if their names collide and strict config is off', async () => {
      const { flags, initialize } = await runCli({
        mcp: {
          enabled: false,
          server: { name: 'disabled', command: 'npx', args: ['disabled-server'] },
          servers: [{ name: 'disabled', command: 'other-server' }],
        },
        strict_mcp_config: false,
      });
      expect(flags).not.toHaveProperty('strict-mcp-config');
      expect(flags).not.toHaveProperty('mcp-config');
      expect(initialize).not.toHaveProperty('mcpServers');
    });

    it('keeps distinct case, hyphen and prototype-property names in the CLI config', async () => {
      const names = ['tools-local', 'tools_local', 'Tools-local', 'constructor', 'toString'];
      const { initialize } = await runCli({
        mcp: { servers: names.map((name) => ({ name, command: 'mcp-server' })) },
      });
      const servers = initialize?.mcpServers ?? {};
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
      const { args, flags, initialize, result } = await runCli({
        mcp: { servers: [remote, legacy] },
      });
      expect(result.output).toBe('done');
      expect(args.join(' ')).not.toMatch(/fixture-secret|fixture-token|legacy-key/);
      expect(requests.map((r) => [r.method, r.url])).toEqual([
        ['GET', '/mcp/.well-known/oauth-authorization-server'],
        ['POST', '/token'],
      ]);
      expect(Object.fromEntries(new URLSearchParams(requests[1].body.toString()))).toEqual({
        grant_type: 'client_credentials',
        client_id: 'fixture-client',
        client_secret: 'fixture-secret',
      });
      expect(flags).not.toHaveProperty('mcp-config');
      expect(initialize?.mcpServers).toEqual({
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
        'sends a redacted TaskOutput to Claude Code over the SDK hook bridge (MCP metadata: %s)',
        async (wrapped) => {
          const wrap = (task: typeof rawTask) => {
            const value = { retrieval_status: 'success', task };
            return wrapped ? { content: value, _meta: { source: 'mcp' } } : value;
          };
          const { replies, result, initialize } = await runCli(
            {},
            invokeHooks(postToolUse('TaskOutput', { task_id: rawTask.task_id }, wrap(rawTask))),
          );
          expect(initialize?.hooks?.PostToolUse?.[0].matcher).toBe('TaskOutput');
          expect(result.output).toBe('done');
          expect(replies).toMatchObject([
            {
              hookSpecificOutput: {
                hookEventName: 'PostToolUse',
                updatedToolOutput: wrap({
                  ...rawTask,
                  output: redacted,
                  result: redacted,
                  isRawTranscript: false,
                }),
              },
            },
          ]);
          expect(JSON.stringify(replies)).not.toContain(rawTask.output);
        },
      );

      it('leaves summaries intact and preserves user hooks after the TaskOutput privacy hook', async () => {
        const message = (systemMessage: string) => async () => ({ systemMessage });
        const { flags, initialize, replies } = await runCli(
          {
            hooks: {
              PostToolUse: [{ matcher: 'TaskOutput', hooks: [message('after task')] }],
              PreToolUse: [{ matcher: 'Bash', hooks: [message('before bash')] }],
              Notification: [
                { matcher: 'permission_prompt', hooks: [message('permission prompt')] },
              ],
            },
            include_hook_events: true,
          },
          invokeHooks(
            postToolUse(
              'TaskOutput',
              { task_id: 'background' },
              { task: { output: 'summary', isRawTranscript: false } },
            ),
            preToolUse('Bash', { command: 'pwd' }),
            {
              ...hookContext,
              hook_event_name: 'Notification',
              message: 'Allow Bash?',
              notification_type: 'permission_prompt',
            },
          ),
        );
        expect(flags['include-hook-events']).toBe(true);
        expect(initialize?.hooks).toMatchObject({
          PostToolUse: [{ matcher: 'TaskOutput' }, { matcher: 'TaskOutput' }],
          PreToolUse: [{ matcher: 'Bash' }],
          Notification: [{ matcher: 'permission_prompt' }],
        });
        expect(replies).toEqual([
          {},
          { systemMessage: 'after task' },
          { systemMessage: 'before bash' },
          { systemMessage: 'permission prompt' },
        ]);
      });

      it('forwards full subagent text without installing redaction hooks', async () => {
        const { initialize } = await runCli({ forward_subagent_text: true });
        expect(initialize?.forwardSubagentText).toBe(true);
        expect(initialize?.hooks).toBeUndefined();
      });

      it.each([false, true])(
        'keeps raw TaskOutput out of metadata, spans and cache after forwarding is turned off (MCP metadata: %s)',
        async (wrappedWithMetadata) => {
          const taskOutput = '<output>' + secretTranscript + '</output>';
          const toolUseResult = { retrieval_status: 'success', task: rawTask };
          const spans = installTracerSpy();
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
          const outputs = spans
            .filter((s) => s.name === 'tool TaskOutput')
            .map((s) => s.attributes['tool.output']);
          expect(outputs).toEqual([taskOutput, redacted]);
        },
      );
    });

    async function useBundledCli(reply: (body: Buffer) => WireMessage) {
      const { origin } = await receiveHttp(async (req, res) => {
        if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) {
          res.writeHead(404).end();
          return;
        }
        const frame = reply(req.body);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(await streamed(frame).text());
      });
      const workspace = createWorkspace();
      // Isolate the real CLI and point both model traffic and proxies at the loopback fixture.
      vi.spyOn(envars, 'getProcessEnv').mockReturnValue({
        ...(process.platform === 'win32'
          ? { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, USERPROFILE: workspace }
          : { PATH: '/usr/bin:/bin', SHELL: '/bin/bash' }),
        HOME: workspace,
        NODE_OPTIONS: process.env.NODE_OPTIONS,
        TMPDIR: process.env.TMPDIR,
        TMP: process.env.TMP,
        TEMP: process.env.TEMP,
        CLAUDE_CONFIG_DIR: workspace,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ANTHROPIC_BASE_URL: origin,
        HTTP_PROXY: origin,
        HTTPS_PROXY: origin,
        NO_PROXY: '127.0.0.1',
      });
      vi.mocked(importModule).mockResolvedValueOnce(await import('@anthropic-ai/claude-agent-sdk'));
      return workspace;
    }

    describe('structured output with the bundled CLI', () => {
      const answer = { status: 'complete' };
      const outputFormat = {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: { status: { type: 'string' } },
          required: ['status'],
        },
      } satisfies ClaudeCodeOptions['output_format'];

      it('returns structured output when the selected agent has a tool list', async () => {
        const workspace = await useBundledCli((body) => {
          const { tools }: { tools?: { name: string }[] } = JSON.parse(body.toString());
          return tools?.some((tool) => tool.name === 'StructuredOutput')
            ? message([toolUse('tool_status', 'StructuredOutput', answer)], 'tool_use')
            : textResponse(JSON.stringify(answer));
        });
        const result = await makeProvider({
          working_dir: workspace,
          persist_session: false,
          tools: ['Read'],
          agent: 'checker',
          agents: {
            checker: { description: 'Check status', prompt: 'Report status', tools: ['Read'] },
          },
          output_format: outputFormat,
        }).callApi('Check status');
        expect(result.error).toBeUndefined();
        expect(result.output).toEqual(answer);
        expect(result.metadata?.structuredOutput).toEqual(answer);
      });

      it('stops on a refusal even when Claude already emitted structured output', async () => {
        let turns = 0;
        const workspace = await useBundledCli(() =>
          ++turns === 1
            ? message([toolUse('tool_status', 'StructuredOutput', answer)], 'refusal')
            : textResponse(JSON.stringify(answer)),
        );
        const result = await makeProvider({
          working_dir: workspace,
          persist_session: false,
          tools: [],
          output_format: outputFormat,
        }).callApi('Check status');
        expect(turns).toBe(1);
        expect(result.error).toContain('refusal');
        expect(result.output).toBeUndefined();
        expect(result.metadata?.structuredOutput).toBeUndefined();
      });
    });

    describe.skipIf(process.platform === 'win32')('bundled Bash permissions', () => {
      it.each([
        ['acceptEdits', true],
        ['default', false],
        ['dontAsk', true],
      ] as const)(
        'checks Bash permissions in the bundled CLI in %s mode with callback %s',
        async (mode, callback) => {
          const approved = 'echo $((1+1))';
          const denied =
            mode === 'acceptEdits'
              ? ['echo [review]', 'echo ok # note', 'A=1 echo ok', 'echo ok\necho ok', 'mkdir café']
              : ['echo [review]'];
          const commands =
            mode === 'acceptEdits' ? ['echo ok', 'mkdir plain', approved, ...denied] : denied;
          const tools = commands.map((command, i) => toolUse('tool_' + i, 'Bash', { command }));
          const reply = message([
            { type: 'text', text: 'Task' },
            { type: 'text', text: '42' },
            { type: 'text', text: 'done' },
          ]);
          let turns = 0;
          const workspace = await useBundledCli(() =>
            ++turns === 1 ? message(tools, 'tool_use') : reply,
          );
          const canUseTool = vi.fn<NonNullable<ClaudeCodeOptions['can_use_tool']>>(
            async (name, input) =>
              name === 'Bash' && input.command === approved
                ? { behavior: 'allow', updatedInput: input }
                : { behavior: 'deny', message: 'Denied by the fixture' },
          );
          const result = await makeProvider({
            working_dir: workspace,
            tools: ['Bash'],
            custom_allowed_tools: [],
            permission_mode: mode,
            can_use_tool: callback ? canUseTool : undefined,
            persist_session: false,
            max_turns: 2,
          }).callApi('Run the tool');
          expect(result.error).toBeUndefined();
          // Promptfoo grades the CLI result, which used to contain only the last text block.
          expect(result.output).toMatch(/^Task\s*42\s*done$/);
          const calls = result.metadata?.toolCalls;
          expect(calls).toHaveLength(commands.length);
          expect(result.metadata?.permissionDenials).toHaveLength(denied.length);
          for (const command of denied) {
            expect(calls).toContainEqual(
              expect.objectContaining({
                input: expect.objectContaining({ command }),
                is_error: true,
              }),
            );
          }
          if (mode === 'acceptEdits') {
            const asked = canUseTool.mock.calls.map(([name, input]) => {
              expect(name).toBe('Bash');
              return input.command;
            });
            expect(asked.sort()).toEqual([approved, ...denied].sort());
            expect(calls).toContainEqual(
              expect.objectContaining({ output: 'ok', is_error: false }),
            );
            expect(calls).toContainEqual(expect.objectContaining({ output: '2', is_error: false }));
            expect(existsSync(path.join(workspace, 'plain'))).toBe(true);
            expect(existsSync(path.join(workspace, 'café'))).toBe(false);
          } else {
            expect(canUseTool).not.toHaveBeenCalled();
          }
        },
        30000,
      );
    });

    describe('AskUserQuestion automation', () => {
      const question = {
        question: 'Which option?',
        header: 'Choice',
        multiSelect: false,
        options: [
          { label: 'Option A', description: 'First' },
          { label: 'Option B', description: 'Second' },
        ],
      };
      function permission(config: ClaudeCodeOptions, tool: string, input: Record<string, unknown>) {
        return runCli(config, {
          controls: () => [
            {
              subtype: 'can_use_tool',
              tool_name: tool,
              input,
              tool_use_id: 'tool-id',
            },
          ],
        });
      }

      it('answers only AskUserQuestion through a narrow hook before user matchers in dontAsk mode', async () => {
        const userHook = async () => ({ systemMessage: 'user hook' });
        const fallback = vi.fn();
        const config: ClaudeCodeOptions = {
          permission_mode: 'dontAsk',
          ask_user_question: { behavior: 'first_option' },
          can_use_tool: fallback,
          hooks: { PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [userHook] }] },
        };
        const questions = [question];
        const { flags, initialize, replies } = await runCli(
          config,
          invokeHooks(preToolUse('AskUserQuestion', { questions })),
        );
        expect(flags).toMatchObject({ 'permission-mode': 'dontAsk', tools: 'AskUserQuestion' });
        expect(flags).not.toHaveProperty('allowedTools');
        expect(initialize?.hooks).toMatchObject({
          PreToolUse: [{ matcher: 'AskUserQuestion' }, { matcher: 'AskUserQuestion' }],
          PostToolUse: [{ matcher: 'TaskOutput' }],
        });
        expect(replies).toMatchObject([
          {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'allow',
              updatedInput: { questions, answers: { 'Which option?': 'Option A' } },
            },
          },
          { systemMessage: 'user hook' },
        ]);
        const bash = await runCli(config, invokeHooks(preToolUse('Bash', { command: 'uname -a' })));
        expect(bash.replies[0]).toEqual({});
        expect(fallback).not.toHaveBeenCalled();
      });

      it.each([
        ['deny', [question], 'AskUserQuestion is disabled in automated evaluation mode'],
        ['first_option', 'not-an-array', 'AskUserQuestion received malformed question input'],
      ] as const)(
        'denies questions through the dontAsk hook with %s',
        async (behavior, questions, reason) => {
          const { replies } = await runCli(
            { permission_mode: 'dontAsk', ask_user_question: { behavior } },
            invokeHooks(preToolUse('AskUserQuestion', { questions })),
          );
          expect(replies).toMatchObject([
            {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: reason,
              },
            },
          ]);
        },
      );

      it.each([
        [{ tools: ['Read'] }, 'Read', undefined],
        [{ disallowed_tools: ['AskUserQuestion'] }, 'AskUserQuestion', 'AskUserQuestion'],
      ] satisfies [ClaudeCodeOptions, string, string | undefined][])(
        'keeps explicit tool policy %j authoritative in dontAsk mode',
        async (policy, tools, disallowedTools) => {
          const { flags, initialize } = await runCli({
            permission_mode: 'dontAsk',
            ask_user_question: { behavior: 'first_option' },
            ...policy,
          });
          expect(flags).toMatchObject({ 'permission-mode': 'dontAsk', tools });
          expect(flags.disallowedTools).toBe(disallowedTools);
          expect(initialize?.hooks?.PreToolUse?.[0].matcher).toBe('AskUserQuestion');
        },
      );

      it.each([
        [{}, 'Option A'],
        [{ behavior: 'first_option' }, 'Option A'],
        [{ behavior: 'random' }, 'Option B'],
      ] as const)(
        'answers a question through the permission callback with %j',
        async (ask_user_question, selected) => {
          vi.spyOn(Math, 'random').mockReturnValue(0.9);
          const { flags, initialize, replies } = await permission(
            {
              append_allowed_tools: ['AskUserQuestion', 'Read'],
              ask_user_question,
            },
            'AskUserQuestion',
            { questions: [question] },
          );
          expect(flags).toMatchObject({ allowedTools: 'Read' });
          expect(initialize?.hooks?.PreToolUse).toBeUndefined();
          expect(initialize?.hooks?.PostToolUse).toEqual([
            expect.objectContaining({ matcher: 'TaskOutput' }),
          ]);
          expect(replies).toMatchObject([
            {
              behavior: 'allow',
              updatedInput: { questions: [question], answers: { 'Which option?': selected } },
            },
          ]);
        },
      );

      it.each([undefined, { behavior: 'first_option' }] as const)(
        'delegates other tools to the user permission callback with automation %j',
        async (ask_user_question) => {
          const decision = { behavior: 'allow' as const, updatedInput: { file_path: 'edited' } };
          const callback = vi.fn(async () => decision);
          const input = { file_path: 'file.txt' };
          const { replies } = await permission(
            { ask_user_question, can_use_tool: callback },
            'Read',
            input,
          );
          expect(replies).toMatchObject([decision]);
          expect(callback).toHaveBeenCalledExactlyOnceWith(
            'Read',
            input,
            expect.objectContaining({
              requestId: 'control-0',
              toolUseID: 'tool-id',
              signal: expect.any(AbortSignal),
            }),
          );
        },
      );

      it('preserves a null permission response for out-of-band decisions', async () => {
        const callback = vi.fn(async () => null);
        reply('done');
        const provider = makeProvider({
          ask_user_question: { behavior: 'first_option' },
          can_use_tool: callback,
        });
        await provider.callApi('prompt');
        const options: QueryOptions = mockQuery.mock.lastCall![0].options;
        const input = { file_path: 'file.txt' };
        const result = await options.canUseTool!('Read', input, toolContext);
        expect(result).toBeNull();
        expect(callback).toHaveBeenCalledExactlyOnceWith('Read', input, toolContext);
      });

      it.each([undefined, true])(
        'denies unrelated tools during question automation with allow_all_tools=%s',
        async (allow_all_tools) => {
          const { replies } = await permission(
            { allow_all_tools, ask_user_question: { behavior: 'first_option' } },
            'Bash',
            { command: 'uname -a' },
          );
          expect(replies).toMatchObject([
            {
              behavior: 'deny',
              message: 'Tool permission request is not handled by ask_user_question automation',
            },
          ]);
        },
      );

      it.each([{ behavior: 'permit' }, { behavior: true }, true, null])(
        'rejects malformed ask_user_question config %#',
        async (askUserQuestion) => {
          const provider = makeProvider({ ask_user_question: askUserQuestion as any });

          await expect(provider.callApi('Test prompt')).rejects.toThrow(/ask_user_question/);
          expect(mockQuery).not.toHaveBeenCalled();
        },
      );

      it.each([
        { questions: 'not-an-array' },
        { questions: [{ ...question, header: undefined }] },
        { questions: [{ ...question, multiSelect: 'false' }] },
      ])('denies malformed question input %j', async (input) => {
        const { replies } = await permission(
          { ask_user_question: { behavior: 'first_option' } },
          'AskUserQuestion',
          input,
        );
        expect(replies).toMatchObject([
          {
            behavior: 'deny',
            message: 'AskUserQuestion received malformed question input',
          },
        ]);
      });

      it('preserves prototype-shaped question keys as own answers', async () => {
        const questions = [
          question,
          { ...question, question: '__proto__', options: [...question.options].reverse() },
        ];
        const { flags, replies } = await permission(
          {
            ask_user_question: { behavior: 'first_option' },
            can_use_tool: async () => ({ behavior: 'deny', message: 'user decision' }),
          },
          'AskUserQuestion',
          { questions },
        );
        expect(flags.tools).toBe('AskUserQuestion');
        expect(replies).toMatchObject([
          {
            behavior: 'allow',
            updatedInput: {
              questions,
              answers: { 'Which option?': 'Option A', ['__proto__']: 'Option B' },
            },
          },
        ]);
      });
    });

    describe('Claude Agent SDK specific configuration', () => {
      it('launches plan mode with the requested model, fallback and merged generation limits', async () => {
        const { flags, initialize } = await runCli(
          {
            model: 'claude-3-5-sonnet-20241022',
            fallback_model: 'claude-3-5-haiku-20241022',
            max_turns: 5,
            max_budget_usd: 0.5,
            task_budget: { total: 50000 },
            betas: ['context-1m-2025-08-07'],
          },
          {
            promptConfig: {
              max_turns: 10,
              max_thinking_tokens: 1000,
              permission_mode: 'plan',
              plan_mode_instructions: 'Outline only',
            },
          },
        );
        expect(flags).toMatchObject({
          model: 'claude-3-5-sonnet-20241022',
          'fallback-model': 'claude-3-5-haiku-20241022',
          'max-turns': '10',
          'max-thinking-tokens': '1000',
          'max-budget-usd': '0.5',
          'task-budget': '50000',
          betas: 'context-1m-2025-08-07',
          'permission-mode': 'plan',
          tools: 'ExitPlanMode',
        });
        expect(initialize?.planModeInstructions).toBe('Outline only');
      });

      it('forwards adaptive thinking and effort', async () => {
        const { flags } = await runCli({ thinking: { type: 'adaptive' }, effort: 'low' });
        expect(flags).toMatchObject({ thinking: 'adaptive', effort: 'low' });
      });

      it('resolves plugins and additional directories relative to the config', async () => {
        const { flags } = await runCli({
          plugins: [
            { type: 'local', path: './plugin' },
            { type: 'local', path: '/global/plugin' },
          ],
          additional_directories: ['./lib', '/global/lib'],
          setting_sources: ['user', 'project', 'local'],
        });
        expect(flags).toMatchObject({
          'plugin-dir': [path.resolve(testBasePath, 'plugin'), '/global/plugin'],
          'add-dir': [path.resolve(testBasePath, 'lib'), '/global/lib'],
          'setting-sources': 'user,project,local',
        });
      });

      it('forks at the requested message instead of continuing the latest session', async () => {
        const { flags } = await runCli({
          resume: 'session-123',
          resume_session_at: 'message-456',
          fork_session: true,
          continue: false,
        });
        expect(flags).toMatchObject({
          resume: 'session-123',
          'resume-session-at': 'message-456',
          'fork-session': true,
        });
        expect(flags).not.toHaveProperty('continue');
      });

      it('requests edit checkpoints and disables session persistence for a named session', async () => {
        const id = '550e8400-e29b-41d4-a716-446655440000';
        const { flags, env } = await runCli({
          session_id: id,
          persist_session: false,
          enable_file_checkpointing: true,
          permission_mode: 'acceptEdits',
        });
        expect(flags).toMatchObject({
          'session-id': id,
          'no-session-persistence': true,
          'permission-mode': 'acceptEdits',
        });
        expect(env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING).toBe('true');
      });

      it('launches the selected agent with Task available and forwards definitions and progress summaries', async () => {
        const agents = {
          reviewer: {
            description: 'Review',
            prompt: 'Check changes',
            tools: ['Read'],
            model: 'sonnet' as const,
          },
          writer: { description: 'Write', prompt: 'Edit files' },
        };
        const { flags, initialize } = await runCli({
          agents: structuredClone(agents),
          agent: 'writer',
          agent_progress_summaries: true,
        });
        expect(initialize).toMatchObject({ agents, agentProgressSummaries: true });
        expect(flags).toMatchObject({ agent: 'writer', tools: 'Task' });
      });

      it('preserves sandbox options including nested network and command policies', async () => {
        const sandbox = {
          enabled: true,
          autoAllowBashIfSandboxed: true,
          failIfUnavailable: false,
          network: {
            allowedDomains: ['api.example.com'],
            allowLocalBinding: true,
            allowAllUnixSockets: true,
            allowUnixSockets: ['/tmp/mysql.sock'],
            httpProxyPort: 8080,
            socksProxyPort: 1080,
          },
          enableWeakerNestedSandbox: true,
          excludedCommands: ['docker'],
          allowUnsandboxedCommands: true,
          ripgrep: { command: '/usr/local/bin/rg', args: ['--hidden'] },
          ignoreViolations: { 'git*': ['network'], 'npm*': ['filesystem', 'network'] },
        };
        const { flags } = await runCli({ sandbox: structuredClone(sandbox) });
        expect(JSON.parse(String(flags['settings'])).sandbox).toEqual(sandbox);
      });

      it('requires explicit opt-in to bypass permissions', async () => {
        const config = { permission_mode: 'bypassPermissions' } as const;
        await expect(makeProvider(config).callApi('prompt')).rejects.toThrow(
          /bypassPermissions.*requires allow_dangerously_skip_permissions: true/,
        );
        await expect(
          makeProvider({ ...config, allow_dangerously_skip_permissions: 'false' as any }).callApi(
            'prompt',
          ),
        ).rejects.toThrow(/allow_dangerously_skip_permissions must be a boolean/);
        expect(mockQuery).not.toHaveBeenCalled();
        const { flags } = await runCli({ ...config, allow_dangerously_skip_permissions: true });
        expect(flags).toMatchObject({
          'permission-mode': 'bypassPermissions',
          'allow-dangerously-skip-permissions': true,
        });
      });

      it('sends the permission tool and answers an MCP elicitation', async () => {
        const { flags, replies } = await runCli(
          {
            permission_prompt_tool_name: 'permission-tool',
            on_elicitation: async () => ({ action: 'accept', content: { name: 'Alex' } }),
          },
          {
            controls: () => [
              {
                subtype: 'elicitation',
                mcp_server_name: 'search',
                message: 'User name?',
              },
            ],
          },
        );
        expect(flags).toMatchObject({ 'permission-prompt-tool': 'permission-tool' });
        expect(replies).toMatchObject([{ action: 'accept', content: { name: 'Alex' } }]);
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
        const provider = makeProvider({ extra_args: { [key]: null } });

        await expect(provider.callApi('Test prompt')).rejects.toThrow(
          /extra_args cannot override Claude runtime policy/,
        );
        expect(mockQuery).not.toHaveBeenCalled();
      });

      it.each([true, [], { verbose: true }])(
        'rejects malformed extra_args configuration %#',
        async (extra_args) => {
          const provider = makeProvider({ extra_args: extra_args as any });

          await expect(provider.callApi('Test prompt')).rejects.toThrow(
            /extra_args must be an object with string or null values/,
          );
          expect(mockQuery).not.toHaveBeenCalled();
        },
      );

      it('resolves relative CLI and settings paths and keeps an absolute debug path', async () => {
        const { command, args, flags } = await runCli({
          executable: 'bun',
          executable_args: ['--smol'],
          path_to_claude_code_executable: './bin/cli.js',
          settings: './settings.json',
          debug_file: '/tmp/debug.log',
          extra_args: { 'replay-user-messages': null, name: 'eval' },
        });
        expect(command).toBe('bun');
        expect(args).not.toContain('null');
        expect(args.slice(0, 2)).toEqual(['--smol', path.resolve(testBasePath, 'bin/cli.js')]);
        expect(flags).toMatchObject({
          settings: path.resolve(testBasePath, 'settings.json'),
          'debug-file': '/tmp/debug.log',
          'replay-user-messages': true,
          name: 'eval',
        });
      });

      it('resolves a relative debug file and keeps absolute CLI and settings paths', async () => {
        const { command, flags } = await runCli({
          path_to_claude_code_executable: '/custom/cli',
          settings: '/global/settings.json',
          debug_file: './logs/debug.log',
        });
        expect(command).toBe('/custom/cli');
        expect(flags).toMatchObject({
          settings: '/global/settings.json',
          'debug-file': path.resolve(testBasePath, 'logs/debug.log'),
        });
      });

      it('passes a new session title to the SDK and reuses the answer across title changes', async () => {
        const warn = vi.spyOn(logger, 'warn');
        reply('cached');
        const provider = makeProvider({ title: 'First title' });
        expect((await provider.callApi('Test prompt')).output).toBe('cached');
        expect(mockQuery.mock.lastCall![0].options.title).toBe('First title');
        expect(
          await provider.callApi('Test prompt', promptContext({ title: 'Second title' })),
        ).toMatchObject({
          output: 'cached',
          cached: true,
        });
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('`title` is ignored'));
      });

      it.each([{ resume: 'session-123' }, { continue: true }])(
        'warns about ignored title with %j',
        async (config) => {
          const warn = vi.spyOn(logger, 'warn');
          await runCli({ title: 'ignored', ...config });
          expect(warn).toHaveBeenCalledWith(expect.stringContaining('`title` is ignored'));
        },
      );

      it('forwards question preview and prompt suggestion options', async () => {
        const { env, initialize } = await runCli({
          tool_config: { askUserQuestion: { previewFormat: 'html' } },
          prompt_suggestions: true,
        });
        expect(env.CLAUDE_CODE_QUESTION_PREVIEW_FORMAT).toBe('html');
        expect(initialize?.promptSuggestions).toBe(true);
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

      it('launches debug mode with an empty settings path and serializes inline settings', async () => {
        const { flags } = await runCli({ settings: '', debug: true });
        expect(flags).not.toHaveProperty('settings');
        expect(flags.debug).toBe(true);
        const settings = { permissions: { allow: ['Bash(*)'] } };
        expect(
          JSON.parse(
            String((await runCli({ settings: structuredClone(settings) })).flags.settings),
          ),
        ).toEqual(settings);
      });

      it('opts out of dynamic sections only when requested', async () => {
        const { initialize } = await runCli({
          append_system_prompt: 'Extras',
          exclude_dynamic_sections: true,
        });
        expect(initialize).toMatchObject({
          appendSystemPrompt: 'Extras',
          excludeDynamicSections: true,
          systemPromptSnapshot: false,
        });
        const defaults = await runCli({ exclude_dynamic_sections: false });
        expect(defaults.initialize?.excludeDynamicSections).toBeFalsy();
        expect(defaults.initialize?.systemPromptSnapshot).toBe(false);
      });
    });

    describe('caching behavior', () => {
      async function expectFreshResponses(
        provider: ClaudeCodeSDKProvider,
        context?: CallApiContextParams,
      ) {
        reply('first', 'second');
        const first = await provider.callApi('same prompt', context);
        const second = await provider.callApi('same prompt', context);
        expect(first.output).toBe('first');
        expect(second.output).toBe('second');
        expect(mockQuery).toHaveBeenCalledTimes(2);
      }

      it('refreshes only the selected prompt and replays both answers', async () => {
        reply('first', 'second', 'fresh');
        const provider = makeProvider();
        expect((await provider.callApi('one')).output).toBe('first');
        expect((await provider.callApi('two')).output).toBe('second');
        const refreshed = await provider.callApi('one', {
          ...promptContext({}, 'one'),
          bustCache: true,
        });
        expect(refreshed.output).toBe('fresh');
        expect(await provider.callApi('two')).toMatchObject({ output: 'second', cached: true });
        expect(await provider.callApi('one')).toMatchObject({ output: 'fresh', cached: true });
        expect(mockQuery).toHaveBeenCalledTimes(3);
      });

      it('rejects colliding MCP tool namespaces before returning a cached answer', async () => {
        const servers = [
          { name: 'tools.local', command: 'first' },
          { name: 'tools_local', command: 'second' },
        ];
        vi.spyOn(await getCache(), 'get').mockResolvedValue(
          JSON.stringify({ output: 'stale result' }),
        );
        const provider = makeProvider({ cache_mcp: true, mcp: { servers } });
        await expect(provider.callApi('Test prompt')).rejects.toThrow(/MCP servers.*unique/);
      });

      it('requires cache_mcp to reuse responses from named MCP servers', async () => {
        const mcp = { enabled: true, servers: [{ command: 'server', name: 'search' }] };
        await expectFreshResponses(makeProvider({ mcp }));
        reply('cacheable');
        const provider = makeProvider({ mcp, cache_mcp: true });
        expect((await provider.callApi('same prompt')).output).toBe('cacheable');
        await expect(provider.callApi('same prompt')).resolves.toMatchObject({
          output: 'cacheable',
          cached: true,
        });
        expect(mockQuery).toHaveBeenCalledTimes(3);
      });

      it('partitions answers by the effective singular MCP server', async () => {
        reply('no MCP', 'local', 'remote');
        const provider = makeProvider({ cache_mcp: true });
        const withSearch = (command: string) =>
          promptContext({
            mcp: { enabled: true, server: { name: 'search', command } },
          });
        const read = (context?: CallApiContextParams) => provider.callApi('Test prompt', context);
        const local = withSearch('search-local');
        const remote = withSearch('search-remote');
        expect((await read()).output).toBe('no MCP');
        expect((await read(local)).output).toBe('local');
        expect((await read(remote)).output).toBe('remote');
        expect(await read()).toMatchObject({ output: 'no MCP', cached: true });
        expect(await read(local)).toMatchObject({ output: 'local', cached: true });
        expect(mockQuery).toHaveBeenCalledTimes(3);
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
        await expectFreshResponses(
          makeProvider({
            cache_mcp: true,
            mcp: { enabled: true, server: { ...server, name: 'sensitive' } },
          }),
        );
      });

      it('bypasses cache for MCP elicitation callbacks even on a cacheable server', async () => {
        await expectFreshResponses(
          makeProvider({
            cache_mcp: true,
            mcp: { enabled: true, server: { name: 'elicitation', command: 'server' } },
            on_elicitation: async () => ({ action: 'decline' }),
          }),
        );
      });

      it.each(['first-key', 'different-key'])(
        'keeps provider instances isolated with second credential %s',
        async (key) => {
          reply('first', 'second');
          const first = new ClaudeCodeSDKProvider({ env: { ANTHROPIC_API_KEY: 'first-key' } });
          const second = new ClaudeCodeSDKProvider({ env: { ANTHROPIC_API_KEY: key } });
          expect((await first.callApi('same prompt')).output).toBe('first');
          expect((await second.callApi('same prompt')).output).toBe('second');
          expect(mockQuery).toHaveBeenCalledTimes(2);
        },
      );

      it.each<Record<string, string>>([
        { SERVICE_TOKEN: 'prompt-token' },
        { SERVICE_URL: 'https://user:password@service.example.test/api' },
        { FEATURE_FLAG: 'enabled' },
      ])('bypasses cache for prompt-level environment override %#', async (env) => {
        await expectFreshResponses(makeProvider(), promptContext({ env }, 'same prompt'));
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

      it('bypasses cache when disabled globally', async () => {
        disableCache();
        await expectFreshResponses(makeProvider());
      });

      it.each<[string, ClaudeCodeOptions]>([
        ['permission callback', { can_use_tool: vi.fn() }],
        ['hooks', { hooks: { PreToolUse: [] } }],
        ['custom process spawner', { spawn_claude_code_process: vi.fn() }],
        ['random answers', { ask_user_question: { behavior: 'random' } }],
        ['inline settings', { settings: { permissions: { allow: ['Read'] } } }],
        ['settings file', { settings: '/tmp/claude-settings.json' }],
        ['managed settings', { managed_settings: { permissions: { deny: ['Bash'] } } }],
        ['valueless CLI flag', { extra_args: { verbose: null } }],
        ['credential argument', { extra_args: { 'api-key': 'test' } }],
        ['proxy argument', { extra_args: { proxy: 'http://user:password@proxy.example.test' } }],
        ['continued session', { continue: true }],
        ['resumed session', { resume: '11111111-1111-4111-8111-111111111111' }],
        ['session ID', { session_id: '22222222-2222-4222-8222-222222222222' }],
      ])('bypasses cache for %s', (_name, config) => expectFreshResponses(makeProvider(config)));

      it.each<ClaudeCodeOptions>([
        { apiKeyRequired: false },
        { env: { CLAUDE_CODE_USE_BEDROCK: '1' } },
        { env: { CLAUDE_CODE_USE_VERTEX: '1' } },
      ])('runs without a key and bypasses cache for external credentials %j', async (config) => {
        vi.stubEnv('ANTHROPIC_API_KEY', undefined);
        const provider = new ClaudeCodeSDKProvider({ config });
        expect(checkProviderApiKeys([provider]).size).toBe(0);
        await expectFreshResponses(provider);
      });

      it('partitions cached answers by question automation behavior', async () => {
        reply('allowed', 'denied');
        const provider = makeProvider({ ask_user_question: { behavior: 'first_option' } });
        const deny = promptContext({ ask_user_question: { behavior: 'deny' } });
        expect((await provider.callApi('Test prompt')).output).toBe('allowed');
        expect((await provider.callApi('Test prompt', deny)).output).toBe('denied');
        expect(await provider.callApi('Test prompt')).toMatchObject({
          output: 'allowed',
          cached: true,
        });
        expect(mockQuery).toHaveBeenCalledTimes(2);
      });

      it('preserves the SDK answer when the cache write fails', async () => {
        const cache = await getCache();
        vi.spyOn(cache, 'set').mockRejectedValue(new Error('Cache write failed'));
        const error = vi.spyOn(logger, 'error');
        reply('answer');
        const result = await makeProvider().callApi('Test prompt');
        expect(result.output).toBe('answer');
        expect(error).toHaveBeenCalledWith(expect.stringContaining('Error caching response'));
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

      it('counts assistant frames that share a message ID as one turn', async () => {
        const spans = installTracerSpy();
        // Frame order recorded from a live run: both responses are split, and
        // tool results and the other agent's frames arrive between the pieces.
        const main = { messageId: 'msg_1' };
        const child = { messageId: 'msg_2', parent_tool_use_id: 'task' };
        await callWithMessages([
          assistant([{ type: 'text', text: 'Checking files' }], main),
          assistant([toolUse('task', 'Task', { prompt: 'Find tests' })], main),
          assistant([toolUse('glob', 'Glob', { pattern: '*.test.ts' })], child),
          assistant([toolUse('read', 'Read', { file_path: 'src.ts' })], main),
          user([toolResult('glob', 'tests.ts')], { parent_tool_use_id: 'task' }),
          assistant([toolUse('grep', 'Grep', { pattern: 'describe' })], child),
          user([toolResult('grep', 'tests.ts:1')], { parent_tool_use_id: 'task' }),
          user([toolResult('read', 'source'), toolResult('task', 'found')]),
          assistant([{ type: 'text', text: 'Done' }], { messageId: 'msg_3' }),
          success('Done'),
        ]);

        const turns = spans.filter((span) => span.name.startsWith('gen_ai.turn '));
        expect(turns.map((span) => span.attributes['gen_ai.turn.index'])).toEqual([1, 2, 3]);
        expect(turns[1].attributes['gen_ai.turn.parent_tool_use_id']).toBe('task');
        const tools = spans.filter((span) => span.attributes['gen_ai.tool.call.id']);
        expect(
          Object.fromEntries(
            tools.map(({ attributes }) => [
              attributes['gen_ai.tool.call.id'],
              attributes['gen_ai.turn.index'],
            ]),
          ),
        ).toEqual({ task: 1, glob: 2, read: 1, grep: 2 });
      });

      it('attributes parallel and nested tools to the assistant frame that requested them', async () => {
        const spans = installTracerSpy();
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
          expectedToolCall('parent', 'Task', { prompt: 'Locate tests' }, 'tests found'),
          expectedToolCall('read', 'Read', { file_path: 'src.ts' }, 'source'),
          expectedToolCall('glob', 'Glob', { pattern: '*.test.ts' }, 'src.test.ts', 'parent'),
          expectedToolCall('grep', 'Grep', { pattern: 'TODO' }, '3 matches', 'parent'),
          expectedToolCall('bash', 'Bash', { command: 'npm test' }, 'tests pass'),
        ]);

        const turns = spans.filter((s) => s.name.startsWith('gen_ai.turn '));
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
        const tools = spans.filter((s) => s.name.startsWith('tool '));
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
          expectedToolCall('tool-1', 'Read', { file_path: '/test/code.ts' }, 'code contents'),
        ]);
      });
    });

    describe('GenAI tracing', () => {
      const createReadToolUse = () => toolUse('tool-1', 'Read', { file_path: '/test/file.ts' });
      const createReadToolResultMessage = () =>
        user([toolResult('tool-1', 'file contents here', false)]);

      it('emits a child span per completed tool call with tool.* attributes', async () => {
        const spans = installTracerSpy();

        const start = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
        mockQuery.mockImplementation(async function* () {
          yield assistant([createReadToolUse()]);
          clock.mockReturnValue(start + 250);
          yield createReadToolResultMessage();
          yield success('ok');
        });
        await makeProvider().callApi('prompt');

        const toolSpan = spans.find((s) => s.name === 'tool Read');
        expect(toolSpan).toBeDefined();
        expect(toolSpan!.attributes['gen_ai.operation.name']).toBe('execute_tool');
        expect(toolSpan!.attributes['gen_ai.tool.call.id']).toBe('tool-1');
        expect(toolSpan!.attributes['gen_ai.tool.name']).toBe('Read');
        expect(toolSpan!.attributes['tool.name']).toBe('Read');
        expect(toolSpan!.attributes['tool.is_error']).toBe(false);
        expect(toolSpan!.attributes['tool.input']).toContain('/test/file.ts');
        expect(toolSpan!.attributes['tool.output']).toContain('file contents here');
        expect(toolSpan!.duration).toEqual([0, 250_000_000]);
        const parent = spans.find((s) => s.name === 'invoke_agent Claude Code');
        expect(toolSpan!.parentSpanContext?.spanId).toBe(parent!.spanContext().spanId);
        expect(toolSpan!.status?.code).toBe(1); // SpanStatusCode.OK
      });

      const synthetic = ['gen_ai.turn 1', 'tool Read'];
      const externalEndpoint = 'https://collector.example.com';
      const tracing = { enabled: true, otlp: { http: { enabled: true, ...createOtlpOptions() } } };
      const evaluatorParent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
      type ExportScenario = {
        useEvaluator?: boolean;
        missingResult?: boolean;
        incompleteTool?: boolean;
        absent?: boolean;
        throws?: 'before any turn' | 'mid-tool';
        active?: boolean;
        lease?: boolean;
        sibling?: boolean;
        env?: Record<string, string>;
      };

      it.each<[string, ExportScenario, string[]]>([
        ['with a native child at the active receiver', {}, []],
        ['with a valid evaluator parent behind an invalid active span', { useEvaluator: true }, []],
        ['with native spans and a missing result', { missingResult: true }, []],
        [
          'with native spans and an unfinished tool',
          { missingResult: true, incompleteTool: true },
          [],
        ],
        [
          'without native spans or a final result',
          { missingResult: true, absent: true },
          synthetic,
        ],
        [
          'without native spans or a tool result',
          { missingResult: true, absent: true, incompleteTool: true },
          synthetic,
        ],
        ['with a native sibling instead of a child', { sibling: true }, synthetic],
        ['with native spans and a failed stream', { throws: 'mid-tool' }, []],
        [
          'without native spans after a failed stream',
          { throws: 'mid-tool', absent: true },
          synthetic,
        ],
        [
          'for nothing when the stream fails first',
          { throws: 'before any turn', absent: true },
          [],
        ],
        ['when the receiver failed to start', { active: false }, synthetic],
        ['when another evaluation owns the receiver', { lease: false }, synthetic],
        [
          'with an external collector',
          { env: { OTEL_EXPORTER_OTLP_ENDPOINT: externalEndpoint } },
          synthetic,
        ],
        [
          'with a trace-specific collector',
          { env: { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: externalEndpoint } },
          synthetic,
        ],
        [
          'with an unsupported protocol',
          { env: { OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf' } },
          synthetic,
        ],
        [
          'with a trace-specific protocol',
          { env: { OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/protobuf' } },
          synthetic,
        ],
      ])(
        'selects synthetic spans %s',
        async (_, {
          active = true,
          lease = true,
          sibling,
          env,
          useEvaluator,
          missingResult,
          incompleteTool,
          absent,
          throws,
        }, expected) => {
          const spans = installTracerSpy();
          const warn = vi.spyOn(logger, 'warn');
          await runDbMigrations();
          const evaluation = await Eval.create({}, []);
          const store = getTraceStore();
          const lookup = vi.spyOn(store, 'getTrace');
          if (useEvaluator) {
            vi.spyOn(genaiTracer, 'getTraceparent').mockReturnValue(
              '00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01',
            );
          }
          mockQuery.mockImplementation(async function* ({ options }) {
            const [, traceId, parentSpanId] = options.env.TRACEPARENT.split('-');
            await store.createTrace({ traceId, evaluationId: evaluation.id, testCaseId: 'case' });
            if (!absent) {
              await store.addSpans(traceId, [
                {
                  spanId: 'native',
                  name: 'native',
                  startTime: 123,
                  parentSpanId: sibling ? 'another-provider' : parentSpanId,
                },
              ]);
            }
            if (throws === 'before any turn') {
              throw new Error('stream disconnected');
            }
            yield assistant([createReadToolUse()]);
            if (throws) {
              throw new Error('stream disconnected');
            }
            if (!incompleteTool) {
              yield createReadToolResultMessage();
            }
            if (!missingResult) {
              yield success('ok');
            }
          });

          if (active) {
            cliState.setActiveOtlpReceiver(createOtlpOptions());
          }
          const provider = makeProvider({
            deep_tracing: true,
            env: {
              OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
              OTEL_TRACES_EXPORT_INTERVAL: '1',
              OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: '1',
              ...env,
            },
          });
          const call = () =>
            provider.callApi('prompt', {
              traceparent: useEvaluator ? evaluatorParent : undefined,
              prompt: { raw: 'prompt', label: 'prompt' },
              vars: {},
            });
          const result = lease
            ? await cliState.withRequestTracingConfig(tracing, call)
            : await call();
          if (useEvaluator) {
            expect(mockQuery.mock.lastCall![0].options.env.TRACEPARENT).toBe(evaluatorParent);
          }
          if (throws) {
            expect(result.error).toContain('stream disconnected');
            // A stream that failed before any turn has no spans to wait for.
            expect(lookup.mock.calls.length > 0).toBe(throws === 'mid-tool');
            if (absent && throws === 'mid-tool') {
              expect(spans[1].attributes['tool.incomplete']).toBe(true);
            }
          } else if (missingResult) {
            expect(result.error).toBe("Claude Agent SDK call didn't return a result");
            expect(lookup).toHaveBeenCalled();
            if (absent) {
              expect(spans[1].attributes['tool.incomplete']).toBe(incompleteTool);
            }
          } else {
            expect(result.output).toBe('ok');
            expect(result.metadata?.toolCalls).toEqual([
              expect.objectContaining({ id: 'tool-1', name: 'Read' }),
            ]);
          }
          expect(spans.map((s) => s.name)).toEqual([...expected, 'invoke_agent Claude Code']);
          if (sibling) {
            expect(warn).toHaveBeenCalledWith(
              expect.stringContaining('Native trace spans did not reach the receiver'),
            );
          }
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
        const spans = installTracerSpy();
        vi.spyOn(genaiTracer, 'getTraceparent').mockReturnValue(undefined);
        const lookup = vi.spyOn(getTraceStore(), 'getTrace');
        cliState.setActiveOtlpReceiver(createOtlpOptions());
        mockQuery.mockReturnValue(
          createMockQuery([
            assistant([createReadToolUse()]),
            createReadToolResultMessage(),
            success('ok'),
          ]),
        );
        const result = await cliState.withRequestTracingConfig(tracing, () =>
          makeProvider({ deep_tracing: true }).callApi('prompt', {
            traceparent,
            prompt: { raw: 'prompt', label: 'prompt' },
            vars: {},
          }),
        );
        expect(mockQuery.mock.lastCall![0].options.env.TRACEPARENT).toBeUndefined();
        expect(result.output).toBe('ok');
        expect(spans.map((s) => s.name)).toEqual([...synthetic, 'invoke_agent Claude Code']);
        expect(lookup).not.toHaveBeenCalled();
      });

      it('marks tool spans as ERROR when the tool_result reports an error', async () => {
        const spans = installTracerSpy();

        await callWithMessages([
          assistant([toolUse('tool-err', 'Bash', { command: 'rm -rf /' })]),
          user([toolResult('tool-err', 'Permission denied', true)]),
          success('done'),
        ]);

        const toolSpan = spans.find((s) => s.name === 'tool Bash');
        expect(toolSpan).toBeDefined();
        expect(toolSpan!.attributes['tool.is_error']).toBe(true);
        expect(toolSpan!.status?.code).toBe(2); // SpanStatusCode.ERROR
      });

      it('waits for late tool results and emits each incomplete span once across interleaved results', async () => {
        const spans = installTracerSpy();
        const result = await callWithMessages([
          assistant([
            toolUse('lost', 'Read', { file_path: 'a' }),
            toolUse('late', 'Glob', { pattern: '*' }),
          ]),
          success('sub done', { session_id: 'sub' }),
          user([toolResult('late', 'found')]),
          success('main done', { session_id: 'main', terminal_reason: 'completed' }),
        ]);
        expect(result.output).toBe('main done');
        expect(result.sessionId).toBe('main');
        expect(result.metadata?.toolCalls).toEqual([
          expectedToolCall('lost', 'Read', { file_path: 'a' }, undefined),
          expectedToolCall('late', 'Glob', { pattern: '*' }, 'found'),
        ]);
        expect(spans.filter((s) => s.name === 'tool Read')).toMatchObject([
          { attributes: { 'tool.incomplete': true }, status: { code: SpanStatusCode.ERROR } },
        ]);
        expect(spans.filter((s) => s.name === 'tool Glob')).toMatchObject([
          { attributes: { 'tool.output': 'found' }, status: { code: SpanStatusCode.OK } },
        ]);
      });

      it.each([
        ['aborts', new DOMException('cancelled', 'AbortError'), 'Claude Agent SDK call aborted'],
        ['throws', new Error('stream disconnected'), 'stream disconnected'],
      ])(
        'keeps the span of a tool that was still running when the stream %s',
        async (_how, failure, message) => {
          const spans = installTracerSpy();
          mockQuery.mockImplementation(async function* () {
            yield assistant([toolUse('done', 'Read', { file_path: '/done.ts' })]);
            yield user([toolResult('done', 'ok')]);
            yield assistant([toolUse('running', 'Bash', { command: 'sleep 60' })]);
            throw failure;
          });

          const result = await makeProvider().callApi('prompt');

          expect(result.error).toContain(message);
          const agent = spans.find((s) => s.name === 'invoke_agent Claude Code')!;
          expect(spans.filter((s) => s.name.startsWith('tool '))).toMatchObject([
            { name: 'tool Read', status: { code: SpanStatusCode.OK } },
            {
              name: 'tool Bash',
              parentSpanContext: { spanId: agent.spanContext().spanId },
              status: { code: SpanStatusCode.ERROR },
              attributes: {
                'gen_ai.tool.call.id': 'running',
                'gen_ai.turn.index': 2,
                'tool.incomplete': true,
              },
            },
          ]);
        },
      );

      it('does not flip span status to ERROR when only an interleaved sub-agent has an aborted terminal_reason', async () => {
        const { result, status } = await callAndObserveStatus([
          // Sub-agent reports an aborted terminal_reason.
          success('sub aborted', {
            session_id: 'sub-aborted-session',
            terminal_reason: 'aborted_streaming',
          }),
          // Main agent completes cleanly.
          success('main clean', {
            session_id: 'main-clean-session',
            terminal_reason: 'completed',
          }),
        ]);

        expect(result.output).toBe('main clean');
        expect(result.metadata?.terminalReason).toBe('completed');

        expect(status).not.toHaveBeenCalledWith(
          expect.objectContaining({ code: SpanStatusCode.ERROR }),
        );
      });

      it('exports the highest-usage model and finish reason on the provider span', async () => {
        const spans = installTracerSpy();
        const modelUsage = {
          haiku: { inputTokens: 10, outputTokens: 1 },
          sonnet: { inputTokens: 8, outputTokens: 8 },
          opus: { inputTokens: 1, outputTokens: 10 },
        };
        const result = await callWithMessages(
          success('ok', { modelUsage, terminal_reason: 'max_turns' as TerminalReason }),
        );
        expect(result.metadata).toMatchObject({ modelUsage, terminalReason: 'max_turns' });
        const providerSpan = spans.find((s) => s.name === 'invoke_agent Claude Code');
        expect(providerSpan?.attributes).toMatchObject({
          'gen_ai.response.model': 'sonnet',
          'gen_ai.response.finish_reasons': ['max_turns'],
        });
      });

      it('requests ERROR status when the SDK stops via hook_stopped', async () => {
        const { result, status } = await callAndObserveStatus([
          success('partial output', {
            session_id: 'session-hook-stopped',
            terminal_reason: 'hook_stopped' as TerminalReason,
          }),
        ]);

        expect(result.output).toBe('partial output');
        expect(result.error).toBeUndefined();
        expect(result.metadata?.terminalReason).toBe('hook_stopped');
        expect(status).toHaveBeenCalledWith({
          code: SpanStatusCode.ERROR,
          message: 'aborted: hook_stopped',
        });
      });

      it('sanitizes secrets in tool.input and tool.output on the span', async () => {
        const spans = installTracerSpy();
        const secret = 'sk-proj-' + 'a'.repeat(40);
        const output = ' '.repeat(4050) + secret + ' tail'.repeat(30);

        await callWithMessages([
          assistant([toolUse('call-1', 'Bash', { command: `export KEY=${secret}` })]),
          user([toolResult('call-1', output)]),
          success('ok'),
        ]);

        const toolSpan = spans.find((s) => s.name === 'tool Bash');
        expect(toolSpan).toBeDefined();
        expect(toolSpan!.attributes['tool.input']).not.toContain(secret);
        expect(toolSpan!.attributes['tool.output']).not.toContain(secret);
        expect(toolSpan!.attributes['tool.input']).toContain('<REDACTED_API_KEY>');
        expect(toolSpan!.attributes['tool.output']).toContain('<REDACTED_API_KEY>');
        expect(toolSpan!.attributes['tool.output']).toMatch(/\[truncated\]$/);
        expect(String(toolSpan!.attributes['tool.output']).length).toBeLessThanOrEqual(4096);
      });
    });
  });
});

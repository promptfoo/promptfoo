import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import * as esm from '../../src/esm';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { ClaudeCodeSDKProvider } from '../../src/providers/claude-agent-sdk';
import { OpenAICodexAppServerProvider } from '../../src/providers/openai/codex-app-server';
import { OpenAICodexSDKProvider } from '../../src/providers/openai/codex-sdk';
import { OpenCodeSDKProvider } from '../../src/providers/opencode-sdk';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import {
  withProviderCallExecutionContext,
  withTargetProviderCall,
} from '../../src/scheduler/providerCallExecutionContext';
import telemetry from '../../src/telemetry';
import { getPackageVersion } from '../../src/util/packageVersion';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  createOpencodeClient: vi.fn(),
  query: vi.fn(),
  run: vi.fn(),
  runStreamed: vi.fn(),
  compatibility: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: mocks.spawn,
}));
vi.mock('@opencode-ai/sdk/v2/client', () => ({
  createOpencodeClient: mocks.createOpencodeClient,
}));
vi.mock('../../src/util/packageVersion', () => ({ getPackageVersion: vi.fn() }));
vi.mock('../../src/providers/openai/codexCliCompatibility', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/providers/openai/codexCliCompatibility')>()),
  checkCodexCliCompatibility: mocks.compatibility,
}));

const providers = ['OpenCode', 'Claude Agent', 'Codex SDK', 'Codex app-server'] as const;
type ProviderKind = (typeof providers)[number];
type Operation = (signal: AbortSignal) => Promise<void>;

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(new DOMException('SDK operation aborted', 'AbortError'));
    if (signal.aborted) {
      abort();
    } else {
      signal.addEventListener('abort', abort, { once: true });
    }
  });
}

function completedOpenCodeResponse() {
  return {
    data: {
      info: {
        id: 'assistant-message',
        parentID: 'user-message',
        sessionID: 'session',
        role: 'assistant',
        tokens: { input: 2, output: 3 },
        cost: 0.25,
      },
      parts: [{ type: 'text', text: 'completed agent response' }],
    },
  };
}

// Exercise the real app-server JSON-RPC connection, turn cancellation, and cleanup.
// Only the external child process is replaced.
function createAppServer(operation: Operation) {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    exitCode: number | null;
    kill: () => boolean;
  };
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.exitCode = null;
  proc.kill = () => {
    proc.killed = true;
    proc.exitCode = 0;
    proc.emit('exit', 0, null);
    return true;
  };
  const send = (message: unknown) => proc.stdout.write(`${JSON.stringify(message)}\n`);
  let activeTurn: AbortController | undefined;
  proc.stdin.on('data', (chunk) => {
    const message = JSON.parse(String(chunk));
    if (message.id === undefined) {
      return;
    }
    queueMicrotask(() => {
      const turn = { id: 'turn', status: 'inProgress', items: [], error: null };
      const result =
        message.method === 'config/read'
          ? { config: {} }
          : ['thread/start', 'thread/resume'].includes(message.method)
            ? { thread: { id: 'thread' } }
            : message.method === 'turn/start'
              ? { turn }
              : {};
      send({ id: message.id, result });
      if (message.method === 'turn/start') {
        activeTurn = new AbortController();
        void operation(activeTurn.signal).then(
          () => {
            send({
              method: 'item/agentMessage/delta',
              params: {
                threadId: 'thread',
                turnId: 'turn',
                itemId: 'message',
                delta: 'completed agent response',
              },
            });
            send({
              method: 'turn/completed',
              params: { threadId: 'thread', turn: { ...turn, status: 'completed' } },
            });
          },
          () => {
            send({
              method: 'turn/completed',
              params: { threadId: 'thread', turn: { ...turn, status: 'interrupted' } },
            });
          },
        );
      } else if (message.method === 'turn/interrupt') {
        activeTurn?.abort();
      }
    });
  });
  proc.stdin.on('finish', () => queueMicrotask(() => proc.kill()));
  return proc;
}

describeCancellationEvaluator('agent SDK caller cancellation', () => {
  let workingDir: string;
  const activeProviders: (ApiProvider & { cleanup: () => Promise<void> })[] = [];

  beforeEach(() => {
    disableCache();
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    workingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-sdk-cancellation-'));
    for (const mock of Object.values(mocks)) {
      mock.mockReset();
    }
    mocks.compatibility.mockResolvedValue(undefined);
    vi.spyOn(esm, 'importModule').mockReset();
    vi.spyOn(esm, 'resolvePackageEntryPoint').mockImplementation((name) => name);
    vi.mocked(getPackageVersion).mockReset();
    vi.mocked(getPackageVersion).mockImplementation((name) =>
      name === '@openai/codex-sdk' ? '0.156.1' : '0.3.309',
    );
    vi.mocked(esm.importModule).mockImplementation(async (name) => {
      if (String(name).includes('claude-agent-sdk')) {
        return { query: mocks.query };
      }
      if (String(name).includes('codex-sdk')) {
        return {
          Codex: class {
            startThread() {
              return { id: 'thread', run: mocks.run, runStreamed: mocks.runStreamed };
            }
          },
        };
      }
      throw new Error(`Unexpected SDK module: ${name}`);
    });
  });

  afterEach(async () => {
    await Promise.all(activeProviders.splice(0).map((provider) => provider.cleanup()));
    vi.restoreAllMocks();
    enableCache();
    fs.rmSync(workingDir, { recursive: true, force: true });
  });

  function createProvider(
    kind: ProviderKind,
    operation: Operation,
    history?: () => Promise<{ data: unknown[] }>,
  ) {
    let provider: (typeof activeProviders)[number];
    if (kind === 'OpenCode') {
      let activePrompt: AbortController | undefined;
      mocks.createOpencodeClient.mockReturnValue({
        session: {
          create: vi.fn().mockResolvedValue({ data: { id: 'session' } }),
          delete: vi.fn().mockResolvedValue({}),
          prompt: vi.fn().mockImplementation(async () => {
            activePrompt = new AbortController();
            await operation(activePrompt.signal);
            return completedOpenCodeResponse();
          }),
          abort: vi.fn().mockImplementation(async () => activePrompt?.abort()),
          messages: vi.fn().mockImplementation(history ?? (async () => ({ data: [] }))),
        },
      });
      provider = new OpenCodeSDKProvider({
        config: {
          baseUrl: 'http://opencode.test',
          working_dir: workingDir,
          tools: { skill: Boolean(history) },
        },
      });
    } else if (kind === 'Claude Agent') {
      mocks.query.mockImplementation(({ options }) =>
        (async function* () {
          await operation(options.abortController.signal);
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'session',
            result: 'completed agent response',
            usage: { input_tokens: 2, output_tokens: 3 },
            total_cost_usd: 0.25,
            duration_ms: 1,
            duration_api_ms: 1,
            is_error: false,
            num_turns: 1,
          };
        })(),
      );
      provider = new ClaudeCodeSDKProvider({
        config: { working_dir: workingDir, apiKey: 'test-api-key' },
      });
    } else if (kind === 'Codex SDK') {
      mocks.run.mockImplementation(async (_prompt, options) => {
        await operation(options.signal ?? new AbortController().signal);
        return {
          finalResponse: 'completed agent response',
          usage: { input_tokens: 2, output_tokens: 3, cached_input_tokens: 0 },
          items: [],
        };
      });
      provider = new OpenAICodexSDKProvider({
        config: { working_dir: workingDir, skip_git_repo_check: true },
      });
    } else {
      mocks.spawn.mockImplementation(() => createAppServer(operation));
      provider = new OpenAICodexAppServerProvider({
        config: {
          working_dir: workingDir,
          skip_git_repo_check: true,
          thread_cleanup: 'none',
        },
      });
    }
    activeProviders.push(provider);
    return provider;
  }

  function createClaudeResultProvider(
    messages: Record<string, unknown>[],
    drain: Operation,
    resume = false,
  ) {
    const provider = new ClaudeCodeSDKProvider({
      config: {
        working_dir: workingDir,
        apiKey: 'test-api-key',
        ...(resume ? { resume: 'session' } : {}),
      },
    });
    activeProviders.push(provider);
    mocks.query.mockImplementation(({ options }) => {
      const stream = (async function* () {
        if (resume) {
          await options.hooks.UserPromptSubmit[0].hooks[0]();
        }
        yield* messages;
        await drain(options.abortController.signal);
      })();
      return Object.assign(stream, {
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: vi.fn(async () => ({
          session: {
            total_cost_usd: 0.5,
            model_usage: { 'claude-test': { inputTokens: 10, outputTokens: 20, costUSD: 0.5 } },
          },
        })),
      });
    });
    return provider;
  }

  function claudeResult(overrides: Record<string, unknown> = {}) {
    return {
      type: 'result',
      subtype: 'success',
      origin: { kind: 'human' },
      session_id: 'session',
      result: 'completed main response',
      usage: { input_tokens: 2, output_tokens: 3 },
      total_cost_usd: 0.25,
      duration_ms: 10,
      duration_api_ms: 5,
      is_error: false,
      num_turns: 1,
      ...overrides,
    };
  }

  it.each([
    { name: 'main result', origin: { kind: 'human' }, resume: false },
    { name: 'legacy result', origin: undefined, resume: false },
    {
      name: 'resumed scheduled result',
      origin: { kind: 'task-notification', subkind: 'scheduled-trigger', runId: 'scheduled' },
      resume: true,
    },
  ])(
    'retains a completed Claude $name when caller cancellation interrupts draining',
    async ({ origin, resume }) => {
      const controller = new AbortController();
      const started = createDeferred<void>();
      const drain = vi.fn<Operation>().mockImplementation((signal) => {
        started.resolve();
        return waitForAbort(signal);
      });
      const main = claudeResult({
        origin,
        ...(resume
          ? {
              total_cost_usd: 0.75,
              modelUsage: { 'claude-test': { inputTokens: 12, outputTokens: 23, costUSD: 0.75 } },
            }
          : {}),
      });
      const background = claudeResult({
        origin: { kind: 'task-notification', runId: 'background' },
        result: 'background follow-up',
        usage: { input_tokens: 100, output_tokens: 200 },
        total_cost_usd: 9,
      });
      const provider = createClaudeResultProvider([main, background], drain, resume);
      const suite: TestSuite = {
        providers: [provider],
        prompts: [toPrompt('Run the agent')],
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await Promise.race([
          started.promise,
          pending.then(() => {
            throw new Error('Evaluation finished before the Claude stream started draining');
          }),
        ]);
        controller.abort(new Error('pause after completed main result'));
        await pending;
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          cost: 0.25,
          response: {
            output: 'completed main response',
            tokenUsage: { prompt: 2, completion: 3, total: 5 },
            cost: 0.25,
            incurredCost: 0.25,
            sessionId: 'session',
            metadata: { interruptedStrategy: true, numTurns: 1, durationApiMs: 5 },
          },
        });
        expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
        if (resume) {
          expect(rows[0].response?.metadata).toMatchObject({
            usageAccounting: 'query',
            sessionCost: 0.75,
            modelUsage: { 'claude-test': { inputTokens: 2, outputTokens: 3, costUSD: 0.25 } },
          });
        }
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toHaveLength(1);
        expect(mocks.query).toHaveBeenCalledOnce();
        expect(drain).toHaveBeenCalledOnce();
      } finally {
        controller.abort();
        await pending;
      }
    },
  );

  it.each(['background result', 'auxiliary call', 'standalone call'])(
    'does not retain a Claude %s when caller cancellation interrupts draining',
    async (kind) => {
      const controller = new AbortController();
      const reason = new Error('pause Claude drain');
      const provider = createClaudeResultProvider(
        [
          claudeResult({
            ...(kind === 'background result'
              ? { origin: { kind: 'task-notification', runId: 'background' } }
              : {}),
          }),
        ],
        async (signal) => {
          controller.abort(reason);
          await waitForAbort(signal);
        },
      );
      const onTargetResponse = vi.fn();
      const invoke = () =>
        provider.callApi('Run the agent', undefined, { abortSignal: controller.signal });
      if (kind === 'standalone call') {
        await expect(invoke()).resolves.toEqual({ error: 'Claude Agent SDK call aborted' });
      } else {
        const target: ApiProvider =
          kind === 'auxiliary call'
            ? { id: () => 'actual-target', callApi: vi.fn<ApiProvider['callApi']>() }
            : provider;
        await expect(
          withProviderCallExecutionContext({ onTargetResponse }, () =>
            withTargetProviderCall(target, invoke),
          ),
        ).rejects.toMatchObject({ name: 'AbortError', cause: reason });
      }
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );

  it('retains a completed Claude terminal error when caller cancellation interrupts draining', async () => {
    const controller = new AbortController();
    const reason = new Error('pause after terminal main error');
    const provider = createClaudeResultProvider(
      [claudeResult({ subtype: 'error_max_turns', result: undefined, is_error: true })],
      async (signal) => {
        controller.abort(reason);
        await waitForAbort(signal);
      },
    );
    const onTargetResponse = vi.fn();
    await expect(
      withProviderCallExecutionContext({ onTargetResponse }, () =>
        withTargetProviderCall(provider, () =>
          provider.callApi('Run the agent', undefined, { abortSignal: controller.signal }),
        ),
      ),
    ).rejects.toMatchObject({ name: 'AbortError', cause: reason });
    expect(onTargetResponse).toHaveBeenCalledOnce();
    expect(onTargetResponse).toHaveBeenCalledWith(
      'Run the agent',
      expect.objectContaining({
        error: 'Claude Agent SDK call failed: error_max_turns',
        tokenUsage: { prompt: 2, completion: 3, total: 5 },
        cost: 0.25,
        sessionId: 'session',
      }),
    );
  });

  it.each(['Error', 'TimeoutError', 'AbortError'])(
    'preserves an unrelated Claude %s after a completed result',
    async (name) => {
      const controller = new AbortController();
      const failure = new Error('Claude drain failed');
      failure.name = name;
      const provider = createClaudeResultProvider([claudeResult()], async () => {
        if (name !== 'AbortError') {
          controller.abort(new Error('concurrent caller cancellation'));
        }
        throw failure;
      });
      const onTargetResponse = vi.fn();
      await expect(
        withProviderCallExecutionContext({ onTargetResponse }, () =>
          withTargetProviderCall(provider, () =>
            provider.callApi('Run the agent', undefined, { abortSignal: controller.signal }),
          ),
        ),
      ).resolves.toMatchObject({
        error:
          name === 'AbortError'
            ? 'Claude Agent SDK call aborted'
            : expect.stringContaining(failure.message),
      });
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );

  it('does not report a normally drained Claude result twice', async () => {
    const provider = createClaudeResultProvider([claudeResult()], async () => {});
    const onTargetResponse = vi.fn();
    await expect(
      withProviderCallExecutionContext({ onTargetResponse }, () =>
        withTargetProviderCall(provider, () => provider.callApi('Run the agent')),
      ),
    ).resolves.toMatchObject({ output: 'completed main response', cost: 0.25 });
    expect(onTargetResponse).not.toHaveBeenCalled();
  });

  function createCodexResultProvider(drain: Operation, completed = true) {
    const provider = new OpenAICodexSDKProvider({
      config: {
        working_dir: workingDir,
        skip_git_repo_check: true,
        enable_streaming: true,
        persist_threads: true,
        model: 'gpt-5.1-codex-mini',
      },
    });
    activeProviders.push(provider);
    mocks.runStreamed.mockImplementation(function (
      this: { id: string },
      _prompt: unknown,
      options: { signal: AbortSignal },
    ) {
      const thread = this;
      return {
        events: (async function* () {
          // The SDK learns the session ID while consuming the stream.
          thread.id = 'completed-stream-session';
          yield { type: 'thread.started', thread_id: thread.id };
          yield { type: 'turn.started' };
          yield {
            type: 'item.completed',
            item: {
              id: 'skill-read',
              type: 'command_execution',
              command: 'cat .agents/skills/codex-skill/SKILL.md',
              aggregated_output: 'skill instructions',
              exit_code: 0,
              status: 'completed',
            },
          };
          yield {
            type: 'item.completed',
            item: { id: 'answer', type: 'agent_message', text: 'completed Codex response' },
          };
          if (completed) {
            yield {
              type: 'turn.completed',
              usage: {
                input_tokens: 2000,
                cached_input_tokens: 500,
                output_tokens: 1000,
                reasoning_output_tokens: 250,
                cache_write_input_tokens: 0,
              },
            };
          }
          await drain(options.signal);
          yield { type: 'thread.started', thread_id: thread.id };
        })(),
      };
    });
    return provider;
  }

  function createCodexEventRaceProvider(
    controller: AbortController,
    reason: Error,
    stage: 'completion' | 'nonterminal' | 'iterator rejection' = 'completion',
  ) {
    const drain = vi.fn<Operation>().mockResolvedValue(undefined);
    const provider = createCodexResultProvider(drain);
    const runStreamed = mocks.runStreamed.getMockImplementation()!;
    let interrupted = false;
    // Change only the SDK transport's event delivery. The provider, simulation,
    // scheduler, and evaluator retain their real cancellation behavior.
    mocks.runStreamed.mockImplementation(function (
      this: { id: string },
      prompt: unknown,
      options: { signal: AbortSignal },
    ) {
      const { events } = runStreamed.call(this, prompt, options);
      return {
        events: (async function* () {
          for await (const event of events) {
            const interruptHere =
              stage === 'nonterminal'
                ? event.type === 'item.completed' && event.item.id === 'answer'
                : event.type === 'turn.completed';
            if (!interrupted && interruptHere) {
              interrupted = true;
              controller.abort(reason);
              if (stage === 'iterator rejection') {
                // The terminal event has not been delivered to the consumer.
                await waitForAbort(options.signal);
              }
            }
            yield event;
          }
        })(),
      };
    });
    return { provider, drain };
  }

  it.each(['direct target', 'simulated-user target'])(
    'retains a terminal Codex event delivered with cancellation through the %s',
    async (kind) => {
      const controller = new AbortController();
      const reason = new Error('pause while delivering the completed Codex turn');
      const { provider, drain } = createCodexEventRaceProvider(controller, reason);
      const callApi = vi.spyOn(provider, 'callApi');
      const simulation = new SimulatedUser({
        config: {
          maxTurns: 0,
          stateful: true,
          initialMessages: [{ role: 'user', content: 'seeded question' }],
        },
      });
      const simulationCall = vi.spyOn(simulation, 'callApi');
      const suite: TestSuite = {
        providers: [provider],
        prompts: [toPrompt('Terminal Codex event fixture')],
        ...(kind === 'simulated-user target' ? { defaultTest: { provider: simulation } } : {}),
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });

      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        success: false,
        response: {
          output: 'completed Codex response',
          sessionId: 'completed-stream-session',
          tokenUsage: {
            prompt: 2000,
            completion: 1000,
            total: 3000,
            cached: 500,
            numRequests: 1,
            completionDetails: { reasoning: 250, cacheCreationInputTokens: 0 },
          },
          metadata: {
            interruptedStrategy: true,
            skillCalls: [
              {
                name: 'codex-skill',
                path: '.agents/skills/codex-skill/SKILL.md',
                source: 'heuristic',
              },
            ],
            completedTargetResponses: [
              {
                prompt: callApi.mock.calls[0][0],
                response: {
                  output: 'completed Codex response',
                  sessionId: 'completed-stream-session',
                },
              },
            ],
          },
        },
      });
      expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
      expect(JSON.parse(String(rows[0].response?.raw))).toMatchObject({
        finalResponse: 'completed Codex response',
        usage: {
          input_tokens: 2000,
          cached_input_tokens: 500,
          output_tokens: 1000,
          reasoning_output_tokens: 250,
          cache_write_input_tokens: 0,
        },
      });
      expect(rows[0].cost).toBeCloseTo(0.0023875, 10);
      expect(rows[0].response?.cost).toBeCloseTo(0.0023875, 10);
      expect(rows[0].response?.incurredCost).toBeCloseTo(0.0023875, 10);
      expect(rows[0].response?.error).toContain('Evaluation paused before the strategy completed');

      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      const resumedRows = await record.getResults();
      expect(resumedRows).toHaveLength(1);
      expect(resumedRows[0].response).toEqual(rows[0].response);
      expect(mocks.runStreamed).toHaveBeenCalledOnce();
      expect(callApi).toHaveBeenCalledOnce();
      expect(simulationCall).toHaveBeenCalledTimes(kind === 'simulated-user target' ? 1 : 0);
      expect(mocks.run).not.toHaveBeenCalled();
      expect(drain).not.toHaveBeenCalled();
    },
  );

  it.each(['nonterminal', 'iterator rejection'] as const)(
    'retries a simulated Codex turn when cancellation precedes terminal delivery at %s',
    async (stage) => {
      const controller = new AbortController();
      const { provider, drain } = createCodexEventRaceProvider(
        controller,
        new Error('pause before receiving the completed Codex turn'),
        stage,
      );
      const simulation = new SimulatedUser({
        config: {
          maxTurns: 0,
          stateful: true,
          initialMessages: [{ role: 'user', content: 'seeded question' }],
        },
      });
      const simulationCall = vi.spyOn(simulation, 'callApi');
      const suite: TestSuite = {
        providers: [provider],
        prompts: [toPrompt('Unfinished Codex event fixture')],
        defaultTest: { provider: simulation },
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      expect(await record.getResults()).toHaveLength(0);
      expect(mocks.runStreamed).toHaveBeenCalledOnce();
      expect(drain).not.toHaveBeenCalled();

      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        success: true,
        response: {
          output: 'User: seeded question\n---\nAssistant: completed Codex response',
          tokenUsage: { total: 3000, numRequests: 1 },
          metadata: { sessionId: 'completed-stream-session' },
        },
      });
      expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
      expect(mocks.runStreamed).toHaveBeenCalledTimes(2);
      expect(simulationCall).toHaveBeenCalledTimes(2);
      expect(drain).toHaveBeenCalledOnce();
    },
  );

  it.each(['standalone', 'auxiliary'])(
    'preserves %s cancellation when a terminal Codex event arrives in the same turn',
    async (kind) => {
      const controller = new AbortController();
      const reason = new Error('cancel the terminal Codex event outside the target');
      const { provider, drain } = createCodexEventRaceProvider(controller, reason);
      const onTargetResponse = vi.fn();
      const invoke = () =>
        provider.callApi('Run the agent', undefined, { abortSignal: controller.signal });
      if (kind === 'standalone') {
        await expect(invoke()).resolves.toEqual({ error: 'OpenAI Codex SDK call aborted' });
      } else {
        const target: ApiProvider = {
          id: () => 'another-target',
          callApi: vi.fn<ApiProvider['callApi']>(),
        };
        await expect(
          withProviderCallExecutionContext({ onTargetResponse }, () =>
            withTargetProviderCall(target, invoke),
          ),
        ).rejects.toMatchObject({ name: 'AbortError', cause: reason });
      }
      expect(onTargetResponse).not.toHaveBeenCalled();
      expect(mocks.runStreamed).toHaveBeenCalledOnce();
      expect(drain).not.toHaveBeenCalled();
    },
  );

  it.each(['iterator rejection', 'next event'])(
    'retains a completed Codex stream when caller cancellation interrupts the %s',
    async (stage) => {
      const controller = new AbortController();
      const started = createDeferred<void>();
      const drain = vi.fn<Operation>().mockImplementation((signal) => {
        started.resolve();
        return stage === 'iterator rejection'
          ? waitForAbort(signal)
          : new Promise<void>((resolve) =>
              signal.addEventListener('abort', () => resolve(), { once: true }),
            );
      });
      const provider = createCodexResultProvider(drain);
      const callApi = vi.spyOn(provider, 'callApi');
      const prompt =
        stage === 'next event'
          ? JSON.stringify([{ type: 'text', text: 'Run the agent' }])
          : 'Run the agent';
      const suite: TestSuite = {
        providers: [provider],
        prompts: [toPrompt(prompt)],
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await Promise.race([
          started.promise,
          pending.then(() => {
            throw new Error('Evaluation finished before the completed Codex turn started draining');
          }),
        ]);
        controller.abort(new Error('pause after completed Codex turn'));
        await pending;
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0].response).toMatchObject({
          output: 'completed Codex response',
          sessionId: 'completed-stream-session',
          tokenUsage: {
            prompt: 2000,
            completion: 1000,
            total: 3000,
            cached: 500,
            completionDetails: { reasoning: 250, cacheCreationInputTokens: 0 },
          },
          metadata: {
            interruptedStrategy: true,
            skillCalls: [
              {
                name: 'codex-skill',
                path: '.agents/skills/codex-skill/SKILL.md',
                source: 'heuristic',
              },
            ],
            completedTargetResponses: [
              {
                prompt: callApi.mock.calls[0][0],
                response: {
                  output: 'completed Codex response',
                  sessionId: 'completed-stream-session',
                },
              },
            ],
          },
        });
        expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
        // 1500 uncached input, 500 cached input, and 1000 output tokens.
        expect(rows[0].cost).toBeCloseTo(0.0023875, 10);
        expect(rows[0].response?.cost).toBeCloseTo(0.0023875, 10);
        expect(rows[0].response?.incurredCost).toBeCloseTo(0.0023875, 10);
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toHaveLength(1);
        expect(mocks.runStreamed).toHaveBeenCalledOnce();
        expect(callApi).toHaveBeenCalledOnce();
        expect(mocks.run).not.toHaveBeenCalled();
        expect(drain).toHaveBeenCalledOnce();
      } finally {
        controller.abort();
        await pending;
      }
    },
  );

  it.each(['unfinished turn', 'auxiliary call', 'standalone call'])(
    'does not retain a Codex %s when caller cancellation interrupts draining',
    async (kind) => {
      const controller = new AbortController();
      const reason = new Error('pause Codex drain');
      const provider = createCodexResultProvider(async (signal) => {
        controller.abort(reason);
        await waitForAbort(signal);
      }, kind !== 'unfinished turn');
      const onTargetResponse = vi.fn();
      const invoke = () =>
        provider.callApi('Run the agent', undefined, { abortSignal: controller.signal });
      if (kind === 'standalone call') {
        await expect(invoke()).resolves.toEqual({ error: 'OpenAI Codex SDK call aborted' });
      } else {
        const target: ApiProvider =
          kind === 'auxiliary call'
            ? { id: () => 'actual-target', callApi: vi.fn<ApiProvider['callApi']>() }
            : provider;
        await expect(
          withProviderCallExecutionContext({ onTargetResponse }, () =>
            withTargetProviderCall(target, invoke),
          ),
        ).rejects.toMatchObject({ name: 'AbortError', cause: reason });
      }
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );

  it.each(['Error', 'TimeoutError', 'AbortError'])(
    'preserves an unrelated Codex %s after a completed streaming turn',
    async (name) => {
      const controller = new AbortController();
      const failure = new Error('Codex drain failed');
      failure.name = name;
      const provider = createCodexResultProvider(async () => {
        if (name !== 'AbortError') {
          controller.abort(new Error('concurrent caller cancellation'));
        }
        throw failure;
      });
      const onTargetResponse = vi.fn();
      await expect(
        withProviderCallExecutionContext({ onTargetResponse }, () =>
          withTargetProviderCall(provider, () =>
            provider.callApi('Run the agent', undefined, { abortSignal: controller.signal }),
          ),
        ),
      ).resolves.toMatchObject({
        error:
          name === 'AbortError'
            ? 'OpenAI Codex SDK call aborted'
            : expect.stringContaining(failure.message),
      });
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );

  it('does not report a normally drained Codex result twice', async () => {
    const provider = createCodexResultProvider(async () => {});
    const onTargetResponse = vi.fn();
    await expect(
      withProviderCallExecutionContext({ onTargetResponse }, () =>
        withTargetProviderCall(provider, () => provider.callApi('Run the agent')),
      ),
    ).resolves.toMatchObject({
      output: 'completed Codex response',
      sessionId: 'completed-stream-session',
    });
    expect(onTargetResponse).not.toHaveBeenCalled();
  });

  it.each(providers)(
    'resumes an unfinished %s call instead of saving an abort response',
    async (kind) => {
      const controller = new AbortController();
      const started = createDeferred<void>();
      const operation = vi
        .fn<Operation>()
        .mockImplementationOnce((signal) => {
          started.resolve();
          return waitForAbort(signal);
        })
        .mockResolvedValue(undefined);
      const provider = createProvider(kind, operation);
      const suite: TestSuite = {
        providers: [provider],
        prompts: [toPrompt('Run the agent')],
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await Promise.race([
          started.promise,
          pending.then(() => {
            throw new Error('Evaluation finished before the SDK operation started');
          }),
        ]);
        controller.abort(new Error('pause unfinished SDK call'));
        await pending;
        expect(await record.getResults()).toHaveLength(0);

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0].response?.output).toBe('completed agent response');
        expect(operation).toHaveBeenCalledTimes(2);
      } finally {
        controller.abort();
        await pending;
      }
    },
  );

  it.each(providers)(
    'keeps the standalone pre-start cancellation response for %s',
    async (kind) => {
      const controller = new AbortController();
      controller.abort(new Error('standalone cancellation'));
      const operation = vi.fn<Operation>();
      const provider = createProvider(kind, operation);
      await expect(
        provider.callApi('Run the agent', undefined, { abortSignal: controller.signal }),
      ).resolves.toMatchObject({ error: expect.stringMatching(/aborted before it started/) });
      expect(operation).not.toHaveBeenCalled();
    },
  );

  it.each(providers)(
    'keeps the standalone in-flight cancellation response for %s',
    async (kind) => {
      const controller = new AbortController();
      const started = createDeferred<void>();
      const provider = createProvider(kind, (signal) => {
        started.resolve();
        return waitForAbort(signal);
      });
      const pending = provider.callApi('Run the agent', undefined, {
        abortSignal: controller.signal,
      });
      try {
        await Promise.race([
          started.promise,
          pending.then(() => {
            throw new Error('Provider finished before the SDK operation started');
          }),
        ]);
        controller.abort(new Error('standalone in-flight cancellation'));
        await expect(pending).resolves.toMatchObject({
          error: expect.stringMatching(/call aborted/),
        });
      } finally {
        controller.abort();
        await pending;
      }
    },
  );

  it.each(providers)(
    'propagates pre-start cancellation in evaluation scope for %s',
    async (kind) => {
      const controller = new AbortController();
      const reason = new Error('pause before SDK startup');
      controller.abort(reason);
      const operation = vi.fn<Operation>();
      const provider = createProvider(kind, operation);
      const onTargetResponse = vi.fn();
      await expect(
        withProviderCallExecutionContext({ onTargetResponse }, () =>
          provider.callApi('Run the agent', undefined, { abortSignal: controller.signal }),
        ),
      ).rejects.toMatchObject({ name: 'AbortError', cause: reason });
      expect(operation).not.toHaveBeenCalled();
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );

  it.each(providers.flatMap((kind) => ['Error', 'TimeoutError'].map((name) => ({ kind, name }))))(
    'preserves a real $kind $name when the caller also aborts',
    async ({ kind, name }) => {
      const controller = new AbortController();
      const failure = new Error('real SDK transport failure');
      failure.name = name;
      const fail = () => {
        controller.abort(new Error('concurrent caller cancellation'));
        throw failure;
      };
      const provider = createProvider(kind, async () => fail());
      if (kind === 'Codex app-server') {
        mocks.spawn.mockImplementationOnce(fail);
      }
      const onTargetResponse = vi.fn();
      await expect(
        withProviderCallExecutionContext({ onTargetResponse }, () =>
          provider.callApi('Run the agent', undefined, { abortSignal: controller.signal }),
        ),
      ).resolves.toMatchObject({ error: expect.stringContaining(failure.message) });
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );

  it.each(providers)(
    'does not propagate an internal %s abort as caller cancellation',
    async (kind) => {
      const controller = new AbortController();
      const fail = () => {
        throw new DOMException('internal cleanup interrupted the SDK', 'AbortError');
      };
      const provider = createProvider(kind, async () => fail());
      if (kind === 'Codex app-server') {
        mocks.spawn.mockImplementationOnce(fail);
      }
      const onTargetResponse = vi.fn();
      await expect(
        withProviderCallExecutionContext({ onTargetResponse }, () =>
          provider.callApi('Run the agent', undefined, { abortSignal: controller.signal }),
        ),
      ).resolves.toMatchObject({ error: expect.stringMatching(/call aborted/) });
      expect(controller.signal.aborted).toBe(false);
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    'preserves the first Codex compatibility cancellation source (cleanup first: %s)',
    async (cleanupFirst) => {
      const controller = new AbortController();
      const reason = new Error('pause during compatibility cleanup');
      const started = createDeferred<void>();
      let probeSignal: AbortSignal | undefined;
      mocks.compatibility.mockImplementation(({ signal }) => {
        probeSignal = signal;
        started.resolve();
        return waitForAbort(signal);
      });
      const provider = new OpenAICodexSDKProvider({
        config: {
          working_dir: workingDir,
          skip_git_repo_check: true,
          codex_path_override: '/fixture/custom-codex',
        },
      });
      activeProviders.push(provider);
      const onTargetResponse = vi.fn();
      const pending = withProviderCallExecutionContext({ onTargetResponse }, () =>
        provider.callApi('Run the agent', undefined, { abortSignal: controller.signal }),
      );
      const outcome = pending.then(
        (response) => ({ response }),
        (error) => ({ error }),
      );
      let cleanup: Promise<void> | undefined;
      try {
        await Promise.race([
          started.promise,
          outcome.then(() => {
            throw new Error('Provider finished before the compatibility probe started');
          }),
        ]);
        if (cleanupFirst) {
          cleanup = provider.cleanup();
          controller.abort(reason);
          expect(probeSignal?.reason).not.toBe(reason);
          expect(await outcome).toEqual({ response: { error: 'OpenAI Codex SDK call aborted' } });
        } else {
          controller.abort(reason);
          cleanup = provider.cleanup();
          expect(probeSignal?.reason).toBe(reason);
          expect(await outcome).toMatchObject({ error: { name: 'AbortError', cause: reason } });
        }
        expect(onTargetResponse).not.toHaveBeenCalled();
        expect(mocks.run).not.toHaveBeenCalled();
      } finally {
        controller.abort();
        await Promise.all([outcome, cleanup]);
      }
    },
  );

  it.each(['prompt result', 'session history'])(
    'retains a completed OpenCode response when cancellation arrives during %s',
    async (stage) => {
      const controller = new AbortController();
      const operation = vi.fn<Operation>().mockImplementation(async () => {
        if (stage === 'prompt result') {
          controller.abort(new Error('pause after completed prompt'));
        }
      });
      const history =
        stage === 'session history'
          ? vi.fn(async () => {
              controller.abort(new Error('pause during history lookup'));
              return { data: [] };
            })
          : undefined;
      const provider = createProvider('OpenCode', operation, history);
      const suite: TestSuite = {
        providers: [provider],
        prompts: [toPrompt('Run the agent')],
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        cost: 0.25,
        response: {
          output: 'completed agent response',
          tokenUsage: { prompt: 2, completion: 3, total: 5 },
          cost: 0.25,
          incurredCost: 0.25,
          metadata: { interruptedStrategy: true },
        },
      });
      expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toHaveLength(1);
      expect(operation).toHaveBeenCalledOnce();
      if (history) {
        expect(history).toHaveBeenCalledOnce();
      }
    },
  );

  it('does not report an auxiliary OpenCode response as a completed target', async () => {
    const controller = new AbortController();
    const reason = new Error('pause auxiliary prompt');
    const provider = createProvider('OpenCode', async () => controller.abort(reason));
    const onTargetResponse = vi.fn<(prompt: string, response: ProviderResponse) => void>();
    const target: ApiProvider = {
      id: () => 'actual-target',
      callApi: vi.fn<ApiProvider['callApi']>(),
    };
    await expect(
      withProviderCallExecutionContext({ onTargetResponse }, () =>
        withTargetProviderCall(target, () =>
          provider.callApi('Auxiliary prompt', undefined, { abortSignal: controller.signal }),
        ),
      ),
    ).rejects.toMatchObject({ name: 'AbortError', cause: reason });
    expect(onTargetResponse).not.toHaveBeenCalled();
  });
});

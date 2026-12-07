import './setup';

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
import {
  withProviderCallExecutionContext,
  withTargetProviderCall,
} from '../../src/scheduler/providerCallExecutionContext';
import telemetry from '../../src/telemetry';
import { getPackageVersion } from '../../src/util/packageVersion';
import { createDeferred } from '../util/utils';
import { toPrompt } from './helpers';
import { describeEvaluator } from './lifecycle';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  createOpencodeClient: vi.fn(),
  query: vi.fn(),
  run: vi.fn(),
  compatibility: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: mocks.spawn,
}));
vi.mock('@opencode-ai/sdk/v2', () => ({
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

describeEvaluator('agent SDK caller cancellation', () => {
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
    vi.mocked(esm.importModule).mockReset();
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
              return { id: 'thread', run: mocks.run };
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

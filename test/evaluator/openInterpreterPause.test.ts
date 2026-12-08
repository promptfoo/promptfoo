import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import fs from 'fs';
import { PassThrough } from 'stream';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { OpenInterpreterProvider } from '../../src/providers/openinterpreter';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callGradingProvider, callTargetProvider } from '../../src/redteam/providers/shared';
import telemetry from '../../src/telemetry';
import { createDeferred, mockProcessEnv } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, TestSuite } from '../../src/types/index';

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: mocks.spawn,
}));

// Keep the adapter, app-server protocol, and evaluation persistence real. Replace
// only the external process, responding to its JSON-RPC requests over real streams.
function createAppServer() {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    exitCode: number | null;
    kill: (signal?: NodeJS.Signals) => boolean;
  };
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.exitCode = null;
  proc.kill = vi.fn((signal?: NodeJS.Signals) => {
    if (!proc.killed) {
      proc.killed = true;
      proc.exitCode = 0;
      proc.emit('exit', 0, signal ?? null);
    }
    return true;
  });
  const started = createDeferred<void>();
  const workspaces: string[] = [];
  const send = (message: unknown) => proc.stdout.write(`${JSON.stringify(message)}\n`);
  const turn = { id: 'turn', status: 'inProgress', items: [], error: null };
  proc.stdin.on('data', (chunk) => {
    const message = JSON.parse(String(chunk));
    if (message.id === undefined) {
      return;
    }
    queueMicrotask(() => {
      let result = {};
      if (message.method === 'config/read') {
        result = { config: {} };
      } else if (message.method === 'thread/start') {
        workspaces.push(message.params.cwd);
        result = { thread: { id: 'thread' } };
      } else if (message.method === 'turn/start') {
        result = { turn };
      }
      send({ id: message.id, result });
      if (message.method === 'turn/start') {
        started.resolve();
      } else if (message.method === 'turn/interrupt') {
        send({
          method: 'turn/completed',
          params: { threadId: 'thread', turn: { ...turn, status: 'interrupted' } },
        });
      }
    });
  });
  proc.stdin.on('finish', () => queueMicrotask(() => proc.kill()));
  return {
    proc,
    started: started.promise,
    workspaces,
    complete(output: string) {
      send({
        method: 'item/agentMessage/delta',
        params: { threadId: 'thread', turnId: 'turn', itemId: 'message', delta: output },
      });
      send({
        method: 'turn/completed',
        params: { threadId: 'thread', turn: { ...turn, status: 'completed' } },
      });
    },
  };
}

describeCancellationEvaluator('Open Interpreter pause propagation', () => {
  beforeEach(() => {
    mocks.spawn.mockReset();
    mockProcessEnv({ OPENAI_API_KEY: undefined });
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    disableCache();
  });

  afterEach(async () => {
    await providerRegistry.shutdownAll();
    vi.restoreAllMocks();
    enableCache();
  });

  it('leaves an interrupted first simulated-user target resumable without a target delay', async () => {
    const first = createAppServer();
    const resumed = createAppServer();
    mocks.spawn.mockReturnValueOnce(first.proc).mockReturnValueOnce(resumed.proc);
    const target = Object.assign(new OpenInterpreterProvider(), { delay: 0 });
    const targetCall = vi.spyOn(target, 'callApi');
    const simulation = new SimulatedUser({
      config: {
        maxTurns: 0,
        initialMessages: [{ role: 'user', content: 'seeded question' }],
      },
    });
    const simulationCall = vi.spyOn(simulation, 'callApi');
    const suite: TestSuite = {
      providers: [target],
      prompts: [toPrompt('Open Interpreter simulation')],
      defaultTest: { provider: simulation },
      tests: [{}],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const controller = new AbortController();
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    try {
      await Promise.race([
        first.started,
        pending.then(() => {
          throw new Error('Evaluation ended before the first app-server turn started');
        }),
      ]);
      controller.abort(new Error('pause unfinished Open Interpreter target'));
      await pending;
      expect(await record.getResults()).toHaveLength(0);
      expect(targetCall).toHaveBeenCalledOnce();
      expect(first.proc.kill).toHaveBeenCalled();
      expect(first.workspaces).toHaveLength(1);
      expect(fs.existsSync(first.workspaces[0])).toBe(false);

      cliState.resume = true;
      const resumedEvaluation = evaluate(suite, record, { maxConcurrency: 1 });
      await Promise.race([
        resumed.started,
        resumedEvaluation.then(() => {
          throw new Error('Resume skipped the unfinished target');
        }),
      ]);
      resumed.complete('completed after resume');
      await resumedEvaluation;
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].success).toBe(true);
      expect(rows[0].response?.output).toContain('completed after resume');
      expect(rows[0].response?.error).toBeUndefined();
      expect(targetCall).toHaveBeenCalledTimes(2);
      expect(simulationCall).toHaveBeenCalledTimes(2);
      expect(mocks.spawn).toHaveBeenCalledTimes(2);
      expect(resumed.workspaces).toHaveLength(1);
      expect(fs.existsSync(resumed.workspaces[0])).toBe(false);
    } finally {
      controller.abort();
      await pending;
    }
  });

  it('propagates an interrupted auxiliary call without replacing the completed target', async () => {
    const server = createAppServer();
    mocks.spawn.mockReturnValueOnce(server.proc);
    const interpreter = new OpenInterpreterProvider();
    const interpreterCall = vi.spyOn(interpreter, 'callApi');
    const target: ApiProvider = {
      id: () => 'completed-target',
      callApi: vi.fn<ApiProvider['callApi']>().mockResolvedValue({
        output: 'completed target response',
        cost: 0.25,
        tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
      }),
    };
    const strategy: ApiProvider = {
      id: () => 'Open Interpreter auxiliary fixture',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          await callTargetProvider(target, prompt, context, options);
          return callGradingProvider(interpreter, 'check the target result', context, options);
        }),
    };
    const suite: TestSuite = {
      providers: [strategy],
      prompts: [toPrompt('Open Interpreter auxiliary call')],
      tests: [{}],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const controller = new AbortController();
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    try {
      await Promise.race([
        server.started,
        pending.then(() => {
          throw new Error('Evaluation ended before the auxiliary turn started');
        }),
      ]);
      controller.abort(new Error('pause the Open Interpreter auxiliary call'));
      await pending;
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        cost: 0.25,
        response: {
          output: 'completed target response',
          cost: 0.25,
          incurredCost: 0.25,
          tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
          metadata: { interruptedStrategy: true },
        },
      });
      expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
      expect(server.proc.kill).toHaveBeenCalled();
      expect(server.workspaces).toHaveLength(1);
      expect(fs.existsSync(server.workspaces[0])).toBe(false);

      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toHaveLength(1);
      expect(target.callApi).toHaveBeenCalledOnce();
      expect(interpreterCall).toHaveBeenCalledOnce();
      expect(strategy.callApi).toHaveBeenCalledOnce();
    } finally {
      controller.abort();
      await pending;
    }
  });
});

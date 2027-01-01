import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { doEval, terminateAfterCleanup } from '../../src/node/doEval';
import { EchoProvider } from '../../src/providers/echo';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { sleepWithAbort } from '../../src/scheduler/cancellation';
import { ProviderGroupedCallQueue } from '../../src/scheduler/providerCallQueue';
import telemetry from '../../src/telemetry';
import * as otel from '../../src/tracing/otelSdk';
import { ResultFailureReason } from '../../src/types/index';
import { createDeferred, createTempDir, removeTempDir } from '../util/utils';

import type { ApiProvider, UnifiedConfig } from '../../src/types/index';

const cli = { eventSource: 'cli' } as const;
const base = { providers: ['echo'], prompts: ['hello'] };
const command = { write: true, cache: false, share: false, progressBar: false, table: false };
let directory: string;

beforeAll(async () => {
  await runDbMigrations();
  // Register normal process-wide cleanup, so the tests can isolate the per-eval listeners.
  await doEval({ ...command, write: false }, base, undefined, {});
});

beforeEach(() => {
  directory = createTempDir();
  const savedExitCode = process.exitCode;
  vi.stubEnv('PROMPTFOO_DISABLE_TELEMETRY', 'true');
  vi.stubEnv('PROMPTFOO_DISABLE_SHARING', 'true');
  vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
  onTestFinished(() => {
    process.exitCode = savedExitCode;
    removeTempDir(directory);
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    const saved = process.rawListeners(signal);
    process.removeAllListeners(signal);
    onTestFinished(() => {
      process.removeAllListeners(signal);
      for (const listener of saved) {
        process.on(signal, listener as NodeJS.SignalsListener);
      }
    });
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  cliState.resume = false;
  enableCache();
});

function reached<T>(barrier: Promise<T>, task: Promise<unknown>) {
  return Promise.race([
    barrier,
    task.then(() => {
      throw new Error('Evaluation finished before reaching the pending operation');
    }),
  ]);
}

const accounting = {
  cost: 0.25,
  tokenUsage: { total: 5, prompt: 2, completion: 3, numRequests: 1 },
};

function start(topics: string[], config: Partial<UnifiedConfig>) {
  const caller = new AbortController();
  const json = path.join(directory, 'results.json');
  const stream = path.join(directory, 'results.jsonl');
  const flags = { ...command, output: [json, stream] };
  const options = { ...cli, abortSignal: caller.signal };
  const pending = doEval(
    flags,
    {
      prompts: ['{{topic}}'],
      providers: [{ echo: { id: 'pause-target' } }],
      tests: topics.map((topic) => ({ vars: { topic } })),
      ...config,
    },
    undefined,
    { ...options, maxConcurrency: 1 },
  );
  onTestFinished(async () => {
    caller.abort();
    const record = await pending;
    await record.delete();
  });
  return {
    caller,
    pending,
    interrupt() {
      process.emit('SIGINT');
      expect(caller.signal.aborted).toBe(false);
    },
    async resume(id: string) {
      const resume = { ...flags, resume: id };
      const record = await doEval(resume, {}, undefined, options);
      expect(record.id).toBe(id);
    },
    async rows(id: string, expected: object[], resumed = false) {
      const record = await Eval.findById(id);
      const indexed = expected.map((row, testIdx) => ({ promptIdx: 0, testIdx, ...row }));
      const saved = await record!.getResults();
      expect(saved).toMatchObject(indexed);
      const lines = readFileSync(stream, 'utf8').trimEnd().split('\n');
      expect(lines.map((line) => JSON.parse(line))).toMatchObject(indexed);
      if (resumed) {
        expect(JSON.parse(readFileSync(json, 'utf8')).results.results).toMatchObject(indexed);
      }
      return saved[0].id;
    },
  };
}

function completed(topic: string) {
  return { output: 'Completed ' + topic, ...accounting };
}
function saved(topic: string) {
  return { success: true, cost: accounting.cost, response: completed(topic) };
}

it.each(['drain and resume', 'caller cancellation after pause'] as const)(
  '%s while grading is queued and the next target is active',
  async (mode) => {
    const cancelJudge = mode === 'caller cancellation after pause';
    const beta = createDeferred<AbortSignal>();
    const judge = createDeferred<AbortSignal>();
    const targets: string[] = [];
    const judges: string[] = [];
    const queue = vi.spyOn(ProviderGroupedCallQueue.prototype, 'enqueue');
    vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementation(async function (
      this: EchoProvider,
      topic,
      _context,
      options: Parameters<ApiProvider['callApi']>[2],
    ) {
      const signal = options!.abortSignal!;
      if (this.config?.judge) {
        judges.push(topic);
        judge.resolve(signal);
        if (cancelJudge) {
          await sleepWithAbort(5_000, signal);
        }
        return { output: '{"pass":true,"score":0.75,"reason":"approved"}' };
      }
      targets.push(topic);
      if (topic === 'beta' && targets.length === 2) {
        beta.resolve(signal);
        await sleepWithAbort(5_000, signal);
      }
      return completed(topic);
    });
    const topics = ['alpha', 'beta', 'gamma'];
    const task = start(topics, {
      defaultTest: {
        options: {
          provider: { id: 'echo', config: { judge: true } },
          rubricPrompt: '{{output}}',
        },
        assert: [{ type: 'llm-rubric', value: 'approve the local answer' }],
      },
    });
    const active = await reached(beta.promise, task.pending);
    await vi.waitFor(() => expect(queue.mock.calls.some(([id]) => id === 'echo')).toBe(true));
    expect(judges).toEqual([]);
    expect(active.aborted).toBe(false);
    task.interrupt();
    expect(active.aborted).toBe(true);
    const signal = await reached(judge.promise, task.pending);
    expect(signal.aborted).toBe(false);
    const reason = new DOMException('caller cancelled active judge', 'AbortError');
    if (cancelJudge) {
      task.caller.abort(reason);
    }
    const { id } = await task.pending;
    expect(targets).toEqual(['alpha', 'beta']);
    expect(judges).toEqual(['Completed alpha']);
    if (cancelJudge) {
      expect(signal.reason).toBe(reason);
      await task.rows(id, [
        {
          ...saved('alpha'),
          success: false,
          failureReason: ResultFailureReason.ERROR,
          error: expect.stringContaining(reason.message),
        },
      ]);
      return;
    }
    const verdicts = topics.map((topic) => ({
      ...saved(topic),
      gradingResult: { pass: true, score: 0.75 },
    }));
    const first = await task.rows(id, [verdicts[0]]);
    await task.resume(id);
    expect(await task.rows(id, verdicts, true)).toBe(first);
    expect(targets).toEqual(['alpha', 'beta', 'beta', 'gamma']);
    expect(judges).toEqual(['Completed alpha', 'Completed beta', 'Completed gamma']);
  },
);

it('keeps the billed target when SIGINT interrupts external trace collection, and resumes at the next topic', async () => {
  const invoked = createDeferred<AbortSignal>();
  const target = vi
    .spyOn(EchoProvider.prototype, 'callApi')
    .mockImplementation(async (topic) => completed(topic));
  const endpoint = 'https://trace-fixture.invalid';
  const lookups: string[] = [];
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (new URL(url).origin !== endpoint) {
      return new Response(null, { status: 404 });
    }
    lookups.push(url);
    if (lookups.length === 1) {
      invoked.resolve(options.signal!);
      await sleepWithAbort(5_000, options.signal!);
    }
    return new Response(null, { status: 404 });
  });
  onTestFinished(() => otel.shutdownOtel());
  const task = start(['alpha', 'beta'], {
    tracing: {
      enabled: true,
      queryDelay: 0,
      provider: { id: 'tempo', endpoint },
      otlp: {
        http: {
          enabled: false,
          port: 4318,
          host: '127.0.0.1',
          acceptFormats: ['json', 'protobuf'],
        },
      },
    },
  });
  const signal = await reached(invoked.promise, task.pending);
  expect(signal.aborted).toBe(false);
  expect(target.mock.calls.map(([prompt]) => prompt)).toEqual(['alpha']);
  task.interrupt();
  expect(signal.aborted).toBe(true);
  const { id } = await task.pending;
  const first = await task.rows(id, [saved('alpha')]);
  await task.resume(id);
  expect(await task.rows(id, [saved('alpha'), saved('beta')], true)).toBe(first);
  expect(target.mock.calls.map(([prompt]) => prompt)).toEqual(['alpha', 'beta']);
  expect(lookups).toHaveLength(2);
  for (const url of lookups) {
    expect(url).toMatch(/^https:\/\/trace-fixture\.invalid\/api\/traces\/[\da-f]{32}$/);
  }
  expect(lookups[0]).not.toBe(lookups[1]);
});

it.each(['timeout', 'second SIGINT', 'completed call'])(
  'handles %s after the first Ctrl-C during a target request',
  async (outcome) => {
    const exit = vi.spyOn(process, 'exit').mockReturnValue(undefined as never);
    const log = vi.spyOn(logger, 'info');
    const target = vi
      .spyOn(EchoProvider.prototype, 'callApi')
      .mockImplementation(async (input, _, opts: Parameters<ApiProvider['callApi']>[2]) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        expect(opts?.abortSignal?.aborted).toBe(false);
        process.emit('SIGINT');
        expect(opts?.abortSignal?.aborted).toBe(true);
        vi.advanceTimersByTime(9_999);
        expect(exit).not.toHaveBeenCalled();
        if (outcome === 'timeout') {
          vi.advanceTimersByTime(1);
        }
        if (outcome === 'second SIGINT') {
          process.emit('SIGINT');
        }
        return completed(input);
      });
    const run = start(['first', 'second'], {});
    const record = await run.pending;
    expect(target).toHaveBeenCalledOnce();
    await run.rows(record.id, [saved('first')]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('--resume ' + record.id));
    expect(process.listenerCount('SIGINT')).toBe(0);
    vi.advanceTimersByTime(10_000);
    if (outcome === 'completed call') {
      expect(exit).not.toHaveBeenCalled();
    } else {
      expect(exit).toHaveBeenCalledExactlyOnceWith(130);
    }
  },
);

it.each([
  ['library', false],
  ['mcp', true],
] as const)(
  'leaves signals with the %s host throughout evaluation and export',
  async (eventSource, write) => {
    const events = vi.spyOn(telemetry, 'record');
    const file = path.join(directory, 'input.yaml');
    const json = path.join(directory, 'result.json');
    writeFileSync(file, JSON.stringify({ ...base, evaluateOptions: { eventSource: 'cli' } }));
    function listenerCounts() {
      return [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
    }
    const listeners: number[][] = [];
    vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementation(async (input) => {
      listeners.push(listenerCounts());
      return { output: input };
    });
    const summary = Eval.prototype.toEvaluateSummary;
    vi.spyOn(Eval.prototype, 'toEvaluateSummary').mockImplementationOnce(function (this: Eval) {
      listeners.push(listenerCounts());
      return summary.call(this);
    });
    const result = await doEval(
      { ...command, write, config: [file], output: [json] },
      {},
      undefined,
      { eventSource },
    );
    onTestFinished(() => result.delete());
    expect(JSON.parse(readFileSync(json, 'utf8')).results.results).toMatchObject([
      { response: { output: 'hello' } },
    ]);
    expect(listeners).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(events).toHaveBeenCalledWith('eval_ran', expect.objectContaining({ eventSource }));
  },
);

it('records a host-cancelled target as an error in an embedded evaluation', async () => {
  const caller = new AbortController();
  vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementation(
    async (input, _, options: Parameters<ApiProvider['callApi']>[2]) => {
      caller.abort(new DOMException('host cancelled target', 'AbortError'));
      options?.abortSignal?.throwIfAborted();
      return completed(input);
    },
  );
  const result = await doEval(command, base, undefined, {
    eventSource: 'mcp',
    abortSignal: caller.signal,
  });
  onTestFinished(() => result.delete());
  expect(await result.getResults()).toMatchObject([
    {
      success: false,
      failureReason: ResultFailureReason.ERROR,
      error: expect.stringContaining('host cancelled target'),
    },
  ]);
});

it.each([
  ['SIGTERM', false],
  ['SIGINT', false],
  ['SIGINT', undefined],
] as const)(
  'drains active calls before re-raising %s during JSON export (write flag: %s)',
  async (signal, write) => {
    const flushed = createDeferred<void>();
    const drained = createDeferred<void>();
    const closed = createDeferred<void>();
    const flush = vi.spyOn(otel, 'flushOtel').mockReturnValue(flushed.promise);
    const drain = vi.spyOn(providerRegistry, 'shutdownForProcess').mockReturnValue(drained.promise);
    const shutdown = vi.spyOn(otel, 'shutdownOtel').mockReturnValue(closed.promise);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const summary = Eval.prototype.toEvaluateSummary;
    vi.spyOn(Eval.prototype, 'toEvaluateSummary').mockImplementationOnce(async function (
      this: Eval,
    ) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const tick = () => vi.advanceTimersByTimeAsync(0);
      try {
        expect(process.listenerCount('SIGTERM')).toBe(1);
        expect(process.listenerCount('SIGINT')).toBe(1);
        process.emit(signal, signal);
        await tick();
        expect(flush).toHaveBeenCalledOnce();
        expect(drain).not.toHaveBeenCalled();
        flushed.resolve();
        await tick();
        expect(drain).toHaveBeenCalledOnce();
        expect(shutdown).not.toHaveBeenCalled();
        drained.resolve();
        await tick();
        expect(shutdown).toHaveBeenCalledOnce();
        expect(kill).not.toHaveBeenCalled();
      } finally {
        flushed.resolve();
        drained.resolve();
        closed.resolve();
        await tick();
        vi.useRealTimers();
      }
      return summary.call(this);
    });
    const json = path.join(directory, 'out.json');
    await doEval(
      { ...command, write, output: [json] },
      { ...base, commandLineOptions: { write: false } },
      undefined,
      cli,
    );
    expect(kill).toHaveBeenCalledExactlyOnceWith(process.pid, signal);
    expect(process.listenerCount('SIGTERM')).toBe(0);
    expect(process.listenerCount('SIGINT')).toBe(0);
  },
);

it.each(['provider drain', 'tracing shutdown'])(
  're-raises at the shared deadline when %s stalls',
  async (stalled) => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const drained = createDeferred<void>();
    vi.spyOn(providerRegistry, 'shutdownForProcess').mockReturnValue(drained.promise);
    const shutdown = vi.spyOn(otel, 'shutdownOtel').mockReturnValue(new Promise(() => {}));
    const cleanup = terminateAfterCleanup('SIGTERM');
    await vi.advanceTimersByTimeAsync(1_500);
    if (stalled === 'tracing shutdown') {
      drained.resolve();
    }
    await vi.advanceTimersByTimeAsync(1_499);
    expect(kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await cleanup;
    expect(shutdown).toHaveBeenCalledTimes(stalled === 'tracing shutdown' ? 1 : 0);
    expect(kill).toHaveBeenCalledExactlyOnceWith(process.pid, 'SIGTERM');
  },
);

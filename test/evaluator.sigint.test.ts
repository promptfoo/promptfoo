import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../src/cliState';
import { evaluate } from '../src/evaluator';
import { runDbMigrations } from '../src/migrate';
import Eval from '../src/models/eval';
import { ResultFailureReason } from '../src/types';
import { createMockProvider } from './factories/provider';

beforeAll(() => runDbMigrations());
afterEach(() => {
  cliState.resume = false;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const prompts = [{ raw: '{{topic}}', label: 'topic' }];
const tests = [{ vars: { topic: 'first' } }, { vars: { topic: 'second' } }];

function outputFile() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'promptfoo-interrupted-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'rows.jsonl');
}

it('retains an answer received during cancellation and appends only the missing row on resume', async () => {
  const file = outputFile();
  writeFileSync(file, 'outdated');
  const readRows = () =>
    readFileSync(file, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
  const controller = new AbortController();
  const target = createMockProvider({
    callApi: async (prompt) => {
      controller.abort();
      return { output: prompt };
    },
  });
  const suite = { providers: [target], prompts, tests };
  const record = await Eval.create({ outputPath: file }, prompts);
  const partial = await evaluate(suite, record, {
    maxConcurrency: 1,
    abortSignal: controller.signal,
  });
  expect(partial.id).toBe(record.id);
  expect(partial.vars).toEqual(['topic']);
  expect(partial.prompts).toMatchObject([{ label: 'topic', metrics: { testPassCount: 1 } }]);
  const saved = (await Eval.findById(record.id))!;
  expect(saved.evaluationDurationMs).toBeUndefined();
  const first = {
    success: true,
    testCase: { vars: { topic: 'first' } },
    response: { output: 'first' },
  };
  expect(await saved.getResults()).toMatchObject([first]);
  expect(readRows()).toMatchObject([first]);

  cliState.resume = true;
  await evaluate(suite, saved, {});
  expect(target.callApi.mock.calls.map(([prompt]) => prompt)).toEqual(['first', 'second']);
  expect(readRows()).toMatchObject([
    first,
    { success: true, testCase: { vars: { topic: 'second' } }, response: { output: 'second' } },
  ]);
});

it('cancels an expired call and records its error before running the next row', async () => {
  vi.useFakeTimers();
  const target = createMockProvider({ cleanup: true });
  target.callApi.mockImplementationOnce(
    (_prompt, _context, opts) =>
      new Promise((_resolve, reject) => {
        opts?.abortSignal?.addEventListener('abort', () => reject(opts.abortSignal!.reason), {
          once: true,
        });
      }),
  );
  const pending = evaluate({ providers: [target], prompts, tests }, new Eval({}), {
    timeoutMs: 100,
    maxConcurrency: 1,
  });
  await vi.advanceTimersByTimeAsync(100);
  expect((await pending).results).toMatchObject([
    {
      success: false,
      failureReason: ResultFailureReason.ERROR,
      error: expect.stringContaining('timed out'),
    },
    { success: true, testCase: { vars: { topic: 'second' } } },
  ]);
  expect(target.callApi.mock.calls[0][2]?.abortSignal?.aborted).toBe(true);
  expect(target.cleanup).not.toHaveBeenCalled();
});

it('redacts secrets in the streamed row if cancellation interrupts JSONL export', async () => {
  const file = outputFile();
  const controller = new AbortController();
  const target = createMockProvider({
    response: {
      output: {
        http: { status: 200, statusText: 'OK', headers: { authorization: 'literal model output' } },
      },
      metadata: {
        headers: { 'x-request-id': 'legacy_secret', 'x-safe-debug': 'debug' },
        http: {
          status: 200,
          statusText: 'OK',
          headers: { 'x-request-id': 'nested_secret', 'set-cookie': 'session=secret' },
        },
      },
    },
  });
  await evaluate(
    {
      providers: [target],
      prompts,
      tests: [{ vars: { topic: 'first', apiKey: 'sk-abort-vars-should-not-persist' } }, tests[1]],
    },
    new Eval({ outputPath: file }),
    {
      abortSignal: controller.signal,
      maxConcurrency: 1,
      progressCallback: () => controller.abort(),
    },
  );
  const bytes = readFileSync(file, 'utf8');
  expect(bytes).not.toMatch(/legacy_secret|nested_secret|session=secret|sk-abort-vars/);
  const vars = { topic: 'first', apiKey: '[REDACTED]' };
  expect(JSON.parse(bytes)).toMatchObject({
    vars,
    testCase: { vars },
    response: {
      output: {
        http: { status: 200, statusText: 'OK', headers: { authorization: 'literal model output' } },
      },
      metadata: {
        headers: { 'x-request-id': '[REDACTED]', 'x-safe-debug': 'debug' },
        http: { headers: { 'set-cookie': '[REDACTED]', 'x-request-id': '[REDACTED]' } },
      },
    },
  });
  expect(target.callApi).toHaveBeenCalledOnce();
});

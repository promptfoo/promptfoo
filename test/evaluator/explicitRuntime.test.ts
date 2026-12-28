import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';

import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { getDb, getDbIfExists } from '../../src/database/index';
import { evaluate } from '../../src/evaluator/engine';
import {
  type InMemoryEvaluation,
  InMemoryEvaluationStore,
} from '../../src/evaluator/inMemoryStore';
import { getProviderTokenUsage } from '../../src/util/tokenUsage';
import { createDeferred } from '../util/utils';

import type { EvaluatorRuntime } from '../../src/evaluator/runtime';
import type { EvaluateResult, TestSuite } from '../../src/types';

// Vitest starts this file in an isolated fork with its own config directory and memory cache.
const loadNodeRuntime = vi.hoisted(() => vi.fn());
vi.mock('../../src/node/evaluatorRuntime', () => {
  loadNodeRuntime();
  throw new Error('Explicit evaluation imported the default Node runtime');
});
vi.mock('../../src/database/index', { spy: true });

// Check module initialization before the per-test reset.
beforeAll(() => expect(loadNodeRuntime).not.toHaveBeenCalled());
beforeEach(() => {
  loadNodeRuntime.mockReset();
});

function fixture(id: string, waitForBoth: () => Promise<void>) {
  const record: InMemoryEvaluation = {
    id,
    config: {},
    persisted: false,
    prompts: [],
    results: [],
    vars: [],
    resultPersistenceFailed: false,
    finalResults: [],
    failedResults: [],
  };
  const writer = {
    write: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const runtime: EvaluatorRuntime<InMemoryEvaluation, EvaluateResult> = {
    createEvaluationStore: (record) => new InMemoryEvaluationStore(record),
    createResultWriters: () => [writer],
  };
  const suite: TestSuite = {
    providers: [
      {
        id: () => id,
        async callApi(prompt) {
          await waitForBoth();
          return { output: prompt, tokenUsage: { total: id === 'first' ? 7 : 11 } };
        },
      },
    ],
    prompts: [{ raw: '{{value}}', label: id }],
    tests: [{ vars: { value: id }, assert: [{ type: 'equals', value: id }] }],
  };
  const run = () => evaluate(suite, record, { eventSource: 'library' }, runtime);
  return { record, writer, runtime, suite, run };
}

it('isolates overlapping explicit runtimes from each other and from Node persistence', async () => {
  const bothStarted = createDeferred<void>();
  let started = 0;
  const waitForBoth = () => {
    if (++started === 2) {
      bothStarted.resolve();
    }
    return bothStarted.promise;
  };
  const first = fixture('first', waitForBoth);
  const second = fixture('second', waitForBoth);
  const resolved = second.suite.tests;
  second.suite.tests = [{ vars: { value: 'original' } }];
  second.runtime.resolveRuntimeTestSuite = (input) => {
    expect(input).toBe(second.suite);
    return { ...input, tests: resolved };
  };

  const returned = await Promise.all([first.run(), second.run()]);
  expect(
    returned.map((record) => [...getProviderTokenUsage(record).values()].map((u) => u.total)),
  ).toEqual([[7], [11]]);
  expect(returned[0]).toBe(first.record);
  expect(returned[1]).toBe(second.record);
  for (const { record, writer } of [first, second]) {
    const row = { response: { output: record.id }, success: true, score: 1 };
    expect(record.results).toMatchObject([row]);
    expect(record.results[0].error).toBeUndefined();
    expect(writer.write.mock.calls).toMatchObject([[row]]);
    expect(writer.close).toHaveBeenCalledTimes(1);
  }
  expect(second.suite.tests).toEqual([{ vars: { value: 'original' } }]);

  const failure = new Error('fixture store failure');
  first.runtime.createEvaluationStore = () => {
    throw failure;
  };
  assert.throws(first.run, (error) => error === failure);

  expect(loadNodeRuntime).not.toHaveBeenCalled();
  expect(getDb).not.toHaveBeenCalled();
  expect(getDbIfExists).not.toHaveBeenCalled();
  const dir = process.env.PROMPTFOO_CONFIG_DIR!;
  const files = existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' }) : [];
  expect(files.filter((file) => /\.(db|sqlite)(-|$)/.test(file))).toEqual([]);
  expect(process.exitCode).toBeUndefined();
});

it('isolates nested direct engine runs', async () => {
  const child = fixture('child', async () => {});
  const parent = fixture('first', async () => {
    await child.run();
  });
  const own = await parent.run();
  expect([...getProviderTokenUsage(own).values()].map((u) => u.total)).toEqual([7]);
  expect([...getProviderTokenUsage(child.record).values()].map((u) => u.total)).toEqual([11]);
});

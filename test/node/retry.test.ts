import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { Command } from 'commander';
import { eq } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import {
  deleteErrorResults,
  getErrorResultIds,
  recalculatePromptMetrics,
  retryCommand,
  setupRetryCommand,
} from '../../src/commands/retry';
import { getDb } from '../../src/database/index';
import { readSignalFile, updateEvalIds } from '../../src/database/signal';
import { evalResultsTable } from '../../src/database/tables';
import * as evaluator from '../../src/evaluator';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { getTotalResultRowCount } from '../../src/models/evalPerformance';
import EvalResult from '../../src/models/evalResult';
import { generateIdFromPrompt } from '../../src/models/prompt';
import { EchoProvider } from '../../src/providers/echo';
import * as sharing from '../../src/share';
import { ResultFailureReason } from '../../src/types/index';
import { setConfigDirectoryPath } from '../../src/util/config/manage';
import { createEvaluateResult } from '../factories/eval';
import { clearEvalTables } from '../util/evalDb';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

import type { Prompt, UnifiedConfig } from '../../src/types/index';

vi.mock('../../src/telemetry');

const { ERROR, ASSERT, NONE } = ResultFailureReason;
const prompt = { raw: 'Hello {{name}}', label: 'Greeting' };
const testCase = { vars: { name: 'World' } };
const flags = { verbose: true, share: false };
let directory: string;
const originalExitCode = process.exitCode;
beforeAll(() => runDbMigrations());
beforeEach(async () => {
  await clearEvalTables();
  directory = createTempDir();
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
  vi.useRealTimers();
  setConfigDirectoryPath(undefined);
  cliState.basePath = '';
  cliState.config = undefined;
  cliState.selectedProviderConfigs = undefined;
  removeTempDir(directory);
});

async function cli(id: string, ...args: string[]) {
  const program = new Command();
  setupRetryCommand(program);
  await program.parseAsync(['retry', id, ...args], { from: 'user' });
}

function override(config: Partial<UnifiedConfig>) {
  const file = path.join(directory, 'override.json');
  writeFileSync(file, JSON.stringify({ prompts: [prompt], tests: [testCase], ...config }));
  return file;
}

async function create(
  config: Partial<UnifiedConfig> = {},
  providerFilter?: unknown,
  prompts: Prompt[] = [prompt],
  provider = 'echo',
) {
  const record = await Eval.create(
    { providers: ['echo'], tests: [testCase], prompts, ...config },
    prompts,
    {
      runtimeOptions: { providerFilter: providerFilter as string },
      completedPrompts: prompts.map((p) => ({ ...p, id: generateIdFromPrompt(p), provider })),
    },
  );
  return (await Eval.findById(record.id))!;
}

async function seed(record: Eval, reason: ResultFailureReason = ERROR, testIdx = 0, promptIdx = 0) {
  const row = await EvalResult.createFromEvaluateResult(
    record.id,
    createEvaluateResult({
      provider: { id: 'echo' },
      prompt: record.prompts[promptIdx] ?? prompt,
      testCase,
      testIdx,
      promptIdx,
      success: reason === NONE,
      cost: 0.25,
      score: reason === NONE ? 1 : 0,
      failureReason: reason,
      response: { output: 'old output' },
    }),
  );
  return row.id;
}

it('deletes selected errors across runs, notifying both and resetting the emptied column', async () => {
  const first = await create();
  const second = await create();
  const deleted = await seed(first);
  const kept = await seed(first, ERROR, 1);
  await seed(first, NONE, 2);
  await seed(first, ASSERT, 3);
  const other = await seed(second);
  await recalculatePromptMetrics(second);
  expect(second.prompts[0].metrics).toMatchObject({ testErrorCount: 1, cost: 0.25 });
  expect((await getErrorResultIds(first.id)).sort()).toEqual([deleted, kept].sort());
  expect(await getTotalResultRowCount(first.id)).toBe(4);
  expect(await getTotalResultRowCount(second.id)).toBe(1);
  setConfigDirectoryPath(directory);
  vi.useFakeTimers({ toFake: ['Date'] });
  await deleteErrorResults([], first);
  expect(await getTotalResultRowCount(first.id)).toBe(4);
  await deleteErrorResults([deleted, other], first);
  expect(await getTotalResultRowCount(second.id)).toBe(1);
  await deleteErrorResults([other], second);
  expect(await getTotalResultRowCount(first.id)).toBe(3);
  expect(await getTotalResultRowCount(second.id)).toBe(0);
  expect(await getErrorResultIds(first.id)).toEqual([kept]);
  expect(updateEvalIds(readSignalFile()).sort()).toEqual([first.id, second.id].sort());
  await recalculatePromptMetrics(second);
  expect((await Eval.findById(second.id))?.prompts[0].metrics).toMatchObject({
    testErrorCount: 0,
    cost: 0,
  });
});

it('rebuilds weighted totals and rendered assertion counts from a legacy row and a retried row', async () => {
  const first = { type: 'equals', value: 'Hello World', metric: 'accuracy' } as const;
  const legacy = { vars: { label: 'accuracy', name: 'Ada' } };
  const record = await create({
    tests: [
      legacy,
      {
        ...testCase,
        assert: [
          { ...first, weight: 3 },
          { ...first, value: 'different' },
        ],
      },
    ],
  });
  const pass = { pass: true, score: 1, reason: 'passed', assertion: first };
  const kept = await EvalResult.createFromEvaluateResult(
    record.id,
    createEvaluateResult({
      prompt: record.prompts[0],
      provider: { id: 'echo' },
      testCase: legacy,
      testIdx: 0,
      promptIdx: 0,
      namedScores: { accuracy: 1.5, other: 0.5 },
      gradingResult: {
        ...pass,
        componentResults: [
          pass,
          { ...pass, pass: false, score: 0.5, assertion: { ...first, metric: '{{label}}' } },
        ],
      },
    }),
  );
  await seed(record, ERROR, 1);
  await retryCommand(record.id, flags);
  const saved = (await Eval.findById(record.id))!;
  expect((await saved.fetchResultsByTestIdx(0))[0].id).toBe(kept.id);
  expect(saved.prompts[0].metrics).toMatchObject({
    namedScores: { accuracy: 4.5, other: 0.5 },
    namedScoresCount: { accuracy: 4, other: 1 },
    namedScoreWeights: { accuracy: 6, other: 1 },
    assertPassCount: 2,
    assertFailCount: 2,
  });
});

it('reports missing evaluations and skips config loading if only assertions failed', async () => {
  await expect(retryCommand('missing', flags)).rejects.toThrow(/missing.*not found/);
  const record = await create();
  await seed(record, ASSERT);
  const result = await retryCommand(record.id, { ...flags, config: 'missing.json' });
  expect(await result.getResults()).toMatchObject([
    { failureReason: ASSERT, response: { output: 'old output' } },
  ]);
});

it('uses the original range and repetition to identify the requested error', async () => {
  const record = await create({
    tests: ['hidden', 'intended', 'pending'].map((name) => ({ vars: { name } })),
  });
  record.runtimeOptions = { filterRange: '1:3', repeat: 2 };
  await record.save();
  await seed(record, ERROR, 1);
  await retryCommand(record.id, flags);
  expect(await record.getResults()).toMatchObject([
    { testIdx: 1, success: true, response: { output: 'Hello intended' } },
  ]);
});

it.each([
  { useConfig: false, filterFirstN: 1 },
  { useConfig: true, filterFirstN: 1 },
  { useConfig: false, filterPattern: '^keep$' },
  { useConfig: true, filterPattern: '^keep$' },
])(
  'preserves retry indices across filtered tests and scenarios (%j)',
  async ({ useConfig, ...filters }) => {
    const tests = [
      { description: 'keep', vars: { name: 'first' } },
      { vars: { name: 'excluded' } },
    ];
    const last = { config: [{}], tests: [{ ...testCase, description: 'keep' }] };
    const record = await create({ tests, scenarios: [{ config: [{}], tests: [tests[0]] }, last] });
    record.runtimeOptions = filters;
    await record.save();
    await seed(record, ERROR, 2);
    const config = useConfig
      ? override({ providers: ['echo'], tests, scenarios: [{ config: [{}], tests }, last] })
      : undefined;
    await retryCommand(record.id, { ...flags, config });
    expect(await record.getResults()).toMatchObject([
      { testIdx: 2, success: true, response: { output: 'Hello World' } },
    ]);
  },
);

it.each([
  ['absent', /recorded ERROR/],
  ['[', /Invalid regex/],
  ['', /Invalid stored/],
] as const)(
  'preserves errors if a saved pattern cannot match (%s)',
  async (filterPattern, error) => {
    const record = await create();
    record.runtimeOptions = { filterPattern };
    await record.save();
    const id = await seed(record);
    const config = override({ providers: ['echo'] });
    const target = vi.spyOn(EchoProvider.prototype, 'callApi');
    await expect(retryCommand(record.id, { ...flags, config })).rejects.toThrow(error);
    expect(target).not.toHaveBeenCalled();
    expect(await getErrorResultIds(record.id)).toEqual([id]);
  },
);

it('preserves errors when a replacement config excludes a recorded pair', async () => {
  const record = await create();
  const id = await seed(record);
  const config = override({ providers: ['echo'], tests: [{ ...testCase, providers: [] }] });
  const target = vi.spyOn(EchoProvider.prototype, 'callApi');
  await expect(retryCommand(record.id, { ...flags, config })).rejects.toThrow(/recorded ERROR/);
  expect(target).not.toHaveBeenCalled();
  expect(await getErrorResultIds(record.id)).toEqual([id]);
});

it('replays default, case and scenario prompt IDs in their saved columns', async () => {
  const prompts = [
    { id: 'other-id', raw: 'other text', label: 'Other' },
    { id: 'selected-id', raw: 'selected text', label: 'Selected' },
  ];
  const selected = { prompts: ['selected-id'] };
  const record = await create(
    {
      // The loaded definitions are in a different order than the saved columns.
      prompts: [...prompts].reverse(),
      defaultTest: { prompts: ['other-id'] },
      tests: [testCase, { ...testCase, ...selected }],
      scenarios: [{ config: [selected], tests: [testCase] }],
    },
    null,
    prompts,
  );
  await seed(record, ERROR, 0, 0);
  await seed(record, ERROR, 1, 1);
  await seed(record, ERROR, 2, 1);
  await retryCommand(record.id, flags);
  const saved = (await Eval.findById(record.id))!;
  expect(saved.prompts.map((p) => p.label)).toEqual(['Other', 'Selected']);
  expect((await saved.getResults()).sort((a, b) => a.testIdx - b.testIdx)).toMatchObject([
    { testIdx: 0, promptIdx: 0, success: true, response: { output: 'other text' } },
    { testIdx: 1, promptIdx: 1, success: true, response: { output: 'selected text' } },
    { testIdx: 2, promptIdx: 1, success: true, response: { output: 'selected text' } },
  ]);
});

it.each([
  ['selected-target', 'different', /matched no providers/],
  ['[', 'different', /stored provider filter.*invalid regular expression/i],
  [42, 'different', /stored provider filter is invalid/i],
  ['', 'different', /stored provider filter is invalid/i],
  [{}, 'different', /stored provider filter is invalid/i],
  ['selected-target', 'selected-target', /saved provider\/prompt columns differ/],
])(
  'preserves errors on incompatible override of filter %s with %s and edited prompts',
  async (filter, label, error) => {
    const target = { id: 'echo', label: 'selected-target' };
    const record = await create({ providers: [target] }, filter, [prompt], target.label);
    const id = await seed(record);
    const config = override({
      providers: [{ id: 'echo', label }],
      prompts: [{ ...prompt, raw: 'Edited {{name}}' }],
    });
    await expect(retryCommand(record.id, { ...flags, config })).rejects.toThrow(error);
    expect(await record.getResults()).toMatchObject([{ id, failureReason: ERROR }]);
  },
);

it('filters live and stored providers when loading an override config', async () => {
  const record = await create(
    { providers: [{ id: 'echo', label: 'selected' }] },
    '^(selected|file:.*selected[.]cjs)$',
    [prompt],
    'selected',
  );
  await seed(record);
  // This path matches the raw filter. Its instantiated ID does not.
  writeFileSync(
    path.join(directory, 'selected.cjs'),
    `module.exports = class {
    id() { return 'different'; }
    async callApi() { return { output: 'wrong provider' }; }
  }`,
  );
  const config = override({
    providers: [
      'file://selected.cjs.missing',
      'file://selected.cjs',
      { id: 'echo', label: 'selected' },
    ],
    tests: [{ vars: { name: 'Replacement' } }],
  });
  await cli(record.id, '-c', config, '--no-share');
  expect(await record.getResults()).toMatchObject([
    { success: true, provider: { label: 'selected' }, response: { output: 'Hello Replacement' } },
  ]);
});

it.each([
  { args: [], limit: 1, delay: 2 },
  { args: ['--delay', '0'], limit: 4, delay: 0 },
  { args: ['--max-concurrency', '3', '--delay', '0'], limit: 3, delay: 0 },
  { args: ['--max-concurrency', '5', '--delay', '1'], limit: 1, delay: 1 },
])(
  'runs the selected errors with $limit concurrent calls and provider delay $delay',
  async ({ args, limit, delay }) => {
    const tests = ['World', 'Venus', 'Mars', 'Moon', 'Sun'].map((name) => ({ vars: { name } }));
    const record = await create({ tests, commandLineOptions: { maxConcurrency: 4, delay: 2 } });
    await seed(record, ASSERT);
    for (let idx = 1; idx < tests.length; idx++) {
      await seed(record, ERROR, idx);
    }
    let running = 0;
    let peak = 0;
    vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementation(async function (
      this: EchoProvider,
      input,
    ) {
      peak = Math.max(peak, ++running);
      await new Promise<void>((resolve) => setImmediate(resolve));
      running--;
      return { output: { input, workers: cliState.maxConcurrency, delay: this.delay } };
    });
    await cli(record.id, ...args, '--no-share');
    expect(process.exitCode).toBeUndefined();
    expect(peak).toBe(limit);
    const rows = (await record.getResults()).sort((a, b) => a.testIdx - b.testIdx);
    expect(rows.map((r) => r.response?.output)).toEqual([
      'old output',
      ...tests.slice(1).map(({ vars }) => ({ input: 'Hello ' + vars.name, workers: limit, delay })),
    ]);
  },
);

it.each([
  { first: { output: 'recovered' }, code: undefined, expected: 100, remaining: 1 },
  { first: { error: 'offline' }, code: '42', expected: 42, remaining: 2 },
])('exits with $expected for remaining errors', async ({ first, code, expected, remaining }) => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_FAILED_TEST_EXIT_CODE: code }));
  const record = await create({ tests: [testCase, testCase] });
  await seed(record, ERROR, 0);
  await seed(record, ERROR, 1);
  vi.spyOn(EchoProvider.prototype, 'callApi')
    .mockResolvedValueOnce(first)
    .mockResolvedValue({ error: 'offline' });
  const error = vi.spyOn(logger, 'error');
  const info = vi.spyOn(logger, 'info');
  await cli(record.id, '--no-share');
  expect(await getErrorResultIds(record.id)).toHaveLength(remaining);
  expect(process.exitCode).toBe(expected);
  expect(error).toHaveBeenCalledWith(expect.stringContaining(`${remaining} error`));
  expect(info).not.toHaveBeenCalledWith(expect.stringMatching(/Retry completed|No errors remain/));
});

it('returns unresolved retries to library callers without setting an exit code', async () => {
  const record = await create();
  await seed(record);
  vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValue({ error: 'offline' });
  const result = await retryCommand(record.id, flags);
  expect(result.id).toBe(record.id);
  expect(result.getStats().errors).toBe(1);
  expect(process.exitCode).toBeUndefined();
});

it('reports an interrupted evaluation in verbose mode and releases retry state', async () => {
  const record = await create();
  const id = await seed(record);
  const error = new Error('target unavailable');
  const log = vi.spyOn(logger, 'error');
  let excludedIds: string[] | undefined;
  const run = vi.spyOn(evaluator, 'evaluate').mockImplementationOnce(async () => {
    excludedIds = cliState._retryErrorResultIds;
    throw error;
  });
  await cli(record.id, '-v', '--max-concurrency', '3');
  expect(excludedIds).toEqual([id]);
  expect(run.mock.calls[0][2]?.showProgressBar).toBe(false);
  expect(process.exitCode).toBe(1);
  expect(log).toHaveBeenCalledWith(expect.any(String), { error, evalId: record.id });
  expect(await getErrorResultIds(record.id)).toEqual([id]);
  expect(cliState).toMatchObject({ retryMode: false, resume: false });
  expect(cliState.maxConcurrency).toBeUndefined();
  expect(cliState._retryErrorResultIds).toBeUndefined();
});

it.each(['url', 'missing', 'failure', 'disabled'] as const)(
  'keeps the committed retry when cloud sharing returns %s',
  async (outcome) => {
    const record = await create({
      sharing: { apiBaseUrl: 'https://share.example' },
      commandLineOptions: { share: outcome !== 'url' },
    });
    await seed(record);
    const url = 'https://share.example/result';
    const share = vi
      .spyOn(sharing, 'createShareableUrl')
      .mockResolvedValue(outcome === 'url' ? url : null);
    if (outcome === 'failure') {
      share.mockRejectedValue(new Error('offline'));
    }
    const warn = vi.spyOn(logger, 'warn');
    const info = vi.spyOn(logger, 'info');
    const args = { url: ['--share'], missing: [], failure: [], disabled: ['--no-share'] };
    await cli(record.id, ...args[outcome]);
    expect(process.exitCode).toBeUndefined();
    expect(await record.getResults()).toMatchObject([
      { success: true, response: { output: 'Hello World' } },
    ]);
    if (outcome === 'disabled') {
      expect(share).not.toHaveBeenCalled();
    } else {
      expect(share.mock.calls[0][0].id).toBe(record.id);
      if (outcome === 'url') {
        expect(info).toHaveBeenCalledWith(expect.stringContaining(url));
      } else {
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('promptfoo share ' + record.id));
      }
    }
  },
);

it('scopes large retry batches without exceeding the SQLite parameter limit', async () => {
  const record = await create();
  const deleted = await seed(record);
  const kept = await seed(record, ERROR, 1);
  // Rows already cleaned up still count towards the parameter limit.
  const ids = Array.from({ length: 32_765 }, (_, i) => String(i));
  await deleteErrorResults([...ids, deleted], record);
  expect(await getErrorResultIds(record.id)).toEqual([kept]);

  record.recordResultPersistenceFailure(createEvaluateResult({ testIdx: 1, promptIdx: 0 }));
  await deleteErrorResults([...ids, kept, await seed(record, ERROR, 2)], record);
  expect(await getErrorResultIds(record.id)).toEqual([kept]);
});

it('keeps the old error for a failed replacement when deleting a batch', async () => {
  const record = await create();
  const ids = [];
  for (let testIdx = 0; testIdx < 5; testIdx++) {
    ids.push(await seed(record, ERROR, testIdx));
  }
  record.recordResultPersistenceFailure(createEvaluateResult({ testIdx: 2, promptIdx: 0 }));
  await deleteErrorResults(ids, record);
  expect(await getErrorResultIds(record.id)).toEqual([ids[2]]);
});

it('keeps the errors of a shared copy that has the same result IDs', async () => {
  const record = await create();
  const id = await seed(record);
  const copy = await create();
  await copy.setResults(await EvalResult.findManyByEvalId(record.id));
  await retryCommand(record.id, flags);
  expect(await getErrorResultIds(record.id)).toEqual([]);
  expect(await getErrorResultIds(copy.id)).toEqual([id]);
});

it('keeps a successful sibling when an uploaded error reuses its result ID', async () => {
  const record = await create();
  const id = await seed(record);
  const [row] = await EvalResult.findManyByEvalId(record.id);
  const sibling = new EvalResult({
    ...row,
    promptIdx: 1,
    response: { output: 'other' },
    success: true,
    failureReason: NONE,
  });
  await record.setResults([sibling]);
  await retryCommand(record.id, flags);
  expect(await EvalResult.findManyByEvalId(record.id)).toContainEqual(
    expect.objectContaining({ id, promptIdx: 1, response: { output: 'other' } }),
  );
});

it('keeps the failed replacement of two errors with the same ID', async () => {
  const record = await create();
  const id = await seed(record);
  const [row] = await EvalResult.findManyByEvalId(record.id);
  await record.setResults([new EvalResult({ ...row, promptIdx: 1, response: null })]);
  record.recordResultPersistenceFailure(createEvaluateResult({ testIdx: 0, promptIdx: 1 }));

  await deleteErrorResults([id], record);
  expect(await EvalResult.findManyByEvalId(record.id)).toMatchObject([{ id, promptIdx: 1 }]);
});

it('keeps a new error with the same ID and position uploaded during retry', async () => {
  const record = await create();
  const id = await seed(record);
  const [row] = await EvalResult.findManyByEvalId(record.id);
  vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementationOnce(async () => {
    await record.setResults([new EvalResult({ ...row, response: { output: 'later' } })]);
    return { output: 'recovered' };
  });
  await retryCommand(record.id, flags);
  expect(await getErrorResultIds(record.id)).toEqual([id]);
  expect(await EvalResult.findById(id, record.id)).toMatchObject({ response: { output: 'later' } });
});

const retryPrompts = ['first', 'second'].map((raw) => ({ raw, label: raw }));

it('retries both saved columns when two ERROR rows reuse an ID', async () => {
  const record = await create({}, undefined, retryPrompts);
  await seed(record);
  const [row] = await EvalResult.findManyByEvalId(record.id);
  await record.setResults([
    new EvalResult({ ...row, promptIdx: 1, prompt: record.prompts[1], response: null }),
  ]);
  const call = vi.spyOn(EchoProvider.prototype, 'callApi');
  await retryCommand(record.id, flags);
  expect(call).toHaveBeenCalledTimes(2);
  const saved = await EvalResult.findManyByEvalId(record.id);
  expect(saved.sort((a, b) => a.promptIdx - b.promptIdx)).toMatchObject([
    { promptIdx: 0, success: true, response: { output: 'first' } },
    { promptIdx: 1, success: true, response: { output: 'second' } },
  ]);
});

it('compares a successful sibling that reuses the ID of a retried error', async () => {
  const score = { type: 'contains' as const, value: 'first' };
  const test = { ...testCase, assert: [score, { type: 'max-score' as const }] };
  const record = await create({ tests: [test] }, undefined, retryPrompts);
  const id = await seed(record);
  const [row] = await EvalResult.findManyByEvalId(record.id);
  const grade = { pass: true, score: 0.5, reason: 'partial credit' };
  await record.setResults([
    new EvalResult({
      ...row,
      testCase: test,
      promptIdx: 1,
      prompt: record.prompts[1],
      response: { output: 'kept' },
      success: true,
      failureReason: NONE,
      score: grade.score,
      gradingResult: { ...grade, componentResults: [{ ...grade, assertion: score }] },
    }),
  ]);
  const call = vi.spyOn(EchoProvider.prototype, 'callApi');
  await retryCommand(record.id, flags);
  expect(call).toHaveBeenCalledTimes(1);
  const saved = await EvalResult.findManyByEvalId(record.id);
  expect(saved.sort((a, b) => a.promptIdx - b.promptIdx)).toMatchObject([
    { promptIdx: 0, success: true, response: { output: 'first' } },
    { id, promptIdx: 1, success: false, failureReason: ASSERT, response: { output: 'kept' } },
  ]);
});

it.each([{ testIdx: 1 }, { promptIdx: 1 }, { failureReason: ASSERT }])(
  'preserves an error changed before retry starts (%j)',
  async (change) => {
    const record = await create({ tests: [testCase, testCase] }, undefined, retryPrompts);
    const id = await seed(record);
    const read = EvalResult.getErrorIndexRows;
    vi.spyOn(EvalResult, 'getErrorIndexRows').mockImplementationOnce(async (evalId) => {
      const db = await getDb();
      await db.update(evalResultsTable).set(change).where(eq(evalResultsTable.evalId, evalId));
      return read(evalId);
    });
    const call = vi.spyOn(EchoProvider.prototype, 'callApi');
    await expect(retryCommand(record.id, flags)).rejects.toThrow(/recorded ERROR rows changed/);
    expect(call).not.toHaveBeenCalled();
    expect(await EvalResult.findManyByEvalId(record.id)).toMatchObject([{ id, ...change }]);
  },
);

it('preserves ambiguous ERROR rows sharing an ID and position before retry starts', async () => {
  const record = await create();
  const id = await seed(record);
  const [row] = await EvalResult.findManyByEvalId(record.id);
  await record.setResults([new EvalResult({ ...row, response: { output: 'other' } })]);
  const call = vi.spyOn(EchoProvider.prototype, 'callApi');
  await expect(retryCommand(record.id, flags)).rejects.toThrow(/recorded ERROR rows changed/);
  expect(call).not.toHaveBeenCalled();
  expect(await getErrorResultIds(record.id)).toEqual([id, id]);
});

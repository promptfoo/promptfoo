import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import {
  deleteErrorResults,
  getErrorResultIds,
  recalculatePromptMetrics,
  retryCommand,
  setupRetryCommand,
} from '../../src/commands/retry';
import { readSignalFile, updateEvalIds } from '../../src/database/signal';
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

import type { AtomicTestCase, Prompt, UnifiedConfig } from '../../src/types/index';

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

async function seed(
  record: Eval,
  reason: ResultFailureReason = ERROR,
  testIdx = 0,
  promptIdx = 0,
  input: AtomicTestCase = testCase,
) {
  const template = record.prompts[promptIdx] ?? prompt;
  const row = await EvalResult.createFromEvaluateResult(
    record.id,
    createEvaluateResult({
      provider: {
        id: 'echo',
        label:
          record.prompts[promptIdx]?.provider === 'echo'
            ? undefined
            : record.prompts[promptIdx]?.provider,
      },
      prompt: {
        ...template,
        raw: template.raw.replace('{{name}}', String(input.vars?.name ?? '')),
      },
      testCase: input,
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
  await deleteErrorResults([]);
  expect(await getTotalResultRowCount(first.id)).toBe(4);
  await deleteErrorResults([deleted, other]);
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
  const retried = {
    ...testCase,
    assert: [
      { ...first, weight: 3 },
      { ...first, value: 'different' },
    ],
  };
  const record = await create({ tests: [legacy, retried] });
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
  await seed(record, ERROR, 1, 0, retried);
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
  await seed(record, ERROR, 1, 0, { vars: { name: 'intended' } });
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
    await seed(record, ERROR, 2, 0, {
      ...last.tests[0],
      metadata: { conversationId: '__scenario_1__' },
    });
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

it.each([null, [1], [0, 0], [-1], [0.5]].map((sampledTestIndices) => ({ sampledTestIndices })))(
  'keeps errors when the sample cannot be restored ($sampledTestIndices)',
  async ({ sampledTestIndices }) => {
    const record = await create();
    record.runtimeOptions = { sampledTestIndices };
    await record.save();
    const id = await seed(record);
    const target = vi.spyOn(EchoProvider.prototype, 'callApi');
    await expect(retryCommand(record.id, flags)).rejects.toThrow(/saved test sample/);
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
  await seed(record, ERROR, 2, 1, { ...testCase, metadata: { conversationId: '__scenario_0__' } });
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

it('retains explicit -c edits to multiple unsampled tests with stable indices', async () => {
  const tests = [{ vars: { name: 'first' } }, { vars: { name: 'second' } }];
  const record = await create({ tests });
  await seed(record, ERROR, 0, 0, tests[0]);
  await seed(record, ERROR, 1, 0, tests[1]);
  const config = override({
    providers: ['echo'],
    tests: [{ vars: { name: 'one' } }, { vars: { name: 'two' } }],
  });
  await retryCommand(record.id, { ...flags, config, maxConcurrency: 1 });
  expect((await record.getResults()).sort((a, b) => a.testIdx - b.testIdx)).toMatchObject([
    { success: true, response: { output: 'Hello one' } },
    { success: true, response: { output: 'Hello two' } },
  ]);
});

it('allows explicit corrections with unchanged scalar defaults on unsampled tests', async () => {
  const defaultTest = { vars: { context: 'shared' } };
  const record = await create({ defaultTest });
  await seed(record, ERROR, 0, 0, { vars: { ...defaultTest.vars, ...testCase.vars } });
  const config = override({
    providers: ['echo'],
    defaultTest,
    tests: [
      {
        vars: { name: 'fixed' },
        options: { temperature: 0.5 },
        assert: [{ type: 'equals', value: 'Hello fixed' }],
      },
    ],
  });
  await retryCommand(record.id, { ...flags, config });
  expect(await record.getResults()).toMatchObject([
    { success: true, response: { output: 'Hello fixed' } },
  ]);
});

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
      await seed(record, ERROR, idx, 0, tests[idx]);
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

it('keeps the old error for a failed replacement when deleting a batch', async () => {
  const record = await create();
  const ids = [];
  for (let testIdx = 0; testIdx < 5; testIdx++) {
    ids.push(await seed(record, ERROR, testIdx));
  }
  for (let testIdx = 0; testIdx < 4; testIdx++) {
    await seed(record, NONE, testIdx);
  }
  record.recordResultPersistenceFailure(createEvaluateResult({ testIdx: 2, promptIdx: 0 }));
  await deleteErrorResults(ids, record);
  expect((await getErrorResultIds(record.id)).sort()).toEqual([ids[2], ids[4]].sort());
});

it('does not route a saved error to a different provider with the same label', async () => {
  const record = await create(
    { providers: [{ id: 'echo', label: 'selected' }] },
    undefined,
    [prompt],
    'selected',
  );
  const id = await seed(record);
  const previous = (await EvalResult.findById(id))!;
  previous.provider = { id: 'different', label: 'selected' };
  await previous.save();
  const target = vi.spyOn(EchoProvider.prototype, 'callApi');
  await expect(retryCommand(record.id, flags)).rejects.toThrow(/ERROR input/);
  expect(target).not.toHaveBeenCalled();
  expect(await getErrorResultIds(record.id)).toEqual([id]);
});

it('ignores generated or redacted metadata unrelated to the target input', async () => {
  const record = await create();
  await seed(record, ERROR, 0, 0, {
    ...testCase,
    metadata: { token: 'private', evaluationId: record.id },
  });
  await retryCommand(record.id, flags);
  expect(await record.getResults()).toMatchObject([
    { success: true, response: { output: 'Hello World' } },
  ]);
});

it.each([
  { mismatch: 'provider output', input: { providerOutput: 'synthetic success' } },
  { mismatch: 'options', input: { options: { temperature: 0.2 } } },
  { mismatch: 'assertions', input: { assert: [{ type: 'contains' as const, value: 'pass' }] } },
  { mismatch: 'rendered prompt', input: {} },
])('rejects an interrupted replacement with different $mismatch', async ({ mismatch, input }) => {
  const record = await create();
  const id = await seed(record);
  const replacement = await seed(record, NONE, 0, 0, { ...testCase, ...input });
  if (mismatch === 'rendered prompt') {
    const row = (await EvalResult.findById(replacement))!;
    row.prompt = { ...row.prompt, raw: 'Wrong prompt with same label' };
    await row.save();
  }
  const target = vi.spyOn(EchoProvider.prototype, 'callApi');
  await expect(retryCommand(record.id, flags)).rejects.toThrow(/ERROR input/);
  expect(target).not.toHaveBeenCalled();
  await expect(deleteErrorResults([id], record)).rejects.toThrow(/ERROR input/);
  expect(await getErrorResultIds(record.id)).toEqual([id]);
});

it.each(['different input', 'older success'])(
  'does not treat an ambiguous row as an interrupted retry replacement (%s)',
  async (kind) => {
    const record = await create();
    if (kind === 'older success') {
      await seed(record, NONE);
    }
    const id = await seed(record);
    if (kind === 'different input') {
      await seed(record, NONE, 0, 0, { vars: { name: 'different' } });
    }
    const target = vi.spyOn(EchoProvider.prototype, 'callApi');
    await expect(retryCommand(record.id, flags)).rejects.toThrow(/ERROR input/);
    expect(target).not.toHaveBeenCalled();
    await expect(deleteErrorResults([id], record)).rejects.toThrow(/ERROR input/);
    expect(await getErrorResultIds(record.id)).toEqual([id]);
    expect(await record.getResults()).toHaveLength(2);
  },
);

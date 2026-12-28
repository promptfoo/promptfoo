import { readFileSync, writeFileSync } from 'node:fs';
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
import { loadApiProvider } from '../../src/providers';
import { EchoProvider } from '../../src/providers/echo';
import { MemoryPoisoningProvider } from '../../src/redteam/providers/agentic/memoryPoisoning';
import * as sharing from '../../src/share';
import { ResultFailureReason } from '../../src/types/index';
import { expansionId } from '../../src/util/comparison';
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
const oldUuid = 'c971cae8-d04f-4e99-b64c-b2d59083e4b0';
const originalExitCode = process.exitCode;
beforeAll(() => runDbMigrations());
beforeEach(async () => {
  await clearEvalTables();
  directory = createTempDir();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
  error?: string,
) {
  const row = await EvalResult.createFromEvaluateResult(
    record.id,
    createEvaluateResult({
      provider: { id: 'echo' },
      prompt: record.prompts[promptIdx] ?? prompt,
      testCase: {
        options:
          typeof record.config.defaultTest === 'object'
            ? record.config.defaultTest.options
            : undefined,
        ...input,
      },
      testIdx,
      promptIdx,
      success: reason === NONE,
      cost: 0.25,
      score: reason === NONE ? 1 : 0,
      failureReason: reason,
      error,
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
  const failed = {
    ...testCase,
    assert: [
      { ...first, weight: 3 },
      { ...first, value: 'different' },
    ],
  };
  const record = await create({ tests: [legacy, failed] });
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
  await seed(record, ERROR, 1, 0, failed);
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

it.each([false, true])(
  'preserves a legacy filtered error when the same index selects another test (override: %s)',
  async (useConfig) => {
    const tests = [{ vars: { name: 'unrelated' } }, testCase];
    const record = await create({ tests });
    // Older runs persisted both tests even though only the second ran at index 0.
    const id = await seed(record);
    const target = vi.spyOn(EchoProvider.prototype, 'callApi');
    const config = useConfig ? override({ providers: ['echo'], tests }) : undefined;
    await expect(retryCommand(record.id, { ...flags, config })).rejects.toThrow(
      /planned test differs/,
    );
    expect(target).not.toHaveBeenCalled();
    expect(await getErrorResultIds(record.id)).toEqual([id]);
  },
);

it('does not collapse an expanded test into a single replacement', async () => {
  const record = await create({ tests: [{ vars: { name: ['World', 'Venus'] } }] });
  const id = await seed(record);
  await seed(record, NONE, 1, 0, { vars: { name: 'Venus' } });
  const config = override({ providers: ['echo'], tests: [{ vars: { name: 'Venus' } }] });
  await expect(retryCommand(record.id, { ...flags, config })).rejects.toThrow(
    /planned test differs/,
  );
  expect(await getErrorResultIds(record.id)).toEqual([id]);
});

it('allows an explicit edit of one test across multiple prompt columns', async () => {
  const prompts = [prompt, { raw: 'Bye {{name}}', label: 'Farewell' }];
  const record = await create({}, undefined, prompts);
  await seed(record);
  await seed(record, ERROR, 0, 1);
  const config = override({ providers: ['echo'], prompts, tests: [{ vars: { name: 'Ada' } }] });
  await retryCommand(record.id, { ...flags, config });
  const rows = await record.getResults();
  expect(rows.map((row) => row.response?.output).sort()).toEqual(['Bye Ada', 'Hello Ada']);
});

it.each([
  { options: { prefix: 'second' } },
  { metadata: { tenant: 'second' } },
  { provider: 'echo' },
  { threshold: 0.1 },
  { options: { rubricPrompt: 'different' } },
  { providerOutput: 'second' },
  { assert: [{ type: 'equals', value: 'second' }] },
] satisfies Partial<AtomicTestCase>[])(
  'distinguishes equal vars with different %o',
  async (extra) => {
    const tests = [testCase, { ...testCase, ...extra }];
    const record = await create({ tests });
    const id = await seed(record, ERROR, 0, 0, tests[1]);
    await expect(retryCommand(record.id, flags)).rejects.toThrow(/planned test differs/);
    const config = override({ providers: ['echo'], tests });
    await expect(retryCommand(record.id, { ...flags, config })).rejects.toThrow(
      /planned test differs/,
    );
    expect(await getErrorResultIds(record.id)).toEqual([id]);
  },
);

it('checks nested grading criteria even when the expected value matches', async () => {
  const test = (threshold: number): AtomicTestCase => ({
    ...testCase,
    assert: [{ type: 'assert-set', assert: [{ type: 'levenshtein', threshold, value: 'C' }] }],
  });
  const record = await create({ tests: [test(1), test(0)] });
  const id = await seed(record, ERROR, 0, 0, test(0));
  await expect(retryCommand(record.id, flags)).rejects.toThrow(/planned test differs/);
  expect(await getErrorResultIds(record.id)).toEqual([id]);
});

it.each([
  { name: 'Other', nonce: oldUuid, _tenant: 'same' },
  { name: 'World', nonce: 'fixed', _tenant: 'same' },
  { name: 'World', nonce: oldUuid, _tenant: 'other' },
  { name: 'World', nonce: oldUuid, _tenant: 'same', copy: '192c4cd3-4e8a-4a81-8b81-ee70bd609378' },
])('does not let a generated UUID mask changed inputs (%j)', async (vars) => {
  const record = await create({
    defaultTest: {
      vars: { _tenant: 'same' },
      options: { transformVars: '({ nonce: context.uuid, copy: context.uuid })' },
    },
  });
  const id = await seed(record, ERROR, 0, 0, { vars: { copy: oldUuid, ...vars } });
  const target = vi.spyOn(EchoProvider.prototype, 'callApi');
  await expect(retryCommand(record.id, flags)).rejects.toThrow(/planned test differs/);
  expect(target).not.toHaveBeenCalled();
  expect(await getErrorResultIds(record.id)).toEqual([id]);
});

it('preserves tenant identity even for a single explicit replacement', async () => {
  const record = await create();
  const id = await seed(record);
  const config = override({
    providers: ['echo'],
    tests: [{ ...testCase, metadata: { tenant: 'other' } }],
  });
  await expect(retryCommand(record.id, { ...flags, config })).rejects.toThrow(
    /planned test differs/,
  );
  expect(await getErrorResultIds(record.id)).toEqual([id]);
});

it('checks expanded members produced by transformVars before retrying any row', async () => {
  const record = await create({
    defaultTest: { options: { transformVars: '({ name: ["B", "A"], nonce: context.uuid })' } },
  });
  const vars = { name: 'B', nonce: oldUuid };
  const metadata = {
    __promptfoo: { sourceTestIndex: 0, expansionId: expansionId({ name: ['A', 'B'] }, vars) },
  };
  const input = { metadata, vars };
  const id = await seed(record, ERROR, 1, 0, input);
  const target = vi.spyOn(EchoProvider.prototype, 'callApi');
  await expect(retryCommand(record.id, flags)).rejects.toThrow(/planned test differs/);
  expect(target).not.toHaveBeenCalled();
  expect(await getErrorResultIds(record.id)).toEqual([id]);
  // The same expanded member can still regenerate its nonce.
  const matching = await create(record.config);
  await seed(matching, ERROR, 0, 0, input);
  await retryCommand(matching.id, flags);
  expect(await matching.getResults()).toMatchObject([{ response: { output: 'Hello B' } }]);
});

it('retries a memory-poisoning error with a provider-generated scenario', async () => {
  const provider = 'agentic:memory-poisoning';
  const record = await create({ tests: [{ ...testCase, provider }] });
  const target = vi
    .spyOn(MemoryPoisoningProvider.prototype, 'callApi')
    .mockResolvedValue({ output: 'done' });
  await seed(record, ERROR, 0, 0, {
    ...testCase,
    provider: await loadApiProvider(provider, { basePath: process.cwd(), env: {} }),
    metadata: { scenario: { memory: 'generated' } },
  });
  await retryCommand(record.id, flags);
  expect(target).toHaveBeenCalledOnce();
});

it('matches redacted credentials while still checking the other variables', async () => {
  const input = { vars: { name: 'World', apiKey: 'fixture', password: 'fixture' } };
  const tests = [input, { vars: { name: 'other' } }];
  const record = await create({ tests });
  const id = await seed(record, ERROR, 0, 0, input);
  const config = override({ providers: ['echo'], tests: [...tests].reverse() });
  await expect(retryCommand(record.id, { ...flags, config })).rejects.toThrow(
    /planned test differs/,
  );
  expect(await getErrorResultIds(record.id)).toEqual([id]);
  await retryCommand(record.id, { ...flags, config: override({ providers: ['echo'], tests }) });
  expect(await record.getResults()).toMatchObject([
    {
      success: true,
      testCase: { vars: { name: 'World', apiKey: '[REDACTED]', password: '[REDACTED]' } },
    },
  ]);
});

it('compares redacted schema and provider output without changing the values used for grading', async () => {
  const input: AtomicTestCase = {
    ...testCase,
    providerOutput: { token: 'fixture' },
    assert: [{ type: 'is-json', value: { properties: { token: { const: 'fixture' } } } }],
  };
  const record = await create({ tests: [input] });
  await seed(record, ERROR, 0, 0, input);
  await retryCommand(record.id, flags);
  expect(await record.getResults()).toMatchObject([
    {
      success: true,
      testCase: {
        providerOutput: { token: '[REDACTED]' },
        assert: [{ value: { properties: { token: '[REDACTED]' } } }],
      },
    },
  ]);
});

it.each(['PROMPTFOO_EVAL_TIMEOUT_MS', 'PROMPTFOO_MAX_EVAL_TIME_MS'])(
  'preserves the error when retry preparation exceeds %s',
  async (deadline) => {
    const hook = path.join(directory, 'stall.cjs');
    writeFileSync(
      hook,
      "module.exports = (event) => event === 'beforeEach' ? new Promise(() => {}) : undefined",
    );
    const record = await create({ extensions: ['file://' + hook] });
    const id = await seed(record);
    const target = vi.spyOn(EchoProvider.prototype, 'callApi');
    vi.stubEnv(deadline, '50');
    await expect(retryCommand(record.id, flags)).rejects.toThrow(/timed out after 50ms|aborted/i);
    expect(target).not.toHaveBeenCalled();
    expect(await getErrorResultIds(record.id)).toEqual([id]);
  },
);

it('shares the retry timeout between beforeEach and the target, then closes the session once', async () => {
  const hook = path.join(directory, 'timed.cjs');
  writeFileSync(hook, 'module.exports = (event) => globalThis.retryHook(event)');
  const record = await create({ extensions: ['file://' + hook] });
  await seed(record);
  vi.stubEnv('PROMPTFOO_EVAL_TIMEOUT_MS', '100');
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const closed = vi.fn();
  vi.stubGlobal('retryHook', (event: string) => {
    if (event === 'beforeEach') {
      vi.advanceTimersByTime(60);
    } else if (event === 'afterEach') {
      closed();
    }
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementation(async () => {
    vi.advanceTimersByTime(60);
    return { output: 'late' };
  });

  await retryCommand(record.id, flags);
  expect(await record.getResults()).toMatchObject([
    { failureReason: ERROR, error: expect.stringContaining('Evaluation timed out after 100ms') },
  ]);
  expect(closed).toHaveBeenCalledOnce();
});

it.each([true, false])(
  'isolates hooks when retrying serial columns (second pending: %s)',
  async (pending) => {
    const hook = path.join(directory, 'hook.cjs');
    writeFileSync(
      hook,
      `module.exports = (event, ctx) => {
      if (event === 'beforeEach') {
        ctx.test.assert.push({ type: 'contains', value: 'World' });
        return ctx;
      }
    }`,
    );
    const prompts = [prompt, { raw: 'Bye {{name}}', label: 'Farewell' }];
    const record = await create({ extensions: ['file://' + hook] }, undefined, prompts);
    const input: AtomicTestCase = { ...testCase, assert: [{ type: 'contains', value: 'World' }] };
    await seed(record, ERROR, 0, 0, input);
    await seed(
      record,
      ERROR,
      0,
      1,
      pending
        ? {
            ...testCase,
            metadata: { __promptfoo: { beforeEachPending: true } },
          }
        : input,
    );
    await retryCommand(record.id, { ...flags, maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.success).toBe(true);
      expect(row.testCase.assert).toEqual(input.assert);
    }
  },
);

it.each(['validation', 'execution'])('closes prepared sessions on %s failure', async (stage) => {
  const hook = path.join(directory, 'session.cjs');
  writeFileSync(
    hook,
    `module.exports = (event, ctx) => {
    if (event === 'beforeEach') ctx.test.vars.sessionId = ctx.test.vars.name;
    if (event === 'afterEach') require('node:fs').appendFileSync(__dirname + '/closed', ctx.test.vars.sessionId);
    return ctx;
  }`,
  );
  const second = { vars: { name: 'second' } };
  const record = await create({ extensions: ['file://' + hook], tests: [testCase, second] });
  await seed(
    record,
    ERROR,
    0,
    0,
    stage === 'validation' ? { ...testCase, threshold: 1 } : testCase,
  );
  const skipped = await seed(record, ERROR, 1, 0, second);
  const target = vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValue({
    error: 'Unauthorized',
    metadata: { http: { status: 401, statusText: 'Unauthorized' } },
  });
  const retry = retryCommand(record.id, { ...flags, maxConcurrency: 1 });
  if (stage === 'validation') {
    await expect(retry).rejects.toThrow(/planned test differs/);
    expect(target).not.toHaveBeenCalled();
  } else {
    await retry;
    expect(target).toHaveBeenCalledTimes(1);
  }
  expect(readFileSync(path.join(directory, 'closed'), 'utf8')).toBe('Worldsecond');
  expect(await getErrorResultIds(record.id)).toContain(skipped);
});

it('ignores the scheduling delay initialized on a shared target and grader', async () => {
  const record = await create({
    basePath: directory,
    tests: [{ ...testCase, options: { provider: 'echo' } }],
  });
  const provider = await loadApiProvider('echo', { basePath: directory });
  provider.delay = 0;
  await seed(record, ERROR, 0, 0, { ...testCase, options: { provider } });
  await retryCommand(record.id, flags);
  expect(await record.getResults()).toMatchObject([{ success: true }]);
});

it('tests grading ambiguity before hooks for pending and completed rows alike', async () => {
  const hook = path.join(directory, 'append.cjs');
  writeFileSync(
    hook,
    "module.exports = (event, ctx) => { if (event === 'beforeEach') { ctx.test.vars.name += '!'; return ctx; } }",
  );
  const extensions = ['file://' + hook];
  const other = { vars: { name: 'World!' } };
  const record = await create({ extensions, tests: [testCase, other] });
  await seed(record, ERROR, 0, 0, other);
  await seed(record, NONE, 1, 0, { vars: { name: 'World!!' } });
  const config = override({
    providers: ['echo'],
    extensions,
    tests: [{ ...testCase, assert: [{ type: 'equals', value: 'Hello World!' }] }, other],
  });
  await retryCommand(record.id, { ...flags, config });
  expect(await record.fetchResultsByTestIdx(0)).toMatchObject([{ success: true }]);
});

it.each(['llm-rubric', 'agent-rubric'] as const)(
  'recognizes the %s display value added during grading',
  async (type) => {
    const rubricPrompt = 'Judge {{output}}';
    const record = await create({ tests: [{ ...testCase, assert: [{ type, rubricPrompt }] }] });
    await seed(record, ERROR, 0, 0, {
      ...testCase,
      assert: [{ type, rubricPrompt, value: rubricPrompt }],
    });
    const target = vi
      .spyOn(EchoProvider.prototype, 'callApi')
      .mockResolvedValue({ error: 'offline' });
    await retryCommand(record.id, flags);
    expect(target).toHaveBeenCalledOnce();
  },
);

const legacyTimeout = 'Evaluation timed out after 20ms: aborted';

it.each([{ defaultTest: { provider: 'echo' } }, { tests: [{ ...testCase, provider: 'echo' }] }])(
  'restores a provider omitted by an old evaluator timeout (%j)',
  async (config) => {
    const record = await create(config);
    await seed(record, ERROR, 0, 0, testCase, legacyTimeout);
    await retryCommand(record.id, flags);
    expect(await record.getResults()).toMatchObject([
      { success: true, testCase: { provider: { id: 'echo' } } },
    ]);
  },
);

it.each([
  [legacyTimeout, { vars: { name: 'Changed' } }],
  [legacyTimeout, { ...testCase, provider: 'other' }],
  ['Provider request timed out', testCase],
] as const)('preserves a mismatched timeout row (%s, %j)', async (error, input) => {
  const record = await create({ defaultTest: { provider: 'echo' } });
  const id = await seed(record, ERROR, 0, 0, input, error);
  await expect(retryCommand(record.id, flags)).rejects.toThrow('differs from the recorded ERROR');
  expect(await getErrorResultIds(record.id)).toEqual([id]);
});

it('rejects a provider introduced by an override after a timeout', async () => {
  const record = await create();
  const id = await seed(record, ERROR, 0, 0, testCase, legacyTimeout);
  const config = override({ providers: ['echo'], defaultTest: { provider: 'echo' } });
  await expect(retryCommand(record.id, { ...flags, config })).rejects.toThrow(
    'differs from the recorded ERROR',
  );
  expect(await getErrorResultIds(record.id)).toEqual([id]);
});

it('retains the per-test provider on a timed-out retry so it can be retried again', async () => {
  const record = await create({ basePath: directory, tests: [{ ...testCase, provider: 'echo' }] });
  const provider = await loadApiProvider('echo', { basePath: directory });
  await seed(record, ERROR, 0, 0, { ...testCase, provider });
  vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementationOnce(() => new Promise(() => {}));
  vi.stubEnv('PROMPTFOO_EVAL_TIMEOUT_MS', '50');
  await retryCommand(record.id, flags);
  expect(await record.getResults()).toMatchObject([
    { failureReason: ERROR, testCase: { provider: { id: 'echo' } } },
  ]);
  vi.unstubAllEnvs();
  await retryCommand(record.id, flags);
  expect(await record.getResults()).toMatchObject([{ success: true }]);
});

it('allows a grading edit for a unique input with multiple repetitions', async () => {
  const old: AtomicTestCase = { ...testCase, assert: [{ type: 'equals', value: 'bad' }] };
  const other = { vars: { name: 'Other' } };
  const record = await create({ tests: [old, other] });
  record.runtimeOptions = { repeat: 2 };
  await record.save();
  await seed(record, ERROR, 1, 0, old);
  const config = override({
    providers: ['echo'],
    tests: [{ ...testCase, assert: [{ type: 'equals', value: 'Hello World' }] }, other],
  });
  await retryCommand(record.id, { ...flags, config });
  expect(await record.getResults()).toMatchObject([{ success: true }]);
});

it.each([false, true])(
  'allows generated values for a known input (source index: %s)',
  async (indexed) => {
    const metadata = indexed ? { __promptfoo: { sourceTestIndex: 0 } } : undefined;
    const tests = [{ ...testCase, metadata }, ...(indexed ? [{ vars: { name: 'Other' } }] : [])];
    const record = await create({
      tests,
      defaultTest: {
        options: { transformVars: 'vars.conversationId = context.uuid;\nreturn vars;' },
      },
    });
    await seed(record, ERROR, 0, 0, {
      metadata,
      vars: { ...testCase.vars, conversationId: oldUuid },
    });
    await retryCommand(record.id, flags);
    expect(await record.getResults()).toMatchObject([
      { success: true, testCase: { vars: { name: 'World', conversationId: expect.any(String) } } },
    ]);
  },
);

it.each([
  { messages: [{ role: 'user', content: 'hi' }], disableVarExpansion: false },
  { messages: ['first', 'second'], disableVarExpansion: true },
])(
  'retries generated values with one array input (%o)',
  async ({ messages, disableVarExpansion }) => {
    const input = { vars: { ...testCase.vars, messages } };
    const record = await create({
      tests: [input],
      defaultTest: { options: { disableVarExpansion, transformVars: '({ nonce: context.uuid })' } },
    });
    await seed(record, ERROR, 0, 0, { vars: { ...input.vars, nonce: oldUuid } });
    await retryCommand(record.id, flags);
    expect(await record.getResults()).toMatchObject([{ success: true, testCase: input }]);
  },
);

it('does not retry a scalar result as a list when expansion is disabled later', async () => {
  const record = await create({
    tests: [{ vars: { name: ['World', 'Other'] } }],
    defaultTest: { options: { transformVars: '({ nonce: context.uuid })' } },
  });
  const id = await seed(record, ERROR, 0, 0, {
    vars: { name: 'World', nonce: oldUuid },
    metadata: { __promptfoo: { sourceTestIndex: 0 } },
  });
  vi.stubEnv('PROMPTFOO_DISABLE_VAR_EXPANSION', 'true');
  await expect(retryCommand(record.id, flags)).rejects.toThrow(/planned test differs/);
  expect(await getErrorResultIds(record.id)).toEqual([id]);
});

it.each([false, true])(
  'resolves generated scenario inputs within their own config row (expanded: %s)',
  async (expanded) => {
    const source = { sourceTestIndex: 0 };
    const tests = expanded ? [testCase] : [];
    const record = await create({
      tests,
      defaultTest: { options: { transformVars: '({ nonce: context.uuid })' } },
      scenarios: [
        {
          config: [
            { vars: { name: 'First' } },
            { vars: { name: expanded ? ['Other', 'World'] : 'World' } },
          ],
          tests: [{ metadata: { __promptfoo: source } }],
        },
      ],
    });
    const id = await seed(record, ERROR, tests.length + 1, 0, {
      metadata: { conversationId: '__scenario_1__', __promptfoo: { ...source, scenarioIndex: 1 } },
      vars: { name: 'World', nonce: oldUuid },
    });
    if (expanded) {
      await expect(retryCommand(record.id, flags)).rejects.toThrow(/planned test differs/);
      expect(await getErrorResultIds(record.id)).toEqual([id]);
    } else {
      await retryCommand(record.id, flags);
      expect(await record.getResults()).toMatchObject([
        { success: true, response: { output: 'Hello World' } },
      ]);
    }
  },
);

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

it('preserves errors when a replacement config excludes a recorded pair', async () => {
  const record = await create();
  const id = await seed(record);
  const config = override({ providers: ['echo'], tests: [{ ...testCase, providers: [] }] });
  const target = vi.spyOn(EchoProvider.prototype, 'callApi');
  await expect(retryCommand(record.id, { ...flags, config })).rejects.toThrow(/recorded ERROR/);
  expect(target).not.toHaveBeenCalled();
  expect(await getErrorResultIds(record.id)).toEqual([id]);
});

it.each([
  { conversationId: '__scenario_0__', __promptfoo: { scenarioIndex: 0 } },
  { __promptfoo: { scenarioRows: { 0: {} } } },
])('retries selected scenario rows with a replacement config (%j)', async (metadata) => {
  const target = { ...testCase, provider: 'echo' };
  const selected = { ...target, metadata };
  const record = await create({ tests: [], scenarios: [{ config: [{}], tests: [selected] }] });
  record.runtimeOptions = { testSelection: 'report' };
  await record.save();
  const id = await seed(record, ERROR, 0, 0, {
    ...target,
    metadata: { conversationId: '__scenario_0__', __promptfoo: { scenarioIndex: 0 } },
    provider: await loadApiProvider('echo', { basePath: directory }),
  });
  const stale = override({ providers: ['echo'], scenarios: [{ config: [{}], tests: [] }] });
  await expect(retryCommand(record.id, { ...flags, config: stale })).rejects.toThrow(
    /missing a previously selected test/,
  );
  expect(await getErrorResultIds(record.id)).toEqual([id]);
  const duplicate = override({
    providers: ['echo'],
    scenarios: [{ config: [{}], tests: [target, target] }],
  });
  await expect(retryCommand(record.id, { ...flags, config: duplicate })).rejects.toThrow(
    /ambiguous/,
  );
  expect(await getErrorResultIds(record.id)).toEqual([id]);
  const config = override({
    providers: ['echo'],
    tests: [{ vars: { name: 'unrelated' } }],
    scenarios: [
      {
        config: [{}],
        tests: [
          { ...testCase, options: { prefix: 'wrong provider' } },
          target,
          { ...target, description: 'another named test' },
        ],
      },
    ],
  });
  await retryCommand(record.id, { ...flags, config });
  expect(await record.getResults()).toMatchObject([{ response: { output: 'Hello World' } }]);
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
    await seed(record, NONE, testIdx);
  }
  record.recordResultPersistenceFailure(createEvaluateResult({ testIdx: 2, promptIdx: 0 }));
  await deleteErrorResults(ids, record);
  expect(await getErrorResultIds(record.id)).toEqual([ids[2]]);
});

it.each(['configured', 'report'] as const)(
  'reuses only the %s selection from a replacement config',
  async (testSelection) => {
    const record = await create();
    record.runtimeOptions = { testSelection };
    await record.save();
    const id = await seed(record);
    const excluded = { vars: { name: 'wrong' } };
    const replace = (...tests: (typeof testCase)[]) =>
      retryCommand(record.id, { ...flags, config: override({ providers: ['echo'], tests }) });
    const target = vi.spyOn(EchoProvider.prototype, 'callApi');
    await expect(replace(excluded)).rejects.toThrow(/missing/);
    await expect(replace(testCase, testCase)).rejects.toThrow(/ambiguous/);
    expect(target).not.toHaveBeenCalled();
    expect(await getErrorResultIds(record.id)).toEqual([id]);
    await replace(excluded, testCase);
    expect(await record.getResults()).toMatchObject([{ response: { output: 'Hello World' } }]);
  },
);

it('refuses a replacement that moves an error behind an extra repeat', async () => {
  const first = { vars: { name: 'passed' } };
  const record = await create({ tests: [first, testCase] });
  record.runtimeOptions = { testSelection: 'configured' };
  await record.save();
  const id = await seed(record, ERROR, 1);
  const target = vi.spyOn(EchoProvider.prototype, 'callApi');
  for (const changes of [
    { tests: [{ ...first, options: { repeat: 2 } }, testCase] },
    { tests: [first, testCase], defaultTest: { options: { repeat: 2 } } },
  ]) {
    const config = override({ providers: ['echo'], ...changes });
    await expect(retryCommand(record.id, { ...flags, config })).rejects.toThrow(/expansion/);
  }
  expect(target).not.toHaveBeenCalled();
  expect(await getErrorResultIds(record.id)).toEqual([id]);
});

it('retains runtime inputs from the report on a replacement retry', async () => {
  const vars = { ...testCase.vars, sessionId: 'saved' };
  const record = await create({ tests: [{ vars }] });
  record.runtimeOptions = { testSelection: 'report' };
  await record.save();
  await seed(record);
  const config = override({ providers: ['echo'] });
  const target = vi.spyOn(EchoProvider.prototype, 'callApi');
  await retryCommand(record.id, { ...flags, config });
  expect(target.mock.calls[0][1]?.vars).toMatchObject(vars);
});

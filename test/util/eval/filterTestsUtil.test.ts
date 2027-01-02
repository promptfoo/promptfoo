import { mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it, onTestFinished, vi } from 'vitest';
import { runAssertions } from '../../../src/assertions/index';
import { runDbMigrations } from '../../../src/migrate';
import Eval from '../../../src/models/eval';
import { doEval } from '../../../src/node/doEval';
import { ResultFailureReason } from '../../../src/types/results';
import { filterTests } from '../../../src/util/eval/filterTests';
import { createEvaluateResult } from '../../factories/eval';
import { createTempDir, removeTempDir } from '../utils';

import type { AtomicTestCase, EvaluateResult, Vars } from '../../../src/types/index';

const { ASSERT, ERROR, NONE } = ResultFailureReason;
const passed = { vars: { input: 'passed' } };
const failed = { vars: { input: 'failed' } };
const errored = { vars: { input: 'errored' } };
const suite = { providers: [], prompts: [], tests: [passed, failed, errored] };

// Version 2 exports lack testCase. Some cloud rows also lack provider.
type StoredResult = Omit<Partial<EvaluateResult>, 'provider'> & {
  provider?: EvaluateResult['provider'] | null;
};

function resultsFile(results: StoredResult[]) {
  const directory = createTempDir();
  onTestFinished(() => removeTempDir(directory));
  const file = path.join(directory, 'results.json');
  writeFileSync(file, JSON.stringify({ results: { version: 2, results } }));
  return file;
}

it.each([
  ['failing', [failed, errored]],
  ['failingOnly', [failed]],
  ['errorsOnly', [errored]],
] as const)('selects %s cases from a results file', async (flag, expected) => {
  const file = resultsFile([
    { ...passed, success: true, failureReason: NONE },
    // #5849. runEval can resolve a file into vars while testCase still names it.
    {
      ...failed,
      success: false,
      failureReason: ASSERT,
      testCase: { vars: { input: 'file://input.txt' } },
    },
    { ...errored, success: false, failureReason: ERROR },
  ]);
  expect(await filterTests(suite, { [flag]: file })).toEqual(expected);
});

it('combines failures and errors from separate sources, keeping the first session for each strategy', async () => {
  const first = { ...failed.vars, sessionId: 'first' };
  const later = { ...failed.vars, sessionId: 'later', _conversation: [] };
  const basic = { ...failed, metadata: { strategyId: 'basic' } };
  const jailbreak = { ...failed, metadata: { strategyId: 'jailbreak' } };
  const failingOnly = resultsFile([
    { vars: first, success: false, failureReason: ASSERT },
    { ...passed, success: false, failureReason: ERROR },
  ]);
  const errorsOnly = resultsFile([
    { vars: later, success: false, failureReason: ERROR },
    { ...errored, success: false, failureReason: ERROR },
    { ...passed, success: false, failureReason: ASSERT },
  ]);
  const differentInput = { ...errored, metadata: basic.metadata };
  const tests = [basic, jailbreak, passed, differentInput];
  expect(await filterTests({ ...suite, tests }, { failingOnly, errorsOnly })).toEqual([
    { ...basic, vars: first },
    { ...jailbreak, vars: first },
    differentInput,
  ]);
});

it('matches missing vars and an absent or explicit none strategy only once', async () => {
  const current = { description: 'current' };
  const tests = [{ vars: {} }, current, { metadata: { strategyId: 'none' } }];
  const failing = resultsFile([{ success: false }]);
  expect(await filterTests({ ...suite, tests }, { failing })).toEqual([current]);
});

it('prefers saved IDs for ambiguous JSON names and honors explicit paths', async () => {
  await runDbMigrations();
  const dir = mkdtempSync('promptfoo-report-');
  onTestFinished(() => removeTempDir(dir));
  const file = path.join(dir, 'nightly.JsOn');
  const lowercase = path.join(dir, 'report.json');
  const results = [{ ...errored, success: false, failureReason: ERROR }];
  for (const name of [file, lowercase]) {
    writeFileSync(name, JSON.stringify({ results: { results } }));
  }
  const rerun = (failing: string) => filterTests(suite, { failing });
  expect(await rerun(file)).toEqual([errored]);

  for (const id of ['nightly.JSON', 'nightly/2026.JSON', './missing.JSON', file]) {
    const record = await Eval.create({}, [], { id });
    await record.addResult(createEvaluateResult({ ...failed, testCase: failed, success: false }));
    expect(await rerun(id)).toEqual([failed]);
  }

  const lookup = vi.spyOn(Eval, 'findById');
  onTestFinished(() => lookup.mockRestore());
  const parent = `../${path.basename(process.cwd())}/${file}`;
  for (const explicit of [lowercase, `./${file}`, parent, path.resolve(file)]) {
    expect(await rerun(explicit)).toEqual([errored]);
  }
  expect(lookup).not.toHaveBeenCalled();
});

it('reads a non-JSON identifier from the DB, returning no cases for missing or unreadable records', async () => {
  await runDbMigrations();
  const id = 'prior-eval.txt';
  const record = await Eval.create({}, [], { id });
  await record.addResult(
    createEvaluateResult({ ...failed, testCase: failed, success: false, failureReason: ASSERT }),
  );
  expect(await filterTests(suite, { failing: id })).toEqual([failed]);
  expect(await filterTests(suite, { failing: 'missing-eval' })).toEqual([]);

  const read = vi
    .spyOn(Eval.prototype, 'toEvaluateSummary')
    .mockRejectedValue(new Error('read failed'));
  onTestFinished(() => read.mockRestore());
  expect(await filterTests(suite, { failing: id })).toEqual([]);
});

it('selects no tests when unmatched failures predate stored test cases', async () => {
  const failing = resultsFile([{ success: false, vars: { input: 'unavailable' } }]);
  expect(await filterTests(suite, { failing })).toEqual([]);
});

it('selects no assertion failures when only errors are present', async () => {
  const failingOnly = resultsFile([{ ...errored, success: false, failureReason: ERROR }]);
  expect(await filterTests(suite, { failingOnly })).toEqual([]);
});

it.each([
  ['failing', '{'],
  ['failingOnly', '{}'],
  ['errorsOnly', '{"results":{"results":null}}'],
  ['failing', '{"results":{"results":[null]}}'],
  ['failingOnly', '{"results":{"results":[{"success":"false"}]}}'],
  ['failing', undefined],
] as const)('rejects unreadable or invalid exports for %s (%s)', async (flag, contents) => {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const file = path.join(dir, 'previous.JSON');
  if (contents !== undefined) {
    writeFileSync(file, contents);
  }
  await expect(filterTests(suite, { [flag]: file })).rejects.toThrow(file);
});

it('selects no cases from a valid empty results file', async () => {
  expect(await filterTests(suite, { failing: resultsFile([]) })).toEqual([]);
});

it('reruns current cases with their saved session, custom state or supplied history (#5770, #7071)', async () => {
  const states: Record<string, Vars> = {
    plain: {},
    session: { sessionId: 'goat-session-123' },
    history: { _conversation: [{ role: 'user', content: 'hello' }] },
    metadata: { _customMetadata: { injected: true } },
  };
  const tests = Object.keys(states).map((input) => ({ description: 'current', vars: { input } }));
  const file = resultsFile(
    tests.map(({ vars }) => ({
      success: false,
      vars: { ...vars, ...states[vars.input] },
      testCase: { description: 'stored', vars: { ...vars, _conversation: [] } },
    })),
  );
  const record = await doEval(
    { filterFailing: file, write: false, share: false, table: false },
    {
      providers: ['echo'],
      prompts: ['{{input}}:{{sessionId}}{{_conversation[0].content}}{{_customMetadata.injected}}'],
      // The caller supplies history from its previous run.
      defaultTest: { options: { disableConversationVar: true } },
      tests: [...tests, { vars: { input: 'unmatched' } }],
    },
    undefined,
    {},
  );
  const results = (await record.getResults()).sort((a, b) => a.testIdx - b.testIdx);
  expect(results.map((r) => r.testCase)).toMatchObject(tests);
  expect(results.map((r) => r.response?.output)).toEqual([
    'plain:',
    'session:goat-session-123',
    'history:hello',
    'metadata:true',
  ]);
});

it.each<{ format: string; vars: Vars }>([
  { format: 'merged', vars: { prompt: '😊\ufe00', lang: 'en' } },
  { format: 'legacy', vars: { prompt: '😊\ufe00' } },
])(
  'prefers the $format result with state and restores it over stale config vars',
  async ({ vars }) => {
    const current = {
      description: 'current',
      vars: { prompt: '😊\ufe00', sessionId: 'old', _conversation: [] },
    };
    const fresh = { description: 'unmodified', vars: { prompt: 'fresh' } };
    const defaultTest = { vars: { prompt: 'default', lang: 'en' } };
    const state = {
      sessionId: 'new',
      _conversation: [{ role: 'user', content: 'follow-up' }],
      _metadata: { injected: true },
    };
    const failing = resultsFile([
      {
        success: false,
        vars: { ...vars, ...fresh.vars },
        testCase: { description: 'stored', vars: { ...fresh.vars, _conversation: [] } },
      },
      { success: false, vars: { ...vars, prompt: 'wrong', sessionId: 'wrong' } },
      { success: false, vars },
      { success: false, vars: { ...vars, ...state }, testCase: { vars, description: 'stored' } },
    ]);
    expect(
      await filterTests({ ...suite, tests: [fresh, current], defaultTest }, { failing }),
    ).toEqual([fresh, { description: 'current', vars: { prompt: '😊\ufe00', ...state } }]);
    expect(current.vars.sessionId).toBe('old');
  },
);

const absolute = { id: `file://${path.resolve('provider.js')}` };
const labeled = { id: 'openai:gpt-4', label: 'target' };
it.each([
  ['file://./provider.js', absolute, true],
  ['./provider.js', absolute, true],
  ['agentic:memory-poisoning', null, true],
  ['agentic:memory-poisoning', undefined, true],
  ['agentic:memory-poisoning', labeled, false],
  ['target', labeled, true],
  [undefined, labeled, true],
] as const)(
  'matches configured provider %s with stored %j: %s',
  async (provider, stored, matches) => {
    const current = { ...failed, provider };
    const failing = resultsFile([{ ...failed, success: false, provider: stored }]);
    expect(await filterTests({ ...suite, tests: [current] }, { failing })).toEqual(
      matches ? [current] : [],
    );
  },
);

it.each([
  { threshold: 0.9, assertionPass: true, pass: false },
  { threshold: 0, assertionPass: false, pass: true },
  { threshold: undefined, assertionPass: true, pass: true },
  { threshold: undefined, assertionPass: false, pass: false },
])(
  'preserves grading for a generated case with threshold $threshold and assertion pass=$assertionPass',
  async ({ threshold, assertionPass, pass }) => {
    const testCase: AtomicTestCase = {
      ...failed,
      threshold,
      assert: [
        { type: 'javascript', value: `({ pass: ${assertionPass}, score: 0.8, reason: 'custom' })` },
      ],
    };
    const failing = resultsFile([{ ...failed, testCase, success: false }]);
    const tests = await filterTests({ ...suite, tests: [] }, { failing });
    expect(tests).toHaveLength(1);
    expect(tests[0].threshold).toBe(threshold);
    const grade = (test: AtomicTestCase) =>
      runAssertions({ test, providerResponse: { output: 'saved' } });
    const grading = await grade(tests[0] as AtomicTestCase);
    expect(grading).toEqual(await grade(testCase));
    expect(grading).toMatchObject({
      pass,
      score: 0.8,
      componentResults: [{ pass: assertionPass, score: 0.8 }],
    });
  },
);

it('prefers a current threshold to the saved threshold', async () => {
  const current = { ...failed, threshold: 0.7 };
  const failing = resultsFile([
    { ...failed, success: false, testCase: { ...failed, threshold: 0.9 } },
  ]);
  const tests = await filterTests({ ...suite, tests: [current] }, { failing });
  expect(tests).toEqual([current]);
});

it('rebuilds generated cases once without stale credentials or runtime state', async () => {
  const inputs = { prompt: 'generated', session_id: 'authored', profile: { name: 'alex' } };
  const vars = { ...inputs, sessionId: 'stale', _conversation: [], _custom: true, _: 1 };
  const generated = {
    description: 'cipher',
    metadata: { pluginId: 'cipher-code' },
    assert: [{ type: 'contains' as const, value: 'expected' }],
    options: { prefix: 'prefix' },
  };
  const row = {
    success: false,
    vars,
    testCase: { ...generated, vars, provider: { id: 'old', config: { apiKey: 'stale' } } },
  };
  const failing = resultsFile([row, row, { ...failed, success: false, testCase: failed }]);
  expect(await filterTests({ ...suite, tests: [] }, { failing })).toEqual([
    { ...generated, vars: inputs },
    failed,
  ]);
  expect(await filterTests({ prompts: [], providers: [] }, { failing })).toEqual([]);
});

const unit = { type: 'unit' };
const integration = { type: 'integration' };
const excluded = { ...failed, provider: 'integration', metadata: integration };
const selected = { ...failed, provider: 'unit', metadata: unit };
const success = { ...passed, metadata: unit };
const generated = { vars: { input: 'generated' }, metadata: unit };

it.each([
  { name: 'all', tests: [selected], expected: selected },
  { name: 'some', tests: [excluded, selected, success], expected: selected },
  { name: 'no', tests: [], expected: { ...failed, metadata: unit } },
])(
  'filters prior failures before deduplication when metadata selects $name configured cases',
  async ({ tests, expected }) => {
    const failing = resultsFile([
      ...[excluded, selected].map((testCase) => ({
        vars: testCase.vars,
        testCase,
        provider: { id: testCase.provider },
        success: false,
      })),
      { vars: success.vars, testCase: success, success: true },
      { vars: generated.vars, testCase: { ...generated, metadata: integration }, success: false },
      { vars: generated.vars, testCase: generated, success: false },
    ]);
    expect(await filterTests({ ...suite, tests }, { failing, metadata: 'type=unit' })).toEqual([
      expected,
      generated,
    ]);
  },
);

it.each([true, false])(
  'keeps named and reordered cases when the first succeeds: %s',
  async (firstSucceeds) => {
    const tests = [
      { ...failed, description: 'first' },
      { ...failed, description: 'second' },
      { ...errored, description: 'Row #1', threshold: 0.5 },
    ];
    const file = resultsFile(
      tests.map((test, index) => ({
        vars: test.vars,
        success: index === 0 && firstSucceeds,
        testCase: index === 2 ? { ...test, description: 'Row #3', threshold: 1 } : test,
      })),
    );
    expect(await filterTests({ ...suite, tests }, { failing: file })).toEqual(
      firstSucceeds ? tests.slice(1) : tests,
    );
  },
);

it('restores each named failure from its own saved session in config order', async () => {
  const left = { description: 'left', vars: { input: 'same', lang: 'es' } };
  const right = { description: 'right', vars: { lang: 'es', input: 'same' } };
  const failing = resultsFile(
    [right, left].map((testCase) => ({
      testCase,
      vars: { ...testCase.vars, sessionId: testCase.description },
      success: false,
    })),
  );
  const tests = [left, right];
  expect(await filterTests({ ...suite, tests }, { failing })).toEqual(
    tests.map((test) => ({ ...test, vars: { ...test.vars, sessionId: test.description } })),
  );
});

it('prefers an exact session to renamed rows and does not replay legacy duplicates', async () => {
  const first = { ...failed, description: 'first' };
  const second = { ...failed, description: 'second' };
  const row = { vars: { ...failed.vars, sessionId: 'current' }, testCase: first, success: false };
  const legacy = { ...failed, success: false };
  const failing = resultsFile([row, legacy]);
  expect(await filterTests({ ...suite, tests: [first, second] }, { failing })).toEqual([
    { ...first, vars: row.vars },
  ]);
  const renamed = resultsFile([
    { ...row, testCase: second, vars: { ...failed.vars, sessionId: 'old' } },
    row,
  ]);
  expect(await filterTests({ ...suite, tests: [first] }, { failing: renamed })).toEqual([
    { ...first, vars: row.vars },
  ]);
});

it('prefers an exact name, then the current unnamed case over stale saved settings', async () => {
  const current = { ...failed, threshold: 0.4 };
  const sibling = { ...failed, description: 'other' };
  const named = { ...failed, description: 'saved' };
  const failing = resultsFile([
    { ...failed, testCase: { ...named, threshold: 1 }, success: false },
  ]);
  const tests = [current, sibling];
  expect(await filterTests({ ...suite, tests }, { failing })).toEqual([current]);
  expect(await filterTests({ ...suite, tests: [...tests, named] }, { failing })).toEqual([named]);
});

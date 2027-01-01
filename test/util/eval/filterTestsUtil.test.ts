import { mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it, onTestFinished, vi } from 'vitest';
import { runDbMigrations } from '../../../src/migrate';
import Eval from '../../../src/models/eval';
import { doEval } from '../../../src/node/doEval';
import { ResultFailureReason } from '../../../src/types/results';
import { filterTests } from '../../../src/util/eval/filterTests';
import { readTest } from '../../../src/util/testCaseReader';
import { createEvaluateResult } from '../../factories/eval';
import { createTempDir, removeTempDir } from '../utils';

import type { EvaluateResult, Vars } from '../../../src/types/index';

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
    {
      ...generated,
      vars: inputs,
      metadata: { ...generated.metadata, __promptfoo: { literalVars: Object.keys(inputs) } },
    },
    { ...failed, metadata: { __promptfoo: { literalVars: ['input'] } } },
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
      tests.length
        ? expected
        : { ...expected, metadata: { ...unit, __promptfoo: { literalVars: ['input'] } } },
      { ...generated, metadata: { ...unit, __promptfoo: { literalVars: ['input'] } } },
    ]);
  },
);

it('replays only glob matches and alternatives authorized by the current config', async () => {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const prefix = 'file://' + dir + path.sep;
  writeFileSync(path.join(dir, 'body.txt'), 'sample');
  writeFileSync(path.join(dir, 'other.txt'), 'private');
  const vars = { report: prefix + 'body.txt', lang: 'en' };
  const foreign = { ...vars, report: prefix + 'other.txt' };
  const current = {
    description: 'current',
    vars: { report: prefix + 'bo*.txt', lang: ['en', 'fr'] },
  };
  const failing = resultsFile(
    [vars, foreign].map((vars) => ({
      vars,
      success: false,
      testCase: { vars, description: 'stored' },
    })),
  );
  const tests = await filterTests({ ...suite, tests: [current] }, { failing });
  expect(tests[0]).toEqual({ ...current, vars, options: { disableVarExpansion: true } });
  expect(tests[1].metadata?.__promptfoo?.literalVars).toEqual(['report', 'lang']);
});

it('restores only configured non-string alternatives in mixed lists', async () => {
  const document = 'file://report.txt';
  const choice = { id: 1 };
  const current = { vars: { document, choice: ['plain', choice, false, 0] } };
  const failing = resultsFile(
    [choice, false, 0, { ...choice, path: 'file://private.txt' }].map((choice) => {
      const vars = { document, choice };
      return { success: false, vars, testCase: { vars } };
    }),
  );
  const rows = await filterTests({ ...suite, tests: [current] }, { failing });
  expect(rows).toHaveLength(4);
  expect(rows[0].vars?.choice).toBe(choice);
  for (const [index, selected] of [choice, false, 0].entries()) {
    expect(rows[index]).toEqual({
      vars: { document, choice: selected },
      options: { disableVarExpansion: true },
    });
  }
  expect(rows[3].metadata?.__promptfoo?.literalVars).toEqual(['document', 'choice']);
});

it('replays additive transforms only for authorized list and glob choices', async () => {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const prefix = 'file://' + dir + path.sep;
  writeFileSync(path.join(dir, 'report.txt'), 'report');
  writeFileSync(path.join(dir, 'other.txt'), 'private');
  const options = { transformVars: '({doc: "file://report.txt"})' };
  const current = { vars: { input: ['a', 'b'], report: prefix + 'rep*.txt' }, options };
  const selected = { input: 'a', report: prefix + 'report.txt' };
  const failing = resultsFile(
    [selected, { ...selected, input: 'c' }, { ...selected, report: prefix + 'other.txt' }].map(
      (choice) => {
        const vars = { ...choice, doc: 'file://untrusted.txt' };
        return { success: false, vars, testCase: { vars, options } };
      },
    ),
  );
  const [matched, ...rejected] = await filterTests({ ...suite, tests: [current] }, { failing });
  expect(matched).toEqual({ vars: selected, options: { ...options, disableVarExpansion: true } });
  expect(rejected).toHaveLength(2);
  for (const row of rejected) {
    expect(row.metadata?.__promptfoo?.literalVars).toEqual(['input', 'report', 'doc']);
    expect(row.options?.transformVars).toBeUndefined();
  }
});

it('keeps an ambiguous transformed choice literal when the original lists differ', async () => {
  const options = { transformVars: '({doc: vars.doc ?? vars.input[1]})' };
  const tests = ['first', 'second'].map((entry) => ({
    vars: { input: ['picked', entry] },
    options,
  }));
  const vars = { input: 'picked', doc: 'second' };
  const failing = resultsFile([{ vars, testCase: { vars, options }, success: false }]);
  const [selected] = await filterTests({ ...suite, tests }, { failing });
  expect(selected.vars).toEqual(vars);
  expect(selected.options?.transformVars).toBeUndefined();
  expect(selected.metadata?.__promptfoo?.literalVars).toEqual(['input', 'doc']);
});

it.each(['matrix', 'transform'])(
  'preserves distinct replay sources with the same selection and a different %s',
  async (difference) => {
    const tests = ['first', 'second'].map((description) => ({
      description,
      vars: { input: ['picked', difference === 'matrix' ? description : 'other'] },
      options: {
        transformVars:
          difference === 'matrix' ? '({doc: vars.input[1]})' : `({doc: "${description}"})`,
      },
    }));
    const failures = tests.map(({ description, options }) => {
      const vars = { input: 'picked', doc: description };
      return { success: false, vars, testCase: { vars, options, description } };
    });
    const failing = resultsFile([...failures, ...failures]);
    const rows = await filterTests({ ...suite, tests }, { failing });
    expect(rows.map((row) => row.description)).toEqual(['first', 'second']);
  },
);

it('keeps disabled alternatives inert on replay', async () => {
  const vars = { doc: 'file://canary.js' };
  const failing = resultsFile([{ vars, testCase: { vars }, success: false }]);
  const options = { disableVarExpansion: true };
  const test = { vars: { doc: [vars.doc] } };
  for (const config of [
    { tests: [{ ...test, options }] },
    { tests: [test], defaultTest: { options } },
  ]) {
    const [saved] = await filterTests({ ...suite, ...config }, { failing });
    expect(saved.metadata?.__promptfoo?.literalVars).toEqual(['doc']);
  }
  vi.stubEnv('PROMPTFOO_DISABLE_VAR_EXPANSION', '1');
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const [saved] = await filterTests({ ...suite, tests: [test] }, { failing });
  expect(saved.metadata?.__promptfoo?.literalVars).toEqual(['doc']);
});

it.each([false, true])(
  'matches configured scalar sources when the report stores loaded text (disableVarExpansion=%s)',
  async (disableVarExpansion) => {
    const vars = { doc: 'file://report.txt' };
    const current = { description: 'current', vars, options: { disableVarExpansion } };
    const failing = resultsFile([
      { vars: { doc: 'body', sessionId: 'id' }, success: false, testCase: { vars } },
      {
        vars: { doc: 'foreign' },
        success: false,
        testCase: { vars: { doc: 'file://foreign.txt' } },
      },
    ]);
    const [matched, foreign] = await filterTests({ ...suite, tests: [current] }, { failing });
    expect(matched).toEqual({ ...current, vars: { ...vars, sessionId: 'id' } });
    expect(foreign.metadata?.__promptfoo?.literalVars).toEqual(['doc']);
  },
);

it.each(['Hi {{name}}', 'package:@fixture/vars:getVariable'])(
  'uses the current row for unchanged scalar source %s only',
  async (doc) => {
    const current = { vars: { doc, name: 'Ada' }, description: 'current' };
    const failing = resultsFile(
      ['Ada', 'Other'].map((name) => ({
        success: false,
        vars: { doc: 'resolved', name },
        testCase: { vars: { doc, name } },
      })),
    );
    const [matched, changed] = await filterTests({ ...suite, tests: [current] }, { failing });
    expect(matched).toEqual(current);
    expect(changed.metadata?.__promptfoo?.literalVars).toEqual(['doc', 'name']);
  },
);

it('replays additive file transforms only from matching configured inputs', async () => {
  const options = { transformVars: '({doc: "file://report.txt"})' };
  const current = { vars: { name: 'Ada' }, options };
  const vars = { ...current.vars, doc: 'file://untrusted.txt' };
  const failing = resultsFile([{ success: false, vars, testCase: { vars, options } }]);
  expect(await filterTests({ ...suite, tests: [current] }, { failing })).toEqual([
    { ...current, options: { ...options, disableVarExpansion: true } },
  ]);
  expect(
    await filterTests(
      { ...suite, defaultTest: { options }, tests: [{ vars: current.vars }] },
      { failing },
    ),
  ).toEqual([{ vars: current.vars, options: { disableVarExpansion: true } }]);

  for (const test of [
    { ...current, vars: { name: 'Grace' } },
    { ...current, options: { transformVars: '({doc: "file://other.txt"})' } },
  ]) {
    const [saved] = await filterTests({ ...suite, tests: [test] }, { failing });
    expect(saved.metadata?.__promptfoo?.literalVars).toEqual(['name', 'doc']);
    expect(saved.options?.transformVars).toBeUndefined();
  }
  const [unmatched] = await filterTests(
    { ...suite, defaultTest: { options: { transformVars: 'JSON.parse(vars.name)' } } },
    { failing },
  );
  expect(unmatched.options?.transformVars).toBe('vars');
  expect(unmatched.vars).toEqual(vars);
});

it('keeps different configured files whose rendered text happens to match', async () => {
  const tests = ['file://one.txt', 'file://two.txt'].map((doc) => ({ vars: { doc } }));
  const failing = resultsFile(
    tests.map((testCase) => ({ vars: { doc: 'same body' }, success: false, testCase })),
  );
  expect(await filterTests({ ...suite, tests }, { failing })).toEqual(tests);
});

it('reuses the configured nested file when the saved vars contain the loaded text', async () => {
  const current = { vars: { doc: { file: 'file://report.txt' } } };
  const failing = resultsFile([
    { success: false, vars: { doc: { file: 'body' } }, testCase: current },
    {
      success: false,
      vars: { doc: { file: 'other' } },
      testCase: { vars: { doc: { file: 'file://foreign.txt' } } },
    },
  ]);
  const [matched, foreign] = await filterTests({ ...suite, tests: [current] }, { failing });
  expect(matched).toEqual(current);
  expect(foreign.metadata?.__promptfoo?.literalVars).toEqual(['doc']);
});

it.each([false, true])(
  'uses the failed row’s assertions for a shared list (strategies=%s)',
  async (strategies) => {
    const vars = { input: 'a' };
    const tests = ['first', 'second'].map((id) => ({
      vars: { input: ['a', 'b'] },
      assert: [{ type: 'equals' as const, value: strategies ? 'same' : id }],
      metadata: strategies ? { strategyId: id } : {},
    }));
    const defaultTest = { assert: [{ type: 'contains' as const, value: 'default' }] };
    const row = tests[1];
    const failing = resultsFile([
      {
        success: false,
        vars,
        testCase: { ...row, vars, assert: [...defaultTest.assert, ...row.assert] },
      },
    ]);
    expect(await filterTests({ ...suite, tests, defaultTest }, { failing })).toEqual([
      { ...row, vars, options: { disableVarExpansion: true } },
    ]);
  },
);

it('keeps distinct strategies when the first result has no configured source', async () => {
  const vars = { input: 'a' };
  const failing = resultsFile(
    ['old', 'second'].map((strategyId) => ({
      success: false,
      vars,
      testCase: { vars, metadata: { strategyId } },
    })),
  );
  const current = { vars: { input: ['a', 'b'] }, metadata: { strategyId: 'second' } };
  const tests = await filterTests({ ...suite, tests: [current] }, { failing });
  expect(tests.map((test) => test.metadata?.strategyId).sort()).toEqual(['old', 'second']);
});

it('retains an identical configured row selected from overlapping file lists', async () => {
  const vars = { doc: 'file://same.txt' };
  const tests = ['a', 'b'].map((name) => ({ vars: { doc: [vars.doc, name] } }));
  const failing = resultsFile([{ success: false, vars, testCase: { vars } }]);
  expect(await filterTests({ ...suite, tests }, { failing })).toEqual([
    { vars, options: { disableVarExpansion: true } },
  ]);
});

it('replays only unambiguous authored choices from a mixed vars file', async () => {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  writeFileSync(path.join(dir, 'text.txt'), 'Hello {{name}}');
  writeFileSync(
    path.join(dir, 'choices.yaml'),
    "greeting: ['file://text.txt', 'Hello {{name}}', 'Hi {{name}}']",
  );
  const test = await readTest({ vars: 'choices.yaml' }, dir);
  const failing = resultsFile(
    ['Hi {{name}}', 'Hello {{name}}'].map((greeting) => ({
      success: false,
      vars: { greeting },
      testCase: { vars: { greeting } },
    })),
  );
  const [authored, ambiguous] = await filterTests({ ...suite, tests: [test] }, { failing });
  expect(authored).toMatchObject({
    vars: { greeting: 'Hi {{name}}' },
    metadata: { __promptfoo: { varsFileKeys: [] } },
  });
  expect(ambiguous).toMatchObject({
    vars: { greeting: 'Hello {{name}}' },
    metadata: { __promptfoo: { literalVars: ['greeting'] } },
  });
});

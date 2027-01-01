import { mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it, onTestFinished, vi } from 'vitest';
import { renderPrompt } from '../../../src/evaluatorHelpers';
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
      metadata: { ...generated.metadata, __promptfoo: { replayedVars: true } },
    },
    { ...failed, metadata: { __promptfoo: { replayedVars: true } } },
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
        : { ...expected, metadata: { ...unit, __promptfoo: { replayedVars: true } } },
      { ...generated, metadata: { ...unit, __promptfoo: { replayedVars: true } } },
    ]);
  },
);

it.each(['sessionId', '_saved'])(
  'keeps restored %s literal through an input transform',
  async (key) => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const file = path.join(dir, 'report.txt');
    writeFileSync(file, 'private');
    const marker = 'file://' + file;
    const vars = { name: 'Ada', greeting: 'Hello {{ name }}' };
    const saved = JSON.stringify({ path: marker, text: 'data' });
    const sessionId = { parts: ['fil', marker.slice(3)], text: ['{', '{ name }}'] };
    const failing = resultsFile([
      {
        success: false,
        vars: { ...vars, [key]: key === '_saved' ? saved : sessionId },
        testCase: { vars },
      },
    ]);
    const record = await doEval(
      { filterFailing: failing, write: false, share: false, table: false },
      {
        providers: ['echo'],
        prompts: ['{{ context.path }} | {{ context.text }} | {{ greeting }}'],
        tests: [
          {
            vars,
            options: {
              transformVars:
                key === '_saved'
                  ? '({context: JSON.parse(vars._saved)})'
                  : "({context: {path: vars.sessionId.parts.join(''), text: vars.sessionId.text.join('')}})",
            },
          },
        ],
      },
      undefined,
      {},
    );
    expect((await record.getResults())[0].response?.output).toBe(
      marker + (key === '_saved' ? ' | data | Hello Ada' : ' | {{ name }} | Hello Ada'),
    );
  },
);

it('keeps a restored model register opaque', async () => {
  const failing = resultsFile([
    {
      testCase: failed,
      vars: { ...failed.vars, _saved: { result: 'file://missing-model-output.txt' } },
      success: false,
    },
  ]);
  const [selected] = await filterTests(suite, { failing });
  const raw = '{{ _saved.result }}';
  expect(await renderPrompt({ raw, label: raw }, selected.vars ?? {})).toBe(
    'file://missing-model-output.txt',
  );
});

it.each(['glob', 'list'])('loads only configured %s choices on replay', async (choice) => {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const file = 'file://' + path.join(dir, 'marker.txt');
  const foreign = 'file://' + path.join(dir, 'private.txt');
  writeFileSync(path.join(dir, 'marker.txt'), 'loaded');
  const doc = choice === 'glob' ? file.replace('marker.txt', 'mark*.txt') : [file, 'file://x.txt'];
  const current = { description: 'active', vars: { doc, lang: ['en', 'fr'] } };
  const failing = resultsFile(
    [
      { doc: file, lang: 'en' },
      { doc: foreign, lang: 'en' },
      { doc: file, lang: 'other' },
    ].map((vars) => ({
      vars,
      testCase: { vars, description: 'stored' },
      success: false,
    })),
  );
  const [picked, ...rest] = await filterTests({ ...suite, tests: [current] }, { failing });
  expect(picked).toMatchObject({ description: 'active', options: { disableVarExpansion: true } });
  expect(await renderPrompt({ raw: '{{ doc }}', label: 'doc' }, picked.vars ?? {})).toBe('loaded');
  expect(rest.map((row) => row.metadata?.__promptfoo?.replayedVars)).toEqual([true, true]);
});

it('does not authorize choices when expansion is disabled or a row is external', async () => {
  const vars = { doc: 'file://inert.py' };
  const failing = resultsFile([{ vars, testCase: { vars }, success: false }]);
  const test = { vars: { doc: [vars.doc] } };
  for (const overrides of [
    { options: { disableVarExpansion: true } },
    { metadata: { __promptfoo: { remote: true } } },
    { metadata: { __promptfoo: { literalVars: ['doc'] } } },
  ]) {
    const [selected] = await filterTests(
      { ...suite, tests: [{ ...test, ...overrides }] },
      { failing },
    );
    expect(selected.metadata?.__promptfoo?.replayedVars).toBe(true);
  }
});

it('replays a configured template and keeps unmatched source text literal', async () => {
  const vars = { name: 'Ada', greeting: 'Hello {{ name }}' };
  const current = { vars, description: 'current', metadata: { type: 'unit' } };
  const failing = resultsFile(
    [vars, { ...vars, greeting: 'Hello {{name}}' }].map((source) => ({
      vars: { name: 'Ada', greeting: 'Hello Ada', sessionId: 'session' },
      testCase: { vars: source, description: 'stored' },
      success: false,
    })),
  );
  const config = { ...suite, tests: [current] };
  const [picked, foreign] = await filterTests(config, { failing });
  expect(picked).toEqual({ ...current, vars: { ...vars, sessionId: 'session' } });
  expect(await filterTests(config, { failing, metadata: 'type=unit' })).toEqual([picked]);
  expect(await renderPrompt({ raw: '{{ greeting }}', label: 'greet' }, picked.vars ?? {})).toBe(
    'Hello Ada',
  );
  expect(foreign.metadata?.__promptfoo?.replayedVars).toBe(true);
});

it('replays a nested file only when the saved source matches the configured row', async () => {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const file = path.join(dir, 'report.txt');
  writeFileSync(file, 'current');
  const vars = { doc: { file: 'file://' + file } };
  const current = { vars, options: { disableVarExpansion: true } };
  const failing = resultsFile([
    { vars: { doc: { file: 'previous' } }, testCase: { vars }, success: false },
    {
      vars: { doc: { file: 'previous' } },
      testCase: { vars: { doc: { file: 'file://foreign.txt' } } },
      success: false,
    },
  ]);
  const [picked, foreign] = await filterTests({ ...suite, tests: [current] }, { failing });
  expect(picked).toEqual(current);
  expect(await renderPrompt({ raw: '{{ doc.file }}', label: 'doc' }, picked.vars ?? {})).toBe(
    'current',
  );
  expect(foreign.metadata?.__promptfoo?.replayedVars).toBe(true);
});

it('restores distinct strategies for the same failed choice in report order', async () => {
  const vars = { input: 'a' };
  const tests = ['first', 'second'].map((strategyId) => ({
    metadata: { strategyId },
    vars: { input: ['a', 'b'] },
    assert: [{ type: 'equals' as const, value: strategyId }],
  }));
  const failing = resultsFile(
    [tests[1], tests[0]].map((test) => ({
      vars,
      testCase: { ...test, vars },
      success: false,
    })),
  );
  const rows = await filterTests({ ...suite, tests }, { failing });
  expect(rows).toMatchObject([tests[1], tests[0]].map((test) => ({ ...test, vars })));
});

it('disambiguates shared choices by the saved assertions', async () => {
  const vars = { input: 'a' };
  const tests = ['first', 'second'].map((value) => ({
    vars: { input: ['a', 'b'] },
    assert: [{ type: 'equals' as const, value }],
  }));
  const failing = resultsFile([{ vars, testCase: { ...tests[1], vars }, success: false }]);
  const [picked] = await filterTests({ ...suite, tests }, { failing });
  expect(picked).toMatchObject({ ...tests[1], vars, options: { disableVarExpansion: true } });
});

it.each(['test', 'default'])(
  'restores literal choices imported by the %s alongside a trusted file',
  async (owner) => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const context = 'file://' + path.join(dir, 'context.txt');
    writeFileSync(path.join(dir, 'context.txt'), 'trusted');
    const list = path.join(dir, 'languages.json');
    writeFileSync(list, JSON.stringify(['en', 'file://missing.txt']));
    const varsFile = path.join(dir, 'vars.yaml');
    writeFileSync(varsFile, 'language: file://' + list);
    const imported = await readTest({ vars: varsFile }, dir);
    const failing = resultsFile(
      ['en', 'file://missing.txt', 'foreign'].map((language) => ({
        success: false,
        vars: { language, context: 'earlier' },
        testCase: { vars: { language, context } },
      })),
    );
    const record = await doEval(
      { filterFailing: failing, write: false, share: false, table: false },
      {
        providers: ['echo'],
        prompts: ['{{ language }} | {{ context }}'],
        defaultTest: owner === 'default' ? imported : { vars: { context } },
        tests: [owner === 'test' ? imported : { vars: { context } }],
      },
      undefined,
      {},
    );
    expect((await record.getResults()).map((row) => row.response?.output).sort()).toEqual([
      'en | trusted',
      'file://missing.txt | trusted',
      'foreign | ' + context,
    ]);
  },
);

it.each(['test', 'default'])(
  'replays only the current %s transform and discards saved outputs',
  async (owner) => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const file = path.join(dir, 'context.txt');
    writeFileSync(file, 'trusted');
    const options = { transformVars: `({context: ${JSON.stringify('file://' + file)}})` };
    const vars = { name: 'Ada' };
    const saved = { ...vars, context: 'file://foreign.txt', extra: 'file://foreign.py' };
    const failing = resultsFile([
      { success: false, vars: { ...saved, context: 'old' }, testCase: { vars: saved, options } },
    ]);
    const current = {
      tests: [owner === 'test' ? { vars, options } : { vars }],
      defaultTest: owner === 'default' ? { options } : {},
    };
    const [selected] = await filterTests({ ...suite, ...current }, { failing });
    expect(selected.vars).toEqual(vars);
    const record = await doEval(
      { filterFailing: failing, write: false, share: false, table: false },
      { providers: ['echo'], prompts: ['{{ name }} {{ context }}'], ...current },
      undefined,
      {},
    );
    expect((await record.getResults())[0].response?.output).toBe('Ada trusted');
  },
);

it('keeps unmatched replay data literal and drops report-supplied transforms', async () => {
  const options = { transformVars: '({context: "file://report.txt"})' };
  const tests = [{ vars: { name: 'Ada' }, options }];
  for (const testCase of [
    { vars: { name: 'other', context: 'file://report.txt' }, options },
    {
      vars: { name: 'Ada', context: 'file://report.txt' },
      options: { transformVars: 'file://foreign.js' },
    },
  ]) {
    const failing = resultsFile([{ success: false, vars: testCase.vars, testCase }]);
    const [selected] = await filterTests({ ...suite, tests }, { failing });
    expect(selected.metadata?.__promptfoo?.replayedVars).toBe(true);
    expect(selected.options?.transformVars).toBeUndefined();
  }
});

it('does not guess which transformed row to replay when the saved inputs are ambiguous', async () => {
  const options = { transformVars: '({context: "file://report.txt"})' };
  const vars = { context: 'file://report.txt', name: 'Ada' };
  const failing = resultsFile([{ success: false, vars, testCase: { vars, options } }]);
  const empty = { vars: {}, options };
  const [selected] = await filterTests(
    { ...suite, tests: [empty, { vars: { name: 'Ada' }, options }] },
    { failing },
  );
  expect(selected.metadata?.__promptfoo?.replayedVars).toBe(true);
  expect(selected.options?.transformVars).toBeUndefined();
  expect(await filterTests({ ...suite, tests: [empty] }, { failing })).toEqual([empty]);
});

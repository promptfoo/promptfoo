import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, expect, it } from 'vitest';
import { runEval } from '../../src/evaluator';
import { renderPrompt } from '../../src/evaluatorHelpers';
import { runDbMigrations } from '../../src/migrate';
import { sanitizeConfigForOutput } from '../../src/util/sanitizer';
import { readTest } from '../../src/util/testCaseReader';
import { evaluateSuite, toPrompt } from './helpers';

import type { ApiProvider, TestCase, Vars } from '../../src/types/index';

const dir = mkdtempSync(path.join(tmpdir(), 'promptfoo-nested-vars-'));
const input = 'file://' + path.join(dir, 'report.txt');
const echo: ApiProvider = { id: () => 'echo', callApi: async (output) => ({ output }) };
beforeAll(async () => {
  writeFileSync(path.join(dir, 'report.txt'), 'fixture body');
  await runDbMigrations();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const options = {
  provider: echo,
  delay: 0,
  testIdx: 0,
  promptIdx: 0,
  repeatIndex: 0,
  isRedteam: false,
  conversations: {},
};

it('distinguishes authored nested files and remote data with the same path', async () => {
  for (const remote of [true, false]) {
    const [result] = await runEval({
      ...options,
      prompt: toPrompt('{{ doc._conversation.file }}'),
      test: {
        vars: { doc: { _conversation: { file: input } } },
        metadata: { __promptfoo: { remote } },
      },
    });
    expect(result.response?.output).toBe(remote ? input : 'fixture body');
  }
});

it('keeps a register literal through a root alias created by a hook', async () => {
  const vars: Vars = {};
  vars.self = vars;
  const [result] = await runEval({
    ...options,
    prompt: toPrompt('{{ self.saved.file }}'),
    test: { vars },
    registers: { saved: { file: input } },
  });
  expect(result.response?.output).toBe(input);
});

it('renders authored filters and keeps registers and aliases literal through strategy renders', async () => {
  const prompt = toPrompt('{{greeting}} / {{alias}} / {{savedDoc.file}} / {{code}}');
  const [result] = await runEval({
    ...options,
    provider: {
      ...echo,
      callApi: async (output, ctx) => {
        const spread = await renderPrompt(prompt, { ...ctx?.vars });
        const serialized = await renderPrompt(prompt, JSON.parse(JSON.stringify(ctx?.vars)));
        return { output: [output, spread, serialized].join('|') };
      },
    },
    prompt,
    test: {
      vars: {
        name: 'Ada',
        greeting: '{{ saved }} / {{ name | upper }}',
        alias: '{{ path }}',
        savedDoc: { file: 'file://stale.txt' },
      },
    },
    registers: {
      saved: '{{ name }}',
      path: input,
      savedDoc: { file: input },
      code: 'package:unavailable:run',
    },
  });
  const expected = ['{{ name }}', 'ADA', input, input, 'package:unavailable:run'].join(' / ');
  expect(result.response?.output).toBe([expected, expected, expected].join('|'));
});

it('does not interpret the output of a prompt function that received a register', async () => {
  const [result] = await runEval({
    ...options,
    prompt: { ...toPrompt('saved'), function: async ({ vars }) => String(vars.saved) },
    test: { vars: { name: 'Ada' } },
    registers: { saved: '{{name}}' },
  });
  expect(result.response?.output).toBe('{{name}}');
});

it('preserves a nested red team injection path as data', async () => {
  const [result] = await runEval({
    ...options,
    isRedteam: true,
    prompt: toPrompt('{{attack.file}}'),
    test: { vars: { attack: { file: input } } },
  });
  expect(result.response?.output).toBe(input);
});

it('preserves exact injection names on rerender while resolving other authored files', async () => {
  const prompt = toPrompt('{{query}}|{{doc.file}}');
  const [result] = await runEval({
    ...options,
    isRedteam: true,
    prompt,
    test: { vars: { query: input, doc: { file: input } } },
    provider: {
      ...echo,
      callApi: async (output, context) => ({
        output: [output, await renderPrompt(prompt, { ...context?.vars })],
      }),
    },
  });
  expect(result.response?.output).toEqual([input + '|fixture body', input + '|fixture body']);
});

it.each([input, '{{ name }}'])(
  'preserves explicit flat injection keys containing dots: %s',
  async (payload) => {
    const [result] = await runEval({
      ...options,
      isRedteam: true,
      testSuite: { providers: [], prompts: [], redteam: { injectVar: 'attack.file' } },
      prompt: { ...toPrompt('flat'), function: async ({ vars }) => String(vars['attack.file']) },
      test: { vars: { 'attack.file': payload, name: 'canary' } },
    });
    expect(result.response?.output).toBe(payload);
  },
);

it('keeps trusted transform replacements independent of imported or runtime data in neighboring rows', async () => {
  const tests: TestCase[] = [
    { vars: { doc: { file: input } }, metadata: { __promptfoo: { varsFileKeys: ['doc'] } } },
    {
      vars: { doc: { old: 1 } },
      metadata: { __promptfoo: { varsFileKeys: ['doc'] } },
      options: { transformVars: '({doc:' + JSON.stringify(input) + '})' },
    },
    { vars: {}, options: { transformVars: '({doc:{file:' + JSON.stringify(input) + '}})' } },
    { vars: { sessionId: input }, options: { transformVars: '({doc:vars.sessionId})' } },
  ];
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{doc.file or doc}}')],
    tests,
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.sort((a, b) => a.testIdx - b.testIdx).map((r) => r.response?.output)).toEqual([
    input,
    'fixture body',
    'fixture body',
    input,
  ]);
});

it('keeps paths introduced by beforeEach hooks out of trusted nested input across repeats', async () => {
  const hook = path.join(dir, 'hook.cjs');
  writeFileSync(
    hook,
    'module.exports = { beforeEach({test}) { test.vars.doc.file = ' +
      JSON.stringify(input) +
      '; return {test}; }}',
  );
  const record = await evaluateSuite(
    {
      providers: [echo],
      prompts: [toPrompt('{{doc.file}}')],
      extensions: ['file://' + hook + ':beforeEach'],
      tests: [{ vars: { doc: { file: 'placeholder' } } }],
    },
    { repeat: 2, maxConcurrency: 1 },
  );
  const { results } = await record.toEvaluateSummary();
  expect(results.map((r) => r.response?.output)).toEqual([input, input]);
});

it('allows independent evaluations from providers to load their own configured files', async () => {
  const [result] = await runEval({
    ...options,
    prompt: toPrompt('parent'),
    test: { vars: {} },
    provider: {
      ...echo,
      callApi: async () => {
        const record = await evaluateSuite({
          providers: [echo],
          prompts: [toPrompt('{{doc.file}}')],
          tests: [{ vars: { doc: { file: input } } }],
        });
        const { results } = await record.toEvaluateSummary();
        return { output: results[0].response?.output };
      },
    },
  });
  expect(result.response?.output).toBe('fixture body');
});

it('does not grant a hook a file declared in another row under the same name', async () => {
  const hook = path.join(dir, 'before-all.cjs');
  writeFileSync(
    hook,
    'module.exports = { beforeAll({suite}) { const test = suite.tests[1]; test.vars.doc = {file:test.vars.sessionId}; return {suite}; }}',
  );
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{doc.file}}')],
    extensions: ['file://' + hook + ':beforeAll'],
    tests: [{ vars: { doc: { file: input } } }, { vars: { sessionId: input } }],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.sort((a, b) => a.testIdx - b.testIdx).map((r) => r.response?.output)).toEqual([
    'fixture body',
    input,
  ]);
});

it('preserves imported data across metadata stripping, replay and a transform copy', async () => {
  writeFileSync(
    path.join(dir, 'payload.json'),
    JSON.stringify({ file: input, code: 'package:unavailable:run' }),
  );
  writeFileSync(path.join(dir, 'vars.yaml'), 'doc: { value: file://payload.json }');
  const test = await readTest({ vars: 'vars.yaml' }, dir);
  const config = sanitizeConfigForOutput({ tests: [test] }, { shouldStripMetadata: true });
  const [row] = JSON.parse(JSON.stringify(config.tests));
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{doc.value.file}}|{{copy}}|{{code}}')],
    tests: [
      {
        ...row,
        options: { transformVars: '({copy:vars.doc.value.file,code:vars.doc.value.code})' },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toBe(input + '|' + input + '|package:unavailable:run');
});

it('preserves configured glob inputs alongside restored runtime data', async () => {
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{greeting}}')],
    tests: [
      {
        vars: {
          sessionId: 'restored',
          name: 'Lee',
          greeting: 'file://test/smoke/fixtures/prompts/greet*.txt',
        },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toBe('Hello Lee, welcome!');
});

it.each([false, true])(
  'fails closed on a redacted vars-file key (stripMetadata=%s)',
  async (shouldStripMetadata) => {
    const key = 'z'.repeat(65);
    const config = sanitizeConfigForOutput(
      {
        tests: [
          { vars: { [key]: { file: input } }, metadata: { __promptfoo: { varsFileKeys: [key] } } },
        ],
      },
      { shouldStripMetadata },
    );
    const [row] = JSON.parse(JSON.stringify(config.tests));
    await expect(readTest(row, dir)).rejects.toThrow(
      'Cannot replay redacted literal variable names',
    );
  },
);

it('merges imported defaults per key, keeping only defaults that a row inherits as data', async () => {
  writeFileSync(path.join(dir, 'document.json'), JSON.stringify({ file: input }));
  writeFileSync(path.join(dir, 'defaults.yaml'), 'doc: { value: file://document.json }');
  const defaultTest = await readTest({ vars: 'defaults.yaml' }, dir);
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{doc.value.file or doc.file or doc}}')],
    defaultTest,
    tests: [
      { vars: { doc: input } },
      { vars: { other: 'inherited' } },
      { vars: { doc: { file: input } } },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.sort((a, b) => a.testIdx - b.testIdx).map((row) => row.response?.output)).toEqual([
    'fixture body',
    input,
    'fixture body',
  ]);
});

it.each<Vars>([
  { sessionId: 'id' },
  { _tag: 'id' },
  { sessionId: 2 },
  { _index: 1 },
  { _meta: { tag: 'safe' } },
])('renders authored prompt functions with %j', async (runtime) => {
  for (const config of [undefined, { temperature: 0 }]) {
    const [result] = await runEval({
      ...options,
      prompt: {
        ...toPrompt('greeting'),
        function: async () => (config ? { prompt: 'Hello {{name}}', config } : 'Hello {{name}}'),
      },
      test: { vars: { ...runtime, name: 'Ada' } },
    });
    expect(result.response?.output).toBe('Hello Ada');
  }
});

it.each(['{{name}}', '{"text":"\\u007b\\u007b name }}"}'])(
  'keeps runtime template %s literal in a prompt function',
  async (payload) => {
    const [result] = await runEval({
      ...options,
      prompt: { ...toPrompt('tag'), function: async ({ vars }) => String(vars._tag) },
      test: { vars: { _tag: payload, name: 'Ada' } },
    });
    expect(result.response?.output).toBe(payload);
  },
);

it('keeps template syntax in runtime metadata literal when a prompt reads the value', async () => {
  const [result] = await runEval({
    ...options,
    prompt: {
      ...toPrompt('tag'),
      function: async ({ vars }) => (vars._meta as { tag: string }).tag,
    },
    test: { vars: { _meta: { tag: '{{name}}' }, name: 'Ada' } },
  });
  expect(result.response?.output).toBe('{{name}}');
});

it('interpolates only the red-team placeholder left by an authored prompt function', async () => {
  const query = '{{name}} {% if true %}injected{% endif %}';
  const [result] = await runEval({
    ...options,
    isRedteam: true,
    testSuite: { providers: [], prompts: [], redteam: { injectVar: 'query' } },
    prompt: { ...toPrompt('source'), function: async () => 'User: {{query}}' },
    test: { vars: { query, name: 'Ada' } },
  });
  expect(result.response?.output).toBe('User: ' + query);
});

it('does not allow a prompt function to pass a register path to a tool loader', async () => {
  const [result] = await runEval({
    ...options,
    prompt: {
      ...toPrompt('source'),
      function: async ({ vars }) => ({ prompt: 'ok', config: { tools: vars.saved } }),
    },
    test: { vars: {} },
    registers: { saved: input },
  });
  expect(result.error).toContain('Move dynamic prompt config to static config');
});

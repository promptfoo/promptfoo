import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, expect, it } from 'vitest';
import cliState from '../../src/cliState';
import { runEval } from '../../src/evaluator';
import { renderPrompt } from '../../src/evaluatorHelpers';
import { runDbMigrations } from '../../src/migrate';
import { processJsFile } from '../../src/prompts/processors/javascript';
import { filterTests } from '../../src/util/eval/filterTests';
import { sanitizeConfigForOutput } from '../../src/util/sanitizer';
import { readTest, readTests } from '../../src/util/testCaseReader';
import { evaluateSuite, toPrompt } from './helpers';

import type { ApiProvider, PromptFunction, TestCase, Vars } from '../../src/types/index';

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
      prompt: toPrompt('{{ doc.details.file }}'),
      test: {
        vars: { doc: { details: { file: input } } },
        metadata: { __promptfoo: { remote } },
      },
    });
    expect(result.response?.output).toBe(remote ? input : 'fixture body');
  }
});

it('keeps nested file data literal through prompt functions and strategy renders', async () => {
  const file = path.join(dir, 'prompt-data.txt');
  const text = '{{name}} {% if true %}tag{% endif %}';
  writeFileSync(file, text);
  const test = { vars: { name: 'Ada', doc: { text: 'file://' + file } } };
  const copy: PromptFunction = async ({ vars }) => vars.doc.text;
  const prompt = { ...toPrompt('source'), function: copy };
  const [result] = await runEval({
    ...options,
    prompt,
    test,
    provider: {
      ...echo,
      callApi: async (output, ctx) => ({
        output: [output, await renderPrompt(prompt, JSON.parse(JSON.stringify(ctx?.vars)))],
      }),
    },
  });
  expect(result.response?.output).toEqual([text, text]);
  const [fixed] = await runEval({
    ...options,
    prompt: { ...toPrompt('fixed'), function: async () => 'Hello {{name}}' },
    test,
  });
  expect(fixed.response?.output).toBe('Hello Ada');
});

it.each(['direct', 'callback', 'context'])(
  'rejects a %s tool source returned from a nested file by a prompt function',
  async (kind) => {
    const file = path.join(dir, 'prompt-tools.txt');
    writeFileSync(file, input);
    const [result] = await runEval({
      ...options,
      prompt: {
        ...toPrompt('source'),
        function: async (ctx) => {
          const tools =
            kind === 'context'
              ? ({ vars }: { vars: { doc: { text: string } } }) => vars.doc.text
              : kind === 'callback'
                ? () => ctx.vars.doc.text
                : ctx.vars.doc.text;
          return { prompt: 'ok', config: { tools } };
        },
      },
      test: { vars: { doc: { text: 'file://' + file } } },
    });
    expect(result.error).toContain('Move dynamic prompt config to static config');
  },
);

it('keeps nested data literal when a variable loader forwards it or adds an alias', async () => {
  const file = path.join(dir, 'load-data.txt');
  const script = path.join(dir, 'forward.cjs');
  const text = '{{name}} {% if true %}tag{% endif %}';
  writeFileSync(file, text);
  writeFileSync(
    script,
    'module.exports = (_, __, vars) => {vars.side = [vars.doc.text]; return {output: vars.doc.text}}',
  );
  const prompt = toPrompt('{{forwarded}}|{{alias}}|{{sideAlias}}');
  const [result] = await runEval({
    ...options,
    prompt,
    test: {
      vars: {
        name: 'Ada',
        doc: { text: 'file://' + file },
        forwarded: 'file://' + script,
        alias: '{{forwarded}}',
        sideAlias: '{{side}}',
      },
    },
    provider: {
      ...echo,
      callApi: async (output, ctx) => ({
        output: [output, await renderPrompt(prompt, { ...ctx?.vars })],
      }),
    },
  });
  const expected = [text, text, text].join('|');
  expect(result.response?.output).toEqual([expected, expected]);
});

it('fills fixed slots from multiple local file columns without rendering their contents', async () => {
  const [result] = await runEval({
    ...options,
    prompt: { ...toPrompt('fixed'), function: async () => '{{first}} {{second}}' },
    test: {
      vars: { first: 'first!', second: 'second! {{first}}' },
      metadata: { __promptfoo: { varsFileKeys: ['first', 'second'] } },
    },
  });
  expect(result.response?.output).toBe('first! second! {{first}}');
});

it('preserves Buffer values and isolates JavaScript beforeEach mutations', async () => {
  const hook = path.join(dir, 'buffer.cjs');
  writeFileSync(
    hook,
    `exports.beforeEach = ({test}) => {
    const buf = test.vars.input;
    test.vars.input = buf.toString('base64');
    buf[0] = 0;
    return {test};
  }`,
  );
  const input = Buffer.from('Ada');
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{input}}')],
    extensions: ['file://' + hook + ':beforeEach'],
    tests: [{ vars: { input } }],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toBe('QWRh');
  expect(input.toString()).toBe('Ada');
});

it('isolates protected transform inputs without changing Buffer semantics', async () => {
  const input = Buffer.from('Ada');
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{input}}')],
    tests: [
      {
        vars: { input, sessionId: 'id' },
        options: {
          transformVars: `const encoded = vars.input.toString('base64');
          vars.input[0] = 0;
          return { input: encoded };`,
        },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toBe('QWRh');
  expect(input).toEqual(Buffer.from('Ada'));
});

it.each(['authored', 'imported', 'conversation'])(
  'replays transforms before selecting a failed row with %s alternatives',
  async (source) => {
    const options = {
      transformVars:
        source === 'conversation'
          ? '({doc: vars.input[1]._conversation[0].content})'
          : '({doc: vars.input[0]})',
    };
    const picked = 'picked';
    const vars = { input: picked, doc: input };
    const failing = path.join(dir, 'matrix.json');
    writeFileSync(
      failing,
      JSON.stringify({
        results: { version: 2, results: [{ success: false, vars, testCase: { vars, options } }] },
      }),
    );
    let test: TestCase = { vars: { input: [input, picked] }, options };
    if (source === 'conversation') {
      test.vars = { input: [picked, { _conversation: [{ content: input }] }] };
    } else if (source === 'imported') {
      writeFileSync(path.join(dir, 'nested-path.txt'), input);
      writeFileSync(path.join(dir, 'matrix.yaml'), "input: ['file://nested-path.txt', 'picked']");
      test = await readTest({ vars: 'matrix.yaml', options }, dir);
    }
    const suite = {
      providers: [echo],
      prompts: [toPrompt('{{input}}|{{doc}}')],
      tests: [test],
    };
    const tests = await filterTests(suite, { failing });
    const record = await evaluateSuite({ ...suite, tests });
    const { results } = await record.toEvaluateSummary();
    expect(results.map((row) => row.response?.output)).toEqual([
      source === 'authored' ? 'picked|fixture body' : 'picked|' + input,
    ]);
  },
);

it.each([false, true])(
  'preserves the original matrix across beforeAll (cloned: %s)',
  async (cloned) => {
    const hook = path.join(dir, `matrix-${cloned}.cjs`);
    writeFileSync(
      hook,
      `exports.beforeAll = ({suite}) => {
        suite.defaultTest.vars.input[1] = '{{name}}';
        if (${cloned}) suite.tests = JSON.parse(JSON.stringify(suite.tests));
        return {suite};
      };`,
    );
    const options = { transformVars: '({doc: vars.input[1]})' };
    const vars = { input: 'picked', name: 'private', doc: 'other' };
    const failing = path.join(dir, 'hook-matrix.json');
    writeFileSync(
      failing,
      JSON.stringify({
        results: { version: 2, results: [{ success: false, vars, testCase: { vars, options } }] },
      }),
    );
    const suite = {
      providers: [echo],
      prompts: [toPrompt('{{input}}|{{doc}}')],
      extensions: ['file://' + hook + ':beforeAll'],
      defaultTest: { vars: { input: ['picked', 'other'] } },
      tests: [{ vars: { name: 'private' }, options }],
    };
    const tests = await filterTests(suite, { failing });
    const record = await evaluateSuite({ ...suite, tests });
    const { results } = await record.toEvaluateSummary();
    expect(results.map((row) => row.response?.output)).toEqual(['picked|other']);
  },
);

it.each([false, true])(
  'selects generated alternatives and globs on replay (input list: %s)',
  async (list) => {
    const document = 'file://' + path.join(dir, 'selected-report.txt');
    const pattern = 'file://' + path.join(dir, 'selected-*.txt');
    writeFileSync(path.join(dir, 'selected-report.txt'), 'selected body');
    writeFileSync(path.join(dir, 'selected-other.txt'), 'other body');
    const options = {
      transformVars: `({suffix: ['x', 'y'], document: ${JSON.stringify(pattern)}})`,
    };
    const suite = {
      providers: [echo],
      prompts: [toPrompt('{{input}}|{{suffix}}|{{document}}')],
      tests: [{ vars: { input: list ? ['a', 'b'] : 'a' }, options }],
    };
    const failing = path.join(dir, 'generated.json');
    const results = ['x', 'y'].map((suffix) => {
      const vars = { input: 'a', suffix, document };
      return { success: false, vars, testCase: { vars, options } };
    });
    writeFileSync(failing, JSON.stringify({ results: { version: 2, results } }));
    const tests = await filterTests(suite, { failing });
    const record = await evaluateSuite({ ...suite, tests });
    const output = await record.toEvaluateSummary();
    expect(output.results.map((row) => row.response?.output)).toEqual([
      'a|x|selected body',
      'a|y|selected body',
    ]);
    const tampered = results[0];
    tampered.vars.document = input;
    writeFileSync(failing, JSON.stringify({ results: { version: 2, results: [tampered] } }));
    const invalid = await filterTests(suite, { failing });
    await expect(evaluateSuite({ ...suite, tests: invalid })).rejects.toThrow(
      'The saved transform choice no longer matches',
    );
  },
);

it('keeps inherited text cells protected when replaying an unmarked report', async () => {
  writeFileSync(
    path.join(dir, 'matrix-cell.txt'),
    JSON.stringify({ doc: { path: input }, message: '{{name}}' }),
  );
  writeFileSync(
    path.join(dir, 'matrix-cell.yaml'),
    "- input: ['picked', 'file://matrix-cell.txt']",
  );
  const [defaultTest] = await readTests({ path: 'matrix-cell.yaml' }, dir);
  const vars = { input: 'picked', name: 'Ada' };
  const options = { transformVars: 'JSON.parse(vars.input[1])' };
  const failing = path.join(dir, 'old-report.json');
  writeFileSync(
    failing,
    JSON.stringify({
      results: { version: 2, results: [{ success: false, vars, testCase: { vars, options } }] },
    }),
  );
  const suite = {
    providers: [echo],
    prompts: [toPrompt('{{doc.path}}|{{message}}')],
    defaultTest,
    tests: [{ vars: { name: 'Ada' }, options }],
  };
  const tests = await filterTests(suite, { failing });
  const record = await evaluateSuite({ ...suite, tests });
  const { results } = await record.toEvaluateSummary();
  expect(results.map((row) => row.response?.output)).toEqual([input + '|{{name}}']);
});

it('replays only choices still present in a shortened list', async () => {
  const options = { transformVars: '({input: vars.input.slice(0, 1)})' };
  const suite = {
    providers: [echo],
    prompts: [toPrompt('{{input}}')],
    tests: [{ vars: { input: ['a', 'b'] }, options }],
  };
  const failing = path.join(dir, 'shortened.json');
  async function replay(input: string) {
    const vars = { input };
    writeFileSync(
      failing,
      JSON.stringify({
        results: { version: 2, results: [{ success: false, vars, testCase: { vars, options } }] },
      }),
    );
    const tests = await filterTests(suite, { failing });
    return evaluateSuite({ ...suite, tests });
  }
  const record = await replay('a');
  const { results } = await record.toEvaluateSummary();
  expect(results.map((row) => row.response?.output)).toEqual(['a']);
  await expect(replay('b')).rejects.toThrow('The saved transform choice no longer matches');
});

it('validates the selected file against both the original and narrowed glob', async () => {
  const folder = path.join(dir, 'narrowed');
  mkdirSync(folder);
  writeFileSync(path.join(folder, 'a.txt'), 'selected');
  writeFileSync(path.join(folder, 'b.txt'), 'excluded');
  const ref = (name: string) => 'file://' + path.join(folder, name);
  const options = { transformVars: '({input: vars.input.replace("*.txt", "a*.txt")})' };
  const suite = {
    providers: [echo],
    prompts: [toPrompt('{{input}}')],
    tests: [{ vars: { input: ref('*.txt') }, options }],
  };
  const failing = path.join(dir, 'narrowed.json');
  async function replay(name: string) {
    const vars = { input: ref(name) };
    writeFileSync(
      failing,
      JSON.stringify({
        results: { version: 2, results: [{ success: false, vars, testCase: { vars, options } }] },
      }),
    );
    const tests = await filterTests(suite, { failing });
    return evaluateSuite({ ...suite, tests });
  }
  const { results } = await (await replay('a.txt')).toEvaluateSummary();
  expect(results.map((row) => row.response?.output)).toEqual(['selected']);
  await expect(replay('b.txt')).rejects.toThrow('The saved transform choice no longer matches');
});

it('selects the matching alternative when a transform replaces a configured scalar', async () => {
  const options = {
    transformVars: '({suffix: Array.isArray(vars.input) ? ["x", "y"] : vars.suffix})',
  };
  const vars = { input: 'a', suffix: 'x' };
  const failing = path.join(dir, 'overwritten.json');
  writeFileSync(
    failing,
    JSON.stringify({
      results: { version: 2, results: [{ success: false, vars, testCase: { vars, options } }] },
    }),
  );
  const suite = {
    providers: [echo],
    prompts: [toPrompt('{{input}}|{{suffix}}')],
    tests: [{ vars: { input: ['a', 'b'], suffix: 'x' }, options }],
  };
  const tests = await filterTests(suite, { failing });
  const record = await evaluateSuite({ ...suite, tests });
  const { results } = await record.toEvaluateSummary();
  expect(results.map((row) => row.response?.output)).toEqual(['a|x']);
});

it('keeps nested conversation values opaque when transformed to paths', async () => {
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{context.path}}')],
    tests: [
      {
        vars: { history: { _conversation: [{ content: input }] } },
        options: { transformVars: '({context:{path:vars.history._conversation[0].content}})' },
      },
      {
        vars: { history: { _conversation: [{ content: JSON.stringify({ path: input }) }] } },
        options: {
          transformVars: '({context: JSON.parse(vars.history._conversation[0].content)})',
        },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.map((r) => r.response?.output)).toEqual([input, input]);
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

it.each(['suite', 'export', 'default', 'ordinary'])(
  'protects paths decoded by red-team transforms while loading authored files (%s)',
  async (source) => {
    const metadata = { pluginId: 'hijacking', goal: 'attack' };
    const query = JSON.stringify({ file: input });
    const record = await evaluateSuite({
      providers: [echo],
      defaultTest: source === 'default' ? { metadata } : undefined,
      prompts: [toPrompt('{{context.file}}|{{doc.file}}|{{query}}')],
      redteam: source === 'suite' ? { injectVar: 'query' } : undefined,
      tests: [
        {
          vars: { query, doc: { file: input } },
          metadata: source === 'export' ? metadata : undefined,
          options: { transformVars: '({context: JSON.parse(vars.query)})' },
        },
      ],
    });
    const { results } = await record.toEvaluateSummary();
    expect(results[0].response?.output).toBe(
      (source === 'ordinary' ? 'fixture body' : input) + '|fixture body|' + query,
    );
  },
);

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
      prompt: {
        ...toPrompt('flat'),
        function: async ({ vars }) => vars.attack + '|' + vars['attack.file'],
      },
      test: { vars: { attack: input, 'attack.file': payload, name: 'canary' } },
    });
    expect(result.response?.output).toBe('fixture body|' + payload);
  },
);

it('only permits new transform sources on rows without imported or runtime inputs', async () => {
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
    input,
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

it('substitutes a structured red-team placeholder once across strategy renders', async () => {
  const query = 'quoted " {{name}} {% if true %}untrusted{% endif %}';
  const next = 'next $& {{name}}';
  const message = (content: string) => [{ role: 'user', content }];
  const prompt = { ...toPrompt('source'), function: async () => message('{{query}}') };
  const [result] = await runEval({
    ...options,
    isRedteam: true,
    testSuite: { providers: [], prompts: [], redteam: { injectVar: 'query' } },
    test: { vars: { query, name: 'Ada' } },
    prompt,
    provider: {
      ...echo,
      callApi: async (output, ctx) => {
        const rerender = await renderPrompt(
          prompt,
          { ...ctx?.vars, query: next },
          undefined,
          echo,
          ['query'],
        );
        return { output: [JSON.parse(output), JSON.parse(rerender)] };
      },
    },
  });
  expect(result.response?.output).toEqual([message(query), message(next)]);
});

it('allows unused remote grading columns only for prompts that did not access vars', async () => {
  const render = async (fn: PromptFunction, query = 'question') => {
    const [result] = await runEval({
      ...options,
      prompt: { ...toPrompt('source'), function: fn },
      test: {
        vars: { query, answer: 'ground truth', id: 1, metadata: { source: 'data' } },
        metadata: { __promptfoo: { remote: true } },
      },
    });
    return result.response?.output;
  };
  const file = path.join(dir, 'plain-prompt.cjs');
  writeFileSync(file, "module.exports = () => '{{query}}'");
  const [prompt] = await processJsFile(file, {}, undefined);
  expect(await render(async () => '{{query}}')).toBe('question');
  expect(await render(async () => 'Answer {{query}} as {"answer":"..."}')).toBe(
    'Answer question as {"answer":"..."}',
  );
  expect(await render(prompt.function!)).toBe('question');
  const payload = '{{env.OPENAI_API_KEY}} {% if true %}{{constructor.constructor()}}{% endif %}';
  expect(await render(prompt.function!, payload)).toBe(payload);
  const projected = '{{query}} {{answer}}';
  expect(await render(async ({ vars }) => vars.query.trim(), '  ' + projected)).toBe(projected);
  expect(await render(async ({ vars }) => vars.query, '{{answer}}')).toBe('{{answer}}');
  expect(await render(async ({ vars }) => vars.query.slice(2), 'Q:{{answer}}')).toBe('{{answer}}');
  expect(await render(async ({ vars }) => '{{' + vars.query + '}}', 'answer')).toBe('{{answer}}');
});

it('fills repeated fixed slots across chat messages without rendering their contents', async () => {
  const messages = (text: string) => [
    { role: 'system', content: text },
    { role: 'user', content: text + ' / ' + text },
  ];
  const query = '{{answer}}';
  const [result] = await runEval({
    ...options,
    prompt: { ...toPrompt('chat'), function: async () => messages('{{query}}') },
    test: {
      vars: { query, answer: 'private' },
      metadata: { __promptfoo: { remote: true } },
    },
  });
  expect(JSON.parse(String(result.response?.output))).toEqual(messages(query));
});

it('fills fixed scalar slots from remote rows and local defaults in one pass', async () => {
  const record = await evaluateSuite({
    providers: [echo],
    defaultTest: { vars: { language: 'English' } },
    prompts: [
      { ...toPrompt('fixed'), function: async () => '{{id}} {{active}} {{query}} in {{language}}' },
      { ...toPrompt('copied'), function: async ({ vars }) => vars.query },
    ],
    tests: [
      {
        vars: { query: '{{language}}', id: 0, active: false },
        metadata: { __promptfoo: { remote: true } },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.map((row) => row.response?.output)).toEqual([
    '0 false {{language}} in English',
    '{{language}}',
  ]);
});

it('fills both remote columns once without running expressions from their values', async () => {
  const metadata = { __promptfoo: { remote: true } };
  const messages = (system: string, user: string) => [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
  for (const query of ['question', 'ask "me"\n{{context}} $&']) {
    const [chat] = await runEval({
      ...options,
      prompt: { ...toPrompt('chat'), function: async () => messages('{{context}}', '{{query}}') },
      test: { vars: { query, context: 'background' }, metadata },
    });
    expect(JSON.parse(String(chat.response?.output))).toEqual(messages('background', query));
    const [result] = await runEval({
      ...options,
      prompt: { ...toPrompt('source'), function: async () => '{{context}}: {{query}}' },
      test: { vars: { query, context: 'background' }, metadata },
    });
    expect(result.response?.output).toBe('background: ' + query);
  }
  const [literal] = await runEval({
    ...options,
    prompt: { ...toPrompt('source'), function: async ({ vars }) => 'Question: ' + vars.query },
    test: { vars: { query: '{{context}} {{query}}', context: 'background' }, metadata },
  });
  expect(literal.response?.output).toBe('Question: {{context}} {{query}}');
});

it('reuses a relative media register only for the same configured path and base', async () => {
  const file = path.join(dir, 'clip.m4a');
  writeFileSync(file, 'sample');
  const registers = { audio: 'file://clip.m4a' };
  const run = (base: string, audio: string, isRedteam = false) =>
    cliState.withBasePath(base, async () => {
      const [result] = await runEval({
        ...options,
        registers,
        isRedteam,
        prompt: toPrompt('{{audio}}'),
        test: { vars: { audio } },
      });
      return result.response?.output;
    });
  expect(await run(dir, 'file://' + file)).toBe(Buffer.from('sample').toString('base64'));
  expect(await run(dir, 'file://' + file, true)).toBe('file://clip.m4a');
  expect(await run(path.dirname(dir), 'file://' + file)).toBe('file://clip.m4a');
  expect(await run(dir, 'file://' + path.join(dir, 'other.m4a'))).toBe('file://clip.m4a');
  expect(registers.audio).toBe('file://clip.m4a');
});

it('does not interpolate the protected input inside itself', async () => {
  const query = 'literal {{query}}';
  const [result] = await runEval({
    ...options,
    isRedteam: true,
    testSuite: { providers: [], prompts: [], redteam: { injectVar: 'query' } },
    test: { vars: { query } },
    prompt: {
      ...toPrompt('source'),
      function: async ({ vars }) => [{ role: 'user', content: String(vars.query) }],
    },
  });
  expect(JSON.parse(String(result.response?.output))).toEqual([{ role: 'user', content: query }]);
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

it('keeps normalized imported paths and renamed copies inert after an input transform', async () => {
  writeFileSync(path.join(dir, 'payload-extra.json'), JSON.stringify({ path: input + '\n' }));
  writeFileSync(path.join(dir, 'vars-extra.yaml'), 'doc: file://payload-extra.json');
  const test = await readTest({ vars: 'vars-extra.yaml' }, dir);
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{doc.path}}|{{copy}}|{{wrapped.path}}|{{authored}}')],
    tests: [
      {
        ...test,
        vars: { ...test.vars, authored: input },
        options: {
          transformVars:
            '(vars.doc.path = vars.doc.path.trim(), {copy:vars.doc.path, wrapped:Object.assign(Object.create(vars.doc), {path:vars.doc.path})})',
        },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toBe([input, input, input, 'fixture body'].join('|'));
});

it('renders inline and file templates again with updated strategy input', async () => {
  const template = path.join(dir, 'template.txt');
  const pointer = path.join(dir, 'pointer.txt');
  const producer = path.join(dir, 'template.cjs');
  writeFileSync(producer, "module.exports = () => ({output: 'Hi {{ name | upper }}'});");
  writeFileSync(template, '{{name}} / {{query | upper}}');
  writeFileSync(pointer, input);
  const prompt = toPrompt(
    '{{greeting}} / {{suffix}} / {{query}} / {{doc}} / {{produced}} / {{pointer}}',
  );
  const [result] = await runEval({
    ...options,
    prompt,
    isRedteam: true,
    testSuite: { providers: [], prompts: [], redteam: { injectVar: 'query' } },
    test: {
      vars: {
        name: 'Ada',
        greeting: '{{name}} / {{query | upper}}\n',
        suffix: '{{name}} / {{tail | upper}}',
        tail: 'end',
        doc: 'file://' + template,
        pointer: 'file://' + pointer,
        produced: 'file://' + producer,
        query: 'one',
      },
    },
    provider: {
      ...echo,
      callApi: async (output, ctx) => {
        const spread = { ...ctx?.vars, query: 'two' };
        const serialized = JSON.parse(JSON.stringify(spread));
        return {
          output: [
            output,
            await renderPrompt(prompt, spread, undefined, echo, ['query']),
            await renderPrompt(prompt, serialized, undefined, echo, ['query']),
          ],
        };
      },
    },
  });
  expect(result.response?.output).toEqual([
    'Ada / ONE / Ada / END / one / Ada / ONE / Hi ADA / ' + input,
    'Ada / TWO / Ada / END / two / Ada / TWO / Hi ADA / ' + input,
    'Ada / TWO / Ada / END / two / Ada / TWO / Hi ADA / ' + input,
  ]);
});

it('follows the same rows through a Python beforeAll reorder', async () => {
  const hook = path.join(dir, 'reorder.py');
  const other = path.join(dir, 'other.txt');
  writeFileSync(other, 'another body');
  writeFileSync(
    hook,
    'def beforeAll(context, metadata):\n    context["suite"]["tests"].reverse()\n    return context\n',
  );
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{doc}}')],
    extensions: ['file://' + hook + ':beforeAll'],
    tests: [{ vars: { doc: input } }, { vars: { doc: 'file://' + other } }],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.sort((a, b) => a.testIdx - b.testIdx).map((row) => row.response?.output)).toEqual([
    'another body',
    'fixture body',
  ]);
  expect(JSON.stringify(results)).not.toContain('__promptfoo_row_');
});

it('does not grant a serialized replacement row access to the previous occupant’s file', async () => {
  const hook = path.join(dir, 'replace.py');
  writeFileSync(
    hook,
    'def beforeAll(context, metadata):\n    rows = context["suite"]["tests"]\n    rows[1]["vars"]["doc"] = rows[0]["vars"]["doc"]\n    rows.reverse()\n    return context\n',
  );
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{doc}}')],
    extensions: ['file://' + hook + ':beforeAll'],
    tests: [{ vars: { doc: input } }, { vars: { doc: 'before' } }],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.sort((a, b) => a.testIdx - b.testIdx).map((row) => row.response?.output)).toEqual([
    input,
    'fixture body',
  ]);
});

it('allows authored prompt functions with a plain imported value or inert register', async () => {
  writeFileSync(path.join(dir, 'plain.txt'), 'fixture body\r\n');
  writeFileSync(path.join(dir, 'plain.yaml'), 'doc: file://plain.txt\nname: Ada');
  const imported = await readTest({ vars: 'plain.yaml' }, dir);
  for (const data of [
    { test: imported },
    { test: { vars: { name: 'Ada' } }, registers: { saved: 0 } },
  ]) {
    const [result] = await runEval({
      ...options,
      ...data,
      prompt: { ...toPrompt('greeting'), function: async () => 'Hello {{name}}' },
    });
    expect(result.response?.output).toBe('Hello Ada');
  }
});

it('keeps imported templates literal even if a prompt function clears the value', async () => {
  const [result] = await runEval({
    ...options,
    test: {
      vars: { name: 'Ada', doc: '{{name}}' },
      metadata: { __promptfoo: { varsFileKeys: ['doc'] } },
    },
    prompt: {
      ...toPrompt('copy'),
      function: async ({ vars }) => {
        const text = String(vars.doc);
        vars.doc = '';
        return text;
      },
    },
  });
  expect(result.response?.output).toBe('{{name}}');
});

it('keeps literal defaults alongside imported files until the value is overridden', async () => {
  writeFileSync(path.join(dir, 'inherited.yaml'), 'doc: file://report.txt');
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{context}}|{{doc}}')],
    defaultTest: {
      vars: { context: input },
      metadata: { __promptfoo: { literalVars: ['context'] } },
    },
    tests: [
      await readTest({ vars: 'inherited.yaml' }, dir),
      { vars: { context: input, doc: 'ordinary' } },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.sort((a, b) => a.testIdx - b.testIdx).map((row) => row.response?.output)).toEqual([
    input + '|fixture body',
    'fixture body|ordinary',
  ]);
});

it('ignores file and literal markers for values deleted by a hook', async () => {
  const hook = path.join(dir, 'delete-vars.cjs');
  writeFileSync(
    hook,
    `exports.beforeAll = ({suite}) => {
    delete suite.tests[0].vars.doc;
    delete suite.tests[0].vars.context;
    return {suite};
  }`,
  );
  writeFileSync(path.join(dir, 'deleted.yaml'), 'doc: file://report.txt\ncontext: placeholder');
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{context}}|{{doc}}')],
    extensions: ['file://' + hook + ':beforeAll'],
    defaultTest: { vars: { context: input, doc: input } },
    tests: [
      await readTest(
        { vars: 'deleted.yaml', metadata: { __promptfoo: { literalVars: ['context'] } } },
        dir,
      ),
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toBe('fixture body|fixture body');
});

it('keeps local file defaults and scenario overrides separate from remote data', async () => {
  const metadata = { __promptfoo: { remote: true, literalVars: [] } };
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{context}}|{{item}}')],
    defaultTest: { vars: { context: input } },
    tests: [
      { metadata, vars: { item: input } },
      { metadata, vars: { context: input, item: 'remote' } },
    ],
    scenarios: [
      { config: [{ vars: { context: input } }], tests: [{ metadata, vars: { item: 'local' } }] },
      {
        config: [{ metadata, vars: { context: input, item: input } }],
        tests: [{ vars: { context: input } }],
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.sort((a, b) => a.testIdx - b.testIdx).map((row) => row.response?.output)).toEqual([
    'fixture body|' + input,
    input + '|remote',
    'fixture body|local',
    'fixture body|' + input,
  ]);
});

it('does not authorize paths decoded by a transform from a flat text cell', async () => {
  writeFileSync(path.join(dir, 'payload.txt'), JSON.stringify({ path: input }));
  writeFileSync(path.join(dir, 'payload.yaml'), '- raw: file://payload.txt');
  const tests = await readTests({ path: 'payload.yaml' }, dir);
  const config = sanitizeConfigForOutput({ tests }, { shouldStripMetadata: true });
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{context.path}}')],
    defaultTest: { options: { transformVars: '({context: JSON.parse(vars.raw)})' } },
    tests: [...tests, ...JSON.parse(JSON.stringify(config.tests))],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.map((row) => row.response?.output)).toEqual([input, input]);

  const inherited = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{context.path}}')],
    defaultTest: (await readTests({ path: 'payload.yaml' }, dir))[0],
    tests: [
      {
        vars: { name: 'inherited' },
        options: { transformVars: '({context: JSON.parse(vars.raw)})' },
      },
      {
        vars: { raw: JSON.stringify({ path: input }) },
        options: { transformVars: '({context: JSON.parse(vars.raw)})' },
      },
    ],
  });
  const summary = await inherited.toEvaluateSummary();
  expect(summary.results.map((row) => row.response?.output)).toEqual([input, 'fixture body']);
});

it('reads flat YAML cells once without following paths inside decoded JSON', async () => {
  writeFileSync(path.join(dir, 'data.json'), JSON.stringify({ path: input, text: '{{secret}}' }));
  writeFileSync(path.join(dir, 'greeting.txt'), 'Hello {{secret}}');
  writeFileSync(
    path.join(dir, 'rows.yaml'),
    '- doc: file://data.json\n  embedded: { doc: file://data.json }\n  secret: Ada\n  greeting: file://greeting.txt',
  );
  const tests = await readTests({ path: 'rows.yaml' }, dir);
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{doc.path}}|{{doc.text}}|{{embedded.doc.path}}|{{greeting}}')],
    tests,
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toBe([input, '{{secret}}', input, 'Hello Ada'].join('|'));
});

it('keeps a file containing its own URL literal while rendering scalar alternatives', async () => {
  const child = path.join(dir, 'child');
  mkdirSync(child);
  writeFileSync(path.join(dir, 'self.txt'), 'file://self.txt');
  writeFileSync(path.join(child, 'self.txt'), 'sibling');
  writeFileSync(path.join(dir, 'hello.txt'), 'Hello {{name}}');
  writeFileSync(
    path.join(child, 'flat.yaml'),
    '- doc: { path: file://self.txt }\n  greeting: [file://hello.txt, Other]\n  name: Ada',
  );
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{doc.path}}|{{greeting}}')],
    tests: await readTests({ path: 'child/flat.yaml' }, dir),
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.map((r) => r.response?.output).sort()).toEqual([
    'file://self.txt|Hello Ada',
    'file://self.txt|Other',
  ]);
});

it('respects nested literal markers during vars-file loading and inline rendering', async () => {
  const vars = {
    doc: { inputVars: { text: input }, __promptfoo: { literalVars: ['text'] } },
    imported: { inputVars: { text: input, other: input }, __promptfoo: { varsFileKeys: ['text'] } },
    generated: { vars: { text: input }, metadata: { __promptfoo: { literalVars: ['text'] } } },
    remote: { vars: { text: input }, metadata: { __promptfoo: { remote: true } } },
    ordinary: { text: input },
  };
  writeFileSync(path.join(dir, 'protected-row.yaml'), JSON.stringify(vars));
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [
      toPrompt(
        '{{doc.inputVars.text}}|{{imported.inputVars.text}}|{{imported.inputVars.other}}|{{generated.vars.text}}|{{remote.vars.text}}|{{ordinary.text}}',
      ),
    ],
    tests: [await readTest({ vars: 'protected-row.yaml' }, dir), { vars }],
  });
  const { results } = await record.toEvaluateSummary();
  const expected = [input, input, 'fixture body', input, input, 'fixture body'].join('|');
  expect(results.map((row) => row.response?.output)).toEqual([expected, expected]);
});

it('distinguishes identical imported and authored template choices by position', async () => {
  writeFileSync(path.join(dir, 'greeting.txt'), 'Hello {{name}}');
  writeFileSync(
    path.join(dir, 'mixed.yaml'),
    `name: Ada
greeting: ['file://greeting.txt', 'Hello {{name}}', 'Welcome {{name}}']`,
  );
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{greeting}}')],
    tests: [
      await readTest({ vars: 'mixed.yaml' }, dir),
      await readTest(
        { vars: 'mixed.yaml', options: { transformVars: '({ ...vars, extra: 1 })' } },
        dir,
      ),
    ],
  });
  const { results } = await record.toEvaluateSummary();
  const expected = ['Hello {{name}}', 'Hello Ada', 'Welcome Ada'];
  expect(results.map((row) => row.response?.output)).toEqual([...expected, ...expected]);
});

it.each([true, false])(
  'keeps separate views of shared literal and ordinary data (protected first: %s)',
  async (first) => {
    const shared = { file: input, other: input };
    const masked = { inputVars: shared, __promptfoo: { literalVars: ['file'] } };
    const payload = first ? { masked, direct: shared } : { direct: shared, masked };
    const [result] = await runEval({
      ...options,
      prompt: toPrompt(
        '{{payload.masked.inputVars.file}}|{{payload.masked.inputVars.other}}|{{payload.direct.file}}',
      ),
      test: { vars: { payload } },
    });
    expect(result.response?.output).toBe([input, 'fixture body', 'fixture body'].join('|'));
  },
);

it('keeps mixed choices on the original hook row even when a new row aliases the list', async () => {
  const hook = path.join(dir, 'copy-array.cjs');
  writeFileSync(
    hook,
    `exports.beforeAll = ({suite}) => {
    const original = suite.tests[0];
    suite.tests.push({vars: {...original.vars, name: 'other'}});
    original.vars = JSON.parse(JSON.stringify(original.vars));
    return {suite};
  }`,
  );
  writeFileSync(
    path.join(dir, 'hook-mixed.yaml'),
    "name: Ada\ngreeting: ['file://report.txt', 'Hi {{name}}']",
  );
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{greeting}}')],
    extensions: ['file://' + hook + ':beforeAll'],
    tests: [await readTest({ vars: 'hook-mixed.yaml' }, dir)],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.sort((a, b) => a.testIdx - b.testIdx).map((row) => row.response?.output)).toEqual([
    'fixture body',
    'Hi Ada',
    'fixture body',
    'Hi {{name}}',
  ]);
});

it('protects hook data decoded by a transform without disabling unchanged inputs', async () => {
  const hook = path.join(dir, 'encoded.cjs');
  writeFileSync(
    hook,
    `exports.beforeAll = ({suite}) => {
      suite.tests[0].vars.payload = JSON.stringify({file: ${JSON.stringify(input)}});
      return {suite};
    }`,
  );
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{payload.file}}|{{ordinary.file}}')],
    extensions: ['file://' + hook + ':beforeAll'],
    tests: [
      {
        vars: { payload: 'initial', ordinary: Object.assign(Object.create(null), { file: input }) },
        options: { transformVars: '({payload: JSON.parse(vars.payload)})' },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toBe(input + '|fixture body');
});

it('does not authorize literal input fields unwrapped by a hook', async () => {
  const hook = path.join(dir, 'unwrap.cjs');
  writeFileSync(
    hook,
    `exports.beforeAll = ({suite}) => {
    for (const test of suite.tests) {
      test.vars.payload = test.vars.payload.inputVars;
    }
    return {suite};
  }`,
  );
  const payload = { inputVars: { file: input }, __promptfoo: { literalVars: ['file'] } };
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{payload.file}}|{{ordinary.file}}')],
    extensions: ['file://' + hook + ':beforeAll'],
    tests: [{ vars: { payload, ordinary: { file: input } } }],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toBe(input + '|fixture body');
});

it('keeps a protected nested input literal when a transform unwraps it', async () => {
  const payload = { inputVars: { file: input }, __promptfoo: { literalVars: ['file'] } };
  const record = await evaluateSuite({
    providers: [echo],
    prompts: [toPrompt('{{payload.file}}|{{ordinary.file}}')],
    tests: [
      {
        vars: { payload, ordinary: { file: input } },
        options: { transformVars: '({ payload: vars.payload.inputVars })' },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toBe(input + '|fixture body');
});

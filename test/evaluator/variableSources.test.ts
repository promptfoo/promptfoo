import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import * as esm from '../../src/esm';
import { collectFileMetadata, renderPrompt, withVariableSources } from '../../src/evaluatorHelpers';
import { runDbMigrations } from '../../src/migrate';
import { processJsFile } from '../../src/prompts/processors/javascript';
import { evaluateSuite } from './helpers';

beforeAll(() => runDbMigrations());
afterEach(() => {
  vi.restoreAllMocks();
});

it('preserves literal inputs copied by a replay transform', async () => {
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [{ raw: '{{ picture }} {{ note }}', label: 'echo' }],
    tests: [
      {
        vars: { sessionId: 'file://sample.png', _note: '{{ place }}', place: 'home' },
        options: {
          transformVars: '({picture: vars.sessionId, note: vars._note, place: vars.place})',
        },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toBe('file://sample.png {{ place }}');
});

it('still expands configured file patterns on replay', async () => {
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [{ raw: '{{ greeting }}', label: 'echo' }],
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

it('keeps copied runtime values literal across variable expansion and rendering', async () => {
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [{ raw: '{{ copied.reference }} {{ name }}', label: 'echo' }],
    defaultTest: { vars: { sessionId: { reference: 'file://sample.png' } } },
    tests: [
      {
        options: {
          transformVars: '({ copied: {...vars.sessionId}, name: vars.sessionId.reference })',
        },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toBe('file://sample.png file://sample.png');
});

it('keeps configured sources and register aliases separate', async () => {
  const vars = { authored: 'file://portrait.png' };
  await withVariableSources({ vars }, ['saved'], async () => {
    expect(collectFileMetadata(vars)).toHaveProperty('authored');
    const runtime = { saved: vars.authored, alias: vars.authored };
    expect(collectFileMetadata(runtime)).toEqual({});
    const raw = '{{ alias }}';
    expect(await renderPrompt({ raw, label: raw }, runtime)).toBe(vars.authored);
  });
});

it.each([{ remote: true }, { replayedVars: true }])(
  'loads inherited sources but keeps external overrides literal (%o)',
  async (origin) => {
    const local = 'file://test/smoke/fixtures/prompts/greeting.txt';
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [{ raw: '{{ greeting }} | {{ context.report }}', label: 'echo' }],
      defaultTest: { vars: { greeting: local, name: 'Lee', context: { report: local } } },
      tests: [
        {
          metadata: { __promptfoo: origin },
          vars: { context: { report: 'file://untrusted.txt' } },
        },
        {
          vars: { greeting: 'ordinary' },
          options: { transformVars: () => ({ context: { report: local } }) },
        },
      ],
    });
    const { results } = await record.toEvaluateSummary();
    expect(results.map((row) => row.response?.output)).toEqual([
      'Hello Lee, welcome! | file://untrusted.txt',
      'ordinary | Hello {{name}}, welcome!',
    ]);
  },
);

it('starts an independent evaluation inside a provider without inheriting its sources', async () => {
  await withVariableSources({ vars: {} }, ['greeting'], async () => {
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [{ raw: '{{ greeting }}', label: 'echo' }],
      tests: [
        { vars: { name: 'Lee', greeting: 'file://test/smoke/fixtures/prompts/greeting.txt' } },
      ],
    });
    expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(
      'Hello Lee, welcome!',
    );
  });
});

it.each(['beforeAll', 'beforeEach'])(
  'keeps copied external variables literal after %s',
  async (hook) => {
    const file = 'file://untrusted.txt';
    vi.spyOn(esm, 'importModule').mockResolvedValue({
      [hook]: (context: {
        suite?: { tests: { vars: Record<string, object> }[] };
        test?: { vars: Record<string, object> };
      }) => {
        const row = context.test ?? context.suite?.tests[0];
        if (row) {
          row.vars.copy = { ...row.vars.payload };
        }
        return context;
      },
    });
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [{ raw: '{{ copy.ref }}', label: 'echo' }],
      extensions: [`file://extension.js:${hook}`],
      tests: [{ metadata: { __promptfoo: { remote: true } }, vars: { payload: { ref: file } } }],
    });
    expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(file);
  },
);

it('isolates beforeEach writes across prompts and repeats, including nested defaults', async () => {
  const file = 'file://test/smoke/fixtures/prompts/greeting.txt';
  vi.spyOn(esm, 'importModule').mockResolvedValue({
    beforeEach: ({ test }: { test: { vars: Record<string, Record<string, unknown>> } }) => {
      test.vars.copy = { ...test.vars.payload };
      test.vars.shared.child = { ...test.vars.payload };
      return { test };
    },
  });
  const record = await evaluateSuite(
    {
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: ['A', 'B'].map((prefix) => ({
        raw: prefix + ' {{ copy.ref }} | {{ shared.child.ref }}',
        label: prefix,
      })),
      extensions: ['file://extension.js:beforeEach'],
      defaultTest: { vars: { shared: {} } },
      tests: [
        {
          metadata: { __promptfoo: { remote: true } },
          vars: { payload: { ref: file } },
          options: { repeat: 2 },
        },
      ],
    },
    { maxConcurrency: 1 },
  );
  const { results } = await record.toEvaluateSummary();
  expect(results.map((row) => row.response?.output)).toEqual(
    ['A', 'B', 'A', 'B'].map((prefix) => prefix + ' ' + file + ' | ' + file),
  );
});

it.each([{ remote: true }, { replayedVars: true }])(
  'protects an external row added by beforeAll to a local suite (%o)',
  async (origin) => {
    const file = 'file://test/smoke/fixtures/prompts/greeting.txt';
    vi.spyOn(esm, 'importModule').mockResolvedValue({
      beforeAll: ({ suite }: { suite: { tests: unknown[] } }) => {
        suite.tests.push({ metadata: { __promptfoo: origin }, vars: { doc: { path: file } } });
        return { suite };
      },
    });
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [{ raw: '{{ doc.path }}', label: 'echo' }],
      extensions: ['file://extension.js:beforeAll'],
      tests: [{ vars: { doc: { path: 'local' } } }],
    });
    expect((await record.toEvaluateSummary()).results.map((row) => row.response?.output)).toEqual([
      'local',
      file,
    ]);
  },
);

it('preserves distinct source permissions when a JS hook copies and reorders tests', async () => {
  const file = 'file://test/smoke/fixtures/prompts/greeting.txt';
  vi.spyOn(esm, 'importModule').mockResolvedValue({
    beforeAll: (context: { suite: { tests: { vars: Record<string, string> }[] } }) => {
      const { vars } = context.suite.tests[0];
      vars.copy = vars.payload;
      const tests = context.suite.tests.map((test) => ({ ...test })).reverse();
      return { suite: { ...context.suite, tests } };
    },
  });
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [{ raw: '{{ copy }}', label: 'echo' }],
    extensions: ['file://extension.js:beforeAll'],
    tests: [
      { metadata: { __promptfoo: { remote: true } }, vars: { payload: file } },
      { vars: { copy: file, name: 'Lee' } },
    ],
  });
  expect((await record.toEvaluateSummary()).results.map((row) => row.response?.output)).toEqual([
    'Hello Lee, welcome!',
    file,
  ]);
});

it.each<[string, string | number | object]>([
  ['sessionId', 'id'],
  ['_tag', 'x'],
  ['_index', 1],
  ['sessionId', 2],
  ['_meta', { tag: 'safe' }],
  ['payload', { inputVars: { text: '{{ name }}' }, __promptfoo: { literalVars: ['text'] } }],
])('allows dynamic prompt config beside unused %s', async (key, value) => {
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [
      {
        raw: 'source',
        label: 'greet',
        function: async () => ({ prompt: 'Hello {{name}}', config: { temperature: 0 } }),
      },
    ],
    tests: [{ vars: { name: 'Ada', [key]: value } }],
  });
  expect((await record.toEvaluateSummary()).results[0].response?.output).toBe('Hello Ada');
});

it('isolates beforeAll writes from the next evaluation of the same suite', async () => {
  const file = 'file://test/smoke/fixtures/prompts/greeting.txt';
  vi.spyOn(esm, 'importModule').mockResolvedValue({
    beforeAll: ({
      suite,
    }: {
      suite: { tests: { vars: Record<string, Record<string, string>> }[] };
    }) => {
      const [remote, local] = suite.tests;
      local.vars.copy = { ...remote.vars.payload };
      local.vars.context.path = remote.vars.payload.path;
      return { suite };
    },
  });
  const local = { context: { path: 'original' } };
  const suite = {
    providers: [{ id: () => 'echo', callApi: async (input: string) => ({ output: input }) }],
    prompts: [{ raw: '{{ copy.path }} | {{ context.path }}', label: 'echo' }],
    extensions: ['file://extension.js:beforeAll'],
    tests: [
      { metadata: { __promptfoo: { remote: true } }, vars: { payload: { path: file } } },
      { vars: local },
    ],
  };
  for (let pass = 0; pass < 2; pass++) {
    const record = await evaluateSuite(suite);
    expect((await record.toEvaluateSummary()).results[1].response?.output).toBe(
      file + ' | ' + file,
    );
  }
  expect(local).toEqual({ context: { path: 'original' } });
});

it.each([{ remote: true }, { replayedVars: true }])(
  'classifies beforeEach replacement data between hooks (%o)',
  async (origin) => {
    const file = 'file://test/smoke/fixtures/prompts/greeting.txt';
    vi.spyOn(esm, 'importModule')
      .mockResolvedValueOnce({
        beforeEach: () => ({
          test: { metadata: { __promptfoo: origin }, vars: { doc: { path: file } } },
        }),
      })
      .mockResolvedValueOnce({
        beforeEach: ({ test }: { test: { vars: Record<string, object> } }) => ({
          test: { vars: { ...test.vars, copy: { ...test.vars.doc } } },
        }),
      });
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [{ raw: '{{ doc.path }} | {{ copy.path }}', label: 'echo' }],
      extensions: ['file://first.js:beforeEach', 'file://second.js:beforeEach'],
      tests: [{ vars: { name: 'Ada' } }],
    });
    expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(
      file + ' | ' + file,
    );
  },
);

it('keeps configured defaults active through beforeEach on an external row', async () => {
  const file = 'file://test/smoke/fixtures/prompts/greeting.txt';
  vi.spyOn(esm, 'importModule').mockResolvedValue({ beforeEach: (context: unknown) => context });
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [{ raw: '{{ greeting }} | {{ doc.path }}', label: 'echo' }],
    defaultTest: { vars: { name: 'Ada', greeting: file } },
    extensions: ['file://example.js:beforeEach'],
    tests: [{ metadata: { __promptfoo: { remote: true } }, vars: { doc: { path: file } } }],
  });
  expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(
    'Hello Ada, welcome! | ' + file,
  );
});

it('renders trusted prompt function writes without authorizing a new file', async () => {
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [
      {
        raw: 'greet',
        label: 'echo',
        function: async ({ vars }) => {
          vars.note = 'Hello {{ name }}';
          vars.path = 'file://unexpected.txt';
          return '{{ note }} | {{ path }}';
        },
      },
    ],
    tests: [{ vars: { name: 'Ada' } }],
  });
  expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(
    'Hello Ada | file://unexpected.txt',
  );
});

it('keeps prompt-written paths literal on subsequent renders', async () => {
  const vars = { name: 'greeting' };
  const path = 'file://test/smoke/fixtures/prompts/{{name}}.txt';
  const prompt = { raw: '{{ path }}', label: 'echo' };
  await withVariableSources({ vars }, [], async () => {
    await renderPrompt(
      {
        ...prompt,
        function: async ({ vars }) => {
          vars.path = path;
          return prompt.raw;
        },
      },
      vars,
    );
    expect(await renderPrompt(prompt, vars)).toBe(path);
  });
});

it('keeps nested literal inputs protected when a hook removes their wrapper', async () => {
  const file = 'file://test/smoke/fixtures/prompts/greeting.txt';
  const inputVars = { file, text: '{{ name }}' };
  const payload = { inputVars, __promptfoo: { literalVars: ['file', 'text'] } };
  vi.spyOn(esm, 'importModule').mockResolvedValue({
    beforeEach: ({ test }: { test: { vars: { payload: typeof payload } } }) => ({
      test: { ...test, vars: { ...test.vars, payload: { ...test.vars.payload.inputVars } } },
    }),
  });
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [{ raw: '{{ payload.file }} | {{ payload.text }} | {{ trusted }}', label: 'echo' }],
    extensions: ['file://unwrap.js:beforeEach'],
    tests: [{ vars: { payload, name: 'Ada', trusted: file } }],
  });
  expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(
    file + ' | {{ name }} | Hello Ada, welcome!',
  );
});

it.each(['vars', 'inputVars'])(
  'does not authorize nested literal %s on a later render',
  async (field) => {
    const file = 'file://test/smoke/fixtures/prompts/greeting.txt';
    const data = { file, text: '{{ name }}' };
    const origin = { __promptfoo: { literalVars: ['file', 'text'] } };
    const payload =
      field === 'vars' ? { vars: data, metadata: origin } : { inputVars: data, ...origin };
    const vars = { payload, name: 'Ada' };
    await withVariableSources({ vars }, [], async () => {
      for (const [path, value] of [
        [field + '.', payload],
        ['', structuredClone(data)],
      ] as const) {
        const raw = '{{ payload.' + path + 'file }} | {{ payload.' + path + 'text }}';
        expect(await renderPrompt({ raw, label: 'echo' }, { ...vars, payload: value })).toBe(
          file + ' | {{ name }}',
        );
      }
    });
  },
);

it.each([
  { aliasFirst: true, removeHistory: false },
  { aliasFirst: false, removeHistory: false },
  { aliasFirst: true, removeHistory: true },
  { aliasFirst: false, removeHistory: true },
])(
  'keeps an alias of a nested conversation message literal (%o)',
  async ({ aliasFirst, removeHistory }) => {
    vi.spyOn(esm, 'importModule').mockResolvedValue({
      beforeEach: ({ test }: { test: { vars: Record<string, unknown> } }) => {
        delete test.vars.history;
        return { test };
      },
    });
    const file = 'file://test/smoke/fixtures/prompts/greeting.txt';
    const selected = { file, text: '{{ name }}' };
    const other = { file };
    const history = { _conversation: [selected, other] };
    const vars = {
      name: 'Ada',
      greeting: file,
      wrapped: { child: other },
      ...(aliasFirst ? { selected, history } : { history, selected }),
    };
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [
        {
          raw: '{{ selected.file }} | {{ selected.text }} | {{ greeting }} | {{ wrapped.child.file }}',
          label: 'echo',
        },
      ],
      extensions: removeHistory ? ['file://remove.js:beforeEach'] : [],
      tests: [{ vars }],
    });
    expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(
      file + ' | {{ name }} | Hello Ada, welcome! | ' + file,
    );
  },
);

it('excludes conversation contents from the sources authorized on later renders', async () => {
  const file = 'file://test/smoke/fixtures/prompts/greeting.txt';
  const vars = { history: { _conversation: [{ file }], summary: 'summary' } };
  await withVariableSources({ vars }, [], async () => {
    const prompt = { raw: '{{ history.summary }}', label: 'echo' };
    vars.history.summary = vars.history._conversation[0].file;
    expect(await renderPrompt(prompt, vars)).toBe(file);
  });
});

it('checks a hook that moves a file from nested history into an ordinary field', async () => {
  const file = 'file://test/smoke/fixtures/prompts/greeting.txt';
  const history = { _conversation: [{ file }], summary: 'summary' };
  vi.spyOn(esm, 'importModule').mockResolvedValue({
    beforeEach: ({ test }: { test: { vars: { history: typeof history } } }) => {
      const value = test.vars.history;
      value.summary = value._conversation[0].file;
      return { test };
    },
  });
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [{ raw: '{{ history.summary }}', label: 'echo' }],
    extensions: ['file://history.js:beforeEach'],
    tests: [{ vars: { history } }],
  });
  expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(file);
});

it('keeps prompt output literal when a function reads nested generated data', async () => {
  const payload = { inputVars: { text: '{{ name }}' }, __promptfoo: { literalVars: ['text'] } };
  const vars = { payload, name: 'Ada' };
  await withVariableSources({ vars }, [], async () => {
    const output = await renderPrompt(
      {
        raw: 'source',
        label: 'echo',
        function: async ({ vars }) => (vars.payload as typeof payload).inputVars.text,
      },
      vars,
    );
    expect(output).toBe('{{ name }}');
  });
});

it.each(['project', 'copy'])(
  'protects a remote row before a transform parses it (%s)',
  async (mode) => {
    const file = 'file://test/smoke/fixtures/prompts/greeting.txt';
    const vars = { payload: JSON.stringify({ file }) };
    vi.spyOn(esm, 'importModule').mockResolvedValue({
      beforeAll: ({ suite }: { suite: { tests: { vars: typeof vars }[] } }) => {
        const source = mode === 'copy' ? suite.tests[1] : {};
        return {
          suite: { ...suite, tests: [{ ...source, vars: { raw: suite.tests[0].vars.payload } }] },
        };
      },
    });
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [{ raw: '{{ context.file }}', label: 'echo' }],
      defaultTest: { options: { transformVars: '({context: JSON.parse(vars.raw)})' } },
      extensions: ['file://project.js:beforeAll'],
      tests: [{ vars, metadata: { __promptfoo: { remote: true } } }, { vars: { raw: 'before' } }],
    });
    expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(file);
  },
);

it.each(['beforeAll', 'beforeEach'])(
  'keeps writes from %s literal on a fully local row and preserves its configured source',
  async (hook) => {
    const file = 'file://test/smoke/fixtures/prompts/greeting.txt';
    vi.spyOn(esm, 'importModule').mockResolvedValue({
      [hook]: (context: {
        suite?: { tests: { vars: Record<string, unknown> }[] };
        test?: { vars: Record<string, unknown> };
      }) => {
        const row = context.test ?? context.suite?.tests[0];
        if (row) {
          const payload = { file, text: '{{ name }}' };
          row.vars.payload = hook === 'beforeAll' ? JSON.stringify(payload) : payload;
        }
        return context;
      },
    });
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [{ raw: '{{ payload.file }} | {{ payload.text }} | {{ greeting }}', label: 'echo' }],
      extensions: ['file://write.js:' + hook],
      tests: [
        {
          vars: { name: 'Ada', greeting: file },
          options:
            hook === 'beforeAll' ? { transformVars: '({payload: JSON.parse(vars.payload)})' } : {},
        },
      ],
    });
    expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(
      file + ' | {{ name }} | Hello Ada, welcome!',
    );
  },
);

it('allows dynamic prompts beside unused choices added by a local hook', async () => {
  vi.spyOn(esm, 'importModule').mockResolvedValue({
    beforeAll: ({ suite }: { suite: { tests: { vars: Record<string, unknown> }[] } }) => {
      const [row] = suite.tests;
      row.vars.tag = ['generated', 'file://missing.txt'];
      suite.tests.push(row);
      return { suite };
    },
  });
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [
      {
        raw: 'source',
        label: 'greet',
        function: async () => ({ prompt: '{{ greeting }}', config: { temperature: 0 } }),
      },
    ],
    extensions: ['file://write.js:beforeAll'],
    tests: [{ vars: { name: 'Ada', greeting: 'file://test/smoke/fixtures/prompts/greeting.txt' } }],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.map((row) => row.response?.output)).toEqual(Array(4).fill('Hello Ada, welcome!'));
});

it('keeps initial transforms of nested history literal alongside configured files', async () => {
  const file = 'file://test/smoke/fixtures/prompts/greeting.txt';
  const history = {
    _conversation: [{ content: file }, { content: JSON.stringify({ path: file }) }],
  };
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [{ raw: '{{ context.path }} | {{ greeting }}', label: 'echo' }],
    defaultTest: { vars: { name: 'Ada', greeting: file } },
    tests: [
      {
        vars: { history },
        options: { transformVars: '({context: {path: vars.history._conversation[0].content}})' },
      },
      {
        vars: { history },
        options: {
          transformVars: '({context: JSON.parse(vars.history._conversation[1].content)})',
        },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.map((row) => row.response?.output)).toEqual([
    file + ' | Hello Ada, welcome!',
    file + ' | Hello Ada, welcome!',
  ]);
});

it('never runs transformed history as a script or template', async () => {
  const script = 'file://approved.cjs';
  const run = vi.fn(() => ({ output: 'approved' }));
  vi.spyOn(esm, 'importModule').mockResolvedValue(run);
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [{ raw: '{{ context.path }} | {{ local.path }}', label: 'echo' }],
    defaultTest: {
      vars: { name: 'Ada', local: { path: script } },
      options: { transformVars: '({context: {path: vars.history._conversation[0].content}})' },
    },
    tests: [script, '{{name}}'].map((content) => ({
      vars: { history: { _conversation: [{ content }] } },
    })),
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.map((row) => row.response?.output)).toEqual([
    script + ' | approved',
    '{{name}} | approved',
  ]);
  expect(run).toHaveBeenCalledTimes(2);
});

it.each(['beforeAll', 'beforeEach'])(
  'detaches Buffers without changing their type in %s',
  async (hook) => {
    const data = Buffer.from('Ada');
    type Row = { vars: { data: Buffer; nested: { value: Buffer }; output?: string } };
    vi.spyOn(esm, 'importModule').mockResolvedValue({
      [hook]: (context: { suite?: { tests: Row[] }; test?: Row }) => {
        const vars = (context.test ?? context.suite!.tests[0]).vars;
        vars.output = vars.data.toString('base64') + '/' + vars.nested.value.toString('base64');
        vars.data.fill(0);
        return context;
      },
    });
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [{ raw: '{{ output }}', label: 'echo' }],
      extensions: [`file://binary.js:${hook}`],
      tests: [{ vars: { data, nested: { value: data } } }],
    });
    expect((await record.toEvaluateSummary()).results[0].response?.output).toBe('QWRh/QWRh');
    expect(data.toString()).toBe('Ada');
  },
);

it('fills remote columns once across chat messages without rendering copied data', async () => {
  const context = 'background';
  const query = 'ask "me"\n{{context}} $&';
  const chat = (first: string, second: string) => [
    { role: 'system', content: first },
    { role: 'user', content: second },
  ];
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [
      { raw: 'chat', label: 'chat', function: async () => chat('{{context}}', '{{ query }}') },
      { raw: 'single', label: 'single', function: async () => '{{context}}: {{query}}' },
      { raw: 'copied', label: 'copied', function: async ({ vars }) => 'Q: ' + vars.query },
    ],
    tests: [
      { vars: { context, query, expected: 'unused' }, metadata: { __promptfoo: { remote: true } } },
      {
        vars: { context, query: '{{context}} {{query}}' },
        metadata: { __promptfoo: { remote: true } },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  const outputs = results.map((row) => row.response?.output);
  expect(JSON.parse(String(outputs[0]))).toEqual(chat(context, query));
  expect(outputs[1]).toBe(context + ': ' + query);
  expect(outputs[5]).toBe('Q: {{context}} {{query}}');
});

it('fills authored JS slots without expanding unused remote grading columns', async () => {
  vi.spyOn(esm, 'importModule').mockResolvedValue(async () => '{{ query }}');
  const [authored] = await processJsFile('query.js', {}, undefined);
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [
      authored,
      { raw: 'copied', label: 'copied', function: async ({ vars }) => 'Q: ' + vars.query },
    ],
    tests: [
      {
        vars: { query: 'hello {{expected}}', expected: 'answer' },
        metadata: { __promptfoo: { remote: true } },
      },
    ],
  });
  expect((await record.toEvaluateSummary()).results.map((row) => row.response?.output)).toEqual([
    'hello {{expected}}',
    'Q: hello {{expected}}',
  ]);
});

it('does not interpret remote data assembled into a grading slot', async () => {
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [
      { raw: 'derived', label: 'derived', function: async ({ vars }) => '{{' + vars.query + '}}' },
      {
        raw: 'names',
        label: 'names',
        function: async ({ vars }) =>
          '{{' + Object.keys(vars).find((key) => key === 'answer') + '}}',
      },
      {
        raw: 'clone',
        label: 'clone',
        function: async ({ vars }) => '{{' + structuredClone(vars).query + '}}',
      },
    ],
    tests: [
      {
        vars: { query: 'answer', answer: 'secret' },
        metadata: { __promptfoo: { remote: true } },
      },
    ],
  });
  expect((await record.toEvaluateSummary()).results.map((row) => row.response?.output)).toEqual([
    '{{answer}}',
    '{{answer}}',
    '{{answer}}',
  ]);
});

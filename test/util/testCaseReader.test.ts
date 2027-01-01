import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import * as esm from '../../src/esm';
import { fetchCsvFromGoogleSheet } from '../../src/googleSheets';
import { fetchHuggingFaceDataset } from '../../src/integrations/huggingfaceDatasets';
import logger from '../../src/logger';
import { fetchCsvFromSharepoint } from '../../src/microsoftSharepoint';
import { runDbMigrations } from '../../src/migrate';
import { readAzureBlobText } from '../../src/util/azureBlob';
import { filterTests } from '../../src/util/eval/filterTests';
import {
  loadTestsFromGlob,
  readTest,
  readTestConfigs,
  readTests,
  resolveTestsWatchPaths,
} from '../../src/util/testCaseReader';
import { evaluateSuite, toPrompt } from '../evaluator/helpers';
import { createMockProvider } from '../factories/provider';
import { createTempDir, mockProcessEnv, removeTempDir } from './utils';

import type { ApiProvider, ScoringFunction } from '../../src/types/index';

vi.mock('../../src/googleSheets', () => ({ fetchCsvFromGoogleSheet: vi.fn() }));
vi.mock('../../src/integrations/huggingfaceDatasets', () => ({ fetchHuggingFaceDataset: vi.fn() }));
vi.mock('../../src/microsoftSharepoint', () => ({ fetchCsvFromSharepoint: vi.fn() }));
vi.mock('../../src/util/azureBlob', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/azureBlob')>()),
  readAzureBlobText: vi.fn(),
}));

let base: string;
let restoreEnv: (() => void) | undefined;
function write(name: string, text: string) {
  const file = path.join(base, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}
beforeEach(() => {
  base = createTempDir();
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
  restoreEnv?.();
  restoreEnv = undefined;
  removeTempDir(base);
});

describe('local tabular test files', () => {
  beforeAll(() => runDbMigrations());

  it('evaluates BOM-prefixed CSV rows with numbered assertions and an offline answer', async () => {
    write(
      'fixtures#1/test#1.csv',
      [
        '\uFEFF" q ", __expected,__expected1,__expected2,__expected3,__prefix ,__suffix,__description,__metric,__threshold,__providerOutput',
        ' café ,"  equals:first\nline  \n",is-json,   ,fn:output.length > 1,<,>,scenario,quality,0,',
        '',
        'second,blue,,contains:ed,,,,,,,red',
        '',
        '',
      ].join('\n'),
    );
    const target = createMockProvider({ response: { output: 'first\nline' } });
    const record = await evaluateSuite({
      tests: await readTests('file://fixtures#1/test#1.csv', base),
      prompts: [toPrompt('{{q}}')],
      providers: [target],
    });
    expect(target.callApi.mock.calls.map(([prompt]) => prompt)).toEqual(['< café >']);
    const [live, offline] = await record.getResults();
    expect(live.testCase.vars).toEqual({ q: ' café ' });
    expect(live.testCase).toMatchObject({ description: 'scenario', threshold: 0 });
    expect(live.success).toBe(true);
    expect(live.gradingResult?.componentResults).toMatchObject([
      { assertion: { type: 'equals', value: 'first\nline', metric: 'quality' }, pass: true },
      { assertion: { type: 'is-json', metric: 'quality' }, pass: false },
      { assertion: { type: 'javascript', metric: 'quality' }, pass: true },
    ]);
    expect(offline).toMatchObject({
      testCase: { description: 'Row #2' },
      response: { output: 'red' },
      success: false,
      gradingResult: { componentResults: [{ pass: false }, { pass: true }] },
    });
  });

  it('selects an escaped tag in semicolon-delimited CSV and applies one-based thresholds', async () => {
    restoreEnv = mockProcessEnv({ PROMPTFOO_CSV_DELIMITER: ';' });
    write(
      'grades.csv',
      [
        '__metadata:city;__metadata:tags[];__metadata:blank;__metadata:empty[];__expected;__expected2;__expected3;__config:__expected:threshold;__config:__expected2:threshold',
        'other;tags;;;red;green;blue;1;1',
        'Austin, TX;a\\,b\\,c,  d\\,e\\,f , plain; ;;javascript(0.3):0.1;javascript(0.9):0;javascript(0.7):0.5;0.1;0',
      ].join('\n'),
    );
    const suite = {
      tests: await readTests('grades.csv', base),
      providers: [createMockProvider()],
      prompts: [toPrompt('grade')],
    };
    suite.tests = await filterTests(suite, { metadata: 'tags=d\\,e\\,f' });
    expect(suite.tests.map(({ metadata }) => metadata)).toEqual([
      { city: 'Austin, TX', tags: ['a,b,c', 'd,e,f', 'plain'], threshold: 0 },
    ]);
    const record = await evaluateSuite(suite);
    const [row] = await record.getResults();
    expect(row.gradingResult?.componentResults).toMatchObject([
      { assertion: { threshold: 0.1 }, pass: true },
      { assertion: { threshold: 0 }, pass: true },
      { assertion: { threshold: 0.7 }, pass: false },
    ]);
  });

  it('accepts escaped JSON in strict CSV and unescaped JSON only when strict parsing is disabled', async () => {
    const escaped = write(
      'escaped.csv',
      'expected_json_format,context\n"{""answer"":""""}",file://../get_context.py',
    );
    const unescaped = write(
      'unescaped.csv',
      'expected_json_format,context\n{"answer":""},file://../get_context.py',
    );
    const expected = [
      { vars: { expected_json_format: '{"answer":""}', context: 'file://../get_context.py' } },
    ];
    await expect(readTests(unescaped)).resolves.toMatchObject(expected);
    restoreEnv = mockProcessEnv({ PROMPTFOO_CSV_STRICT: 'true' });
    await expect(readTests(escaped)).resolves.toMatchObject(expected);
    await expect(readTests(unescaped)).rejects.toThrow('Invalid Opening Quote');
  });

  it('rejects inconsistent column counts even with relaxed quotes', async () => {
    await expect(readTests(write('short.csv', 'q,answer\nshort'))).rejects.toThrow(
      'Invalid Record Length',
    );
  });

  it('reads expectations in flat YAML rows supplied through a source path', async () => {
    write('flat.yml', '- q: first\n  __expected: answer\n- q: second');
    await expect(readTests({ path: 'flat.yml' }, base)).resolves.toMatchObject([
      {
        description: 'Row #1',
        vars: { q: 'first' },
        assert: [{ type: 'equals', value: 'answer' }],
      },
      { description: 'Row #2', vars: { q: 'second' }, assert: [] },
    ]);
  });

  const book = path.join(__dirname, '../../examples/simple-csv/tests.xlsx');
  it('reads the example workbook as test cases with variables and assertions', async () => {
    const rows = await readTests(book);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({
      description: 'Row #1',
      vars: { language: 'French', body: 'Hello world' },
      assert: [{ type: 'icontains', value: 'bonjour' }],
    });
  });

  it.each([
    ['test.xlsx', '1'],
    ['legacy.xls', 'Sheet1'],
  ])('accepts an Excel sheet selector on an array entry %s#%s', async (filename, selector) => {
    fs.copyFileSync(book, path.join(base, filename));
    const rows = await readTests([`file://${filename}#${selector}`], base);
    expect(rows).toHaveLength(4);
    expect(rows[1]).toMatchObject({
      description: 'Row #2',
      assert: [{ type: 'icontains', value: 'faim' }],
    });
  });

  it('expands workbook globs and decodes Excel dates, times and XML entities', async () => {
    const rows = await readTests(
      'file://xlsx-{date-formats,xml-entities}.xlsx',
      path.join(__dirname, '../fixtures'),
    );
    // The date formats share serial 45293 with the numeric cell. #12731 escapes y as _x0079_.
    const date = String(new Date(Date.UTC(2024, 0, 2)));
    // A time alone is on day zero in Excel's 1900 date system.
    const time = String(new Date(Date.UTC(1899, 11, 31, 6)));
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.vars)).toEqual(
      expect.arrayContaining([
        {
          escaped_date: date,
          plain_date: date,
          number: '45293',
          iso_date: date,
          time_only: time,
          first_day: String(new Date(Date.UTC(1900, 0, 1))),
          compact_date: date, // yyyymmdd
          compact_time: time, // hhmm
        },
        // Decode entities (#10249) and keep the entire cell across CDATA and comments.
        { 'q&a': 'Does AT&T <b> work?', expected: `5 > 3 && "quoted" 'ok'` },
      ]),
    );
  });

  it('reads ISO and serial times with the 1904 Excel date system', async () => {
    // The variable is an ISO time-only cell. The expectation is a time-formatted serial 0.25.
    const rows = await readTests(path.join(__dirname, '../fixtures/xlsx-time-1904.xlsx'));
    const time = String(new Date(Date.UTC(1904, 0, 1, 6)));
    expect(rows).toMatchObject([
      { vars: { time_only: time }, assert: [{ type: 'equals', value: time }] },
    ]);
  });

  it('keeps variables and assertions paired when Excel omits row and cell addresses', async () => {
    const rows = await readTests(path.join(__dirname, '../fixtures/xlsx-implicit-cells.xlsx'));
    expect(rows).toMatchObject([
      { vars: { word: 'red' }, assert: [{ type: 'equals', value: 'red' }] },
      { vars: { word: 'blue' }, assert: [{ type: 'equals', value: 'blue' }] },
    ]);
  });

  it('recognizes elapsed-time formats without converting unrelated bracketed formats', async () => {
    // Both rows store 0.25: elapsed uses [sss] / [ssss].000, expectations use h:mm:ss.
    // Mixed [hms] and unsupported [d] / [dd] formats must remain numeric.
    const rows = await readTests(path.join(__dirname, '../fixtures/xlsx-elapsed-formats.xlsx'));
    const time = String(new Date(Date.UTC(1899, 11, 31, 6)));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.vars).toEqual({
        elapsed: time,
        mixed: '0.25',
        number: '0.25',
        bracketed_days: '0.25',
      });
      expect(row.assert).toEqual([{ type: 'equals', value: time }]);
    }
  });

  it('decodes supplementary Unicode entities in Excel variables and expectations', async () => {
    // The workbook spells the same character as hexadecimal and decimal XML references.
    const rows = await readTests(path.join(__dirname, '../fixtures/xlsx-unicode-entities.xlsx'));
    expect(rows).toMatchObject([
      { vars: { word: '🙂' }, assert: [{ type: 'equals', value: '🙂' }] },
    ]);
  });

  it('rejects an illegal XML character reference in an Excel cell', async () => {
    await expect(
      readTests(path.join(__dirname, '../fixtures/xlsx-invalid-entity.xlsx')),
    ).rejects.toThrow(/Failed to parse Excel file.*invalid character reference/);
  });

  it('explains how to install the optional workbook reader', async () => {
    vi.doMock('read-excel-file/node', () => {
      throw new Error('unavailable');
    });
    onTestFinished(() => vi.doUnmock('read-excel-file/node'));
    await expect(readTests(book)).rejects.toThrow('npm install read-excel-file');
  });

  it.each([
    ['yaml', '- description: file'],
    ['js', ''],
    [
      'py',
      `def generate_tests(): return [{"description": "file"}]
def rows(): return [{"description": "rows"}]`,
    ],
  ])('loads and watches a .%s file or matching sheet', async (ext, data) => {
    const sheet = `results.${ext}`;
    const file = write(`cases.xlsx#${sheet}`, data);
    const reference = `file://cases.xlsx#${sheet}`;
    if (ext === 'js') {
      vi.spyOn(esm, 'importModule').mockImplementation(async (filename, description = 'file') => {
        expect(filename).toBe(file);
        return [{ description }];
      });
    }
    expect(await readTests(reference, base)).toMatchObject([{ description: 'file' }]);
    expect(resolveTestsWatchPaths(reference, base)).toEqual([file]);

    const workbook = path.join(base, 'cases.xlsx');
    fs.copyFileSync(book, workbook);
    for (const tests of [reference, [reference], [{ path: reference }]]) {
      await expect(readTests(tests, base)).rejects.toThrow(`Sheet "${sheet}" not found`);
      expect(resolveTestsWatchPaths(tests, base)).toEqual([workbook]);
    }
    if (ext !== 'yaml') {
      const named = `${reference}:rows`;
      for (const tests of [named, [{ path: named }]]) {
        expect(await readTests(tests, base)).toMatchObject([{ description: 'rows' }]);
        expect(resolveTestsWatchPaths(tests, base)).toEqual([file]);
      }
    }
  });

  it('prefers a workbook over an exact YAML file and both over a glob match', async () => {
    const name = 'cases-{a,b}.xlsx#checks{a,b}.yaml';
    const reference = `file://${name}`;
    for (const filename of ['cases-a.xlsx#checksa.yaml', name]) {
      const file = write(filename, `- description: "${filename}"`);
      expect(await readTests(reference, base)).toMatchObject([{ description: filename }]);
      expect(resolveTestsWatchPaths(reference, base)).toEqual([file]);
    }

    const workbook = path.join(base, 'cases-{a,b}.xlsx');
    fs.copyFileSync(book, workbook);
    await expect(readTests(reference, base)).rejects.toThrow('Sheet "checks{a,b}.yaml" not found');
    expect(resolveTestsWatchPaths(reference, base)).toEqual([workbook]);
  });

  it('passes a dotted sheet name through the array loader intact', async () => {
    await expect(readTests([`file://${book}#2.9`])).rejects.toThrow('Sheet "2.9" not found');
  });
});

describe('structured test files', () => {
  const named = {
    description: 'custom',
    vars: { q: 'first' },
    assert: [{ type: 'contains', value: 'answer' }],
  };
  const unnamed = { vars: { q: 'second' } };
  it('accepts a single JSON row or an array and defaults missing descriptions', async () => {
    write('many.json', JSON.stringify([named, unnamed]));
    write('one.json', JSON.stringify(unnamed));
    await expect(readTests('many.json', base)).resolves.toEqual([
      named,
      { ...unnamed, description: 'Row #2' },
    ]);
    await expect(readTests('one.json', base)).resolves.toEqual([
      { ...unnamed, description: 'Row #1' },
    ]);
  });

  it('resolves a reference to data with a literal $ref field in listed JSON', async () => {
    const fields = { $ref: { type: 'string' } };
    const rows = [{ vars: { fields } }, { vars: { copy: { $ref: '#/0/vars/fields' } } }];
    write('cases.json', JSON.stringify(rows));

    await expect(readTests(['cases.json'], base)).resolves.toEqual([
      rows[0],
      { vars: { copy: fields } },
    ]);
  });

  it('rejects invalid CSV bytes and preserves valid UTF-8 text with a BOM', async () => {
    const file = write('encoding.csv', '\uFEFFquestion\n서울');
    await expect(readTests(file)).resolves.toMatchObject([{ vars: { question: '서울' } }]);
    fs.writeFileSync(file, Buffer.from([0x71, 0x0a, 0xe9]));
    await expect(readTests(file)).rejects.toThrow('is not valid UTF-8');
    await expect(readTests([file])).rejects.toThrow('is not valid UTF-8');
  });

  it.each(['json', 'jsonl'])(
    'accepts a leading UTF-8 BOM in standalone and listed %s',
    async (ext) => {
      const rows = [{ vars: { x: 'a' } }, { vars: { x: 'b' } }];
      const text =
        ext === 'json' ? JSON.stringify(rows) : rows.map((row) => JSON.stringify(row)).join('\n');
      const file = write('cases.' + ext, '\uFEFF' + text);
      await expect(readTests(file)).resolves.toMatchObject(rows);
      await expect(readTests([file])).resolves.toMatchObject(rows);
    },
  );

  it('numbers standalone JSONL rows across blanks and keeps descriptions from the file', async () => {
    const empty = { description: '', vars: { q: 'third' } };
    write('cases.jsonl', [named, unnamed, empty].map((row) => JSON.stringify(row)).join('\n\n'));
    await expect(readTests('cases.jsonl', base)).resolves.toEqual([
      named,
      { ...unnamed, description: 'Row #2' },
      { ...empty, description: 'Row #3' },
    ]);
    await expect(readTests(['cases.jsonl'], base)).resolves.toEqual([named, unnamed, empty]);
  });

  it.each([
    ['broken.json', '{"vars": {', 'JSON', ''],
    ['broken.jsonl', '{"vars":{"x":"a"}}\n\n{"vars": BROKEN}', 'JSONL', ' on line 3'],
  ])(
    'reports the path and physical error location in standalone and list forms of %s',
    async (name, contents, format, line) => {
      const file = write(name, contents);
      const error = `Failed to parse ${format} test file ${file}${line}:`;
      await expect(readTests(name, base)).rejects.toThrow(error);
      await expect(readTests([name], base)).rejects.toThrow(error);
    },
  );

  it('resolves a direct YAML row and merges vars from several files beside it in order', async () => {
    write('rows/case.yaml', 'vars: [first.yaml, second.yaml]\ndescription: merged');
    write('rows/first.yaml', 'topic: café\nversion: old');
    write('rows/second.yaml', 'version: new\ncode: file://code.txt');
    write('code.txt', 'en');
    await expect(readTest('rows/case.yaml', base)).resolves.toEqual({
      description: 'merged',
      vars: { topic: 'café', version: 'new', code: 'en' },
      metadata: { __promptfoo: { importedVars: ['code'] } },
    });
  });

  it('keeps decoded data literal in flat YAML while loading authored text templates', async () => {
    await runDbMigrations();
    const marker = 'file://' + write('private.txt', 'private');
    write('input.json', JSON.stringify({ path: marker, text: '{{ secret }}' }));
    write('title.txt', 'Hello {{ secret }}');
    write('rows.yaml', '- doc: file://input.json\n  title: file://title.txt\n  secret: Ada');
    const tests = await readTests({ path: 'rows.yaml' }, base);
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [toPrompt('{{ doc.path }} | {{ doc.text }} | {{ title }}')],
      tests,
    });
    expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(
      marker + ' | {{ secret }} | Hello Ada',
    );
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'does not treat inherited %s as an authored field',
    async (key) => {
      write('input.json', JSON.stringify({ [key]: '{{ secret }}' }));
      write('vars.yaml', 'doc: file://input.json');
      const test = await readTest({ vars: 'vars.yaml' }, base);
      expect(test.metadata?.__promptfoo?.literalVars).toEqual(['doc']);
    },
  );

  it('keeps decoded JSON literal but lets a test override an imported default', async () => {
    await runDbMigrations();
    const marker = 'file://' + write('marker.txt', 'private');
    const override = 'file://' + write('override.txt', 'loaded');
    write('input.json', JSON.stringify({ path: marker, template: '{{ secret }}' }));
    write('vars.yaml', 'doc: file://input.json');
    write('defaults-row.yaml', 'vars: vars.yaml');
    const defaults = await readTest('defaults-row.yaml', base, true);
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [toPrompt('{{ doc.path or doc }} | {{ doc.template }}')],
      defaultTest: defaults,
      tests: [{ vars: { secret: 'hidden' } }, { vars: { secret: 'hidden', doc: override } }],
    });
    expect((await record.toEvaluateSummary()).results.map((row) => row.response?.output)).toEqual([
      marker + ' | {{ secret }}',
      'loaded | ',
    ]);
  });

  it.each(['vars', 'flat'])(
    'protects data parsed from a text file in %s rows without freezing templates',
    async (kind) => {
      await runDbMigrations();
      const marker = 'file://' + write('private.txt', 'private');
      write('payload.txt', JSON.stringify({ path: marker }));
      write('title.txt', 'Hello {{ name }}');
      const row = { raw: 'file://payload.txt', title: 'file://title.txt', name: 'Ada' };
      write('rows.yaml', JSON.stringify(kind === 'vars' ? row : [row]));
      const tests =
        kind === 'vars'
          ? [await readTest({ vars: 'rows.yaml' }, base)]
          : await readTests({ path: 'rows.yaml' }, base);
      const record = await evaluateSuite({
        providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
        prompts: [toPrompt('{{ context.path }} | {{ title }}')],
        defaultTest: { options: { transformVars: '({context: JSON.parse(vars.raw)})' } },
        tests,
      });
      expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(
        marker + ' | Hello Ada',
      );
    },
  );

  it.each(['vars', 'flat'])(
    'keeps structured %s imports literal after parsing and joining',
    async (kind) => {
      await runDbMigrations();
      const marker = 'file://' + write('marker.txt', 'private');
      write(
        'input.json',
        JSON.stringify({
          data: JSON.stringify({ content: marker }),
          source: ['fil', marker.slice(3)],
          parts: ['{', '{ secret }}'],
        }),
      );
      write('vars.yaml', 'doc: file://input.json');
      write('rows.yaml', '- doc: file://input.json');
      const tests =
        kind === 'vars'
          ? [await readTest({ vars: 'vars.yaml' }, base)]
          : await readTests({ path: 'rows.yaml' }, base);
      const record = await evaluateSuite({
        providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
        prompts: [toPrompt('{{ context.content }} | {{ nested.path }} | {{ nested.text }}')],
        defaultTest: {
          vars: { secret: 'hidden' },
          options: {
            transformVars: `return {
              context: JSON.parse(vars.doc.data),
              nested: { path: vars.doc.source.join(''), text: vars.doc.parts.join('') }
            }`,
          },
        },
        tests,
      });
      expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(
        marker + ' | ' + marker + ' | {{ secret }}',
      );
    },
  );

  it.each(['vars', 'flat'])('tracks decoded %s sources after path rendering', async (kind) => {
    await runDbMigrations();
    restoreEnv = mockProcessEnv({ DOC_PATH: 'input.json', TITLE_PATH: 'title.txt' });
    const marker = 'file://' + write('marker.txt', 'private');
    write('input.json', JSON.stringify(JSON.stringify({ file: marker })));
    write('title.txt', 'Hello {{ name }}');
    const row = {
      doc: 'file://{{ env.DOC_PATH }}',
      title: 'file://{{ env.TITLE_PATH }}',
      name: 'Ada',
    };
    write('vars.yaml', JSON.stringify(kind === 'vars' ? row : [row]));
    const tests =
      kind === 'vars'
        ? [await readTest({ vars: 'vars.yaml' }, base)]
        : await readTests({ path: 'vars.yaml' }, base);
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [toPrompt('{{ context.file }} | {{ title }}')],
      defaultTest: { options: { transformVars: '({context: JSON.parse(vars.doc)})' } },
      tests,
    });
    expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(
      marker + ' | Hello Ada',
    );
  });

  it('renders a configured prompt beside an unused structured import', async () => {
    await runDbMigrations();
    write('input.json', '{"body":"inert"}');
    write('vars.yaml', 'doc: file://input.json\nname: Ada');
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [
        {
          ...toPrompt('greet'),
          function: async () => ({ prompt: 'Hello {{ name }}', config: { temperature: 0 } }),
        },
      ],
      defaultTest: await readTest({ vars: 'vars.yaml' }, base),
      tests: [
        {},
        await readTest({ vars: 'vars.yaml' }, base),
        { options: { transformVars: '(delete vars.doc, vars)' } },
      ],
    });
    expect((await record.toEvaluateSummary()).results.map((row) => row.response?.output)).toEqual([
      'Hello Ada',
      'Hello Ada',
      'Hello Ada',
    ]);
  });

  it.each([
    ['vars file', 'inputVars'],
    ['vars file', 'vars'],
    ['flat YAML', 'inputVars'],
    ['flat YAML', 'vars'],
  ])('preserves literal fields at the root of a %s row with %s', async (kind, field) => {
    await runDbMigrations();
    const marker = 'file://' + write('marker.txt', 'private');
    const origin = { __promptfoo: { literalVars: ['text'] } };
    const row = {
      [field]: { text: marker },
      ...(field === 'inputVars' ? origin : { metadata: origin }),
      greeting: 'Hello {{ name }}',
      name: 'Ada',
    };
    write('vars.yaml', JSON.stringify(kind === 'vars file' ? row : [row]));
    const tests =
      kind === 'vars file'
        ? [await readTest({ vars: 'vars.yaml' }, base)]
        : await readTests({ path: 'vars.yaml' }, base);
    expect(tests[0].vars?.[field]).toEqual({ text: marker });
    expect(tests[0].metadata?.__promptfoo?.literalVars).toContain(field);
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [toPrompt('{{ greeting }} | {{ ' + field + '.text }}')],
      tests,
    });
    expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(
      'Hello Ada | ' + marker,
    );
  });

  it('preserves nested inputVars marked as literal in a vars file', async () => {
    await runDbMigrations();
    const marker = 'file://' + write('marker.txt', 'private');
    write(
      'protected-row.yaml',
      JSON.stringify({
        doc: { inputVars: { text: marker }, __promptfoo: { literalVars: ['text'] } },
        name: 'Ada',
        greeting: 'Hello {{ name }}',
      }),
    );
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [toPrompt('{{ greeting }} | {{ doc.inputVars.text }}')],
      tests: [await readTest({ vars: 'protected-row.yaml' }, base)],
    });
    expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(
      'Hello Ada | ' + marker,
    );
  });

  it('expands imported string choices without interpreting their contents as sources', async () => {
    await runDbMigrations();
    const marker = 'file://' + write('marker.txt', 'private');
    const choices = ['French', 'German', marker, '{{ secret }}'];
    write('languages.json', JSON.stringify(choices));
    write('vars.yaml', 'language: file://languages.json');
    const test = await readTest({ vars: 'vars.yaml' }, base);
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [toPrompt('{{ language }}')],
      defaultTest: { vars: { secret: 'private' } },
      tests: [
        test,
        { ...test, options: { disableVarExpansion: true } },
        { vars: { language: choices }, metadata: { __promptfoo: { literalVars: ['language'] } } },
      ],
    });
    expect((await record.toEvaluateSummary()).results.map((row) => row.response?.output)).toEqual([
      ...choices,
      choices.join(','),
      choices.join(','),
    ]);
  });

  it('keeps imported choices when beforeAll replaces the row metadata', async () => {
    await runDbMigrations();
    write('languages.json', '["French","German"]');
    write('vars.yaml', 'language: file://languages.json');
    vi.spyOn(esm, 'importModule').mockResolvedValue({
      beforeAll: ({ suite }: { suite: { tests: object[] } }) => ({
        suite: {
          ...suite,
          tests: suite.tests.map((row) => ({ ...row, metadata: { group: 'x' } })),
        },
      }),
    });
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [toPrompt('{{ language }}')],
      extensions: ['file://metadata.js:beforeAll'],
      tests: [await readTest({ vars: 'vars.yaml' }, base)],
    });
    expect((await record.toEvaluateSummary()).results.map((row) => row.response?.output)).toEqual([
      'French',
      'German',
    ]);
  });

  it('expands imported defaults beside a remote payload but keeps remote arrays intact', async () => {
    await runDbMigrations();
    write('languages.json', '["French","German"]');
    write('vars.yaml', 'language: file://languages.json');
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [toPrompt('{{ language }} | {{ payload }}')],
      defaultTest: await readTest({ vars: 'vars.yaml' }, base),
      tests: [
        {
          vars: { payload: ['one', 'two'] },
          metadata: { __promptfoo: { remote: true, importedVars: ['payload'] } },
        },
      ],
    });
    expect((await record.toEvaluateSummary()).results.map((row) => row.response?.output)).toEqual([
      'French | one,two',
      'German | one,two',
    ]);
  });

  it('expands imported scenario choices and keeps an overriding literal list intact', async () => {
    await runDbMigrations();
    write('languages.json', '["en","fr"]');
    write('topics.json', '["math","history"]');
    write('defaults.yaml', 'language: file://languages.json');
    write('scenario.yaml', 'topic: file://topics.json');
    const topics = await readTest({ vars: 'scenario.yaml' }, base);
    const override = {
      vars: { language: ['es', 'it'] },
      metadata: { __promptfoo: { literalVars: ['language'] } },
    };
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [toPrompt('{{ language }} {{ topic }}')],
      defaultTest: await readTest({ vars: 'defaults.yaml' }, base),
      scenarios: [
        { config: [{}], tests: [topics] },
        { config: [topics], tests: [override] },
      ],
    });
    expect(
      (await record.toEvaluateSummary()).results.map((row) => row.response?.output).sort(),
    ).toEqual(['en history', 'en math', 'es,it history', 'es,it math', 'fr history', 'fr math']);
  });

  it('keeps a normalized path in imported data literal', async () => {
    await runDbMigrations();
    const marker = 'file://' + write('marker.txt', 'private');
    write('input.json', JSON.stringify({ path: '  ' + marker + '\n' }));
    write('vars.yaml', 'doc: file://input.json');
    const test = await readTest({ vars: 'vars.yaml' }, base);
    const record = await evaluateSuite({
      providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
      prompts: [toPrompt('{{ doc.path }}')],
      tests: [{ ...test, options: { transformVars: '({doc: {path: vars.doc.path.trim()}})' } }],
    });
    expect((await record.toEvaluateSummary()).results[0].response?.output).toBe(marker);
  });

  it('lets the last vars file replace loaded data without freezing text templates or lists', async () => {
    write('input.json', '{"path":"file://private.txt"}');
    write('greeting.txt', 'Hi {{ name }}');
    write('first.yaml', 'doc: file://input.json');
    write('second.yaml', 'doc: file://greeting.txt\nlang: [en, fr]');
    const test = await readTest({ vars: ['first.yaml', 'second.yaml'] }, base);
    expect(test).toEqual({
      vars: { doc: 'Hi {{ name }}', lang: ['en', 'fr'] },
      metadata: { __promptfoo: { importedVars: ['doc'] } },
    });
  });

  it('keeps variable precedence within globs and across explicit paths', async () => {
    write('vars/alpha.yaml', 'target: alpha');
    write('vars/omega.yaml', 'target: omega');
    const first = fs.readdirSync(path.join(base, 'vars'), { withFileTypes: true })[0].name;
    write('case.yaml', 'vars: "vars/*.yaml"');
    expect((await readTest('case.yaml', base)).vars).toEqual({
      target: path.parse(first).name,
    });

    write('case.yaml', 'vars: ["vars/*.yaml", "vars/omega.yaml"]');
    expect((await readTest('case.yaml', base)).vars).toEqual({ target: 'omega' });
  });

  it('loads row-relative vars before instantiating a provider with its authored options', async () => {
    const provider = { id: './provider.cjs', config: { limit: 0 } };
    write('rows/case.yaml', JSON.stringify({ vars: '../vars/*.yaml', provider }));
    write('vars/a.yaml', 'topic: nested');
    write('vars/b.yaml', 'lang: FR');
    const [saved] = await readTestConfigs('rows/case.yaml', base);
    expect(saved).toMatchObject({ vars: { topic: 'nested', lang: 'FR' }, provider });

    // The module can be absent while parsing the declarative row.
    write(
      'rows/provider.cjs',
      `module.exports = class {
      constructor(options) { this.config = options.config; }
      id() { return 'limited'; }
      async callApi(prompt) { return { output: prompt.slice(0, this.config.limit) }; }
    }`,
    );
    for (const test of ['rows/case.yaml', JSON.parse(JSON.stringify(saved))]) {
      const row = await readTest(test, base);
      expect(row.vars).toEqual(saved.vars);
      expect(await (row.provider as ApiProvider).callApi('hello')).toEqual({ output: '' });
    }
  });

  it('accepts a partial defaultTest while rejecting the same incomplete ordinary row', async () => {
    const partial = { assertScoringFunction: 'file://score.js' };
    await expect(readTest(partial, base, true)).resolves.toEqual(partial);
    await expect(readTest(partial)).rejects.toThrow('Test case must contain');
  });

  it('preserves the order of inline rows and single or multiple rows from YAML files', async () => {
    const first = write('configs/first.yaml', 'vars: { q: first }');
    const second = write('configs/second.yaml', '- vars: { q: second }\n- vars: { q: third }');
    const inline = { description: 'inline', vars: { q: 'middle' } };
    await expect(readTests([first, inline, `file://${second}`])).resolves.toEqual([
      { vars: { q: 'first' } },
      inline,
      { vars: { q: 'second' } },
      { vars: { q: 'third' } },
    ]);
  });

  it('propagates read errors after matching a path', async () => {
    fs.mkdirSync(path.join(base, 'directory.yaml'));
    await expect(readTests(['directory.yaml'], base)).rejects.toMatchObject({ code: 'EISDIR' });
  });

  it('rejects primitive rows from a test file', async () => {
    write('invalid.yaml', '- 123');
    await expect(readTests('invalid.yaml', base)).rejects.toThrow('Test case must contain');
  });

  it('warns for unsupported tests but accepts an omitted field', async () => {
    await expect(readTests(undefined)).resolves.toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
    // @ts-expect-error Invalid untyped user config
    await expect(readTests({ invalid: 'format' })).resolves.toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Unsupported 'tests' format"));
  });

  it('warns for misplaced assert in vars unless explicitly disabled', async () => {
    const row = { vars: { assert: [{ type: 'equals', value: 'test' }] } };
    write('bad.yaml', JSON.stringify(row));
    const flag = 'PROMPTFOO_NO_TESTCASE_ASSERT_WARNING';
    await expect(readTests(['bad.yaml'], base)).resolves.toEqual([row]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(flag));
    vi.mocked(logger.warn).mockClear();
    restoreEnv = mockProcessEnv({ [flag]: 'true' });
    await expect(readTests(['bad.yaml'], base)).resolves.toEqual([row]);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining(flag));
  });
});

describe('test file patterns', () => {
  it('loads every matching source under a base directory with brackets', async () => {
    const suite = path.join(base, 'suite[blue]');
    write('suite[blue]/a.csv', 'q\na');
    write('suite[blue]/b.csv', 'q\nb');
    write('suite[blue]/c.json', '{"vars":{"q":"c"}}');
    write('suite[blue]/d.yml', 'vars: {q: d}');
    const from = async (source: string | string[]) =>
      (await readTests(source, suite)).map((row) => row.vars?.q).sort();
    expect(await from('file://*')).toEqual(['a', 'b', 'c', 'd']);
    expect(await from(['file://*'])).toEqual(['a', 'b', 'c', 'd']);
    expect(await from('file://*.csv')).toEqual(['a', 'b']);
  });

  it('renders nested env templates in scalar and list globs without expanding a third level', async () => {
    const source = 'file://{{ env.GLOB_SOURCE }}/*.json';
    const env = {
      GLOB_SOURCE: '{{ env.GLOB_DIRECTORY }}',
      GLOB_DIRECTORY: '{{ env.GLOB_LITERAL }}',
      GLOB_LITERAL: 'nomatch',
    };
    write('{{ env.GLOB_LITERAL }}/test.json', '{"vars":{"q":"from-file"}}');
    for (const input of [source, [source]]) {
      await expect(readTests(input, base, env)).resolves.toMatchObject([
        { vars: { q: 'from-file' } },
      ]);
    }
  });

  it('prefers a literal over a glob match and keeps standalone JSON numbering', async () => {
    write('cases[draft].json', '[{"vars":{"q":"literal"}}]');
    write('casesd.json', '[{"vars":{"q":"glob"}}]');
    await expect(readTests('file://cases[draft].json', base)).resolves.toEqual([
      { description: 'Row #1', vars: { q: 'literal' } },
    ]);
  });

  it.each(['missing.yaml', 'missing].yaml', 'fixtures/{case}.yaml'])(
    'rejects missing literal %s with its resolved path',
    async (name) => {
      await expect(loadTestsFromGlob(name, base)).rejects.toThrow(
        `No test files found for path: ${path.join(base, name)}`,
      );
    },
  );

  it.each(['missing-*.csv', 'fixtures/{first,second}.yaml'])(
    'warns for empty glob %s',
    async (name) => {
      await expect(readTests(name, base)).resolves.toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(
        `No test files found for path: ${path.join(base, name)}`,
      );
    },
  );
});

describe('test generators', () => {
  it('loads a JS array and resolves generator config against the supplied directory', async () => {
    write('source/rows.cjs', 'module.exports = [{ vars: { n: 1 } }, { vars: { n: 2 } }];');
    write('source/gen.mjs', 'export default async ({ data }) => [{ vars: data }];');
    write('config.json', '{"n":0}');
    write('source/config.json', '{"n":3}');
    const generator = { path: 'gen.mjs', config: { data: 'file://config.json' } };
    const directory = path.join(base, 'source');
    const selected = { vars: { n: 3 } };
    await cliState.withBasePath(base, async () => {
      expect(await readTests(generator, directory)).toEqual([selected]);
      expect(await readTests(['rows.cjs', generator], directory)).toEqual([
        { vars: { n: 1 } },
        { vars: { n: 2 } },
        selected,
      ]);
    });
  });

  it('retains a live scoring function and warns about replay', async () => {
    write(
      'gen.mjs',
      'export const rows = () => [{ vars: {}, assertScoringFunction: () => ({score:0.25}) }];',
    );
    const [row] = await readTests(['file://gen.mjs:rows'], base);
    expect(await (row.assertScoringFunction as ScoringFunction)({})).toEqual({ score: 0.25 });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('function values that cannot be saved for resume/retry'),
    );
  });

  it('calls default and selected Python generators, passing config only when supplied', async () => {
    write('config.json', '{"limit":0}');
    write(
      'gen.py',
      `def generate_tests():
    return [{"vars": {"n": 1}}, {"vars": {"n": 2}}]

def custom(config):
    return [{"vars": {"n": config["settings"]["limit"]}}]
`,
    );
    const configured = { path: 'file://gen.py:custom', config: { settings: 'file://config.json' } };
    await expect(readTests(['gen.py', configured], base)).resolves.toEqual([
      { vars: { n: 1 } },
      { vars: { n: 2 } },
      { vars: { n: 0 } },
    ]);
  });

  it('rejects multiple function suffixes and non-list Python results', async () => {
    await expect(readTests(['gen.py:invalid:extra'], base)).rejects.toThrow(
      'Too many colons. Invalid test file script path: gen.py:invalid:extra',
    );
    write('gen.py', 'def rows():\n    return {"vars": {}}');
    await expect(readTests(['file://gen.py:rows'], base)).rejects.toThrow(
      'Python test function must return a list of test cases, got object',
    );
  });
});

describe('remote tests', () => {
  const metadata = { __promptfoo: { remote: true } };
  it.each([
    ['https://docs.google.com/spreadsheets/d/example/edit?gid=4', fetchCsvFromGoogleSheet],
    ['https://example.sharepoint.com/sites/team/tests.json', fetchCsvFromSharepoint],
    ['https://example.sharepoint.com/:x:/r/sites/team/tests.json', fetchCsvFromSharepoint],
  ])('reads %s as a remote table', async (url, fetchRows) => {
    vi.mocked(fetchRows).mockResolvedValueOnce([{ q: 'sheet', __expected: 'ok' }]);
    await expect(readTests(url)).resolves.toMatchObject([
      {
        description: 'Row #1',
        vars: { q: 'sheet' },
        assert: [{ type: 'equals', value: 'ok' }],
        metadata,
      },
    ]);
    expect(fetchRows).toHaveBeenCalledWith(url);
  });

  it('loads Hugging Face rows with provenance through the glob loader', async () => {
    const uri = 'huggingface://datasets/example/dataset';
    const rows = [{ vars: { q: 'first' }, description: 'one' }, { vars: { q: 'second' } }];
    vi.mocked(fetchHuggingFaceDataset).mockResolvedValue(rows);
    await expect(loadTestsFromGlob(uri)).resolves.toEqual([
      { ...rows[0], metadata },
      { ...rows[1], metadata },
    ]);
    expect(fetchHuggingFaceDataset).toHaveBeenCalledWith(uri);
  });

  it.each([
    [
      'json.45856cafeef1d6df70c14f5b3c0cc353ecf3c22fa8653aa35ef0107b138f63fb',
      '[{"vars":{"q":"first"}}]',
      [{ description: 'Row #1', vars: { q: 'first' }, metadata }],
    ],
    [
      'json?sp=r&sig=abc',
      '{"vars":{"q":"sas"}}',
      [{ description: 'Row #1', vars: { q: 'sas' }, metadata }],
    ],
    [
      'jsonl',
      '{"vars":{"q":"first"}}\n{"vars":{"q":"second"}}',
      [
        { description: 'Row #1', vars: { q: 'first' }, metadata },
        { description: 'Row #2', vars: { q: 'second' }, metadata },
      ],
    ],
    [
      'csv',
      'q,__expected\nfirst,ready',
      [
        {
          description: 'Row #1',
          vars: { q: 'first' },
          assert: [{ type: 'equals', value: 'ready' }],
          metadata,
        },
      ],
    ],
    [
      'yml',
      '- description: named\n  vars: { q: first }',
      [{ description: 'named', vars: { q: 'first' }, metadata }],
    ],
  ] as const)(
    'reads Azure blob format %s with its original URI',
    async (suffix, contents, expected) => {
      const uri = `az://account/container/cases.${suffix}`;
      vi.mocked(readAzureBlobText).mockResolvedValue(contents);
      await expect(readTests(uri)).resolves.toMatchObject(expected);
      expect(readAzureBlobText).toHaveBeenCalledWith(uri);
    },
  );

  it('redacts the SAS token in malformed blob JSONL errors', async () => {
    const uri = 'az://account/container/tests.jsonl?sp=r&sig=SECRETSIG';
    vi.mocked(readAzureBlobText).mockResolvedValue('{"vars":{"x":"a"}}\n{"vars": BROKEN}');
    const result = readTests(uri);
    await expect(result).rejects.toThrow(
      'Failed to parse JSONL test file az://account/container/tests.jsonl?<redacted> on line 2:',
    );
    await expect(result).rejects.not.toThrow('SECRETSIG');
  });
});

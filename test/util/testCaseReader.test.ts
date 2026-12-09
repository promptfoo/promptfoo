import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { fetchCsvFromGoogleSheet } from '../../src/googleSheets';
import { fetchHuggingFaceDataset } from '../../src/integrations/huggingfaceDatasets';
import logger from '../../src/logger';
import { fetchCsvFromSharepoint } from '../../src/microsoftSharepoint';
import { runDbMigrations } from '../../src/migrate';
import { readAzureBlobText } from '../../src/util/azureBlob';
import { filterTests } from '../../src/util/eval/filterTests';
import {
  loadTestsFromGlob,
  readStandaloneTestsFile,
  readTest,
  readTestConfig,
  readTestConfigs,
  readTests,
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
        'second,blue,,contains:ed,,,,,,,red',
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

  it.each(['test.xlsx', 'legacy.xls'])(
    'accepts an Excel sheet selector on an array entry %s',
    async (filename) => {
      fs.copyFileSync(book, path.join(base, filename));
      const rows = await readTests([`file://${filename}#Sheet1`], base);
      expect(rows).toHaveLength(4);
      expect(rows[1]).toMatchObject({
        description: 'Row #2',
        assert: [{ type: 'icontains', value: 'faim' }],
      });
    },
  );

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
    });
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

describe('AgentSkills evals.json format', () => {
  it('detects {skill_name, evals: [...]} and converts to TestCases', async () => {
    write(
      'evals.json',
      JSON.stringify({
        skill_name: 'csv-analyzer',
        evals: [
          {
            id: 1,
            prompt: 'Find the top 3 months by revenue from data/sales_2025.csv.',
            expected_output: 'A bar chart image showing the top 3 months by revenue.',
            files: ['evals/files/sales_2025.csv', 'evals/files/chart-template.svg'],
            assertions: [
              'The output includes a bar chart image file',
              'The chart shows exactly 3 months',
            ],
          },
          {
            id: 'inv-2',
            prompt: 'Summarize the quarterly trends.',
            expected_output: '   ', // whitespace-only should be ignored
            assertions: ['Mentions Q1 through Q4'],
          },
        ],
      }),
    );

    const result = await readStandaloneTestsFile('evals.json', base);
    const salesFile = path.resolve(base, 'evals/files/sales_2025.csv');
    const chartTemplate = path.resolve(base, 'evals/files/chart-template.svg');

    expect(result).toEqual([
      {
        description: 'eval 1',
        vars: {
          prompt: `Find the top 3 months by revenue from data/sales_2025.csv.\n\nFiles available for this eval:\n- ${salesFile}\n- ${chartTemplate}`,
          files: [salesFile, chartTemplate],
        },
        assert: [
          {
            type: 'llm-rubric',
            value: 'A bar chart image showing the top 3 months by revenue.',
          },
          { type: 'llm-rubric', value: 'The output includes a bar chart image file' },
          { type: 'llm-rubric', value: 'The chart shows exactly 3 months' },
        ],
        metadata: { id: 1, skill_name: 'csv-analyzer' },
        options: { disableVarExpansion: true, skipRenderVars: ['prompt', 'files'] },
      },
      {
        description: 'eval inv-2',
        vars: { prompt: 'Summarize the quarterly trends.' },
        assert: [{ type: 'llm-rubric', value: 'Mentions Q1 through Q4' }],
        metadata: { id: 'inv-2', skill_name: 'csv-analyzer' },
        options: { skipRenderVars: ['prompt'] },
      },
    ]);
  });

  it('resolves standard evals/evals.json file entries from the skill root', async () => {
    write(
      'skills/csv-analyzer/evals/evals.json',
      JSON.stringify({
        skill_name: 'csv-analyzer',
        evals: [
          {
            prompt: 'Analyze the CSV.',
            files: ['evals/files/sales_2025.csv'],
            assertions: ['Reports the total revenue'],
          },
        ],
      }),
    );

    const result = await readStandaloneTestsFile('skills/csv-analyzer/evals/evals.json', base);
    const salesFile = path.resolve(base, 'skills/csv-analyzer/evals/files/sales_2025.csv');

    expect(result[0].vars).toEqual({
      prompt: `Analyze the CSV.\n\nFiles available for this eval:\n- ${salesFile}`,
      files: [salesFile],
    });
  });

  it('converts prefixed file paths to literal paths without a loader directive', async () => {
    write(
      'fixtures/skill/evals.json',
      JSON.stringify({
        skill_name: 'sample',
        evals: [
          {
            prompt: 'Open the input.',
            expected_output: 'The input is read by the agent.',
            files: ['file://input.js'],
          },
        ],
      }),
    );
    const [test] = await readStandaloneTestsFile('evals.json', path.join(base, 'fixtures/skill'));
    const expected = path.resolve(base, 'fixtures/skill/input.js');
    expect(test.vars?.files).toEqual([expected]);
    expect(test.vars?.prompt).toContain(expected);
    expect(test.vars?.prompt).not.toContain('file://');
  });

  it('preserves literal file-like prompts in replayable test configs', async () => {
    const test = await readTestConfig(
      { vars: { prompt: 'file://missing' }, options: { skipRenderVars: ['prompt'] } },
      base,
    );
    expect(test.vars?.prompt).toBe('file://missing');
  });

  it('resolves file entries beside AgentSkills JSON outside the standard layout', async () => {
    write(
      'repo/evals/smoke.json',
      JSON.stringify({
        skill_name: 'csv-analyzer',
        evals: [
          {
            prompt: 'Analyze the CSV.',
            files: ['files/sales_2025.csv'],
            assertions: ['Reports the total revenue'],
          },
        ],
      }),
    );

    const result = await readStandaloneTestsFile('repo/evals/smoke.json', base);
    const salesFile = path.resolve(base, 'repo/evals/files/sales_2025.csv');

    expect(result[0].vars).toEqual({
      prompt: `Analyze the CSV.\n\nFiles available for this eval:\n- ${salesFile}`,
      files: [salesFile],
    });
  });

  it('does not hijack prompt-bearing JSON files without an AgentSkills skill name', async () => {
    write(
      'not-agent-skills.json',
      JSON.stringify({
        evals: [{ prompt: 'generic prompt', vars: { foo: 'bar' } }],
      }),
    );

    const result = await readStandaloneTestsFile('not-agent-skills.json', base);

    // Falls through to the generic JSON parser: wraps the object as a single TestCase
    // and stamps the default `Row #1` description.
    expect(result).toEqual([
      {
        evals: [{ prompt: 'generic prompt', vars: { foo: 'bar' } }],
        description: 'Row #1',
      },
    ]);
  });

  it('ignores blank prompts and keeps skill metadata for valid entries without ids', async () => {
    write(
      'evals.json',
      JSON.stringify({
        skill_name: 'greeter',
        evals: [
          { prompt: '   ', expected_output: 'must not run' },
          { prompt: 'hello', expected_output: 'greets the user' },
        ],
      }),
    );

    const result = await readStandaloneTestsFile('evals.json', base);

    expect(result).toEqual([
      {
        description: 'Row #1',
        vars: { prompt: 'hello' },
        assert: [{ type: 'llm-rubric', value: 'greets the user' }],
        metadata: { skill_name: 'greeter' },
        options: { skipRenderVars: ['prompt'] },
      },
    ]);
  });

  it('skips eval entries that are not objects but keeps the rest', async () => {
    write(
      'evals.json',
      JSON.stringify({
        skill_name: 'mixed',
        evals: [null, { prompt: 'good entry', assertions: ['must answer'] }],
      }),
    );

    const result = await readStandaloneTestsFile('evals.json', base);

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      description: 'Row #1',
      vars: { prompt: 'good entry' },
      assert: [{ type: 'llm-rubric', value: 'must answer' }],
      metadata: { skill_name: 'mixed' },
      options: { skipRenderVars: ['prompt'] },
    });
  });

  it('does not emit a generic passing row when all AgentSkills entries are invalid', async () => {
    write(
      'evals.json',
      JSON.stringify({
        skill_name: 'invalid',
        evals: [null, { prompt: '   ' }, { prompt: 'has no grading rubric' }],
      }),
    );

    await expect(readStandaloneTestsFile('evals.json', base)).rejects.toThrow(
      'contains no runnable evals',
    );
  });

  it('loads AgentSkills evals.json through an array glob source', async () => {
    write(
      'skills/summarizer/evals/evals.json',
      JSON.stringify({
        skill_name: 'summarizer',
        evals: [
          {
            id: 'case-1',
            prompt: 'Summarize this input.',
            files: ['evals/files/input.txt'],
            assertions: ['Is concise'],
          },
        ],
      }),
    );

    const result = await readTests(['file://skills/*/evals/evals.json'], base);
    const inputFile = path.resolve(base, 'skills/summarizer/evals/files/input.txt');

    expect(result).toEqual([
      {
        description: 'eval case-1',
        vars: {
          prompt: `Summarize this input.\n\nFiles available for this eval:\n- ${inputFile}`,
          files: [inputFile],
        },
        assert: [{ type: 'llm-rubric', value: 'Is concise' }],
        metadata: { id: 'case-1', skill_name: 'summarizer' },
        options: { skipRenderVars: ['prompt', 'files'] },
      },
    ]);
  });
});

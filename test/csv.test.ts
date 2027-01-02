import { parse as parseBrowserCsv } from 'csv-parse/browser/esm/sync';
import { parse as parseCsv } from 'csv-parse/sync';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { serializeObjectArrayAsCSV, testCaseFromCsvRow } from '../src/csv';
import logger from '../src/logger';

import type { CsvRow } from '../src/types/index';

describe.each([
  ['Node.js', parseCsv],
  ['browser', parseBrowserCsv],
] as const)('%s CSV parsing', (_name, parse) => {
  it.each(['first,last', 'quoted"name', 'line\nbreak', 'carriage\rreturn', '\uFEFFfirst'])(
    'round-trips CSV header %j',
    (name) => {
      const vars = [{ [name]: 'Ada', ordinary: 'control' }];
      const csv = serializeObjectArrayAsCSV(vars);

      expect(parse(csv, { columns: true, bom: true })).toEqual(vars);
    },
  );

  it.each([
    [
      false,
      '__proto__,constructor,toString\nproto-value,constructor-value,toString-value',
      {
        ['__proto__']: 'proto-value',
        constructor: 'constructor-value',
        toString: 'toString-value',
      },
    ],
    [
      true,
      '__proto__,__proto__,value,value\nfirst,second,one,two',
      { ['__proto__']: ['first', 'second'], value: ['one', 'two'] },
    ],
  ] as const)('preserves special columns as own data with grouping %s', (group, csv, expected) => {
    const [record] = parse<Record<string, string | string[]>>(csv, {
      columns: true,
      group_columns_by_name: group,
    });
    expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
    expect(Object.entries(record)).toEqual(Object.entries(expected));
  });
});

describe('testCaseFromCsvRow', () => {
  it('reports misspelled or incomplete reserved headers', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    expect(
      testCaseFromCsvRow({
        _expected: 'literal var',
        __metadata: 'no key',
        '__config:threshold': '0.8',
      }),
    ).toEqual({ vars: { _expected: 'literal var' }, assert: [], options: {} });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Did you mean to use "__expected"'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('__metadata:category'));
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Invalid __config column format: "__config:threshold"'),
    );
  });

  it.each([
    ['__config:__expected0:threshold', 'Invalid expected key "__expected0"'],
    ['__config:__expectedx:threshold', 'Invalid expected key "__expectedx"'],
    ['__config:foo:threshold', 'Invalid expected key "foo"'],
    ['__config:__expected1:unknown', 'Invalid config key "unknown"'],
  ])('rejects invalid configuration header %s', (key, message) => {
    expect(() => testCaseFromCsvRow({ [key]: '0.8' })).toThrow(message);
  });

  it.each([' ', '0abc', '0,8', 'Infinity', '1e309', '0x10'])(
    'ignores invalid case threshold %j but rejects it for an assertion override',
    (value) => {
      expect(testCaseFromCsvRow({ __threshold: value })).not.toHaveProperty('threshold');
      expect(() => testCaseFromCsvRow({ '__config:__expected1:threshold': value })).toThrow(
        'Invalid numeric value for threshold',
      );
    },
  );

  it.each([
    [' +.5 ', 0.5],
    ['5.', 5],
    ['-2.5e-2', -0.025],
    ['1e3', 1000],
  ] as const)('accepts %s as a finite numeric threshold', (value, expected) =>
    expect(testCaseFromCsvRow({ __threshold: value }).threshold).toBe(expected),
  );
});

describe('CSV expectation syntax', () => {
  function parseExpectation(__expected: string) {
    return testCaseFromCsvRow({ __expected }).assert?.[0];
  }

  it.each([
    ['plain: text', 'equals', 'plain: text'],
    ['not-icontains:  Hello  ', 'not-icontains', 'Hello'],
    ['not-webhook:https://example.com', 'not-webhook', 'https://example.com'],
    ['is-valid-openai-function-call', 'is-valid-openai-function-call', undefined],
    ['regex:^a:b$', 'regex', '^a:b$'],
    ['is-json', 'is-json', undefined],
    ['contains-json: {"a":1}', 'contains-json', ' {"a":1}'],
    ['is-valid-function-call', 'is-valid-function-call', undefined],
    ['javascript: output.startsWith("x") ', 'javascript', 'output.startsWith("x")'],
    ['fn: true', 'javascript', 'true'],
    ['eval: true', 'javascript', 'true'],
    ['file://validate.js', 'javascript', 'file://validate.js'],
    ['python: output == "x" ', 'python', 'output == "x"'],
    ['python:file://check.py:grade', 'python', 'file://check.py:grade'],
    ['grade:clear', 'llm-rubric', 'clear'],
    ['llm-rubric:clear', 'llm-rubric', 'clear'],
    ['trajectory:tool-used:search', 'trajectory:tool-used', 'search'],
    ['similar:cosine:answer', 'similar:cosine', 'answer'],
    ['not-similar:euclidean:answer', 'not-similar:euclidean', 'answer'],
  ] as const)('parses %s', (input, type, value) => {
    expect(parseExpectation(input)).toEqual({ type, value });
  });

  it.each(['file://check.py', 'file://check.py:grade', 'file:///C:/checks.py:Grader.score'])(
    'preserves the Python file reference %s',
    (value) => {
      expect(parseExpectation(value)).toEqual({ type: 'python', value });
    },
  );

  it('uses the configured default for thresholded assertions', () => {
    for (const type of [
      'answer-relevance',
      'classifier',
      'context-faithfulness',
      'context-recall',
      'context-relevance',
      'cost',
      'latency',
      'perplexity-score',
      'perplexity',
      'rouge-l',
      'not-rouge-n',
      'rouge-s',
      'starts-with',
    ]) {
      expect(parseExpectation(type + ':answer')).toEqual({
        type,
        value: 'answer',
        threshold: 0.75,
      });
    }
    expect(parseExpectation('similar:cosine similarity text')).toEqual({
      type: 'similar',
      value: 'cosine similarity text',
      threshold: 0.8,
    });
    for (const type of ['bleu', 'levenshtein', 'not-levenshtein']) {
      expect(parseExpectation(type + ':answer')).toEqual({ type, value: 'answer' });
    }
  });

  it('keeps explicit thresholds with and without defaults and for colon-qualified metrics', () => {
    for (const type of ['similar', 'levenshtein', 'bleu']) {
      expect(parseExpectation(type + '(0):yes')).toEqual({ type, value: 'yes', threshold: 0 });
    }
    for (const type of [
      'similar:dot',
      'similar:euclidean',
      'not-bleu',
      'gleu',
      'meteor',
      'tool-call-f1',
      'g-eval',
      'llm-rubric',
      'factuality',
      'javascript',
    ]) {
      expect(parseExpectation(type + '(0.3):yes')).toEqual({
        type,
        value: 'yes',
        threshold: 0.3,
      });
    }
  });

  it.each(['contains-any', 'not-contains-all', 'icontains-all', 'not-icontains-any'])(
    'preserves quoted commas from a %s assertion inside a CSV cell',
    (type) => {
      const list = String.raw`"hello, world", ,foo,,"say \"hi\"","a ""quote""","a\\b","",`;
      const [row] = parseCsv<CsvRow>(`__expected\n"${type}:${list.replaceAll('"', '""')}"`, {
        columns: true,
      });
      expect(testCaseFromCsvRow(row).assert).toEqual([
        { type, value: ['hello, world', 'foo', 'say "hi"', 'a "quote"', 'a\\b', ''] },
      ]);
    },
  );

  it('rejects malformed quoted contains lists', () => {
    expect(() => parseExpectation('contains-any:"unclosed')).toThrow('Unterminated quoted field');
    expect(() => parseExpectation('contains-all:"a"b')).toThrow(
      'Expected comma after quoted field',
    );
  });
});

it('round-trips generated variables containing commas, quotes, newlines and formula prefixes', () => {
  const vars = [
    { name: 'a,b', prompt: '"hello"\nthere' },
    { name: '=expression', prompt: 'ordinary' },
  ];
  const csv = serializeObjectArrayAsCSV(vars);
  expect(parseCsv(csv, { columns: true })).toEqual(vars);
  expect(csv.endsWith('\n')).toBe(true);
  expect(() => serializeObjectArrayAsCSV([])).toThrow('No variables to serialize');
});

it('aligns reordered and missing keys and includes columns first seen in later rows', () => {
  const vars: object[] = [
    { topic: 'weather', tone: 'formal' },
    { tone: 'casual', topic: 'sports', constructor: false },
    { topic: 0, tone: null },
    { tone: undefined },
  ];
  expect(parseCsv(serializeObjectArrayAsCSV(vars))).toEqual([
    ['topic', 'tone', 'constructor'],
    ['weather', 'formal', ''],
    ['sports', 'casual', 'false'],
    ['0', '', ''],
    ['', '', ''],
  ]);
});

it.each([' __expected2 ', '__providerOutput', '__config:__expected:threshold', '__metadata:tag'])(
  'rejects generated variable %s that would change the test on CSV import',
  (key) => {
    const vars = [{ topic: 'weather' }, { topic: 'sports', [key]: 'value' }];
    expect(() => serializeObjectArrayAsCSV(vars)).toThrow('reserved CSV column');
  },
);

it.each([
  ['topic', ' topic '],
  ['topic', '\uFEFFtopic'],
  ['\uD800', '\uFFFD'],
])('rejects CSV headers %j and %j that become the same key', (first, key) => {
  expect(() => serializeObjectArrayAsCSV([{ [first]: 'first' }, { [key]: 'next' }])).toThrow(
    'collide on import',
  );
});

it('preserves ordinary generated variables with double underscores', () => {
  const vars = [{ __provider: 'a', ['__proto__']: 'b' }];
  expect(parseCsv(serializeObjectArrayAsCSV(vars), { columns: true })).toEqual(vars);
});

it('keeps the first data row when the only generated key is empty', () => {
  const csv = serializeObjectArrayAsCSV([
    { '': '__expected' },
    { '': 'equals:never' },
    { '': null },
  ]);
  expect(parseCsv(csv, { columns: true, bom: true, skip_empty_lines: true })).toEqual([
    { '': '__expected' },
    { '': 'equals:never' },
    { '': '' },
  ]);
});

it('rejects a dataset without any CSV columns', () => {
  expect(() => serializeObjectArrayAsCSV([{}, {}])).toThrow('No generated CSV columns');
});

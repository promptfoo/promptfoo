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

  it('recognizes Python file references with and without an entry point', () => {
    expect(parseExpectation('file://check.py')?.type).toBe('python');
    expect(parseExpectation('file://check.py:grade')?.type).toBe('python');
  });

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

it('keeps adjacent numbered columns distinct beyond the safe integer range', () => {
  const result = testCaseFromCsvRow({
    __expected9007199254740992: 'levenshtein:one',
    __expected9007199254740993: 'levenshtein:two',
    '__config:__expected9007199254740992:threshold': '1',
    '__config:__expected9007199254740993:threshold': '2',
  });

  expect(result.assert?.map(({ threshold }) => threshold)).toEqual([1, 2]);
});

it('keeps configuration attached to its numbered column when earlier cells are blank', () => {
  const result = testCaseFromCsvRow({
    __expected1: ' ',
    __expected2: 'levenshtein(0):cats',
    '__config:__expected1:threshold': '99',
    '__config:__expected2:threshold': '2',
  });

  expect(result.assert).toEqual([{ type: 'levenshtein', value: 'cats', threshold: 2 }]);
  expect(result.metadata).toEqual({ threshold: 2 });
});

it('does not apply configuration for a blank cell to a later assertion', () => {
  const result = testCaseFromCsvRow({
    __expected1: '',
    __expected2: 'levenshtein(0):cats',
    '__config:__expected1:threshold': '99',
  });

  expect(result.assert).toEqual([{ type: 'levenshtein', value: 'cats', threshold: 0 }]);
  expect(result.metadata).toBeUndefined();
});

it('uses numbered column names rather than CSV column order for configuration', () => {
  const result = testCaseFromCsvRow({
    '__config:__expected1:threshold': '0',
    '__config:__expected2:threshold': '2',
    __expected2: 'levenshtein:cats',
    __expected1: 'levenshtein:cat',
  });

  expect(result.assert).toEqual([
    { type: 'levenshtein', value: 'cats', threshold: 2 },
    { type: 'levenshtein', value: 'cat', threshold: 0 },
  ]);
});

it('applies configuration to non-contiguous numbered assertion columns', () => {
  const result = testCaseFromCsvRow({
    __expected3: 'levenshtein:cats',
    '__config:__expected3:threshold': '2',
  });

  expect(result.assert).toEqual([{ type: 'levenshtein', value: 'cats', threshold: 2 }]);
});

it('preserves unnumbered configuration for the first surviving assertion', () => {
  const result = testCaseFromCsvRow({
    __expected1: '',
    __expected2: 'levenshtein(0):cats',
    __expected3: 'levenshtein(0):cat',
    '__config:__expected:threshold': '2',
  });

  expect(result.assert).toEqual([
    { type: 'levenshtein', value: 'cats', threshold: 2 },
    { type: 'levenshtein', value: 'cat', threshold: 0 },
  ]);
});

it('lets numbered configuration override the unnumbered configuration', () => {
  const result = testCaseFromCsvRow({
    __expected2: 'levenshtein(0):cats',
    '__config:__expected2:threshold': '2',
    '__config:__expected:threshold': '99',
  });

  expect(result.assert).toEqual([{ type: 'levenshtein', value: 'cats', threshold: 2 }]);
});

it('keeps unnumbered assertion columns and leading-zero indices compatible', () => {
  const result = testCaseFromCsvRow({
    __expected: 'levenshtein:cat',
    __expected02: 'levenshtein:cats',
    '__config:__expected1:threshold': '0',
    '__config:__expected02:threshold': '2',
  });

  expect(result.assert).toEqual([
    { type: 'levenshtein', value: 'cat', threshold: 0 },
    { type: 'levenshtein', value: 'cats', threshold: 2 },
  ]);
});

it('keeps numbered configuration on its named column when mixed with __expected', () => {
  const result = testCaseFromCsvRow({
    __expected: 'levenshtein(0):cat',
    __expected1: 'levenshtein(0):cats',
    '__config:__expected1:threshold': '2',
  });

  expect(result.assert).toEqual([
    { type: 'levenshtein', value: 'cat', threshold: 0 },
    { type: 'levenshtein', value: 'cats', threshold: 2 },
  ]);
});

it('preserves positional configuration for __expected when its numbered alias is absent', () => {
  const result = testCaseFromCsvRow({
    __expected: 'levenshtein(0):cat',
    __expected2: 'levenshtein(0):cats',
    '__config:__expected1:threshold': '1',
    '__config:__expected2:threshold': '2',
  });

  expect(result.assert).toEqual([
    { type: 'levenshtein', value: 'cat', threshold: 1 },
    { type: 'levenshtein', value: 'cats', threshold: 2 },
  ]);
});

it('does not redirect configuration from a blank numbered column to __expected', () => {
  const result = testCaseFromCsvRow({
    __expected1: '',
    __expected: 'levenshtein(0):cats',
    '__config:__expected1:threshold': '99',
  });

  expect(result.assert).toEqual([{ type: 'levenshtein', value: 'cats', threshold: 0 }]);
  expect(result.metadata).toBeUndefined();
});

it.each([
  ['levenshtein(3):cats', '', [0]],
  ['', 'levenshtein(3):cats', [1]],
  ['levenshtein(3):cats', 'levenshtein(3):cats', [0, 1]],
] as const)('keeps distinct numbered columns %s and %s separate', (first, second, thresholds) => {
  const result = testCaseFromCsvRow({
    '__config:__expected02:threshold': '1',
    __expected2: first,
    __expected02: second,
    '__config:__expected2:threshold': '0',
  });

  expect(result.assert?.map(({ threshold }) => threshold)).toEqual(thresholds);
  expect(result.metadata).toEqual({ threshold: thresholds.at(-1) });
});

it('resolves leading-zero aliases when only one column owns the number', () => {
  const result = testCaseFromCsvRow({
    '__config:__expected02:threshold': '1',
    __expected002: 'levenshtein:cats',
  });

  expect(result.assert).toMatchObject([{ threshold: 1 }]);
});

it('keeps an unmatched numeric alias as a fallback without overwriting a named column', () => {
  const result = testCaseFromCsvRow({
    __expected1: 'levenshtein(1):cats',
    __expected01: 'levenshtein(2):cats',
    '__config:__expected01:threshold': '1',
    '__config:__expected001:threshold': '0',
  });

  expect(result.assert?.map(({ threshold }) => threshold)).toEqual([0, 1]);
});

it('does not copy one legacy positional alias to two different columns', () => {
  const result = testCaseFromCsvRow({
    __expected1: 'levenshtein(0):cat',
    __expected01: 'levenshtein(0):cats',
    '__config:__expected001:threshold': '99',
  });

  expect(result.assert?.map(({ threshold }) => threshold)).toEqual([99, 0]);
});

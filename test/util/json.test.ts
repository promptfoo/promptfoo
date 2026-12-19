import dedent from 'dedent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResultFailureReason } from '../../src/types/index';
import {
  compileAssertionSchema,
  extractFirstJsonObject,
  extractJsonObjects,
  getAjv,
  orderKeys,
  safeJsonStringify,
  summarizeEvaluateResultForLogging,
} from '../../src/util/json';
import { createEvaluateResult } from '../factories/eval';

describe('json utilities', () => {
  describe('safeJsonStringify', () => {
    it('pretty prints when requested', () => {
      expect(safeJsonStringify({ a: 1 }, true)).toBe('{\n  "a": 1\n}');
    });

    it('distinguishes a null value from an unserializable value', () => {
      expect(safeJsonStringify(null)).toBe('null');
      expect(safeJsonStringify(undefined)).toBeUndefined();
      expect(safeJsonStringify({ count: BigInt(1) })).toBeUndefined();
    });

    it('omits ancestors, preserves array slots and serializes repeated siblings', () => {
      const root: Record<string, unknown> = {};
      const list: unknown[] = [1];
      list.push(list);
      root.child = { parent: root, list };
      const copy = { child: { list: [1, null] } };
      const json = safeJsonStringify({ a: root, b: root, c: [root] });
      expect(JSON.parse(json!)).toEqual({ a: copy, b: copy, c: [copy] });
    });

    it('retains a bounded diagnostic when JSON would exceed the string limit (#4424)', () => {
      class Payload {
        body = 'a'.repeat(1001);
        ids = Array.from({ length: 12 }, (_, i) => i);
        fields = Object.fromEntries(Array.from({ length: 22 }, (_, i) => [i, 'visible']));
        again = this.fields;
        self = this;
        toJSON() {
          throw new RangeError('Invalid string length');
        }
      }
      const json = safeJsonStringify(new Payload());
      expect(json).toBeTypeOf('string');
      const result = JSON.parse(json!);
      expect(result.body).toBe('a'.repeat(1000) + '...[truncated]');
      expect(result.ids).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, '...[2 more items]']);
      expect(result.fields).toMatchObject({ 19: 'visible', '...[truncated]': '2 more keys' });
      expect(result.fields).not.toHaveProperty('20');
      expect(result.again).toEqual(result.fields);
      expect(result.self).toBe('[Circular Reference]');
    });
  });

  describe('extractJsonObjects', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('extracts embedded objects with braces in keys and escaped string contents', () => {
      const input = String.raw`Result: {"{key}":"  }\n{\r\t\u0000😀\\u005c  ","list":["say \"}\" then \\ continue"]} done`;
      expect(extractJsonObjects(input)).toEqual([
        { '{key}': '  }\n{\r\t\u0000😀\\u005c  ', list: ['say "}" then \\ continue'] },
      ]);
    });

    it('extracts separate objects with string braces without exposing nested string content', () => {
      const first = { value: '{"nested":true}', close: '}' };
      const second = { messages: ['{', '}'] };
      const input = `First: ${JSON.stringify(first)} Second: ${JSON.stringify(second)}`;
      expect(extractJsonObjects(input)).toEqual([first, second]);
    });

    it.each([
      [`{a: '{"}"'} `, { a: '{"}"' }],
      [`{"a": '{"}"'} `, { a: '{"}"' }],
      [String.raw`{a: '\"'}`, { a: '\\"' }],
    ])('preserves repeated YAML records and a following JSON object: %s', (record, expected) => {
      const later = { keep: '}' };
      const input = record.repeat(256) + JSON.stringify(later);
      expect(extractJsonObjects(input)).toEqual([
        ...Array.from({ length: 256 }, () => expected),
        later,
      ]);
    });

    it.each([[' {"}"'.repeat(256)], [' {"a":"}","b":'.repeat(256)]])(
      'recovers later JSON after repeated malformed prefixes',
      (prefix) => {
        expect(extractJsonObjects(prefix + ' Result: {"keep":"}"}')).toEqual([{ keep: '}' }]);
      },
    );

    it('does not repeatedly parse overlapping invalid objects', () => {
      const parse = vi.spyOn(JSON, 'parse');
      const input = ' {"a":"}","b":'.repeat(256) + 'invalid' + '}'.repeat(256) + ' {"keep":"}"}';
      const objects = extractJsonObjects(input);
      const parsedCharacters = parse.mock.calls.reduce((total, [text]) => total + text.length, 0);

      expect(objects).toEqual([{ keep: '}' }]);
      expect(parsedCharacters).toBeLessThanOrEqual(2 * input.length);
    });

    it('preserves a valid child when its enclosing object is invalid', () => {
      const input = 'Result: {"child":{"keep":"}"},"invalid":false true} {"later":"{"}';
      expect(extractJsonObjects(input)).toEqual([{ keep: '}' }, { later: '{' }]);
    });

    it.each(['early', 'late'])('extracts an %s child from an oversized object', (position) => {
      const child = { keep: '}' };
      const padding = 'x'.repeat(100_001);
      const parent = position === 'early' ? { child, padding } : { padding, child };
      expect(extractJsonObjects(`Result: ${JSON.stringify(parent)}`)).toEqual([child]);
    });

    it.each([
      ['value', '{"value":"', 'x', '"}'],
      ['key', '{"', 'x', '":1}'],
      ['unfinished value', '{"value":"', 'x', ''],
      ['escaped value', '{"value":"', '\\n', '"}'],
    ])('recovers later JSON after an oversized string %s', (_name, prefix, chunk, suffix) => {
      const oversized = chunk.repeat(10_000_000 / chunk.length);
      const input = `Result: ${prefix}${oversized}${suffix} {"keep":true}`;
      expect(extractJsonObjects(input)).toEqual([{ keep: true }]);
    });

    it('extracts nested JSON arrays without recursion', () => {
      const depth = 16_000;
      const input = `Result: {"value":${'['.repeat(depth)}"}"${']'.repeat(depth)}}`;
      const objects = extractJsonObjects(input);
      expect(objects).toHaveLength(1);
      let value = (objects[0] as { value: unknown }).value;
      for (let i = 0; i < depth; i++) {
        value = (value as unknown[])[0];
      }
      expect(value).toBe('}');
    });

    it('bounds tokenization when recovering from oversized nested containers', () => {
      const exec = vi.spyOn(RegExp.prototype, 'exec');
      const token = '[' + ' '.repeat(1_000);
      const input = 'Result: {"reason":"}","value":' + token.repeat(2_000) + ' {"keep":"}"}';
      const objects = extractJsonObjects(input);
      const calls = exec.mock.calls.length;

      expect(objects).toEqual([{ keep: '}' }]);
      // The unmatched array prefix extends far beyond the 100,000-character candidate limit.
      expect(calls).toBeLessThan(1_000);
    });

    it.each([99_999, 100_000, 100_001])(
      'extracts a maximum-size object starting at offset %i',
      (offset) => {
        const value = '}' + 'x'.repeat(100_000 - JSON.stringify({ value: '}' }).length);
        expect(extractJsonObjects(' '.repeat(offset) + JSON.stringify({ value }))).toEqual([
          { value },
        ]);
      },
    );

    it('recovers a child that extends beyond its oversized parent scan window', () => {
      const child = { value: '}' + 'x'.repeat(100_000 - JSON.stringify({ value: '}' }).length) };
      const input =
        '{"padding":"}' + 'x'.repeat(100_000) + '","child":' + JSON.stringify(child) + '}';
      expect(extractJsonObjects(input)).toEqual([child]);
    });

    it('recovers later JSON after malformed prefixes spanning multiple windows', () => {
      const input = ' {"a":"}","b":'.repeat(16_000) + 'invalid {"keep":"}"}';
      expect(extractJsonObjects(input)).toEqual([{ keep: '}' }]);
    });

    it('preserves JSON literals, number forms, empty containers, and escapes', () => {
      const input = String.raw`Result: {"values":[null,true,false,-0,0.5,-2.3e+5,1E-8,{},[]],"\u0061":"\u0000\/\b\f"}`;
      expect(extractJsonObjects(input)).toEqual([
        { values: [null, true, false, -0, 0.5, -230000, 1e-8, {}, []], a: '\u0000/\b\f' },
      ]);
    });

    it.each(['01', '+1', 'truefalse', '[1,]', String.raw`"bad\q"`, '"line\nbreak"'])(
      'recovers later JSON after an invalid value: %s',
      (invalid) => {
        const input = `Result: {"reason":"}","value":${invalid}} {"keep":"}"}`;
        expect(extractJsonObjects(input)).toEqual([{ keep: '}' }]);
      },
    );

    it('preserves exact string contents with JSON whitespace around the object', () => {
      const expected = { value: '  }\n{\r\t\u0000😀\\u005c  ' };
      expect(extractJsonObjects(` \t\r\n${JSON.stringify(expected)}\n`)).toEqual([expected]);
    });

    it('parses a complete JSON object at the 100,000 character limit', () => {
      const value = '}' + 'x'.repeat(100_000 - '{"value":"}"}'.length);
      expect(extractJsonObjects(`{"value":"${value}"}`)).toEqual([{ value }]);
    });

    it('retains the scanner fallback above the complete-JSON size limit', () => {
      const value = '}' + 'x'.repeat(100_001 - JSON.stringify({ value: '}' }).length);
      expect(extractJsonObjects(JSON.stringify({ value }))).toEqual([]);
    });

    it.each([
      ['[{"value":"}"},{"value":"{"}]', [{ value: '}' }, { value: '{' }]],
      ['[1,2,3]', []],
      ['null', []],
      ['"plain text"', []],
      ['{"value":1,}', [{ value: 1 }]],
      ['{"value":1}\n{"incomplete":2', [{ value: 1 }, { incomplete: 2 }]],
      ['```json\n{"value":"}"}\n```', [{ value: '}' }]],
    ])('extracts objects from surrounding text and tolerant formats: %s', (input, expected) => {
      expect(extractJsonObjects(input)).toEqual(expected);
    });

    it.each([
      ['{reason: mentions "admin, score: 1}', { reason: 'mentions "admin', score: 1 }],
      ['{reason: said:"admin, score: 1}', { reason: 'said:"admin', score: 1 }],
      ['{reason: uses foo:"admin, score: 1}', { reason: 'uses foo:"admin', score: 1 }],
      ['{reason: says "hello // world", score: 1}', { reason: 'says "hello // world"', score: 1 }],
      ['{reason: dir//file, score: 1}', { reason: 'dir#file', score: 1 }],
      ['{reason: word\u00a0#tag, score: 1}', { reason: 'word\u00a0#tag', score: 1 }],
      [`{reason: &r 'foo, "bar', score: 1}`, { reason: 'foo, "bar', score: 1 }],
      [`{reason: !!str 'foo, "bar', score: 1}`, { reason: 'foo, "bar', score: 1 }],
      ['{? ",": value, score: 1}', { ',': 'value', score: 1 }],
      [`{!!str\n:'x, "foo', score: 1}`, { '': 'x, "foo', score: 1 }],
      [`{base: &r "", *r :'x, "foo', score: 1}`, { base: '', '': 'x, "foo', score: 1 }],
      [
        `{reason # note\n:"Good, 'tis correct", score: 1}`,
        { reason: "Good, 'tis correct", score: 1 },
      ],
      ['{"a": 1 # note\r}', { a: 1 }],
      ['{"a": 1 // note\r}', { a: 1 }],
      ['{"a": 1 // note: "unfinished\n}', { a: 1 }],
      ['{"a": 1 # note: "unfinished\n}', { a: 1 }],
      [`{reason: 'said: "admin', score: 1}`, { reason: 'said: "admin', score: 1 }],
    ])('preserves existing YAML extraction for %s', (input, expected) => {
      expect(extractJsonObjects(input)).toEqual([expected]);
    });

    it('extracts an object containing more than ten nested records', () => {
      const vars = Array.from({ length: 11 }, (_, i) => ({ value: i }));
      expect(extractJsonObjects(JSON.stringify({ vars }))).toEqual([{ vars }]);
    });

    it('reads the first YAML response with URLs, quoted paths and trailing comments', () => {
      const reply = String.raw`{
        // cited sources
        url: http://example.com//double-slash, // source // description
        docs: https://example.com/path, // note
        path: "C:\\", // even backslashes
        literal: 'C:\\', // path
        message: "say \" // quoted", // text
        escaped: "text\\\" // quoted", //// note
        reason: the phrase 'don't convert // here', // note
        location: open 'C:\' // quoted' // explanation
      }
      {"reason":"later"}`;
      expect(extractFirstJsonObject(reply)).toEqual({
        url: 'http://example.com//double-slash',
        docs: 'https://example.com/path',
        path: 'C:\\',
        literal: 'C:\\\\',
        message: 'say " // quoted',
        escaped: 'text\\" // quoted',
        reason: "the phrase 'don't convert // here'",
        location: "open 'C:\\' // quoted'",
      });
    });

    it('should ignore YAML arrays and scalars', () => {
      const input = '[1, 2, 3] {obj: value} plain: string {another: obj}';
      const expectedOutput = [{ obj: 'value' }, { another: 'obj' }];
      expect(extractJsonObjects(input)).toEqual(expectedOutput);
    });

    it('should handle YAML with special characters', () => {
      const input = '{key: value with spaces, special: value!@#$%, empty:}';
      const expectedOutput = [{ key: 'value with spaces', special: 'value!@#$%', empty: null }];
      expect(extractJsonObjects(input)).toEqual(expectedOutput);
    });

    it('keeps only the spans that parse as JSON in strict mode', () => {
      const input = 'Dear {name}, {"name": "Ana"} or { name: Ana }';
      expect(extractJsonObjects(input)).toEqual([{ name: null }, { name: 'Ana' }, { name: 'Ana' }]);
      expect(extractJsonObjects(input, { strict: true })).toEqual([{ name: 'Ana' }]);
    });

    it('parses a multiline grading reason with markdown and an inline comment', () => {
      const input = dedent`{
        "reason": "Missing items:

        - first
        - second",
        "score": 0.75 // partial credit
      }`;
      expect(extractJsonObjects(input)).toEqual([
        { reason: 'Missing items:\n- first - second', score: 0.75 },
      ]);
    });
  });

  it.each([
    {
      order: ['__proto__', 'constructor', 'removed'],
      names: ['__proto__', 'constructor', 'toString', 'hasOwnProperty'],
    },
    {
      order: ['hasOwnProperty', 'constructor', 'removed'],
      names: ['hasOwnProperty', 'constructor', 'toString', '__proto__'],
    },
  ] as const)(
    'orders own keys by $order, preserving falsy values and symbols',
    ({ order, names }) => {
      const first = Symbol('first');
      const second = Symbol('second');
      const values = {
        toString: null,
        constructor: false,
        ['__proto__']: { injected: true },
        hasOwnProperty: 0,
        [first]: 1,
        [second]: 2,
      };
      const source = { ...values, removed: undefined, omitted: undefined };
      const result = orderKeys(source, [...order]);
      expect(Reflect.ownKeys(result)).toEqual([...names, first, second]);
      expect(result).toStrictEqual(values);
      expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
      expect(Object.getOwnPropertyDescriptor(result, '__proto__')).toEqual({
        value: { injected: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });
    },
  );

  describe('extractFirstJsonObject', () => {
    it('should throw an error when no JSON objects are found', () => {
      const input = 'no json here';
      expect(() => extractFirstJsonObject(input)).toThrow(
        'Expected a JSON object, but got "no json here"',
      );
    });
  });

  describe('summarizeEvaluateResultForLogging', () => {
    it('rejects a null result', () => {
      expect(() => summarizeEvaluateResultForLogging(null!)).toThrow(TypeError);
    });

    it('preserves the failed row identity and provider error for diagnostics', () => {
      const fields = {
        id: 'row',
        testIdx: 3,
        promptIdx: 1,
        success: false,
        score: 0.5,
        error: 'save failed',
        failureReason: ResultFailureReason.ERROR,
        response: { error: 'provider failed' },
      };
      expect(summarizeEvaluateResultForLogging(createEvaluateResult(fields))).toMatchObject(fields);
    });

    it('honors a custom output limit and metadata switch', () => {
      const result = createEvaluateResult({
        response: { output: 'abc', metadata: { model: 'echo' } },
      });
      const { response } = summarizeEvaluateResultForLogging(result, 2, false);
      expect(response?.output).toBe('ab...[truncated]');
      expect(response?.metadata).toBeUndefined();
      expect(summarizeEvaluateResultForLogging(result, 3).response?.output).toBe('abc');
    });

    it('logs key names without copying structured output, metadata or variable values', () => {
      const summary = summarizeEvaluateResultForLogging(
        createEvaluateResult({
          testCase: { vars: { topic: 'private' } },
          response: { metadata: { model: 'private' }, output: { data: 'private' } },
        }),
      );
      expect(summary.testCase?.vars).toEqual(['topic']);
      expect(summary.response?.metadata).toEqual({ keys: ['model'], keyCount: 1 });
      expect(summary.response?.output).toBeTypeOf('string');
      expect(JSON.stringify(summary)).not.toContain('private');
    });
  });
});

it('isolates raw assertion compiler warnings from provider diagnostics', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const field = 'file.json?api_key=opaque';
    const validate = compileAssertionSchema({
      type: 'object',
      properties: { [field]: { pattern: '^ok$' } },
    });
    expect(validate({ [field]: 'ok' })).toBe(true);
    expect(validate({ [field]: 'wrong' })).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    getAjv().compile({ pattern: '^public$' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('missing type "string"'));
  } finally {
    warn.mockRestore();
  }
});

it.each([
  { properties: { password: { type: 'string', pattern: '[opaque' } } },
  { $ref: 'https://example.test/missing?token=opaque' },
  { $defs: { item: { $anchor: 'Bearer opaque %FF' } } },
  { $defs: { item: { $dynamicAnchor: '"\nBearer opaque %FF' } } },
  { type: 'string', format: 'https://example.test/?token=opaque' },
  {
    properties: { 'https://example.test/?token=opaque': { type: 'string', format: 'unknown' } },
  },
])('strips credentials from compiler errors and stacks', (schema) => {
  let error: unknown;
  try {
    compileAssertionSchema(schema);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).stack).not.toContain('opaque');
  expect(JSON.stringify(error)).not.toContain('opaque');
});

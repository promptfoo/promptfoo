import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { handleContainsAny } from '../../src/assertions/contains';

import type { Assertion } from '../../src/types';

function grade(type: Assertion['type'], value: Assertion['value'], output: string) {
  return runAssertion({ assertion: { type, value }, test: {}, providerResponse: { output } });
}

describe.each(['contains', 'icontains'] as const)('%s numbers', (type) => {
  it('matches numeric zero only when the output contains a zero', async () => {
    await expect(grade(type, 0, '0 errors')).resolves.toMatchObject({
      pass: true,
      score: 1,
      reason: 'Assertion passed',
      assertion: { type, value: 0 },
    });
    await expect(grade(type, 0, 'no digits')).resolves.toMatchObject({
      pass: false,
      score: 0,
      reason: 'Expected output to contain "0"',
    });
  });

  it('accepts infinity but rejects NaN', async () => {
    expect((await grade(type, -Infinity, '-Infinity')).pass).toBe(true);
    await expect(grade(type, NaN, 'NaN')).rejects.toThrow('must have a string or number value');
  });
});

it.each(['', undefined])('rejects an empty or missing scalar value (%j)', async (value) => {
  await expect(grade('contains', value, 'hello')).rejects.toThrow(
    '"contains" assertion type must have a string or number value',
  );
});

describe('contains lists supplied as text', () => {
  const value = '"say \\"Hi\\""\t,\t"red, Blue"';
  it.each([
    ['contains-any', 'red, Blue', true],
    ['icontains-any', 'RED, blue', true],
    ['contains-all', 'say "Hi" and red, Blue', true],
    ['icontains-all', 'SAY "hi" and RED, blue', true],
    ['contains-any', 'red', false],
    ['contains-all', 'say "Hi"', false],
  ] as const)('%s compares complete quoted fields against %j', async (type, output, pass) => {
    expect((await grade(type, value, output)).pass).toBe(pass);
  });

  it('trims unquoted fields and drops empty separators', async () => {
    const result = await grade('icontains-any', ' , RED  , ,, blue  , ', '');
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Expected output to contain one of "RED, blue"',
    });
  });

  it('distinguishes a quoted empty field from an empty list', async () => {
    await expect(grade('contains-any', '"",', '')).rejects.toThrow('empty value');
    expect((await grade('contains-any', '  , ,  ', '')).pass).toBe(false);
  });

  it('keeps doubled quotes inside the field', async () => {
    expect((await grade('contains-any', '"a""b",c', 'a"b')).pass).toBe(true);
    expect((await grade('contains-any', '"a""b",c', 'b')).pass).toBe(false);
  });

  it('unescapes paired backslashes and keeps a lone backslash', async () => {
    expect((await grade('contains-all', '"a\\\\b", "c\\d"', 'a\\b and c\\d')).pass).toBe(true);
  });

  it.each([
    ['"unclosed', 'Unterminated quoted field'],
    ['"hello"world', 'Expected comma after quoted field'],
    ['"hello" world', 'Expected comma after quoted field'],
  ])('rejects malformed list %j', async (value, error) => {
    await expect(grade('contains-any', value, 'hello world')).rejects.toThrow(error);
  });
});

it('validates the script result even when the rendered list is valid', () => {
  const providerResponse = { output: 'refund' };
  expect(() =>
    handleContainsAny({
      assertion: { type: 'contains-any', value: ['refund'] },
      baseType: 'contains-any',
      assertionValueContext: {
        prompt: '',
        vars: {},
        test: {},
        logProbs: undefined,
        provider: undefined,
        providerResponse,
      },
      inverse: false,
      output: providerResponse.output,
      outputString: providerResponse.output,
      providerResponse,
      renderedValue: ['refund'],
      valueFromScript: ['refund', ''],
      test: {},
    }),
  ).toThrow('empty value');
});

it('stops after the first matching item in contains-any', async () => {
  const unprintable = {
    toString() {
      throw new Error('Unexpected coercion');
    },
  };
  expect((await grade('contains-any', ['hello', unprintable], 'hello')).pass).toBe(true);
});

it('ignores holes and reports missing values in input order', async () => {
  const values = new Array<string>(4);
  values[1] = 'first';
  values[2] = 'hello';
  values[3] = 'last';
  const result = await grade('icontains-all', values, 'HELLO');
  expect(result).toMatchObject({
    pass: false,
    score: 0,
    reason: expect.stringContaining('Missing: [first, last]'),
  });
});

it.each([
  'contains-any',
  'not-contains-any',
  'icontains-any',
  'not-icontains-any',
  'contains-all',
  'not-contains-all',
  'icontains-all',
  'not-icontains-all',
] as const)('%s rejects empty terms, but keeps spaces and zero', async (type) => {
  for (const value of [['refund', ''], '"",WORLD', '""']) {
    await expect(grade(type, value, 'refund')).rejects.toThrow('empty value');
  }
  expect((await grade(type, [' ', 0], type.startsWith('not-') ? 'nothing' : ' 0 ')).pass).toBe(
    true,
  );
});

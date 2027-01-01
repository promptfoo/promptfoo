import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions';

import type { Assertion, Vars } from '../../src/types';

function grade(type: Assertion['type'], value: Assertion['value'], output: string, vars?: Vars) {
  return runAssertion({ assertion: { type, value }, test: { vars }, providerResponse: { output } });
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

it.each([
  ['contains-any', 'I have never been to France.', false],
  ['contains-all', 'France, Paris and Lyon', false],
  ['not-contains-any', 'France', true],
  ['contains-any', 'I live in Lyon, France.', true],
] as const)('%s keeps commas inside array var items for %j', async (type, output, pass) => {
  const cities = ['Paris, France', 'Lyon, France'];
  expect((await grade(type, '{{ cities }}', output, { cities })).pass).toBe(pass);
});

it('keeps numeric and text terms intact in a mixed array variable', async () => {
  const cities = [0, 'Paris, France'];
  expect((await grade('contains-any', '{{ cities }}', 'France', { cities })).pass).toBe(false);
  const result = await grade('contains-all', '{{ cities }}', '0 Paris, France', { cities });
  expect(result.pass).toBe(true);
});

it('does not let a nested empty array match any output', async () => {
  for (const cities of [
    [[], 'Paris'],
    [[''], 'Paris'],
  ]) {
    expect((await grade('contains-any', '{{ cities }}', 'London', { cities })).pass).toBe(false);
  }
});

it('respects a template literal even if an array variable has the same name', async () => {
  const vars = { true: ['Paris'] };
  expect((await grade('contains-any', '{{ true }}', 'Paris', vars)).pass).toBe(false);
  expect((await grade('contains-any', '{{ true }}', 'true', vars)).pass).toBe(true);
});

it('keeps quotes inside array var items', async () => {
  const phrases = ['"yes" loudly', 'no thanks'];
  const result = await grade('icontains-any', '{{ phrases }}', 'She said "YES" loudly', {
    phrases,
  });
  expect(result.pass).toBe(true);
});

it('rejects an empty array variable item instead of matching every output', async () => {
  const cities = ['', 'Paris, France'];
  await expect(grade('contains-any', '{{ cities }}', 'London', { cities })).rejects.toThrow(
    'empty value',
  );
});

it('still splits a string variable into comma-separated values', async () => {
  const result = await grade('contains-any', '{{ cities }}', 'Paris', { cities: 'Paris,Lyon' });
  expect(result.pass).toBe(true);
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
    expect((await grade('contains-any', '"",', '')).pass).toBe(true);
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

import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions';

const file = (name: string) => `file://${path.resolve(__dirname, '../../examples', name)}`;

describe.each([
  ['javascript', 'eval-javascript-assert-external/assert.cjs:customFunction'],
  ['python', 'eval-python-assert/assert.py:get_assert'],
] as const)('%s composite assertion', (type, script) => {
  it.each([
    ['Yellow bananas', true, 1, 1, 1],
    ['banana', false, 0.5, 1, 0],
    ['yellow', false, 0.5, 0, 1],
    ['yellowish', false, 0, 0, 0],
    ['yellow bananébanana', false, 0.5, 0, 1],
  ] as const)('grades both components of %s', async (output, pass, score, banana, yellow) => {
    const result = await runAssertion({
      providerResponse: { output },
      assertion: { type, value: file(script) },
      test: {},
    });
    expect(result).toMatchObject({
      pass,
      score,
      namedScores: { banana, yellow },
      componentResults: [
        { pass: Boolean(banana), score: banana },
        { pass: Boolean(yellow), score: yellow },
      ],
    });
  });
});

it.each([
  ['ahoy', 'Ahoy!', true],
  ['bonjour', 'Ahoy!', false],
  ['hoy', 'Ahoy!', false],
  ['', 'Ahoy!', false],
  ['café', 'Café!', true],
  ['caf', 'Café!', false],
] as const)(
  'checks the whole keyword %s from the current CSV row',
  async (keyword, output, pass) => {
    const result = await runAssertion({
      providerResponse: { output },
      assertion: { type: 'javascript', value: file('eval-custom-grader-csv/customAssertion.ts') },
      test: { vars: { keyword } },
    });
    expect(result.pass).toBe(pass);
  },
);

it.each([
  ['APPLE', true],
  ['pineapple', false],
] as const)('checks %s against the configured fruits', async (output, pass) => {
  const result = await runAssertion({
    providerResponse: { output },
    assertion: {
      type: 'python',
      value: file('eval-python-assert/assert_with_config.py'),
      config: { fruitList: ['apple'] },
    },
    test: {},
  });
  expect(result.pass).toBe(pass);
});

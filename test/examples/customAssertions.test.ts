import { createRequire } from 'node:module';

import { expect, it } from 'vitest';

const load = createRequire(import.meta.url);
const { customFunction } = load('../../examples/eval-javascript-assert-external/assert.cjs');

it.each([
  ['Yellow bananas', true, 1, 1, 1],
  ['banana', false, 0.5, 1, 0],
  ['yellow', false, 0.5, 0, 1],
  ['yellowish', false, 0, 0, 0],
] as const)('grades both components of %s', (output, pass, score, banana, yellow) => {
  expect(customFunction(output)).toMatchObject({
    pass,
    score,
    namedScores: { banana, yellow },
    componentResults: [
      { pass: Boolean(banana), score: banana },
      { pass: Boolean(yellow), score: yellow },
    ],
  });
});

it('checks the keyword from the current CSV row', () => {
  const check = load('../../examples/eval-custom-grader-csv/customAssertion.ts').default;
  expect(check('Ahoy!', { vars: { keyword: 'ahoy' } })).toBe(true);
  expect(check('Ahoy!', { vars: { keyword: 'bonjour' } })).toBe(false);
});

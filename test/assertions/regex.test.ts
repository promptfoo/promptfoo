import { expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions';

import type { Assertion } from '../../src/types';

function grade(value: Assertion['value'], output: string, inverse = false) {
  return runAssertion({
    assertion: { type: inverse ? 'not-regex' : 'regex', value },
    test: {},
    providerResponse: { output },
  });
}

it.each([
  ['\\d{3}', 'call 123 now', false, true],
  ['\\d{3}', 'no digits here', false, false],
  [123, 'error code 123 found', false, true],
  [123, 'no code here', false, false],
  [0, '0 results', false, true],
  [1.2, '1x2', false, true],
  [42, '42 apples', true, false],
  [42, 'no code here', true, true],
] as const)('matches %j against %j (inverse %s)', async (value, output, inverse, pass) => {
  expect(await grade(value, output, inverse)).toMatchObject({
    pass,
    score: Number(pass),
    assertion: { type: inverse ? 'not-regex' : 'regex', value },
    reason: pass
      ? 'Assertion passed'
      : `Expected output to ${inverse ? 'not ' : ''}match regex "${value}"`,
  });
});

it.each([false, true])('fails malformed patterns even if inverted (%s)', async (inverse) => {
  expect(await grade('[invalid', 'some output', inverse)).toMatchObject({
    pass: false,
    score: 0,
    reason: expect.stringMatching(/^Invalid regex pattern: /),
  });
});

it.each([[NaN], [Infinity], [-Infinity], [''], [true], [{}], [['123']], [undefined], [null]])(
  'rejects %j',
  async (value) => {
    await expect(grade(value as Assertion['value'], '123')).rejects.toThrow(
      '"regex" assertion type must have a non-empty string or finite number value',
    );
  },
);

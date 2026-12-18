import { describe, expect, it } from 'vitest';
import { handleCost } from '../../src/assertions/cost';

import type { AssertionParams } from '../../src/types/index';

function params(overrides: Partial<AssertionParams>): AssertionParams {
  return {
    assertion: { type: 'cost', threshold: 0.05 },
    output: '',
    outputString: '',
    inverse: false,
    prompt: '',
    test: {},
    baseType: 'cost',
    assertionValueContext: { vars: {}, test: {}, prompt: '' },
    cost: 0.02,
    ...overrides,
  } as AssertionParams;
}

describe('handleCost', () => {
  it('passes when cost is within threshold and respects inverse', () => {
    expect(handleCost(params({ cost: 0.02 })).pass).toBe(true);
    expect(handleCost(params({ cost: 0.1 })).pass).toBe(false);
    expect(handleCost(params({ cost: 0.1, inverse: true })).pass).toBe(true);
  });

  it.each([NaN, Infinity, -Infinity, -0.01])(
    'rejects invalid threshold %s',
    (threshold) => {
      expect(() => handleCost(params({ assertion: { type: 'cost', threshold } }))).toThrow(
        'Cost assertion threshold must be a finite, non-negative number',
      );
    },
  );
});

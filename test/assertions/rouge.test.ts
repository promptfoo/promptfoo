import { describe, expect, it } from 'vitest';
import { handleRougeScore } from '../../src/assertions/rouge';

import type { AssertionParams } from '../../src/types/index';

function runRouge(
  baseType: 'rouge-n' | 'rouge-l' | 'rouge-s',
  threshold: number | undefined,
  inverse = false,
) {
  return handleRougeScore({
    baseType,
    assertion: { type: inverse ? `not-${baseType}` : baseType, threshold },
    renderedValue: 'hello world',
    outputString: 'hello world',
    inverse,
  } as AssertionParams);
}

describe('handleRougeScore', () => {
  it('passes for valid thresholds within [0, 1]', () => {
    expect(runRouge('rouge-n', 0.75, false)).toMatchObject({ pass: true, score: 1 });
    expect(runRouge('rouge-n', 0, false)).toMatchObject({ pass: true, score: 1 });
    expect(runRouge('rouge-n', 1, false)).toMatchObject({ pass: true, score: 1 });
    expect(runRouge('rouge-n', undefined, false)).toMatchObject({ pass: true, score: 1 });
  });

  it.each([-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'rejects invalid threshold %s for rouge and not-rouge',
    (threshold) => {
      for (const baseType of ['rouge-n', 'rouge-l', 'rouge-s'] as const) {
        expect(() => runRouge(baseType, threshold, false)).toThrow(
          '"rouge" assertion threshold must be a finite number between 0 and 1',
        );
        expect(() => runRouge(baseType, threshold, true)).toThrow(
          '"rouge" assertion threshold must be a finite number between 0 and 1',
        );
      }
    },
  );
});

import { describe, expect, it } from 'vitest';
import { handleLevenshtein } from '../../src/assertions/levenshtein';

import type { AssertionParams } from '../../src/types/index';

function runLevenshtein(threshold: number | undefined, inverse = false, outputString = 'hello') {
  return handleLevenshtein({
    assertion: { type: inverse ? 'not-levenshtein' : 'levenshtein', threshold },
    renderedValue: 'hello',
    outputString,
    inverse,
  } as AssertionParams);
}

describe('handleLevenshtein', () => {
  it('passes when distance is within a valid non-negative threshold', () => {
    expect(runLevenshtein(0, false, 'hello')).toMatchObject({ pass: true, score: 1 });
    expect(runLevenshtein(3, false, 'hullo')).toMatchObject({ pass: true, score: 1 });
    expect(runLevenshtein(undefined, false, 'hello')).toMatchObject({ pass: true, score: 1 });
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'rejects invalid threshold %s for levenshtein and not-levenshtein',
    (threshold) => {
      expect(() => runLevenshtein(threshold, false)).toThrow(
        '"levenshtein" assertion threshold must be a finite, non-negative number',
      );
      expect(() => runLevenshtein(threshold, true)).toThrow(
        '"levenshtein" assertion threshold must be a finite, non-negative number',
      );
    },
  );
});

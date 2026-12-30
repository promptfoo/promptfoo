import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';

function grade(threshold?: number, inverse = false, output = 'hello') {
  return runAssertion({
    assertion: { type: inverse ? 'not-levenshtein' : 'levenshtein', value: 'hello', threshold },
    providerResponse: { output },
    test: {},
  });
}

describe('levenshtein', () => {
  it('includes the limit and distinguishes zero from the default of five', async () => {
    expect(await grade(0)).toMatchObject({ pass: true, score: 1 });
    expect(await grade(0, false, 'hullo')).toMatchObject({ pass: false, score: 0 });
    expect(await grade(1, true, 'hullo')).toMatchObject({ pass: false, score: 0 });
    expect(await grade(undefined, false, '12345')).toMatchObject({ pass: true, score: 1 });
    expect(await grade(undefined, false, '123456')).toMatchObject({ pass: false, score: 0 });
  });

  it.each([-1, Number.NaN, Infinity, -Infinity])(
    'rejects invalid threshold %s for both assertion directions',
    async (threshold) => {
      for (const inverse of [false, true]) {
        await expect(grade(threshold, inverse)).rejects.toThrow(
          'threshold must be a finite, non-negative number',
        );
      }
    },
  );
});

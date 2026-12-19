import { describe, expect, it } from 'vitest';
import { handleBleuScore } from '../../src/assertions/bleu';
import { handleGleuScore } from '../../src/assertions/gleu';
import { handleMeteorAssertion } from '../../src/assertions/meteor';
import { getTextReference, getTextReferences } from '../../src/assertions/textReferences';

import type { AssertionParams } from '../../src/types/index';

it('converts mixed references to text and preserves empty lists', () => {
  expect(getTextReferences(['42', 0, 0.5, -3], 'bleu')).toEqual(['42', '0', '0.5', '-3']);
  expect(getTextReferences([], 'bleu')).toEqual([]);
  expect(() => getTextReference(['single'], 'rouge')).toThrow();
});

it.each([NaN, Infinity, true, {}, undefined])('rejects invalid reference %s', (value) => {
  expect(() => getTextReferences(['ok', value], 'bleu')).toThrow('finite number');
});

describe('numeric references in similarity assertions', () => {
  const params = (renderedValue: unknown, outputString: string) =>
    ({
      assertion: { type: 'placeholder', value: renderedValue },
      renderedValue,
      outputString,
      inverse: false,
    }) as unknown as AssertionParams;

  it('bleu grades a numeric reference instead of throwing', () => {
    expect(handleBleuScore(params(2024, '2024'))).toMatchObject({ pass: true, score: 1 });
    expect(handleBleuScore(params(2024, '1999')).pass).toBe(false);
  });

  it('gleu grades a numeric reference instead of throwing', () => {
    expect(handleGleuScore(params(2024, '2024'))).toMatchObject({ pass: true, score: 1 });
    expect(handleGleuScore(params([1999, 2024], '2024')).pass).toBe(true);
  });

  it('meteor grades a numeric reference instead of throwing', async () => {
    const result = await handleMeteorAssertion(params(2024, '2024'));
    expect(result.pass).toBe(true);
  });

  it('still rejects invalid references', () => {
    expect(() => handleBleuScore(params({ a: 1 }, 'x'))).toThrow(
      'Each bleu reference must be a string or finite number',
    );
    expect(() => handleGleuScore(params(true, 'x'))).toThrow(
      'Each gleu reference must be a string or finite number',
    );
  });
});

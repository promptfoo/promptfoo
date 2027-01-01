import { expect, it } from 'vitest';
import { getTextReference, getTextReferences } from '../../src/assertions/textReferences';

it('converts mixed references to text and preserves empty lists', () => {
  expect(getTextReferences(['42', 0, 0.5, -3], 'bleu')).toEqual(['42', '0', '0.5', '-3']);
  expect(getTextReferences([], 'bleu')).toEqual([]);
  expect(() => getTextReferences(new Array(1), 'gleu')).toThrow('finite number');
  expect(() => getTextReference(['single'], 'rouge')).toThrow();
});

it.each([NaN, Infinity, true, {}, undefined])('rejects invalid reference %s', (value) => {
  expect(() => getTextReferences(['ok', value], 'bleu')).toThrow('finite number');
});

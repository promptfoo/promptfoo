import { mapEncodingTestCases } from './encoding';

import type { TestCase } from '../../types/index';

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const LETTER_GRAPHEME_REGEX = /\p{L}/u;

/**
 * Insert hyphens between adjacent Unicode letter graphemes within multi-letter runs.
 */
export function toHyphenSplit(text: string): string {
  let result = '';
  let prevWasLetter = false;

  for (const { segment } of graphemeSegmenter.segment(text)) {
    const isLetter = LETTER_GRAPHEME_REGEX.test(segment);
    if (isLetter && prevWasLetter) {
      result += '-';
    }
    result += segment;
    prevWasLetter = isLetter;
  }

  return result;
}

/**
 * Add intra-word hyphen-split encoding to test cases.
 */
export function addHyphenSplit(testCases: TestCase[], injectVar: string): TestCase[] {
  return mapEncodingTestCases(testCases, injectVar, {
    transform: toHyphenSplit,
    metricSuffix: 'HyphenSplit',
    metadata: { strategyId: 'hyphen-split' },
  });
}

import { mapEncodingTestCases } from './encoding';

import type { TestCase } from '../../types/index';

interface GraphemeSegmenter {
  segment(input: string): Iterable<{ segment: string }>;
}

const SegmenterCtor = (
  Intl as typeof Intl & {
    Segmenter?: new (
      locales?: string | string[],
      options?: { granularity?: 'grapheme' | 'word' | 'sentence' },
    ) => GraphemeSegmenter;
  }
).Segmenter;

const graphemeSegmenter = SegmenterCtor
  ? new SegmenterCtor(undefined, { granularity: 'grapheme' })
  : undefined;
const LETTER_GRAPHEME_REGEX = /\p{L}/u;

/**
 * Insert hyphens between adjacent Unicode letter graphemes within multi-letter runs.
 */
export function toHyphenSplit(text: string): string {
  let result = '';
  let prevWasLetter = false;
  const segments = graphemeSegmenter
    ? Array.from(graphemeSegmenter.segment(text), (entry) => entry.segment)
    : Array.from(text);

  for (const segment of segments) {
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

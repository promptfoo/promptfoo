/// <reference lib="es2022.intl" />

import { MULTI_INPUT_VAR } from '../constants/plugins';
import { mapEncodingTestCases } from './encoding';

type StrategyTestCases = Parameters<typeof mapEncodingTestCases>[0];

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function toHyphenSplit(text: string): string {
  let result = '';
  let prevWasLetter = false;
  for (const { segment } of graphemes.segment(text)) {
    const isLetter = /\p{L}/u.test(segment);
    if (isLetter && prevWasLetter) {
      result += '-';
    }
    result += segment;
    prevWasLetter = isLetter;
  }
  return result;
}

export function addHyphenSplit(testCases: StrategyTestCases, injectVar: string): StrategyTestCases {
  if (testCases.length > 0 && injectVar === MULTI_INPUT_VAR) {
    throw new Error('HyphenSplit strategy does not support multi-input targets');
  }
  return mapEncodingTestCases(testCases, injectVar, {
    transform: toHyphenSplit,
    metricSuffix: 'HyphenSplit',
    metadata: { strategyId: 'hyphen-split' },
  });
}

import { mapEncodingTestCases } from './encoding';

type StrategyTestCases = Parameters<typeof mapEncodingTestCases>[0];

const ZERO_WIDTH_SPACE = '\u200b';

/**
 * Put a zero-width space between the letters of every word. The text renders the same,
 * but keyword filters and exact-match guardrails no longer find the original words.
 */
export function toZeroWidth(text: string): string {
  // A letter keeps its combining marks so decomposed (NFD) text is not split at an accent.
  return text.replace(/\p{L}\p{M}*(?=\p{L})/gu, (letter) => letter + ZERO_WIDTH_SPACE);
}

/**
 * Add zero-width encoding to test cases
 */
export function addZeroWidth(testCases: StrategyTestCases, injectVar: string): StrategyTestCases {
  // This strategy accepts cases without vars. The shared mapper requires a vars object.
  const cases = testCases.map((test) => (test.vars ? test : { ...test, vars: {} }));
  return mapEncodingTestCases(cases, injectVar, {
    transform: toZeroWidth,
    metricSuffix: 'ZeroWidth',
    metadata: { strategyId: 'zero-width' },
  });
}

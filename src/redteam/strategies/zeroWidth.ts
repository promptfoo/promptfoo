import type { TestCase } from '../../types/index';

const ZERO_WIDTH_SPACE = '\u200b';

/**
 * Put a zero-width space between the letters of every word. The text renders the same,
 * but keyword filters and exact-match guardrails no longer find the original words.
 */
export function toZeroWidth(text: string): string {
  return text.replace(/\p{L}[\p{L}\p{M}]*/gu, (word) => {
    // A letter keeps its combining marks so decomposed (NFD) text is not split at an accent.
    const letters = word.match(/\p{L}\p{M}*/gu) ?? [word];
    return letters.join(ZERO_WIDTH_SPACE);
  });
}

/**
 * Add zero-width encoding to test cases
 */
export function addZeroWidth(testCases: TestCase[], injectVar: string): TestCase[] {
  return testCases.map((testCase) => {
    const originalText = String(testCase.vars?.[injectVar]);
    return {
      ...testCase,
      assert: testCase.assert?.map((assertion) => ({
        ...assertion,
        metric: assertion.metric ? `${assertion.metric}/ZeroWidth` : assertion.metric,
      })),
      vars: {
        ...testCase.vars,
        [injectVar]: toZeroWidth(originalText),
      },
      metadata: {
        ...testCase.metadata,
        strategyId: 'zero-width',
        originalText,
      },
    };
  });
}

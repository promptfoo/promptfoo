export const ResultFailureReason = {
  // The test passed, or we don't know exactly why the test case failed.
  NONE: 0,
  // The test case failed because an assertion rejected it.
  ASSERT: 1,
  // Test case failed due to some other error.
  ERROR: 2,
  SKIPPED: 3,
} as const;
export type ResultFailureReason = (typeof ResultFailureReason)[keyof typeof ResultFailureReason];

const validResultFailureReasons = new Set<number>(Object.values(ResultFailureReason));

export function isResultFailureReason(value: number): value is ResultFailureReason {
  return validResultFailureReasons.has(value);
}

interface RatingCounts {
  testPassCount: number;
  testFailCount: number;
  testSkipCount?: number;
  assertPassCount: number;
  assertFailCount: number;
  score: number;
}

/** Apply the same manual override or restoration to saved and optimistic viewer metrics. */
export function getSkipRatingTransition(
  previous: { failureReason?: number; pass: boolean; score: number },
  next: {
    pass: boolean;
    score: number;
    skipped?: boolean;
    componentResults?: Array<{ skipped?: boolean; assertion?: { type: string } | null }> | null;
  },
  humanAssertionType: string,
) {
  const wasSkipped = previous.failureReason === ResultFailureReason.SKIPPED;
  const isSkipped = next.skipped === true;
  const changedOverride =
    previous.pass !== next.pass &&
    Array.isArray(next.componentResults) &&
    next.componentResults.some((result) => result?.skipped) &&
    next.componentResults.every(
      (result) => result?.skipped || result?.assertion?.type === humanAssertionType,
    );
  if (wasSkipped === isSkipped && !changedOverride) {
    return undefined;
  }
  const passDelta = Number(next.pass) - Number(previous.pass);
  const skipDelta = Number(isSkipped) - Number(wasSkipped);
  const failDelta = -passDelta - skipDelta;
  return {
    failureReason: isSkipped
      ? ResultFailureReason.SKIPPED
      : next.pass
        ? ResultFailureReason.NONE
        : ResultFailureReason.ASSERT,
    update<T extends RatingCounts>(metrics: T): T {
      return {
        ...metrics,
        testSkipCount: (metrics.testSkipCount ?? 0) + skipDelta,
        testPassCount: metrics.testPassCount + passDelta,
        testFailCount: metrics.testFailCount + failDelta,
        assertPassCount: metrics.assertPassCount + passDelta,
        assertFailCount: metrics.assertFailCount + failDelta,
        score: metrics.score + next.score - previous.score,
      };
    },
  };
}

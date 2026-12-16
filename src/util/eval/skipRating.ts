import { HUMAN_ASSERTION_TYPE } from '../../providers/constants';
import { ResultFailureReason } from '../../types/results';

import type { GradingResult, PromptMetrics } from '../../types/index';

/** Apply the same manual override or restoration to saved and optimistic viewer metrics. */
export function getSkipRatingTransition(
  previous: { failureReason?: number; pass: boolean; score: number },
  next: GradingResult,
) {
  const wasSkipped = previous.failureReason === ResultFailureReason.SKIPPED;
  const isSkipped = next.skipped === true;
  const changedOverride =
    previous.pass !== next.pass &&
    Array.isArray(next.componentResults) &&
    next.componentResults.some((result) => result?.skipped) &&
    next.componentResults.every(
      (result) => result?.skipped || result?.assertion?.type === HUMAN_ASSERTION_TYPE,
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
    update(metrics: PromptMetrics): PromptMetrics {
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

import { ResultFailureReason } from '../../types/results';
import {
  accumulateGradingTokenUsage,
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../tokenUsageUtils';

import type { EvaluateResult, PromptMetrics } from '../../types/index';

export function createDefaultPromptMetrics(): PromptMetrics {
  return {
    score: 0,
    testPassCount: 0,
    testFailCount: 0,
    testErrorCount: 0,
    testCacheHitCount: 0,
    assertPassCount: 0,
    assertFailCount: 0,
    totalLatencyMs: 0,
    tokenUsage: createEmptyTokenUsage(),
    namedScores: {},
    namedScoresCount: {},
    namedScoreWeights: {},
    cost: 0,
  };
}

export function isErrorResult(row: { failureReason: number }) {
  return row.failureReason === ResultFailureReason.ERROR;
}

export function updatePromptResultCounts(
  metrics: PromptMetrics,
  row: Pick<EvaluateResult, 'success' | 'failureReason' | 'response'>,
) {
  metrics.testPassCount += row.success ? 1 : 0;
  if (!row.success) {
    if (isErrorResult(row)) {
      metrics.testErrorCount += 1;
    } else {
      metrics.testFailCount += 1;
    }
  }
  if (row.response?.cached) {
    metrics.testCacheHitCount = (metrics.testCacheHitCount ?? 0) + 1;
  }
}

/** Shared by live evaluation and reconstruction of metrics from persisted rows. */
export function updatePromptMetrics(
  metrics: PromptMetrics,
  row: Pick<
    EvaluateResult,
    | 'success'
    | 'failureReason'
    | 'response'
    | 'score'
    | 'latencyMs'
    | 'cost'
    | 'incurredCost'
    | 'gradingResult'
  >,
) {
  updatePromptResultCounts(metrics, row);
  metrics.score += row.score ?? 0;
  metrics.totalLatencyMs += row.latencyMs || 0;
  const { response, gradingResult } = row;
  const incurredCost =
    row.incurredCost ?? response?.incurredCost ?? (response?.cached ? 0 : undefined);
  if (incurredCost !== undefined || metrics.incurredCost !== undefined) {
    metrics.incurredCost = (metrics.incurredCost ?? metrics.cost) + (incurredCost ?? row.cost ?? 0);
  }
  metrics.cost += row.cost || 0;

  // A response still counts as a request when the provider omits token counts.
  accumulateResponseTokenUsage(metrics.tokenUsage, response);
  if (gradingResult?.tokensUsed) {
    accumulateGradingTokenUsage(metrics.tokenUsage, gradingResult.tokensUsed, {
      cached: gradingResult.metadata?.cachedResponse,
    });
  }
  for (const grade of gradingResult?.componentResults ?? []) {
    if (grade?.pass) {
      metrics.assertPassCount++;
    } else if (grade) {
      metrics.assertFailCount++;
    }
  }
}

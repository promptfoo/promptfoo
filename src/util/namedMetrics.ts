import { renderMetricName } from '../assertions/index';

import type { EvaluateResult, PromptMetrics } from '../types/index';

export function accumulateNamedMetrics(
  metrics: PromptMetrics,
  row: Pick<EvaluateResult, 'namedScores' | 'gradingResult' | 'testCase'>,
): void {
  const entries = Object.entries(row.namedScores ?? {});
  if (entries.length === 0) {
    return;
  }

  const counts = new Map<string, number>();
  const vars = row.testCase?.vars ?? {};
  for (const { assertion } of row.gradingResult?.componentResults ?? []) {
    const key = renderMetricName(assertion?.metric, vars);
    if (key !== undefined) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  // Legacy rows store sums. Undo averaging only for metrics with an explicit weight.
  const weights = row.gradingResult?.namedScoreWeights ?? {};
  metrics.namedScoreWeights ??= {};
  for (const [key, value] of entries) {
    const count = counts.get(key) ?? 1;
    const weighted = Object.hasOwn(weights, key);
    const weight = weighted ? (weights[key] ?? 0) : count;
    metrics.namedScores[key] =
      (metrics.namedScores[key] ?? 0) + (weighted ? value * weight : value);
    metrics.namedScoresCount[key] = (metrics.namedScoresCount[key] ?? 0) + count;
    metrics.namedScoreWeights[key] = (metrics.namedScoreWeights[key] ?? 0) + weight;
  }
}

export function backfillNamedScoreWeights(accumulator: PromptMetrics): void {
  accumulator.namedScoreWeights ||= {};

  for (const [metricName, assertionCount] of Object.entries(accumulator.namedScoresCount)) {
    if (!Object.hasOwn(accumulator.namedScoreWeights, metricName)) {
      accumulator.namedScoreWeights[metricName] = assertionCount;
    }
  }
}

import { renderMetricName } from '../assertions/index';

import type { GradingResult, Vars } from '../types/index';

export interface NamedMetricAccumulator {
  namedScores: Record<string, number>;
  namedScoresCount: Record<string, number>;
  namedScoreWeights?: Record<string, number>;
}

export function accumulateNamedMetrics(
  accumulator: NamedMetricAccumulator,
  {
    namedScores,
    gradingResult,
    testVars = {},
  }: {
    namedScores: Record<string, number>;
    gradingResult: GradingResult | null | undefined;
    testVars?: Vars;
  },
): void {
  const entries = Object.entries(namedScores);
  if (entries.length === 0) {
    return;
  }

  // As before, count indexed grades and skip holes left by a custom scoring function.
  const components = gradingResult?.componentResults ?? [];
  const assertionCounts = components.reduce((counts, component) => {
    const metric = renderMetricName(component.assertion?.metric, testVars);
    if (metric !== undefined) {
      counts.set(metric, (counts.get(metric) ?? 0) + 1);
    }
    return counts;
  }, new Map<string, number>());

  const namedScoreWeights = gradingResult?.namedScoreWeights;
  accumulator.namedScoreWeights ||= {};
  for (const [metricName, metricValue] of entries) {
    const assertionCount = assertionCounts.get(metricName) ?? 1;
    const hasNamedScoreWeight = Object.prototype.hasOwnProperty.call(
      namedScoreWeights ?? {},
      metricName,
    );
    const metricWeightTotal = hasNamedScoreWeight
      ? (namedScoreWeights?.[metricName] ?? 0)
      : assertionCount;
    const weightedScoreTotal = hasNamedScoreWeight ? metricValue * metricWeightTotal : metricValue;

    accumulator.namedScores[metricName] =
      (accumulator.namedScores[metricName] ?? 0) + weightedScoreTotal;
    accumulator.namedScoresCount[metricName] =
      (accumulator.namedScoresCount[metricName] ?? 0) + assertionCount;
    accumulator.namedScoreWeights[metricName] =
      (accumulator.namedScoreWeights[metricName] ?? 0) + metricWeightTotal;
  }
}

export function backfillNamedScoreWeights(accumulator: NamedMetricAccumulator): void {
  accumulator.namedScoreWeights ||= {};

  for (const [metricName, assertionCount] of Object.entries(accumulator.namedScoresCount)) {
    if (!Object.prototype.hasOwnProperty.call(accumulator.namedScoreWeights, metricName)) {
      accumulator.namedScoreWeights[metricName] = assertionCount;
    }
  }
}

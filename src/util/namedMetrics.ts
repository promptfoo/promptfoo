import { renderMetricName } from '../assertions/index';

import type { EvaluateResult, PromptMetrics } from '../types/index';

export function accumulateNamedMetric(
  accumulator: PromptMetrics,
  row: Pick<EvaluateResult, 'gradingResult' | 'testCase'>,
  metricName: string,
  metricValue: number,
): void {
  const { gradingResult, testCase } = row;
  const testVars = testCase?.vars || {};
  const contributingAssertions =
    gradingResult?.componentResults?.reduce((count, componentResult) => {
      const renderedMetric = renderMetricName(componentResult.assertion?.metric, testVars);
      return renderedMetric === metricName ? count + 1 : count;
    }, 0) ?? 0;

  const assertionCount = contributingAssertions > 0 ? contributingAssertions : 1;

  // Legacy rows store sums. Undo averaging only for metrics with an explicit weight.
  const namedScoreWeights = gradingResult?.namedScoreWeights;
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

  accumulator.namedScoreWeights ||= {};
  accumulator.namedScoreWeights[metricName] =
    (accumulator.namedScoreWeights[metricName] ?? 0) + metricWeightTotal;
}

export function backfillNamedScoreWeights(accumulator: PromptMetrics): void {
  accumulator.namedScoreWeights ||= {};

  for (const [metricName, assertionCount] of Object.entries(accumulator.namedScoresCount)) {
    if (!Object.prototype.hasOwnProperty.call(accumulator.namedScoreWeights, metricName)) {
      accumulator.namedScoreWeights[metricName] = assertionCount;
    }
  }
}

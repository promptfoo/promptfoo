import { renderMetricName } from '../assertions/index';

import type { GradingResult, NunjucksFilterMap, Vars } from '../types/index';

export interface NamedMetricAccumulator {
  namedScores: Record<string, number>;
  namedScoresCount: Record<string, number>;
  namedScoreWeights?: Record<string, number>;
}

function getContributingAssertionCount(
  gradingResult: GradingResult | null | undefined,
  metricName: string,
  testVars: Vars,
  nunjucksFilters?: NunjucksFilterMap,
): number {
  const counts = gradingResult?.metadata?.namedMetricCounts;
  if (
    counts &&
    Object.hasOwn(counts, metricName) &&
    Number.isSafeInteger(counts[metricName]) &&
    counts[metricName] > 0
  ) {
    return counts[metricName];
  }

  // Older saved rows only have the individual assertions. A sparse entry
  // left by custom scoring becomes null after a JSON round trip.
  const count = gradingResult?.componentResults?.reduce((total, component) => {
    const metric = renderMetricName(component?.assertion?.metric, testVars, nunjucksFilters);
    return total + Number(metric === metricName);
  }, 0);
  return count || 1;
}

export function accumulateNamedMetric(
  accumulator: NamedMetricAccumulator,
  {
    metricName,
    metricValue,
    gradingResult,
    testVars = {},
    nunjucksFilters,
  }: {
    metricName: string;
    metricValue: number;
    gradingResult: GradingResult | null | undefined;
    testVars?: Vars;
    nunjucksFilters?: NunjucksFilterMap;
  },
): void {
  const assertionCount = getContributingAssertionCount(
    gradingResult,
    metricName,
    testVars,
    nunjucksFilters,
  );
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

export function backfillNamedScoreWeights(accumulator: NamedMetricAccumulator): void {
  accumulator.namedScoreWeights ||= {};

  for (const [metricName, assertionCount] of Object.entries(accumulator.namedScoresCount)) {
    if (!Object.prototype.hasOwnProperty.call(accumulator.namedScoreWeights, metricName)) {
      accumulator.namedScoreWeights[metricName] = assertionCount;
    }
  }
}

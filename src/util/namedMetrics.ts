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
  const components = gradingResult?.componentResults ?? [];
  let count = 0;
  for (let index = 0; index < components.length; index++) {
    const component = components[index];
    // Custom scoring can leave gaps in the component array.
    if (!component) {
      continue;
    }
    const set = component.metadata?.assertionSet;
    const metric = component.assertion?.metric ?? set?.metric;
    if (renderMetricName(metric, testVars, nunjucksFilters) !== metricName) {
      continue;
    }
    count++;
    // A set contributes its own score instead of any child with the same metric.
    // AssertionsResult appends the flattened children immediately after the parent.
    if (set) {
      index += component.componentResults?.length ?? 0;
    }
  }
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

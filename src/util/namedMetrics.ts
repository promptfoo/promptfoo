import { renderMetricName } from '../assertions/index';

import type { GradingResult, Vars } from '../types/index';

export interface NamedMetricAccumulator {
  namedScores: Record<string, number>;
  namedScoresCount: Record<string, number>;
  namedScoreWeights?: Record<string, number>;
}

// Metric names are user data, including "constructor" and "__proto__". Restored
// prompt metrics are plain objects even if the original used a null prototype.
function addMetric(totals: Record<string, number>, name: string, value: number) {
  if (Object.hasOwn(totals, name)) {
    totals[name] = (totals[name] ?? 0) + value;
  } else {
    Object.defineProperty(totals, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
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

  const namedScoreWeights = gradingResult?.namedScoreWeights ?? {};
  accumulator.namedScoreWeights ||= {};
  for (const [metricName, metricValue] of entries) {
    const assertionCount = assertionCounts.get(metricName) ?? 1;
    const hasNamedScoreWeight = Object.hasOwn(namedScoreWeights, metricName);
    const metricWeightTotal = hasNamedScoreWeight
      ? (namedScoreWeights[metricName] ?? 0)
      : assertionCount;
    const weightedScoreTotal = hasNamedScoreWeight ? metricValue * metricWeightTotal : metricValue;

    addMetric(accumulator.namedScores, metricName, weightedScoreTotal);
    addMetric(accumulator.namedScoresCount, metricName, assertionCount);
    addMetric(accumulator.namedScoreWeights, metricName, metricWeightTotal);
  }
}

export function backfillNamedScoreWeights(accumulator: NamedMetricAccumulator): void {
  accumulator.namedScoreWeights ||= {};

  for (const [metricName, assertionCount] of Object.entries(accumulator.namedScoresCount)) {
    if (!Object.hasOwn(accumulator.namedScoreWeights, metricName)) {
      addMetric(accumulator.namedScoreWeights, metricName, assertionCount);
    }
  }
}

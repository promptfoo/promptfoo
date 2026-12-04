// Confusion matrix and calibration summary over an eval's `classifier`
// assertions. Structurally typed, like repeatStability, so this module does
// not add another dependency on the result contracts solely for projections.
//
// A classifier assertion's grading provider returns a full score
// distribution for each class, but the grading result historically kept
// only the expected class's score. The matcher now retains the distribution
// in grading result metadata (`metadata.classification`); without it the
// classifier's predicted class is unrecoverable and no confusion matrix or
// calibration quantity can be computed from stored results. Assertions
// graded before that retention, and grader failures, which return no
// distribution, are counted as excluded rather than silently dropped.
// A retained map counts as a distribution only when its scores sum to 1
// within the tolerance the repo's own decision providers apply (see the
// constant below): the per label sigmoid scores of a multi label model,
// and any other score map that does not sum to 1, are not probability
// distributions, so assertions carrying them are counted as excluded
// instead of being scored as if the scores were probabilities.

export const GRADER_CALIBRATION_BIN_COUNT = 10;

// A retained score map is treated as a probability distribution only when
// its scores sum to 1 within this tolerance: the same bound the OpenAI
// decisions provider applies before accepting a score map as a
// distribution (DISTRIBUTION_TOLERANCE, src/providers/openai/decisions.ts).
const DISTRIBUTION_SUM_TOLERANCE = 0.01 + 1e-12;

interface GraderCalibrationBin {
  index: number;
  lower: number;
  upper: number;
  count: number;
  meanConfidence?: number;
  accuracy?: number;
}

interface GraderCalibrationClassStats {
  label: string;
  support: number;
  predicted: number;
  truePositives: number;
  precision?: number;
  recall?: number;
  f1?: number;
}

interface GraderCalibrationSummary {
  scoredAssertions: number;
  excludedAssertions: number;
  labels: string[];
  confusionMatrix: Record<string, Record<string, number>>;
  perClass: GraderCalibrationClassStats[];
  accuracy: number;
  brierScore: number;
  expectedCalibrationError: number;
  bins: GraderCalibrationBin[];
}

interface GraderCalibrationGradingResult {
  assertion?: { type?: string; value?: unknown };
  metadata?: {
    classification?: Record<string, number>;
    renderedAssertionValue?: string;
  };
  componentResults?: GraderCalibrationGradingResult[] | null;
  pass?: boolean;
  score?: number;
  reason?: string;
  tokensUsed?: unknown;
  namedScores?: Record<string, number> | null;
}

// Deterministic serialization for content comparison: object keys are
// sorted so the result does not depend on property order, which object
// spreads and JSON round-trips do not guarantee. Cycles (which JSON
// storage would reject anyway) serialize as a marker instead of recursing.
function stableStringify(value: unknown, seen = new Set<object>()): string {
  if (value === undefined) {
    return 'undefined';
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'undefined';
  }
  if (seen.has(value)) {
    return '"[Circular]"';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableStringify(item, seen)).join(',')}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key], seen)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

// A canonical identity for one classifier occurrence in a grading result
// tree. AssertionsResult.testResult() flattens nested component results, so
// a classifier inside an assert-set appears twice in one tree: once as the
// assert-set's own child and once as a shallow copy in the parent's
// component list. The copy shares every field with the original, so a stable
// serialization of the node's own fields (excluding its children)
// identifies both occurrences as one. The identity is content-based, not
// object identity: persisted results round-trip through JSON, which breaks
// the shared references the in-memory tree has.
function classifierOccurrenceKey(component: GraderCalibrationGradingResult): string {
  return stableStringify({
    assertion: component.assertion,
    metadata: component.metadata,
    pass: component.pass,
    score: component.score,
    reason: component.reason,
    tokensUsed: component.tokensUsed,
    namedScores: component.namedScores,
  });
}

interface GraderCalibrationResult {
  gradingResult?: GraderCalibrationGradingResult | null;
}

interface ScoredAssertion {
  expected: string;
  predicted: string;
  confidence: number;
  correct: boolean;
  brier: number;
}

function getExpectedLabel(component: GraderCalibrationGradingResult): string | undefined {
  // runAssertions records the rendered value in metadata when it differs from
  // the configured template; otherwise the configured value is the rendered
  // one. Anything else (no value, a value that is not a string, or an
  // `undefined` expected, which matches any classification) has no expected
  // label.
  const rendered = component.metadata?.renderedAssertionValue;
  if (typeof rendered === 'string') {
    // An explicitly empty rendered string means the template rendered to
    // nothing: there is no expected class. Do not fall back to the template,
    // whose literal text (e.g. '{{label}}') is not a class.
    return rendered.length > 0 ? rendered : undefined;
  }
  const value = component.assertion?.value;
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  return undefined;
}

function scoreComponent(component: GraderCalibrationGradingResult): ScoredAssertion | undefined {
  const distribution = component.metadata?.classification;
  if (!distribution || typeof distribution !== 'object') {
    return undefined;
  }
  const entries = Object.entries(distribution);
  if (entries.length === 0) {
    return undefined;
  }
  // The quantities below are only defined for a probability distribution.
  // A provider returning scores outside [0, 1] (or scores that are not
  // finite) is
  // not one; neither is a score map whose scores do not sum to 1 within
  // DISTRIBUTION_SUM_TOLERANCE, such as the per label sigmoid scores of a
  // multi label model. Exclude the assertion rather than renormalize
  // silently.
  let scoreSum = 0;
  for (const [, value] of entries) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      return undefined;
    }
    scoreSum += value;
  }
  if (Math.abs(scoreSum - 1) > DISTRIBUTION_SUM_TOLERANCE) {
    return undefined;
  }
  const expected = getExpectedLabel(component);
  if (expected === undefined) {
    return undefined;
  }

  // Predicted class is the argmax; ties go to the first label in the
  // distribution's key order.
  let predicted = entries[0][0];
  let confidence = entries[0][1];
  for (const [label, value] of entries) {
    if (value > confidence) {
      predicted = label;
      confidence = value;
    }
  }

  // Multiclass Brier score over the union of the distribution's labels and
  // the expected label: sum_k (p_k - o_k)^2, where o_k is 1 for the expected
  // label and 0 otherwise, and an expected label missing from the
  // distribution has p = 0.
  let brier = 0;
  let expectedInDistribution = false;
  for (const [label, value] of entries) {
    const outcome = label === expected ? 1 : 0;
    if (label === expected) {
      expectedInDistribution = true;
    }
    brier += (value - outcome) ** 2;
  }
  if (!expectedInDistribution) {
    brier += 1;
  }

  return { expected, predicted, confidence, correct: predicted === expected, brier };
}

export class GraderCalibrationCalculator {
  private scored: ScoredAssertion[] = [];
  private excluded = 0;

  addResults(results: Iterable<GraderCalibrationResult>): void {
    for (const result of results) {
      this.addResult(result);
    }
  }

  addResult(result: GraderCalibrationResult): void {
    if (!result.gradingResult) {
      return;
    }
    // Component results can nest (e.g. assert-set); walk the whole tree with
    // a visited set, as repeatStability does for its cached response check.
    const pending = [result.gradingResult];
    const visited = new Set<GraderCalibrationGradingResult>();
    // One canonical occurrence per classifier per result: the flattened
    // copy AssertionsResult.testResult() emits next to the assert-set node
    // must not be scored (or counted as excluded) a second time. The
    // dedup set is per result, not per calculator: the same assertion
    // legitimately recurs across the eval's other results.
    const seenClassifiers = new Set<string>();
    for (let index = 0; index < pending.length; index++) {
      const node = pending[index];
      if (!node || typeof node !== 'object' || visited.has(node)) {
        continue;
      }
      visited.add(node);
      const type = node.assertion?.type;
      if (type === 'classifier' || type === 'not-classifier') {
        const occurrenceKey = classifierOccurrenceKey(node);
        if (!seenClassifiers.has(occurrenceKey)) {
          seenClassifiers.add(occurrenceKey);
          // Inverse assertions are excluded: their retained distribution is
          // over the original expected class, so neither the predicted class
          // nor the outcome has the meaning the aggregates assume.
          const scoredAssertion = type === 'classifier' ? scoreComponent(node) : undefined;
          if (scoredAssertion) {
            this.scored.push(scoredAssertion);
          } else {
            this.excluded++;
          }
        }
        // Otherwise this is the duplicate occurrence of an assertion already
        // visited in this result; skip it without scoring or excluding it again.
      }
      const components = node.componentResults;
      if (Array.isArray(components)) {
        for (let childIndex = 0; childIndex < components.length; childIndex++) {
          pending.push(components[childIndex]);
        }
      }
    }
  }

  getSummary(): GraderCalibrationSummary | undefined {
    if (this.scored.length === 0) {
      return undefined;
    }
    const total = this.scored.length;

    const labelSet = new Set<string>();
    for (const item of this.scored) {
      labelSet.add(item.expected);
      labelSet.add(item.predicted);
    }
    const labels = Array.from(labelSet).sort();

    // Labels are provider defined strings, so the matrix is built with
    // Object.fromEntries: a plain assignment such as
    // `confusionMatrix['__proto__'] = {}` would set the object's
    // prototype instead of creating the label's row, and the row would
    // silently vanish from the summary. Object.fromEntries creates an
    // own property for every label, including '__proto__'.
    const confusionMatrix: Record<string, Record<string, number>> = Object.fromEntries(
      labels.map((label) => [
        label,
        Object.fromEntries(labels.map((predictedLabel) => [predictedLabel, 0])),
      ]),
    );
    const classStats = new Map<
      string,
      { support: number; predicted: number; truePositives: number }
    >();
    for (const label of labels) {
      classStats.set(label, { support: 0, predicted: 0, truePositives: 0 });
    }

    const binCounts = new Array<number>(GRADER_CALIBRATION_BIN_COUNT).fill(0);
    const binCorrect = new Array<number>(GRADER_CALIBRATION_BIN_COUNT).fill(0);
    const binConfidence = new Array<number>(GRADER_CALIBRATION_BIN_COUNT).fill(0);
    let correctTotal = 0;
    let brierTotal = 0;

    for (const item of this.scored) {
      confusionMatrix[item.expected][item.predicted]++;
      const expectedStats = classStats.get(item.expected)!;
      expectedStats.support++;
      const predictedStats = classStats.get(item.predicted)!;
      predictedStats.predicted++;
      if (item.correct) {
        predictedStats.truePositives++;
        correctTotal++;
      }
      brierTotal += item.brier;

      // Bin m holds [m / binCount, (m + 1) / binCount); the final bin
      // also holds a confidence of exactly 1.0.
      const binIndex = Math.min(
        Math.floor(item.confidence * GRADER_CALIBRATION_BIN_COUNT),
        GRADER_CALIBRATION_BIN_COUNT - 1,
      );
      binCounts[binIndex]++;
      binConfidence[binIndex] += item.confidence;
      if (item.correct) {
        binCorrect[binIndex]++;
      }
    }

    const perClass: GraderCalibrationClassStats[] = labels.map((label) => {
      const stats = classStats.get(label)!;
      const precision = stats.predicted > 0 ? stats.truePositives / stats.predicted : undefined;
      const recall = stats.support > 0 ? stats.truePositives / stats.support : undefined;
      const f1 =
        precision !== undefined && recall !== undefined && precision + recall > 0
          ? (2 * precision * recall) / (precision + recall)
          : undefined;
      return {
        label,
        support: stats.support,
        predicted: stats.predicted,
        truePositives: stats.truePositives,
        ...(precision !== undefined && { precision }),
        ...(recall !== undefined && { recall }),
        ...(f1 !== undefined && { f1 }),
      };
    });

    let expectedCalibrationError = 0;
    const bins: GraderCalibrationBin[] = binCounts.map((count, index) => {
      const bin: GraderCalibrationBin = {
        index,
        lower: index / GRADER_CALIBRATION_BIN_COUNT,
        upper: (index + 1) / GRADER_CALIBRATION_BIN_COUNT,
        count,
      };
      if (count > 0) {
        bin.meanConfidence = binConfidence[index] / count;
        bin.accuracy = binCorrect[index] / count;
        expectedCalibrationError += (count / total) * Math.abs(bin.accuracy - bin.meanConfidence);
      }
      return bin;
    });

    return {
      scoredAssertions: total,
      excludedAssertions: this.excluded,
      labels,
      confusionMatrix,
      perClass,
      accuracy: correctTotal / total,
      brierScore: brierTotal / total,
      expectedCalibrationError,
      bins,
    };
  }
}

export function calculateGraderCalibration(
  results: Iterable<GraderCalibrationResult>,
): GraderCalibrationSummary | undefined {
  const calculator = new GraderCalibrationCalculator();
  calculator.addResults(results);
  return calculator.getSummary();
}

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
    classification?: Record<string, number> | null;
    renderedAssertionValue?: string;
  } | null;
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
// The traversal is iterative, so the key stays lossless at any depth:
// a recursive serializer capped the depth with a marker, and two
// subtrees differing only below that cap then shared a key, which made
// a canonical branch look like a flattened copy of its own child.
function stableStringify(value: unknown): string {
  const parts: string[] = [];
  const seen = new Set<object>();
  type Task =
    | { kind: 'value'; value: unknown }
    | { kind: 'text'; text: string }
    | { kind: 'exit'; object: object };
  const stack: Task[] = [{ kind: 'value', value }];
  while (stack.length > 0) {
    const task = stack.pop()!;
    if (task.kind === 'text') {
      parts.push(task.text);
      continue;
    }
    if (task.kind === 'exit') {
      seen.delete(task.object);
      continue;
    }
    const current = task.value;
    if (current === undefined) {
      parts.push('undefined');
      continue;
    }
    if (current === null || typeof current !== 'object') {
      parts.push(JSON.stringify(current) ?? 'undefined');
      continue;
    }
    if (seen.has(current)) {
      parts.push('"[Circular]"');
      continue;
    }
    seen.add(current);
    if (Array.isArray(current)) {
      stack.push({ kind: 'exit', object: current });
      stack.push({ kind: 'text', text: ']' });
      for (let i = current.length - 1; i >= 0; i--) {
        stack.push({ kind: 'value', value: current[i] });
        if (i > 0) {
          stack.push({ kind: 'text', text: ',' });
        }
      }
      stack.push({ kind: 'text', text: '[' });
      continue;
    }
    const record = current as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    stack.push({ kind: 'exit', object: current });
    stack.push({ kind: 'text', text: '}' });
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i];
      stack.push({ kind: 'value', value: record[key] });
      stack.push({ kind: 'text', text: `${JSON.stringify(key)}:` });
      if (i > 0) {
        stack.push({ kind: 'text', text: ',' });
      }
    }
    stack.push({ kind: 'text', text: '{' });
  }
  return parts.join('');
}

// A content key for one component result, built from the node's own
// fields and its whole subtree. AssertionsResult.testResult() flattens
// nested component results, so a classifier inside an assert-set appears
// twice in one tree: once as the assert-set's own child and once as a
// shallow copy in the list that holds the assert-set. The copy shares
// every field with the original, so this key matches the two occurrences.
// The key is content based, not object identity: persisted results
// round-trip through JSON, which breaks the shared references the
// in-memory tree has. The subtree is part of the key because the copy of
// a nested result carries the original's children: a node is only ever
// skipped as a copy when the copy that replaces it scores the same
// subtree. The classification distribution is serialized as its entries,
// not as a sorted map: scoreComponent() breaks ties on the first label
// in the distribution's key order, so two distributions with the same
// scores in a different order predict different labels and must not
// share a key. A classification that is not a record is left as it is:
// null passes the grading result validator and survives JSON
// persistence, and scoreComponent() already counts it as excluded, so
// expanding it here would throw and abort the whole summary. The same
// holds for the metadata container itself: a null metadata passes the
// grading result validator too, so it is treated as absent rather than
// dereferenced.
// Only the calibration-relevant metadata fields enter the key: the
// classification distribution and the rendered assertion value. A saved
// custom grader component can carry arbitrary JSON in metadata, nested
// far deeper than the recursion limit, and serializing all of it made
// the optional calibration calculation reject otherwise valid saved-eval
// summaries with a RangeError even when the eval held no classifier
// assertions at all.
function componentOccurrenceKey(component: GraderCalibrationGradingResult): string {
  const classification = component.metadata?.classification;
  const metadata =
    component.metadata === undefined || component.metadata === null
      ? undefined
      : {
          ...(classification !== undefined &&
            classification !== null &&
            typeof classification === 'object' && {
              classification: Object.entries(classification),
            }),
          ...(typeof component.metadata.renderedAssertionValue === 'string' && {
            renderedAssertionValue: component.metadata.renderedAssertionValue,
          }),
        };
  return stableStringify({
    assertion: component.assertion,
    metadata,
    pass: component.pass,
    score: component.score,
    reason: component.reason,
    tokensUsed: component.tokensUsed,
    namedScores: component.namedScores,
    componentResults: component.componentResults,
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

function getExpectedLabel(
  component: GraderCalibrationGradingResult,
  assertion?: GraderCalibrationGradingResult['assertion'],
): string | undefined {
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
  const value = assertion?.value;
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  return undefined;
}

function scoreComponent(
  component: GraderCalibrationGradingResult,
  assertion?: GraderCalibrationGradingResult['assertion'],
): ScoredAssertion | undefined {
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
  const expected = getExpectedLabel(component, assertion);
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
    // Component results can nest (e.g. assert-set); walk the whole tree, as
    // repeatStability does for its cached response check. The visited set
    // guards shared references in the in-memory tree, which JSON storage
    // would break up anyway.
    const visited = new Set<GraderCalibrationGradingResult>();
    this.visitComponent(result.gradingResult, visited);
  }

  // Scores one genuine occurrence of an assertion: classifier assertions
  // are scored, and classifier assertions that cannot be scored, along
  // with inverse assertions, are counted as excluded.
  private scoreComponentResult(
    node: GraderCalibrationGradingResult,
    inheritedAssertion?: GraderCalibrationGradingResult['assertion'],
  ): void {
    // A child without its own assertion inherits its parent's, exactly as
    // AssertionsResult.testResult() annotates the flattened copy: without
    // this the copy is skipped as a duplicate while the original is
    // visited unannotated and its valid distribution is ignored.
    const assertion = node.assertion ?? inheritedAssertion;
    const type = assertion?.type;
    if (type !== 'classifier' && type !== 'not-classifier') {
      return;
    }
    // Inverse assertions are excluded: their retained distribution is
    // over the original expected class, so neither the predicted class
    // nor the outcome has the meaning the aggregates assume.
    const scoredAssertion = type === 'classifier' ? scoreComponent(node, assertion) : undefined;
    if (scoredAssertion) {
      this.scored.push(scoredAssertion);
    } else {
      this.excluded++;
    }
  }

  private visitComponent(
    node: GraderCalibrationGradingResult,
    visited: Set<GraderCalibrationGradingResult>,
    inheritedAssertion?: GraderCalibrationGradingResult['assertion'],
  ): void {
    if (!node || typeof node !== 'object' || visited.has(node)) {
      return;
    }
    visited.add(node);
    this.scoreComponentResult(node, inheritedAssertion);
    const components = node.componentResults;
    if (Array.isArray(components)) {
      this.visitComponentList(components, visited, node.assertion ?? inheritedAssertion);
    }
  }

  private visitComponentList(
    components: GraderCalibrationGradingResult[],
    visited: Set<GraderCalibrationGradingResult>,
    inheritedAssertion?: GraderCalibrationGradingResult['assertion'],
  ): void {
    // AssertionsResult.testResult() flattens each nested result into the
    // list that holds it: the nested result is followed by a shallow copy
    // of each of its children, with the parent assertion filled in where a
    // child has none. A copy is a second occurrence of its child, not a
    // separate assertion, so it is skipped here and the original is scored
    // when the nested result is visited. That holds for copies of nested
    // results too: the copy of a group still carries the group's children,
    // so unless it is skipped the classifier inside it is scored twice.
    // The copies are counted by content key for this list only, and only
    // as many occurrences are skipped as copies were emitted: two separate
    // assertions that merely carry the same content are both genuine
    // occurrences and both are scored. The key covers the whole subtree,
    // so a skipped occurrence is always replaced by a copy scoring the
    // same subtree.
    // Quotas are registered only from canonical groups, in list order.
    // testResult() emits a nested result followed by its flattened
    // copies, so a copy is recognized here by a quota an earlier group
    // already registered for it, and it registers nothing from its own
    // children: only one leaf copy was emitted at this level, so a quota
    // from the copy would wrongly skip a separate genuine assertion
    // carrying the same result.
    const flattenedCopies = new Map<string, number>();
    const flattenedCopyComponents = new Set<GraderCalibrationGradingResult>();
    for (const component of components) {
      if (!component || typeof component !== 'object') {
        continue;
      }
      // The key must use the assertion the node is scored with, so an
      // unannotated child matches the flattened copy testResult()
      // emitted for it.
      const key = componentOccurrenceKey({
        ...component,
        assertion: component.assertion ?? inheritedAssertion,
      });
      const copies = flattenedCopies.get(key) ?? 0;
      if (copies > 0) {
        // This occurrence is itself a flattened copy of an earlier group:
        // consume one quota, remember it, and register nothing from it.
        flattenedCopies.set(key, copies - 1);
        flattenedCopyComponents.add(component);
        continue;
      }
      const children = component?.componentResults;
      if (!Array.isArray(children)) {
        continue;
      }
      // A copy is keyed with the assertion the child is scored with:
      // the parent's own, or the one the parent itself inherited.
      const parentAssertion = component?.assertion ?? inheritedAssertion;
      for (const child of children) {
        if (!child || typeof child !== 'object') {
          continue;
        }
        const copy: GraderCalibrationGradingResult = {
          ...child,
          assertion: child.assertion || parentAssertion,
        };
        const copyKey = componentOccurrenceKey(copy);
        flattenedCopies.set(copyKey, (flattenedCopies.get(copyKey) ?? 0) + 1);
      }
    }
    for (const component of components) {
      if (!component || typeof component !== 'object' || visited.has(component)) {
        continue;
      }
      if (flattenedCopyComponents.has(component)) {
        visited.add(component);
        continue;
      }
      // The key must use the assertion the node is scored with, so an
      // unannotated child matches the flattened copy testResult()
      // emitted for it and is skipped exactly once, instead of being
      // skipped as a copy and then visited unannotated and ignored.
      const key = componentOccurrenceKey({
        ...component,
        assertion: component.assertion ?? inheritedAssertion,
      });
      const copies = flattenedCopies.get(key) ?? 0;
      if (copies > 0) {
        flattenedCopies.set(key, copies - 1);
        visited.add(component);
        continue;
      }
      this.visitComponent(component, visited, inheritedAssertion);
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

import { describe, expect, it } from 'vitest';
import { AssertionsResult } from '../../../src/assertions/assertionsResult';
import {
  calculateGraderCalibration,
  GraderCalibrationCalculator,
} from '../../../src/util/eval/graderCalibration';

import type { GradingResult } from '../../../src/types/index';

interface TestComponent {
  assertion?: { type: string; value?: string };
  metadata?: { classification?: Record<string, number>; renderedAssertionValue?: string };
  componentResults?: TestComponent[];
}

function classifierComponent(
  expected: string | undefined,
  classification: Record<string, number> | undefined,
  type: 'classifier' | 'not-classifier' = 'classifier',
): TestComponent {
  return {
    assertion: { type, ...(expected !== undefined && { value: expected }) },
    ...(classification !== undefined && { metadata: { classification } }),
  };
}

function resultWith(components: TestComponent[]) {
  return { gradingResult: { componentResults: components } };
}

// Fixture computed by hand. Per item: predicted = argmax of the distribution,
// Brier = sum over the distribution's labels (plus the expected label when
// absent) of (p - o)^2 with o = 1 for the expected label.
//   1. expected cat, {cat: 0.8, dog: 0.2}        -> cat,  conf 0.8, correct, Brier 0.04 + 0.04 = 0.08
//   2. expected dog, {cat: 0.6, dog: 0.4}        -> cat,  conf 0.6, wrong,   Brier 0.36 + 0.36 = 0.72
//   3. expected dog, {dog: 0.9, cat: 0.1}        -> dog,  conf 0.9, correct, Brier 0.01 + 0.01 = 0.02
//   4. expected bird, {cat: 0.5, dog: 0.3, bird: 0.2} -> cat, conf 0.5, wrong,
//      Brier 0.25 + 0.09 + 0.64 = 0.98
// Mean Brier = (0.08 + 0.72 + 0.02 + 0.98) / 4 = 0.45. Accuracy = 2 / 4 = 0.5.
// ECE (10 bins): bin 5 {conf 0.5, wrong} -> (1/4) * 0.5 = 0.125;
// bin 6 {conf 0.6, wrong} -> (1/4) * 0.6 = 0.15; bin 8 {conf 0.8, correct}
// -> (1/4) * 0.2 = 0.05; bin 9 {conf 0.9, correct} -> (1/4) * 0.1 = 0.025.
// ECE = 0.125 + 0.15 + 0.05 + 0.025 = 0.35.
const FIXTURE_RESULTS = [
  resultWith([classifierComponent('cat', { cat: 0.8, dog: 0.2 })]),
  resultWith([classifierComponent('dog', { cat: 0.6, dog: 0.4 })]),
  // Item 3 nested inside a wrapper component (assert-set shape) to prove the
  // walk reaches nested component results.
  {
    gradingResult: {
      componentResults: [
        { componentResults: [classifierComponent('dog', { dog: 0.9, cat: 0.1 })] },
      ],
    },
  },
  resultWith([classifierComponent('bird', { cat: 0.5, dog: 0.3, bird: 0.2 })]),
];

// Deterministic work counter. Wall-clock growth ratios flaked
// on every runner class (macOS, Windows, Ubuntu) even with
// warmup, interleaving, fastest-of-three, and midpoint bounds,
// because correct-path superlinear terms (GC, memory bandwidth)
// vary by runner. Counting work instead is exact for the
// counted operations: elements copied into new Maps/Sets and
// inserts into collections of at least 2 entries (the
// constructor fill calls the overridden set/add, so fills
// and later inserts each count once, from the third entry).
// Rebuilding or cloning a collection per candidate copies its
// elements every time, so linear collection work grows with
// the fixture and quadratic collection rebuilds count
// quadratically. Patches are scoped and restored on stop.
// Modules that captured Map/Set before the swap are not
// counted. Work the counter cannot see: array scans, plain for loops,
// recursion, and stringify calls. Array-scan regressions are
// guarded by keyed-lookup structure in the code under test,
// not by this counter; no claim is made for them here.
function startWorkCounter(): () => number {
  let work = 0;
  const threshold = 2;
  const OriginalMap = globalThis.Map;
  const OriginalSet = globalThis.Set;
  class CountingMap<K, V> extends OriginalMap<K, V> {
    static override [Symbol.hasInstance](instance: unknown): boolean {
      return instance instanceof OriginalMap;
    }
    override set(key: K, value: V): this {
      if (this.size >= threshold && !this.has(key)) {
        work++;
      }
      return super.set(key, value);
    }
  }
  class CountingSet<T2> extends OriginalSet<T2> {
    static override [Symbol.hasInstance](instance: unknown): boolean {
      return instance instanceof OriginalSet;
    }
    override add(value: T2): this {
      if (this.size >= threshold && !this.has(value)) {
        work++;
      }
      return super.add(value);
    }
  }
  globalThis.Map = CountingMap as typeof Map;
  globalThis.Set = CountingSet as typeof Set;
  let stopped = false;
  return () => {
    if (!stopped) {
      stopped = true;
      globalThis.Map = OriginalMap;
      globalThis.Set = OriginalSet;
    }
    return work;
  };
}

describe('calculateGraderCalibration', () => {
  it('returns undefined when there are no results or no classifier assertions', () => {
    expect(calculateGraderCalibration([])).toBeUndefined();
    expect(calculateGraderCalibration([{}])).toBeUndefined();
    expect(calculateGraderCalibration([{ gradingResult: null }])).toBeUndefined();
    expect(
      calculateGraderCalibration([
        { gradingResult: { componentResults: [{ assertion: { type: 'equals', value: 'x' } }] } },
      ]),
    ).toBeUndefined();
  });

  it('computes the confusion matrix, per-class stats, Brier score, and ECE by hand', () => {
    const summary = calculateGraderCalibration(FIXTURE_RESULTS);
    expect(summary).toBeDefined();
    expect(summary!.scoredAssertions).toBe(4);
    expect(summary!.excludedAssertions).toBe(0);
    expect(summary!.labels).toEqual(['bird', 'cat', 'dog']);
    expect(summary!.confusionMatrix).toEqual({
      bird: { bird: 0, cat: 1, dog: 0 },
      cat: { bird: 0, cat: 1, dog: 0 },
      dog: { bird: 0, cat: 1, dog: 1 },
    });
    expect(summary!.accuracy).toBeCloseTo(0.5);
    expect(summary!.brierScore).toBeCloseTo(0.45);
    expect(summary!.expectedCalibrationError).toBeCloseTo(0.35);

    const byLabel = Object.fromEntries(summary!.perClass.map((stats) => [stats.label, stats]));
    // bird: never predicted, so precision (and F1) are undefined; recall 0 / 1.
    expect(byLabel.bird).toEqual({
      label: 'bird',
      support: 1,
      predicted: 0,
      truePositives: 0,
      recall: 0,
    });
    // cat: precision 1 / 3, recall 1 / 1, F1 = 2 * (1/3) / (4/3) = 0.5.
    expect(byLabel.cat.support).toBe(1);
    expect(byLabel.cat.predicted).toBe(3);
    expect(byLabel.cat.truePositives).toBe(1);
    expect(byLabel.cat.precision).toBeCloseTo(1 / 3);
    expect(byLabel.cat.recall).toBeCloseTo(1);
    expect(byLabel.cat.f1).toBeCloseTo(0.5);
    // dog: precision 1 / 1, recall 1 / 2, F1 = 2 * 0.5 / 1.5 = 2 / 3.
    expect(byLabel.dog.support).toBe(2);
    expect(byLabel.dog.predicted).toBe(1);
    expect(byLabel.dog.truePositives).toBe(1);
    expect(byLabel.dog.precision).toBeCloseTo(1);
    expect(byLabel.dog.recall).toBeCloseTo(0.5);
    expect(byLabel.dog.f1).toBeCloseTo(2 / 3);

    expect(summary!.bins).toHaveLength(10);
    expect(summary!.bins[5]).toEqual({
      index: 5,
      lower: 0.5,
      upper: 0.6,
      count: 1,
      meanConfidence: 0.5,
      accuracy: 0,
    });
    expect(summary!.bins[9]).toEqual({
      index: 9,
      lower: 0.9,
      upper: 1,
      count: 1,
      meanConfidence: 0.9,
      accuracy: 1,
    });
    expect(summary!.bins[0]).toEqual({ index: 0, lower: 0, upper: 0.1, count: 0 });
  });

  it('5105758785 reports zero F1 when a class has support and predictions but no true positives', () => {
    // Cat is predicted as dog and dog as cat: each class has
    // support 1, predicted 1, and no true positives, so
    // precision and recall are both defined and both zero and
    // F1 is zero, not undefined. A class never predicted or
    // never expected keeps an undefined precision or recall,
    // and its F1 stays undefined.
    const swapped = calculateGraderCalibration([
      resultWith([classifierComponent('cat', { dog: 0.9, cat: 0.1 })]),
      resultWith([classifierComponent('dog', { cat: 0.9, dog: 0.1 })]),
    ]);
    const swappedByLabel = Object.fromEntries(
      swapped!.perClass.map((stats) => [stats.label, stats]),
    );
    expect(swappedByLabel.cat).toEqual({
      label: 'cat',
      support: 1,
      predicted: 1,
      truePositives: 0,
      precision: 0,
      recall: 0,
      f1: 0,
    });
    expect(swappedByLabel.dog).toEqual({
      label: 'dog',
      support: 1,
      predicted: 1,
      truePositives: 0,
      precision: 0,
      recall: 0,
      f1: 0,
    });

    const oneSided = calculateGraderCalibration([
      resultWith([classifierComponent('bird', { cat: 0.9, bird: 0.1 })]),
      resultWith([classifierComponent('cat', { fish: 0.9, cat: 0.1 })]),
    ]);
    const oneSidedByLabel = Object.fromEntries(
      oneSided!.perClass.map((stats) => [stats.label, stats]),
    );
    // bird: never predicted, precision and F1 undefined.
    expect(oneSidedByLabel.bird).not.toHaveProperty('f1');
    expect(oneSidedByLabel.bird).toEqual({
      label: 'bird',
      support: 1,
      predicted: 0,
      truePositives: 0,
      recall: 0,
    });
    // fish: never expected, recall and F1 undefined.
    expect(oneSidedByLabel.fish).not.toHaveProperty('f1');
    expect(oneSidedByLabel.fish).toEqual({
      label: 'fish',
      support: 0,
      predicted: 1,
      truePositives: 0,
      precision: 0,
    });
  });

  it('5070186771 bounds dense confusion matrix allocation for large label sets', () => {
    // Many distinct singleton labels: a dense matrix would hold
    // one cell per label pair, quadratic in the label count for a
    // summary whose observation count is only linear. Above the
    // dense bound the matrix is sparse, holding only the observed
    // cells, with a missing cell reading as zero.
    const results = Array.from({ length: 300 }, (_, index) =>
      resultWith([classifierComponent(`label-${index}`, { [`label-${index}`]: 1 })]),
    );
    const summary = calculateGraderCalibration(results);
    expect(summary!.scoredAssertions).toBe(300);
    expect(summary!.labels).toHaveLength(300);
    expect(summary!.accuracy).toBe(1);
    const cells = Object.values(summary!.confusionMatrix).reduce(
      (total, row) => total + Object.keys(row).length,
      0,
    );
    expect(cells).toBeLessThanOrEqual(300);
    expect(summary!.confusionMatrix['label-7']['label-7']).toBe(1);
    expect(summary!.confusionMatrix['label-7']['label-8']).toBeUndefined();
    expect(summary!.perClass).toHaveLength(300);
  });

  it('counts classifier assertions it cannot score as excluded', () => {
    const summary = calculateGraderCalibration([
      resultWith([
        classifierComponent('cat', { cat: 0.8, dog: 0.2 }),
        // Inverse: the retained distribution is over the original class.
        classifierComponent('cat', { cat: 0.9, dog: 0.1 }, 'not-classifier'),
        // No retained distribution (result graded before retention, or grader failure).
        classifierComponent('cat', undefined),
        { assertion: { type: 'classifier', value: 'cat' }, metadata: {} },
        // Distribution with a score outside [0, 1] is not a probability.
        classifierComponent('cat', { cat: 1.2, dog: 0.1 }),
        // No expected class: matches any classification, so no expected label.
        classifierComponent(undefined, { cat: 0.7, dog: 0.3 }),
      ]),
    ]);
    expect(summary).toBeDefined();
    expect(summary!.scoredAssertions).toBe(1);
    expect(summary!.excludedAssertions).toBe(5);
  });

  it('uses the rendered assertion value as the expected class when present', () => {
    const summary = calculateGraderCalibration([
      {
        gradingResult: {
          componentResults: [
            {
              assertion: { type: 'classifier', value: '{{label}}' },
              metadata: {
                classification: { cat: 0.7, dog: 0.3 },
                renderedAssertionValue: 'cat',
              },
            },
          ],
        },
      },
    ]);
    expect(summary).toBeDefined();
    expect(summary!.scoredAssertions).toBe(1);
    // Labels are the union of expected and predicted labels; 'dog' is
    // neither here, so it does not appear.
    expect(summary!.labels).toEqual(['cat']);
    expect(summary!.accuracy).toBeCloseTo(1);
    // Brier = (0.7 - 1)^2 + (0.3 - 0)^2 = 0.18. ECE: one item at conf 0.7 in
    // bin 7, correct -> |1 - 0.7| = 0.3.
    expect(summary!.brierScore).toBeCloseTo(0.18);
    expect(summary!.expectedCalibrationError).toBeCloseTo(0.3);
    expect(summary!.bins[7].count).toBe(1);
  });

  it('5070790703 keeps the rendered value authoritative over the template', () => {
    // Re-decided in v28 (5111694894): a rendered value
    // beside a classifier assertion is the expected label
    // and is never replaced by the template value merely
    // because that value is in the distribution. Saved
    // results holding script source as the rendered value
    // therefore score that source as the expected label.
    const summary = calculateGraderCalibration([
      {
        gradingResult: {
          componentResults: [
            {
              assertion: { type: 'classifier', value: 'cat' },
              metadata: {
                classification: { cat: 0.8, dog: 0.2 },
                renderedAssertionValue: 'return { pass: true };',
              },
            },
          ],
        },
      },
    ]);
    expect(summary).toBeDefined();
    expect(summary!.scoredAssertions).toBe(1);
    expect(summary!.labels).toEqual(['cat', 'return { pass: true };']);
    expect(summary!.accuracy).toBeCloseTo(0);
    expect(summary!.brierScore).toBeCloseTo(1.68);
  });

  it('5111694894 does not replace a rendered label with the template in the distribution', () => {
    const summary = calculateGraderCalibration([
      {
        gradingResult: {
          componentResults: [
            {
              assertion: { type: 'classifier', value: '{{label}}' },
              metadata: {
                classification: { '{{label}}': 0.9, dog: 0.1 },
                renderedAssertionValue: 'cat',
              },
            },
          ],
        },
      },
    ]);
    expect(summary).toBeDefined();
    expect(summary!.scoredAssertions).toBe(1);
    expect(summary!.accuracy).toBeCloseTo(0);
    expect(summary!.brierScore).toBeCloseTo(1.82);
  });

  it('scores a classifier nested in an assert-set exactly once', async () => {
    // AssertionsResult.testResult() flattens nested component results, so the
    // parent's component list holds both the assert-set node (whose own
    // componentResults are the original children) and a shallow copy of each
    // child. Both occurrences carry the same assertion and metadata, so the
    // calculator must score only one of them: one correct nested classifier
    // plus one incorrect top-level classifier is 1 / 2 accurate, not 2 / 3.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }

    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [{ type: 'classifier', value: 'cat' }],
        },
      },
    });
    set.addResult({
      index: 0,
      result: classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1),
    });
    const setResult = await set.testResult();

    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: setResult });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult();

    const summary = calculateGraderCalibration([{ gradingResult: parentResult }]);
    expect(summary).toBeDefined();
    expect(summary!.scoredAssertions).toBe(2);
    expect(summary!.excludedAssertions).toBe(0);
    expect(summary!.accuracy).toBeCloseTo(0.5);
    // The nested classifier is correct and the top-level one is wrong:
    // Brier = (0.08 + 0.72) / 2 = 0.4.
    expect(summary!.brierScore).toBeCloseTo(0.4);
  });

  it('scores a classifier inside a flattened component group exactly once', async () => {
    // A custom grader can return a nested component group holding the
    // classifier. testResult() flattens that group the same way it
    // flattens an assert-set child: the parent list holds the grader
    // result and a shallow copy of the group, and the copy still carries
    // the classifier child. The copy of the group is a duplicate
    // occurrence, not a second evaluation: one correct nested classifier
    // plus one incorrect top-level classifier is 1 / 2 accurate, not
    // 2 / 3. In memory the shared child reference hides the double
    // count, so the persisted shape (a JSON round trip) is the case
    // that proves it.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }

    const graderResult: GradingResult = {
      pass: true,
      score: 1,
      reason: 'grader ok',
      assertion: { type: 'javascript', value: 'return { pass: true };' },
      componentResults: [
        {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
        },
      ],
    };

    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: graderResult });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult();

    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
      // Brier = (0.08 + 0.72) / 2 = 0.4.
      expect(summary!.brierScore).toBeCloseTo(0.4);
    }
  });

  it('keeps tied distributions with different key order as separate occurrences', async () => {
    // Ties break on the distribution's key order, so two classifiers
    // whose distributions hold the same scores in a different order can
    // predict different labels. A standalone classifier that precedes an
    // assert-set child must not be consumed as the child's flattened
    // copy when their occurrence keys differ only by that order: the
    // standalone predicts dog (wrong, expected cat) while the set child
    // predicts cat (correct), so the summary is 1 / 2 accurate, not 1.
    // Both grading results carry the fields the classifier matcher
    // actually produces (src/matchers/classification.ts): the score is
    // the expected class's probability, 0.5 for each, so both pass with
    // the same reason, and only the distribution's key order differs.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
    ): GradingResult {
      return {
        pass: true,
        score: 0.5,
        reason: `Classification ${expected} has score 0.50 >= 0.5`,
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }

    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [{ type: 'classifier', value: 'cat' }],
        },
      },
    });
    set.addResult({
      index: 0,
      result: classifierResult('cat', { cat: 0.5, dog: 0.5 }),
    });
    const setResult = await set.testResult();

    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: classifierResult('cat', { dog: 0.5, cat: 0.5 }),
    });
    parent.addResult({ index: 1, result: setResult });
    const parentResult = await parent.testResult();

    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
      // Each tied distribution scores Brier 0.5:
      // (0.5 - 1)^2 + (0.5 - 0)^2 for the correct one, and the mirror
      // image for the wrong one.
      expect(summary!.brierScore).toBeCloseTo(0.5);
    }
  });

  it('scores two separate identical classifier assertions as two', () => {
    // Two assertion positions in one test case can carry the same
    // classifier, and a deterministic provider returns the same grading
    // result for each. They are two evaluations, not one: with a third,
    // different classifier the summary is 3 scored assertions and
    // accuracy 2 / 3. Only the flattened copies testResult() emits next
    // to a nested result are duplicate occurrences.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }

    const gradingResult = {
      componentResults: [
        classifierResult('cat', { cat: 0.9, dog: 0.1 }, true, 1),
        classifierResult('cat', { cat: 0.9, dog: 0.1 }, true, 1),
        classifierResult('cat', { cat: 0.2, dog: 0.8 }, false, 0),
      ],
    };
    // The multiplicity survives a JSON round trip: persisted results hold
    // no shared references the calculator could lean on.
    for (const candidate of [gradingResult, JSON.parse(JSON.stringify(gradingResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
      // Brier = (0.02 + 0.02 + 1.28) / 3 = 0.44.
      expect(summary!.brierScore).toBeCloseTo(0.44);
    }
  });

  it('scores a standalone classifier that matches an assert-set child alongside the set', async () => {
    // The flattened copy of the set child is skipped, but a separate
    // top-level assertion with the same content is a genuine second
    // evaluation: the child counts once inside the set and the standalone
    // counts once more.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }

    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [{ type: 'classifier', value: 'cat' }],
        },
      },
    });
    set.addResult({
      index: 0,
      result: classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1),
    });
    const setResult = await set.testResult();

    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: setResult });
    parent.addResult({
      index: 1,
      result: classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1),
    });
    const parentResult = await parent.testResult();

    const summary = calculateGraderCalibration([{ gradingResult: parentResult }]);
    expect(summary).toBeDefined();
    expect(summary!.scoredAssertions).toBe(2);
    expect(summary!.excludedAssertions).toBe(0);
    expect(summary!.accuracy).toBeCloseTo(1);
  });

  it('excludes an explicitly empty rendered label instead of scoring the template', () => {
    const summary = calculateGraderCalibration([
      {
        gradingResult: {
          componentResults: [
            classifierComponent('cat', { cat: 0.8, dog: 0.2 }),
            // The template rendered to nothing: there is no expected class,
            // so this assertion is excluded rather than scored against the
            // literal template text '{{label}}'.
            {
              assertion: { type: 'classifier', value: '{{label}}' },
              metadata: {
                classification: { cat: 0.7, dog: 0.3 },
                renderedAssertionValue: '',
              },
            },
          ],
        },
      },
    ]);
    expect(summary).toBeDefined();
    expect(summary!.scoredAssertions).toBe(1);
    expect(summary!.excludedAssertions).toBe(1);
    // Labels are the union of expected and predicted labels; 'dog' is
    // neither here, so it does not appear.
    expect(summary!.labels).toEqual(['cat']);
    expect(summary!.labels).not.toContain('{{label}}');
    expect(summary!.accuracy).toBeCloseTo(1);
  });

  it('puts a confidence of exactly 1.0 in the final bin and charges an absent expected label in Brier', () => {
    const summary = calculateGraderCalibration([
      resultWith([classifierComponent('fish', { cat: 1.0 })]),
    ]);
    expect(summary).toBeDefined();
    expect(summary!.accuracy).toBeCloseTo(0);
    // Brier = (1 - 0)^2 for cat + (0 - 1)^2 for the absent expected label = 2.
    expect(summary!.brierScore).toBeCloseTo(2);
    expect(summary!.expectedCalibrationError).toBeCloseTo(1);
    expect(summary!.bins[9].count).toBe(1);
    expect(summary!.confusionMatrix).toEqual({
      cat: { cat: 0, fish: 0 },
      fish: { cat: 1, fish: 0 },
    });
  });

  it('accumulates across results with the calculator class', () => {
    const calculator = new GraderCalibrationCalculator();
    for (const result of FIXTURE_RESULTS) {
      calculator.addResult(result);
    }
    const summary = calculator.getSummary();
    expect(summary!.scoredAssertions).toBe(4);
    expect(summary!.brierScore).toBeCloseTo(0.45);
    expect(summary!.expectedCalibrationError).toBeCloseTo(0.35);
  });

  it('excludes distributions whose scores do not sum to 1 within tolerance', () => {
    const summary = calculateGraderCalibration([
      resultWith([
        classifierComponent('cat', { cat: 0.8, dog: 0.2 }),
        // Per label sigmoid scores from a multi label model: every score
        // is inside [0, 1], but the map is not a probability
        // distribution.
        classifierComponent('dog', { cat: 0.9, dog: 0.85 }),
        // The shape the repo's matcher test stub emits: sum 1.1.
        classifierComponent('classA', { classA: 0.6, classB: 0.5 }),
        // A partial map: sum 0.5.
        classifierComponent('cat', { cat: 0.3, dog: 0.2 }),
        // Just outside the tolerance: sum 1.02.
        classifierComponent('cat', { cat: 0.51, dog: 0.51 }),
        // Inside the tolerance the repo's decision providers apply
        // (0.01): scored.
        classifierComponent('dog', { cat: 0.495, dog: 0.5 }),
      ]),
    ]);
    expect(summary).toBeDefined();
    expect(summary!.scoredAssertions).toBe(2);
    expect(summary!.excludedAssertions).toBe(4);
  });

  it('keeps a __proto__ label in the confusion matrix', () => {
    // Stored results arrive through JSON, where "__proto__" is an own
    // key; build the distributions with JSON.parse, as persistence
    // does.
    const asExpected = JSON.parse('{"__proto__":0.6,"cat":0.4}') as Record<string, number>;
    const asPredicted = JSON.parse('{"__proto__":0.7,"cat":0.3}') as Record<string, number>;
    const summary = calculateGraderCalibration([
      resultWith([classifierComponent('__proto__', asExpected)]),
      resultWith([classifierComponent('cat', asPredicted)]),
    ]);
    expect(summary).toBeDefined();
    expect(summary!.scoredAssertions).toBe(2);
    expect(summary!.labels).toEqual(['__proto__', 'cat']);
    const expectedMatrix = {
      ['__proto__']: { ['__proto__']: 1, cat: 0 },
      cat: { ['__proto__']: 1, cat: 0 },
    };
    expect(summary!.confusionMatrix).toEqual(expectedMatrix);
    // The matrix survives the JSON round trip the summary itself takes.
    expect(JSON.parse(JSON.stringify(summary!.confusionMatrix))).toEqual(expectedMatrix);
    expect(summary!.accuracy).toBeCloseTo(0.5);
  });

  it('excludes a null classification instead of aborting the summary', () => {
    // A saved or custom grader component can carry
    // metadata.classification: null: the grading result validator does
    // not check that field, so null survives JSON persistence. The
    // occurrence key used to dedupe flattened groups must tolerate it.
    const nullClassifier = {
      pass: true,
      score: 1,
      reason: 'grader ok',
      assertion: { type: 'classifier', value: 'cat' },
      metadata: { classification: null },
    } as unknown as GradingResult;
    const summary = calculateGraderCalibration([
      resultWith([classifierComponent('cat', { cat: 0.8, dog: 0.2 })]),
      { gradingResult: { componentResults: [nullClassifier] } },
    ]);
    expect(summary).toBeDefined();
    expect(summary!.scoredAssertions).toBe(1);
    expect(summary!.excludedAssertions).toBe(1);
  });

  it('excludes a null classification nested in a flattened group', async () => {
    // The custom grader shape from the flattened group test, with the
    // nested classifier carrying a null classification: the copy the
    // flattening emits is keyed too, so the null must not throw there
    // either. A JSON round trip matches the persisted shape.
    const nullClassifier = {
      pass: true,
      score: 1,
      reason: 'grader ok',
      assertion: { type: 'classifier', value: 'cat' },
      metadata: { classification: null },
    } as unknown as GradingResult;
    const graderResult: GradingResult = {
      pass: true,
      score: 1,
      reason: 'grader ok',
      assertion: { type: 'javascript', value: 'return { pass: true };' },
      componentResults: [
        {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [nullClassifier],
        },
      ],
    };
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: graderResult });
    parent.addResult({
      index: 1,
      result: {
        pass: true,
        score: 1,
        reason: 'grader ok',
        assertion: { type: 'classifier', value: 'cat' },
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      },
    });
    const parentResult = await parent.testResult();
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(1);
      expect(summary!.excludedAssertions).toBe(1);
    }
  });

  it('scores a distribution carried by an unannotated child of a classifier parent', async () => {
    // A custom grader can return a classifier-typed parent whose child
    // carries the valid distribution but no assertion of its own.
    // testResult() puts the parent assertion only on the flattened
    // child copy, so when the calculator skips that copy it must still
    // score the distribution: the original child, visited through the
    // parent, inherits the parent assertion. Otherwise the only
    // classifier in the eval vanishes and the summary disappears.
    const graderResult: GradingResult = {
      pass: true,
      score: 1,
      reason: 'grader ok',
      assertion: { type: 'classifier', value: 'cat' },
      componentResults: [
        {
          pass: true,
          score: 1,
          reason: 'child ok',
          metadata: { classification: { cat: 0.8, dog: 0.2 } },
        },
      ],
    };

    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: graderResult });
    const parentResult = await parent.testResult();

    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(1);
      expect(summary!.excludedAssertions).toBe(1);
      expect(summary!.accuracy).toBeCloseTo(1);
      expect(summary!.brierScore).toBeCloseTo(0.08);
    }
  });

  it('does not abort the summary on deeply nested grader metadata', () => {
    // Deeply nested custom metadata used to overflow the occurrence key serializer
    // even for evaluations without classifiers. Build the saved JSON directly
    // because JSON.stringify itself can overflow at this depth on Windows.
    const depth = 2500;
    const nested = `${'{"nested":'.repeat(depth)}{"leaf":"value"}${'}'.repeat(depth)}`;
    const metadata = JSON.parse(`{"custom":${nested}}`) as Record<string, unknown>;
    const summary = calculateGraderCalibration([
      {
        gradingResult: {
          assertion: { type: 'assert-set', value: '' },
          componentResults: [
            {
              assertion: { type: 'equals', value: 'x' },
              metadata,
              pass: true,
              score: 1,
            } as unknown as GradingResult,
          ],
        },
      },
    ]);
    expect(summary).toBeUndefined();
  });

  it('does not abort the summary on a null grader metadata container', () => {
    // A saved or custom grading component can carry metadata: null: the
    // grading result validator does not check that field, so null
    // survives JSON persistence. The occurrence key used to dedupe
    // flattened groups must tolerate it, like the null classification
    // case above. A JSON round trip matches the persisted shape.
    const nullMetadata = {
      pass: true,
      score: 1,
      reason: 'grader ok',
      assertion: { type: 'equals', value: 'x' },
      metadata: null,
    } as unknown as GradingResult;
    const gradingResult = {
      componentResults: [nullMetadata, classifierComponent('cat', { cat: 0.8, dog: 0.2 })],
    };
    for (const candidate of [
      gradingResult,
      JSON.parse(JSON.stringify(gradingResult)),
    ] as GradingResult[]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(1);
      expect(summary!.excludedAssertions).toBe(0);
    }
  });

  it('scores a standalone classifier matching an assert-set grandchild', async () => {
    // An assert-set holding a custom grader with a classifier child: the
    // flattened copy of the grader group must not register a second quota
    // for the child, or a separate top-level classifier carrying the same
    // result is wrongly skipped as a copy. Two correct classifiers plus
    // one incorrect: 3 scored, accuracy 2 / 3.
    function standaloneClassifier(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }

    const graderResult: GradingResult = {
      pass: true,
      score: 1,
      reason: 'grader ok',
      assertion: { type: 'javascript', value: 'return { pass: true };' },
      componentResults: [
        {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [standaloneClassifier('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
        },
      ],
    };
    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [{ type: 'javascript', value: 'return { pass: true };' }],
        },
      },
    });
    set.addResult({ index: 0, result: graderResult });
    const setResult = await set.testResult();

    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: setResult });
    parent.addResult({
      index: 1,
      result: standaloneClassifier('cat', { cat: 0.8, dog: 0.2 }, true, 1),
    });
    parent.addResult({
      index: 2,
      result: standaloneClassifier('cat', { cat: 0.2, dog: 0.8 }, false, 0),
    });
    const parentResult = await parent.testResult();

    for (const candidate of [
      parentResult,
      JSON.parse(JSON.stringify(parentResult)),
    ] as GradingResult[]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
  });

  it('scores a classifier beneath many identical wrapper groups', () => {
    // A valid classifier beneath 60 otherwise identical componentResults
    // wrapper groups: the occurrence keys must stay lossless at any
    // depth, or a group key collides with its child key and the canonical
    // branch is skipped as a purported flattened copy. One correct nested
    // classifier plus one incorrect standalone: 2 scored, accuracy 0.5;
    // without the standalone the nested one still scores.
    function wrapperChain(depth: number): GradingResult {
      const classifier = {
        pass: true,
        score: 1,
        reason: 'pass',
        assertion: { type: 'classifier', value: 'cat' },
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      } as GradingResult;
      let node: GradingResult = classifier;
      for (let i = 0; i < depth; i++) {
        node = {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          assertion: { type: 'javascript', value: 'return { pass: true };' },
          componentResults: [node],
        };
      }
      return node;
    }
    // Mimic the one-level flattening testResult() emits at the top:
    // [outermost wrapper, shallow copy of the next wrapper].
    const outermost = wrapperChain(60);
    const nextWrapper = (outermost.componentResults as GradingResult[])[0];
    const flattenedTop = {
      componentResults: [
        outermost,
        { ...nextWrapper, assertion: nextWrapper.assertion || outermost.assertion },
        {
          pass: false,
          score: 0,
          reason: 'fail',
          assertion: { type: 'classifier', value: 'cat' },
          metadata: { classification: { cat: 0.2, dog: 0.8 } },
        } as GradingResult,
      ],
    };
    for (const candidate of [
      flattenedTop,
      JSON.parse(JSON.stringify(flattenedTop)),
    ] as GradingResult[]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
    const alone = {
      componentResults: [
        outermost,
        { ...nextWrapper, assertion: nextWrapper.assertion || outermost.assertion },
      ],
    };
    const summaryAlone = calculateGraderCalibration([
      { gradingResult: JSON.parse(JSON.stringify(alone)) },
    ]);
    expect(summaryAlone).toBeDefined();
    expect(summaryAlone!.scoredAssertions).toBe(1);
    expect(summaryAlone!.accuracy).toBeCloseTo(1);
  });

  it('scores an identical sibling in a raw grader list as its own evaluation', async () => {
    // A custom grader returns an inner list holding a group with a
    // correct classifier and a separate identical classifier. The
    // one-level flattening in testResult() leaves that inner list
    // untouched, so both classifiers are genuine evaluations: with an
    // additional incorrect top-level classifier the summary is 3 scored
    // assertions at accuracy 2 / 3, before and after a JSON round trip.
    // Copy quotas belong only to lists aggregation flattened.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const correct = classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1);
    const graderResult: GradingResult = {
      pass: true,
      score: 1,
      reason: 'grader ok',
      assertion: { type: 'javascript', value: 'return { pass: true };' },
      componentResults: [
        {
          pass: true,
          score: 1,
          reason: 'inner list',
          componentResults: [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [correct],
            },
            { ...correct },
          ],
        },
      ],
    };
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: graderResult });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult();
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
  });

  it('scores an identical sibling in a raw root list returned by custom scoring', async () => {
    // A custom scoring function can replace the flattened root list with
    // its own componentResults after the flattening pass, so the final
    // root list is not necessarily flattened. A scorer returning a group
    // holding a correct classifier, a separate identical classifier, and
    // an incorrect classifier holds three genuine evaluations: 3 scored
    // assertions at accuracy 2 / 3, before and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const correct = classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1);
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async () => ({
      pass: true,
      score: 1,
      reason: 'custom scoring',
      componentResults: [
        {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [correct],
        },
        { ...correct },
        classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
      ],
    }));
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
  });

  it('keeps copy quotas for a scorer list built only from flattened entries', async () => {
    // The scorer receives the flattened list. Returning those same
    // entries (reordered or filtered) still holds the flattened copies,
    // so no raw marker is recorded and the recorded copy roles discard
    // the copy: group child plus the incorrect classifier, 2 scored at
    // 0.5. A scorer supplied marker is provenance it cannot set: false
    // with no new list is stripped and the copy roles are recorded
    // anyway, and true with a raw list is overwritten.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const correct = () => classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1);
    const wrong = () => classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0);
    const group = (): GradingResult => ({
      pass: true,
      score: 1,
      reason: 'group ok',
      componentResults: [correct()],
    });
    async function scoredWith(
      scorer: (context: { componentResults: GradingResult[] }) => GradingResult,
    ) {
      const parent = new AssertionsResult({});
      parent.addResult({ index: 0, result: group() });
      parent.addResult({ index: 1, result: wrong() });
      const result = await parent.testResult(async (_scores, context) =>
        scorer(context as { componentResults: GradingResult[] }),
      );
      return { result, summary: calculateGraderCalibration([{ gradingResult: result }]) };
    }
    const base = { pass: true, score: 1, reason: 'custom scoring' };
    const reordered = await scoredWith((context) => ({
      ...base,
      componentResults: [
        context.componentResults[2],
        context.componentResults[0],
        context.componentResults[1],
      ],
    }));
    expect(reordered.result.metadata?.componentResultsFlattened).toBeUndefined();
    expect(reordered.result.metadata?.componentResultsCopyEntries).toEqual([2]);
    expect(reordered.summary!.scoredAssertions).toBe(2);
    expect(reordered.summary!.accuracy).toBeCloseTo(0.5);
    const spoofedFalse = await scoredWith(() => ({
      ...base,
      metadata: { componentResultsFlattened: false, componentResultsCopyEntries: [] },
    }));
    expect(spoofedFalse.result.metadata?.componentResultsFlattened).toBeUndefined();
    expect(spoofedFalse.result.metadata?.componentResultsCopyEntries).toEqual([1]);
    expect(spoofedFalse.summary!.scoredAssertions).toBe(2);
    const spoofedTrue = await scoredWith(() => ({
      ...base,
      metadata: { componentResultsFlattened: true },
      componentResults: [group(), correct(), wrong()],
    }));
    expect(spoofedTrue.result.metadata?.componentResultsFlattened).toBe(false);
    expect(spoofedTrue.summary!.scoredAssertions).toBe(3);
    expect(spoofedTrue.summary!.accuracy).toBeCloseTo(2 / 3);
    // A stored result from before the marker existed carries no marker
    // and keeps the flattened reading.
    const legacy = calculateGraderCalibration([
      { gradingResult: { componentResults: [group(), correct(), wrong()] } },
    ]);
    expect(legacy!.scoredAssertions).toBe(2);
    expect(legacy!.accuracy).toBeCloseTo(0.5);
  });

  it('keeps copy provenance across a JSON round trip through custom scoring', async () => {
    // A Python assertScoringFunction receives context.componentResults
    // as JSON and returns it as JSON, so every entry it hands back is a
    // clone and object identity cannot tell the flattened copy from a
    // genuine entry. Returning the received list unchanged through that
    // round trip still holds the flattened copy: group child plus the
    // incorrect classifier, 2 scored at 0.5, with no provenance marker
    // left on the stored result. A sibling the scorer adds beside the
    // clones is genuine, and so is a second copy of a cloned entry.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const correct = () => classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1);
    const wrong = () => classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0);
    async function scoredWith(scorer: (clones: GradingResult[]) => GradingResult) {
      const parent = new AssertionsResult({});
      parent.addResult({
        index: 0,
        result: { pass: true, score: 1, reason: 'group ok', componentResults: [correct()] },
      });
      parent.addResult({ index: 1, result: wrong() });
      const result = await parent.testResult(async (_scores, context) =>
        scorer(
          JSON.parse(
            JSON.stringify((context as { componentResults: GradingResult[] }).componentResults),
          ) as GradingResult[],
        ),
      );
      return { result, summary: calculateGraderCalibration([{ gradingResult: result }]) };
    }
    const base = { pass: true, score: 1, reason: 'custom scoring' };
    const unchanged = await scoredWith((clones) => ({ ...base, componentResults: clones }));
    expect(unchanged.result.metadata?.componentResultsFlattened).toBeUndefined();
    expect(unchanged.result.metadata?.componentResultsCopyEntries).toEqual([1]);
    expect(JSON.stringify(unchanged.result)).not.toContain('componentResultProvenance');
    expect(unchanged.summary!.scoredAssertions).toBe(2);
    expect(unchanged.summary!.accuracy).toBeCloseTo(0.5);
    const added = await scoredWith((clones) => ({
      ...base,
      componentResults: [...clones, correct()],
    }));
    expect(added.result.metadata?.componentResultsCopyEntries).toEqual([1]);
    expect(added.result.metadata?.componentResultsRawEntries).toEqual([3]);
    expect(added.summary!.scoredAssertions).toBe(3);
    expect(added.summary!.accuracy).toBeCloseTo(2 / 3);
    const duplicated = await scoredWith((clones) => ({
      ...base,
      componentResults: [...clones, JSON.parse(JSON.stringify(clones[1]))],
    }));
    expect(duplicated.result.metadata?.componentResultsCopyEntries).toEqual([1]);
    expect(duplicated.result.metadata?.componentResultsRawEntries).toEqual([3]);
    expect(duplicated.summary!.scoredAssertions).toBe(3);
    expect(duplicated.summary!.accuracy).toBeCloseTo(2 / 3);
    // A scorer that overwrites the stamp value on the entries it
    // received still leaves no provenance key on the retained list.
    const mutatedParent = new AssertionsResult({});
    mutatedParent.addResult({
      index: 0,
      result: { pass: true, score: 1, reason: 'group ok', componentResults: [correct()] },
    });
    mutatedParent.addResult({ index: 1, result: wrong() });
    const mutated = await mutatedParent.testResult(async (_scores, context) => {
      for (const entry of (context as { componentResults: GradingResult[] }).componentResults) {
        if (entry.metadata) {
          entry.metadata.componentResultProvenance = 'not an issued id';
        }
      }
      return { ...base };
    });
    expect(JSON.stringify(mutated)).not.toContain('componentResultProvenance');
    // A scorer that returns no component list, and one that throws,
    // leave the flattened list in place with no stamp on it.
    for (const scorer of [
      async () => ({ ...base }),
      async () => {
        throw new Error('scorer failed');
      },
    ]) {
      const parent = new AssertionsResult({});
      parent.addResult({
        index: 0,
        result: { pass: true, score: 1, reason: 'group ok', componentResults: [correct()] },
      });
      parent.addResult({ index: 1, result: wrong() });
      const result = await parent.testResult(scorer);
      expect(JSON.stringify(result)).not.toContain('componentResultProvenance');
      const summary = calculateGraderCalibration([{ gradingResult: result }]);
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('keeps copy provenance when a serialized scoring list is reordered', async () => {
    // A Python scorer that reverses the received list hands back JSON
    // clones in which the same stamped classifier appears under both
    // the canonical group inside the assert-set and its flattened
    // alias. Reordering alone adds no evaluation: the correct nested
    // classifier and the incorrect standalone classifier are 2 scored
    // at accuracy 1 / 2, before and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [{ type: 'classifier', value: 'cat' }],
        },
      },
    });
    set.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: await set.testResult() });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => ({
      pass: true,
      score: 1,
      reason: 'custom scoring',
      componentResults: (
        JSON.parse(
          JSON.stringify((context as { componentResults: GradingResult[] }).componentResults),
        ) as GradingResult[]
      ).reverse(),
    }));
    expect(JSON.stringify(parentResult)).not.toContain('componentResultProvenance');
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('keeps copy provenance through serialized clones and legacy normalization', async () => {
    // A Python scorer returns the received components as JSON clones
    // after omitting a nested reason, so the legacy conversion clones
    // that child and its ancestors on top of the serialization clones.
    // The grouped correct classifier still counts once beside the
    // incorrect standalone classifier: 2 scored at accuracy 1 / 2,
    // before and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const clones = JSON.parse(
        JSON.stringify((context as { componentResults: GradingResult[] }).componentResults),
      ) as GradingResult[];
      delete (clones[0].componentResults![0] as Partial<GradingResult>).reason;
      return { pass: true, score: 1, reason: 'custom scoring', componentResults: clones };
    });
    expect(JSON.stringify(parentResult)).not.toContain('componentResultProvenance');
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('prefers refreshed nested copy indexes over a stale raw list marker', async () => {
    // An embedded aggregate whose own scorer replaced its list with a
    // raw list carries componentResultsFlattened: false. An outer
    // scorer then replaces that aggregate's list with retained
    // flattened entries from the outer list, and the outer nested
    // copy map records their roles. The refreshed record describes
    // the list as it now stands, so the correct classifier inside
    // the assert-set counts once beside the incorrect standalone
    // classifier: 2 scored at accuracy 1 / 2, before and after JSON.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const correct = () => classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1);
    const inner = new AssertionsResult({});
    inner.addResult({ index: 0, result: correct() });
    const innerResult = await inner.testResult(async () => ({
      pass: true,
      score: 1,
      reason: 'custom scoring',
      componentResults: [correct()],
    }));
    expect(innerResult.metadata?.componentResultsFlattened).toBe(false);
    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [{ type: 'classifier', value: 'cat' }],
        },
      },
    });
    set.addResult({
      index: 0,
      result: { pass: true, score: 1, reason: 'group ok', componentResults: [correct()] },
    });
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: await set.testResult() });
    parent.addResult({ index: 1, result: innerResult });
    parent.addResult({
      index: 2,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const components = context!.componentResults!;
      // The flattened list is the set, its group copy, its classifier
      // copy, the embedded aggregate, a copy of the aggregate's raw
      // entry, and the incorrect classifier. Relocate the retained
      // copies into the aggregate, dropping them and the raw entry
      // copy from the root list, so each copy occurs once, inside
      // the aggregate.
      components[3].componentResults = [components[1], components[2]];
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: components.filter(
          (_component, index) => index !== 1 && index !== 2 && index !== 4,
        ),
      };
    });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('counts copies retained in both the root list and an aggregate as repeats', async () => {
    // The same flattened copies occurring in the root list and
    // inside an embedded aggregate: the root occurrences are the
    // redundant copies, and the occurrences inside the aggregate
    // are repeats the scorer added there, so each counts. The
    // correct classifier therefore scores three times, once in the
    // assert-set, once through the group copy inside the
    // aggregate, and once as the classifier copy inside the
    // aggregate, beside the incorrect standalone classifier.
    const correct = (): GradingResult => ({
      pass: true,
      score: 1,
      reason: 'pass',
      assertion: { type: 'classifier', value: 'cat' },
      metadata: { classification: { cat: 0.8, dog: 0.2 } },
    });
    const inner = new AssertionsResult({});
    inner.addResult({ index: 0, result: correct() });
    const innerResult = await inner.testResult(async () => ({
      pass: true,
      score: 1,
      reason: 'custom scoring',
      componentResults: [correct()],
    }));
    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [{ type: 'classifier', value: 'cat' }],
        },
      },
    });
    set.addResult({
      index: 0,
      result: { pass: true, score: 1, reason: 'group ok', componentResults: [correct()] },
    });
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: await set.testResult() });
    parent.addResult({ index: 1, result: innerResult });
    parent.addResult({
      index: 2,
      result: {
        pass: false,
        score: 0,
        reason: 'fail',
        assertion: { type: 'classifier', value: 'dog' },
        metadata: { classification: { cat: 0.6, dog: 0.4 } },
      },
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const components = context!.componentResults!;
      components[3].componentResults = [components[1], components[2]];
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: components.filter((_component, index) => index !== 4),
      };
    });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(4);
      expect(summary!.accuracy).toBeCloseTo(0.75);
    }
  });

  it('preserves primitive component metadata through custom scoring', async () => {
    // A grader can return truthy primitive metadata, which the result
    // check accepts. Provenance stamping cannot add a key to it, and
    // cleanup must leave it unchanged rather than throw, whether the
    // scorer returns normally or throws.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    for (const scorer of [
      async () => ({ pass: true, score: 1, reason: 'custom scoring' }),
      async () => {
        throw new Error('scorer failed');
      },
    ]) {
      const parent = new AssertionsResult({});
      parent.addResult({
        index: 0,
        result: {
          pass: true,
          score: 1,
          reason: 'group ok',
          metadata: 'tag',
          componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
        } as unknown as GradingResult,
      });
      parent.addResult({
        index: 1,
        result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
      });
      const result = await parent.testResult(scorer);
      expect(result.componentResults?.[0].metadata).toBe('tag');
      expect(JSON.stringify(result)).not.toContain('componentResultProvenance');
      const summary = calculateGraderCalibration([{ gradingResult: result }]);
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('records nested copy roles at every occurrence of a repeated wrapper', async () => {
    // A scorer returning the same wrapper twice, each holding the
    // flattened list it received, retains two occurrences. Copy roles
    // belong to each index path, because JSON persistence expands the
    // shared wrapper into distinct objects: the correct classifier in
    // its group and the incorrect standalone classifier count under
    // each wrapper, 4 scored at accuracy 1 / 2, not 5 at 3 / 5.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const result = await parent.testResult(async (_scores, context) => {
      const wrapper: GradingResult = {
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: context!.componentResults,
      };
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [wrapper, wrapper],
      };
    });
    expect(result.metadata?.componentResultsNestedCopyEntries).toEqual({ '0': [1], '1': [1] });
    for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(4);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('scores a scorer-added sibling in a mixed root list without double counting copies', async () => {
    // A scorer that keeps the flattened entries it received and adds a
    // genuine identical sibling holds three evaluations: the group
    // child, the incorrect classifier, and the added sibling. The
    // retained flattened copy still takes its quota, and the added
    // entry is recorded by index so no quota discards it.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const correct = () => classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1);
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: { pass: true, score: 1, reason: 'group ok', componentResults: [correct()] },
    });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => ({
      pass: true,
      score: 1,
      reason: 'custom scoring',
      componentResults: [...context!.componentResults!, correct()],
    }));
    expect(parentResult.metadata?.componentResultsFlattened).toBeUndefined();
    expect(parentResult.metadata?.componentResultsRawEntries).toEqual([3]);
    expect(parentResult.metadata?.componentResultsCopyEntries).toEqual([1]);
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
  });

  it('scores an identical sibling when a scorer filters out the flattened copy', async () => {
    // The flattened list is group, copy of its correct child, an
    // independent identical correct classifier, and an incorrect one.
    // A scorer that filters out the copy retains three genuine
    // evaluations; copy quotas inferred from the group alone would
    // consume the independent classifier as the missing copy and
    // report 2 scored at 0.5 instead of 3 at 2 / 3.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const correct = () => classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1);
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: { pass: true, score: 1, reason: 'group ok', componentResults: [correct()] },
    });
    parent.addResult({ index: 1, result: correct() });
    parent.addResult({
      index: 2,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => ({
      pass: true,
      score: 1,
      reason: 'custom scoring',
      componentResults: context!.componentResults!.filter((_entry, index) => index !== 1),
    }));
    expect(parentResult.metadata?.componentResultsCopyEntries).toEqual([]);
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
  });

  it('scores entries a scorer appends in place without returning a list', async () => {
    // A scorer may mutate the component list it receives and return
    // only pass, score, and reason. The appended group and the
    // separate identical classifier are genuine evaluations beside
    // the incorrect one: 3 scored at 2 / 3, not 2 at 0.5.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const correct = () => classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1);
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      context!.componentResults!.push(
        { pass: true, score: 1, reason: 'group ok', componentResults: [correct()] },
        correct(),
      );
      return { pass: true, score: 1, reason: 'custom scoring' };
    });
    expect(parentResult.metadata?.componentResultsRawEntries).toEqual([1, 2]);
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
  });

  it('tracks surviving aliases when a scorer removes an assert-set wrapper', async () => {
    // An assert-set holding a grader group with one correct classifier
    // flattens twice: the set result carries the group and a copy of
    // the classifier, and the outer list carries the set, a copy of
    // the group, and a copy of that classifier copy, beside an
    // incorrect classifier. A scorer that filters out only the set
    // wrapper retains the group copy, whose subtree still holds the
    // classifier, so the classifier copy is still a copy: 2 scored
    // assertions at accuracy 1 / 2, not 3 at 2 / 3.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const setResult = new AssertionsResult({});
    setResult.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: await setResult.testResult() });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => ({
      pass: true,
      score: 1,
      reason: 'custom scoring',
      componentResults: context!.componentResults!.filter((_entry, index) => index !== 0),
    }));
    expect(parentResult.metadata?.componentResultsCopyEntries).toEqual([1]);
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('records copy roles when a scorer mutates a nested component list', async () => {
    // The flattened list is an empty group, an independent correct
    // classifier, and an incorrect one. A scorer that appends a
    // correct classifier to the group's own component list, leaving
    // every root entry in place, adds a genuine evaluation: 3 scored
    // assertions at accuracy 2 / 3. Quota inference from the mutated
    // group would assume a flattened copy was emitted for the added
    // child and discard the independent classifier, reporting 2 at
    // 0.5, so the mutation must record explicit copy roles.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const correct = () => classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1);
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: { pass: true, score: 1, reason: 'group ok', componentResults: [] },
    });
    parent.addResult({ index: 1, result: correct() });
    parent.addResult({
      index: 2,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      context!.componentResults![0].componentResults!.push(correct());
      return { pass: true, score: 1, reason: 'custom scoring' };
    });
    expect(parentResult.metadata?.componentResultsCopyEntries).toEqual([]);
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
  });

  it('preserves copy roles when a scorer edits a flattened copy in place', async () => {
    // The flattened list is an assert-set holding one correct classifier,
    // a copy of that classifier, and an incorrect standalone classifier.
    // A scorer that only rewrites the copy's reason changes no component
    // list, but the edited copy no longer matches the original by
    // content, so quota inference would score it as a third evaluation:
    // 3 scored at accuracy 2 / 3 instead of 2 at 1 / 2.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [{ type: 'classifier', value: 'cat' }],
        },
      },
    });
    set.addResult({
      index: 0,
      result: classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1),
    });
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: await set.testResult() });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      context!.componentResults![1].reason = 'edited explanation';
      return { pass: true, score: 1, reason: 'custom scoring' };
    });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
    expect(parentResult.metadata?.componentResultsCopyEntries).toEqual([1]);
  });

  it('tracks copy provenance inside a mutated assert-set list', async () => {
    // The assert-set holds an empty group, an independent correct
    // classifier, and an incorrect one. A scorer that adds a correct
    // classifier beneath the group, inside the set, adds a genuine
    // evaluation: 3 scored at accuracy 2 / 3. Recording copy roles for
    // the root list alone still leaves the set's own list to quota
    // inference, which assumes a flattened copy was emitted for the
    // added child and discards the independent classifier, reporting
    // 2 scored at 0.5.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const correct = () => classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1);
    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [
            { type: 'classifier', value: 'cat' },
            { type: 'classifier', value: 'dog' },
          ],
        },
      },
    });
    set.addResult({
      index: 0,
      result: { pass: true, score: 1, reason: 'group ok', componentResults: [] },
    });
    set.addResult({ index: 1, result: correct() });
    set.addResult({
      index: 2,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: await set.testResult() });
    const parentResult = await parent.testResult(async (_scores, context) => {
      context!.componentResults![0].componentResults![0].componentResults!.push(correct());
      return { pass: true, score: 1, reason: 'custom scoring' };
    });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
    expect(parentResult.metadata?.componentResultsNestedCopyEntries).toEqual({ '0': [] });
  });

  it('preserves nested copy roles when a scorer edits an original inside an assert-set', async () => {
    // The assert-set holds a group with one correct classifier, an
    // independent identical correct classifier, and an incorrect one,
    // so the set list also holds the flattened copy of the group
    // child. A scorer that rewrites the original child's reason in
    // place breaks the content match between original and copy: quota
    // inference inside the set would score the copy beside both
    // genuine classifiers, reporting 4 scored at accuracy 3 / 4
    // instead of 3 at 2 / 3.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const correct = () => classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1);
    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [
            { type: 'classifier', value: 'cat' },
            { type: 'classifier', value: 'dog' },
          ],
        },
      },
    });
    set.addResult({
      index: 0,
      result: { pass: true, score: 1, reason: 'group ok', componentResults: [correct()] },
    });
    set.addResult({ index: 1, result: correct() });
    set.addResult({
      index: 2,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: await set.testResult() });
    const parentResult = await parent.testResult(async (_scores, context) => {
      context!.componentResults![0].componentResults![0].componentResults![0].reason =
        'edited explanation';
      return { pass: true, score: 1, reason: 'custom scoring' };
    });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
    expect(parentResult.metadata?.componentResultsNestedCopyEntries).toEqual({ '0': [1] });
  });

  it('resolves a nested copy against a surviving alias outside the set', async () => {
    // The assert-set holds a grader group with one correct classifier,
    // so the root list also holds copies of the group and of the
    // classifier, beside an incorrect standalone classifier. A scorer
    // that removes the group from the set's own list while retaining
    // the root list leaves the root group copy as the canonical group.
    // The classifier copy remaining inside the set is still a copy of
    // the classifier that group holds: 2 scored at accuracy 1 / 2,
    // not 3 at 2 / 3.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [{ type: 'classifier', value: 'cat' }],
        },
      },
    });
    set.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: await set.testResult() });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const setEntry = context!.componentResults![0];
      setEntry.componentResults = setEntry.componentResults!.filter(
        (entry) => entry.reason !== 'group ok',
      );
      return { pass: true, score: 1, reason: 'custom scoring' };
    });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
    expect(parentResult.metadata?.componentResultsNestedCopyEntries).toEqual({ '0': [0] });
  });

  it('preserves copy identities through legacy result normalization', async () => {
    // A scorer that returns the received components after omitting a
    // nested reason gets the legacy conversion, which clones that
    // component and its ancestors. The clones are still the retained
    // group and its classifier, so the flattened classifier copy
    // beside them stays a copy: 2 scored at accuracy 1 / 2, not 3
    // at 2 / 3.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [{ type: 'classifier', value: 'cat' }],
        },
      },
    });
    set.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: await set.testResult() });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const components = context!.componentResults!;
      delete (components[0].componentResults![0].componentResults![0] as Partial<GradingResult>)
        .reason;
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: components,
      };
    });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('preserves copy roles for a scorer-wrapped component list', async () => {
    // A scorer that returns a fresh wrapper holding the flattened list
    // it received relocates that list under a raw group. The copies in
    // it are still copies, whether the correct classifier sits inside
    // an assert-set or a plain group, beside an incorrect standalone
    // classifier: 2 scored at accuracy 1 / 2, not 3 at 2 / 3, before
    // and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const group = (): GradingResult => ({
      pass: true,
      score: 1,
      reason: 'group ok',
      componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
    });
    const wrong = () => classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0);
    async function wrappedResult(first: GradingResult) {
      const parent = new AssertionsResult({});
      parent.addResult({ index: 0, result: first });
      parent.addResult({ index: 1, result: wrong() });
      return parent.testResult(async (_scores, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [
          {
            pass: true,
            score: 1,
            reason: 'wrapper ok',
            componentResults: context!.componentResults,
          },
        ],
      }));
    }
    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [{ type: 'classifier', value: 'cat' }],
        },
      },
    });
    set.addResult({ index: 0, result: group() });
    for (const first of [await set.testResult(), group()]) {
      const parentResult = await wrappedResult(first);
      for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.excludedAssertions).toBe(0);
        expect(summary!.accuracy).toBeCloseTo(0.5);
      }
    }
  });

  it('carries a component local nested copy map into the traversal', async () => {
    // A custom grader can return a runAssertions result whose scorer
    // wrapped the flattened list it received, so the wrapper copy
    // roles sit in that returned component's own nested copy map.
    // Outer aggregation without another scorer embeds that component
    // beside an incorrect standalone classifier: the correct
    // classifier inside the wrapper still counts once, 2 scored at
    // accuracy 1 / 2, not 3 at 2 / 3, before and after JSON.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const inner = new AssertionsResult({});
    inner.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    const innerResult = await inner.testResult(async (_scores, context) => ({
      pass: true,
      score: 1,
      reason: 'custom scoring',
      componentResults: [
        {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: context!.componentResults,
        },
      ],
    }));
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: innerResult });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult();
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('records flattening provenance for an unscored aggregate root', async () => {
    // A JS grader can return a runAssertions result containing an
    // assert-set, with no assertScoringFunction at either level. That
    // embedded result's root list was already flattened, but it carries
    // neither assertionSet metadata nor recorded copy indexes, so
    // summaries read it as a raw list and score both the classifier
    // beneath the set and its flattened sibling. The same holds for a
    // plain group in place of the set. One correct nested classifier
    // plus one incorrect top-level classifier is 2 scored at accuracy
    // 1 / 2, not 3 at 2 / 3, before and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const group = (): GradingResult => ({
      pass: true,
      score: 1,
      reason: 'group ok',
      componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
    });
    async function embeddedResult(first: GradingResult) {
      const inner = new AssertionsResult({});
      inner.addResult({ index: 0, result: first });
      const innerResult = await inner.testResult();
      expect(innerResult.metadata?.componentResultsCopyEntries).toEqual([1]);
      const parent = new AssertionsResult({});
      parent.addResult({ index: 0, result: innerResult });
      parent.addResult({
        index: 1,
        result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
      });
      return parent.testResult();
    }
    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [{ type: 'classifier', value: 'cat' }],
        },
      },
    });
    set.addResult({
      index: 0,
      result: classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1),
    });
    for (const first of [await set.testResult(), group()]) {
      const parentResult = await embeddedResult(first);
      for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.excludedAssertions).toBe(0);
        expect(summary!.accuracy).toBeCloseTo(0.5);
      }
    }
  });

  it('records nothing for an unscored result that emitted no copies', async () => {
    // A flat unscored result holds no duplicate occurrence, so it
    // records no copy roles at the root and none nested either. Its
    // metadata stays exactly as it was, before and after a JSON
    // round trip, and both classifiers still score once.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const root = new AssertionsResult({});
    root.addResult({
      index: 0,
      result: classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1),
    });
    root.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const rootResult = await root.testResult();
    for (const candidate of [rootResult, JSON.parse(JSON.stringify(rootResult))]) {
      expect(candidate.metadata).toBeUndefined();
      expect(candidate.metadata?.componentResultsCopyEntries).toBeUndefined();
      expect(candidate.metadata?.componentResultsNestedCopyEntries).toBeUndefined();
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('records nested copy roles for an unscored aggregate root', async () => {
    // The retained first entry is itself an unscored aggregate whose
    // own list holds a group beside the flattened copy of the
    // classifier beneath it. The outer unscored root records that
    // nested role under the first entry path, beside its own root
    // roles, so summaries skip both copies. One correct nested
    // classifier plus one incorrect top level classifier is 2
    // scored at accuracy 1 / 2, before and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const inner = new AssertionsResult({});
    inner.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    const innerResult = await inner.testResult();
    expect(innerResult.metadata?.componentResultsCopyEntries).toEqual([1]);
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: innerResult });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult();
    expect(parentResult.metadata?.componentResultsCopyEntries).toEqual([1, 2]);
    expect(parentResult.metadata?.componentResultsNestedCopyEntries).toEqual({ '0': [1] });
    expect(parentResult.componentResults?.[0].componentResults?.[1].reason).toBe('pass');
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      expect(candidate.metadata?.componentResultsNestedCopyEntries).toEqual({ '0': [1] });
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('ignores skipped subtrees when resolving retained copy roles', async () => {
    // The assert-set holds a custom grader group with one correct
    // classifier, beside an incorrect standalone classifier. A scorer
    // that empties the original group's component list and removes
    // the flattened leaf from the set list leaves the root group copy
    // and the root classifier copy holding that classifier. The
    // group copy is redundant because its original group survives,
    // so the classifier copy is the only surviving occurrence the
    // traversal reaches and counts: 2 scored at accuracy 1 / 2, not
    // 1 at 0, before and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [{ type: 'classifier', value: 'cat' }],
        },
      },
    });
    set.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: await set.testResult() });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const setEntry = context!.componentResults![0];
      const group = setEntry.componentResults![0];
      group.componentResults = [];
      setEntry.componentResults = [group];
      return { pass: true, score: 1, reason: 'custom scoring' };
    });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('snapshots a wide component list without spreading it into a call', async () => {
    // A custom grader can return a wide but valid component list.
    // Snapshotting it before the scoring function runs must not spread
    // the children into a call, which exceeds the argument limit and
    // rejects the aggregation before the scorer ever runs. The wide
    // list sits one level down, under an outer group, and holds
    // aliases of one child: the snapshot still walks a list past
    // the spread limit, where a spread rejects at once, but the
    // flattened root list stays two entries, so the fixture does
    // not also pay flattening and provenance work over that many
    // distinct children and stays within the suite timeout.
    const child: GradingResult = { pass: true, score: 1, reason: 'child ok' };
    const children: GradingResult[] = Array.from({ length: 150_000 }, () => child);
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'outer ok',
        componentResults: [
          { pass: true, score: 1, reason: 'group ok', componentResults: children },
        ],
      },
    });
    const parentResult = await parent.testResult(async () => ({
      pass: true,
      score: 1,
      reason: 'custom scoring',
    }));
    expect(parentResult.pass).toBe(true);
    expect(parentResult.reason).toBe('custom scoring');
    expect(parentResult.componentResults).toHaveLength(2);
  });

  it('reuses occurrence roots for aliases of the same grading result', async () => {
    // A custom grader can reuse one child object throughout its
    // component list. Flattening emits a copy per alias, and every
    // copy resolves to the same canonical child, so resolving copy
    // roles must compute that child's occurrence roots once rather
    // than rescanning every alias per copy: the rescanning version
    // is quadratic in the alias count and takes minutes at this
    // width, so the test timeout is the regression check.
    const child: GradingResult = { pass: true, score: 1, reason: 'child ok' };
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: Array.from({ length: 20_000 }, () => child),
      },
    });
    const parentResult = await parent.testResult(async () => ({
      pass: true,
      score: 1,
      reason: 'custom scoring',
    }));
    expect(parentResult.pass).toBe(true);
    expect(parentResult.metadata?.componentResultsCopyEntries).toHaveLength(20_000);
    expect(parentResult.metadata?.componentResultsCopyEntries?.[0]).toBe(1);
    expect(parentResult.metadata?.componentResultsCopyEntries?.at(-1)).toBe(20_000);
  });

  it('counts genuine repeated entries independently of object identity', () => {
    // A custom grader returning the same correct classifier object
    // twice beside an incorrect one holds three evaluations. JSON
    // persistence expands the shared reference, so the in-memory
    // summary must match the stored one: 3 scored at accuracy 2 / 3,
    // not 2 at 1 / 2.
    const child = classifierComponent('cat', { cat: 0.8, dog: 0.2 });
    const wrong = classifierComponent('dog', { cat: 0.6, dog: 0.4 });
    const result = resultWith([{ componentResults: [child, child, wrong] }]);
    for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
      const summary = calculateGraderCalibration([candidate]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
  });

  it('honors nested skip roles when a scorer wraps the retained list', async () => {
    // The assert-set holds a group with one correct classifier, beside
    // an incorrect standalone classifier. A scorer that empties the
    // original group, removes the set's flattened classifier leaf, and
    // returns a fresh wrapper around the list it received leaves the
    // classifier copy inside the wrapper as the only surviving
    // occurrence outside the skipped group copy: 2 scored at accuracy
    // 1 / 2, not 1 at 0, before and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [{ type: 'classifier', value: 'cat' }],
        },
      },
    });
    set.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: await set.testResult() });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const components = context!.componentResults!;
      const setEntry = components[0];
      const group = setEntry.componentResults![0];
      group.componentResults = [];
      setEntry.componentResults = [group];
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [
          {
            pass: true,
            score: 1,
            reason: 'wrapper ok',
            componentResults: components,
          },
        ],
      };
    });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('isolates provenance stamps across concurrent aggregations', async () => {
    // Two aggregations share one nested grader group. Their scorers
    // overlap and each serializes the components it received after
    // awaiting, as a Python scoring function would. Neither call may
    // overwrite or strip the other's provenance stamp: each result
    // holds the correct grouped classifier and the incorrect
    // standalone classifier, 2 scored at accuracy 1 / 2, with no
    // provenance marker left behind.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const sharedGroup: GradingResult = {
      pass: true,
      score: 1,
      reason: 'group ok',
      componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
    };
    let releaseScorers!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseScorers = resolve;
    });
    let entered = 0;
    async function aggregate() {
      const parent = new AssertionsResult({});
      parent.addResult({ index: 0, result: sharedGroup });
      parent.addResult({
        index: 1,
        result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
      });
      return parent.testResult(async (_scores, context) => {
        entered++;
        if (entered === 2) {
          releaseScorers();
        }
        await gate;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: JSON.parse(
            JSON.stringify(context!.componentResults),
          ) as GradingResult[],
        };
      });
    }
    const results = await Promise.all([aggregate(), aggregate()]);
    for (const result of results) {
      expect(JSON.stringify(result)).not.toContain('componentResultProvenance');
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.excludedAssertions).toBe(0);
        expect(summary!.accuracy).toBeCloseTo(0.5);
      }
    }
  });

  it('retires provenance stamps when cleanup reaches a throwing clone first', async () => {
    // Two aggregations share one nested grader group. The first
    // scorer returns a shallow clone of the shared classifier under
    // a deeper entry, sharing the classifier metadata object that
    // carries both calls stamps, and the clone component list
    // throws when read. Cleanup reaches the clone before the
    // classifier itself: it must remove only the first call stamp
    // from the shared metadata, keep the second call stamp for its
    // still in-flight scorer, and retire every first-call stamp
    // even though reading the clone children throws. The second
    // scorer then serializes its components as a Python scoring
    // function would and still resolves the grouped correct
    // classifier beside the incorrect standalone classifier, 2
    // scored at accuracy 1 / 2, with no provenance marker left.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const deep: GradingResult = {
      pass: true,
      score: 1,
      reason: 'deep ok',
      assertion: { type: 'javascript', value: 'return true;' },
    };
    const sharedClassifier: GradingResult = {
      ...classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1),
      componentResults: [deep],
    };
    const sharedGroup: GradingResult = {
      pass: true,
      score: 1,
      reason: 'group ok',
      componentResults: [sharedClassifier],
    };
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let markSecondEntered!: () => void;
    const secondEntered = new Promise<void>((resolve) => {
      markSecondEntered = resolve;
    });
    const secondParent = new AssertionsResult({});
    secondParent.addResult({ index: 0, result: sharedGroup });
    secondParent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const secondResultPromise = secondParent.testResult(async (_scores, context) => {
      markSecondEntered();
      await secondGate;
      deep.componentResults = [];
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: JSON.parse(JSON.stringify(context!.componentResults)) as GradingResult[],
      };
    });
    await secondEntered;
    const firstParent = new AssertionsResult({});
    firstParent.addResult({ index: 0, result: sharedGroup });
    firstParent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const firstResult = await firstParent.testResult(async (_scores, context) => {
      const clone = { ...sharedClassifier };
      Object.defineProperty(clone, 'componentResults', {
        configurable: true,
        get() {
          throw new Error('clone component list unreadable');
        },
      });
      deep.componentResults = [clone];
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: context!.componentResults,
      };
    });
    expect(firstResult.pass).toBe(false);
    expect(firstResult.reason).toContain('Scoring function error');
    // The second call is still in flight, so its stamp on the
    // shared classifier survives the first call cleanup.
    expect(sharedClassifier.metadata?.componentResultProvenance).toBeDefined();
    releaseSecond();
    const secondResult = await secondResultPromise;
    expect(JSON.stringify(secondResult)).not.toContain('componentResultProvenance');
    expect(JSON.stringify(firstResult)).not.toContain('componentResultProvenance');
    const summary = calculateGraderCalibration([{ gradingResult: secondResult }]);
    expect(summary).toBeDefined();
    expect(summary!.scoredAssertions).toBe(2);
    expect(summary!.excludedAssertions).toBe(0);
    expect(summary!.accuracy).toBeCloseTo(0.5);
  });

  it('retires provenance stamps when stamping itself throws', async () => {
    // The standalone classifier component list reads as absent
    // while the flattened list and its snapshot are built, then
    // throws when the stamping walk reads it, after that entry has
    // already been stamped. The aggregation rejects and the scorer
    // never runs, and no stamp is left on the entry or registered
    // as still active.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const wrong = classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0);
    let accesses = 0;
    Object.defineProperty(wrong, 'componentResults', {
      configurable: true,
      get() {
        accesses++;
        if (accesses >= 3) {
          throw new Error('component list unreadable');
        }
        return undefined;
      },
    });
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    parent.addResult({ index: 1, result: wrong });
    let scorerRan = false;
    await expect(
      parent.testResult(async () => {
        scorerRan = true;
        return { pass: true, score: 1, reason: 'custom scoring' };
      }),
    ).rejects.toThrow('component list unreadable');
    expect(scorerRan).toBe(false);
    expect(wrong.metadata).toEqual({ classification: { cat: 0.6, dog: 0.4 } });
  });

  it('strips returned clones when reading the scoring result throws', async () => {
    // A scorer returns JSON clones whose group component list
    // throws on the reads that validate and convert the returned
    // result, then reads normally. The aggregation records a
    // scoring error, and cleanup still strips every stamp from
    // the returned clones and the retained flattened list.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    let returnedClones: GradingResult[] = [];
    const result = await parent.testResult(async (_scores, context) => {
      returnedClones = JSON.parse(JSON.stringify(context!.componentResults)) as GradingResult[];
      const children = returnedClones[0].componentResults;
      let accesses = 0;
      Object.defineProperty(returnedClones[0], 'componentResults', {
        configurable: true,
        get() {
          accesses++;
          if (accesses <= 2) {
            throw new Error('clone component list unreadable');
          }
          return children;
        },
      });
      return { pass: true, score: 1, reason: 'custom scoring', componentResults: returnedClones };
    });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('Scoring function error');
    expect(JSON.stringify(returnedClones)).not.toContain('componentResultProvenance');
    expect(JSON.stringify(result)).not.toContain('componentResultProvenance');
  });

  it('treats a retired provenance stamp as a genuine metadata value', async () => {
    // A stamp value captured while a scorer ran is retired when
    // that call cleanup finishes, including when the scorer
    // returned clones. An entry in a later aggregation carrying
    // that string as its own metadata keeps it: cleanup restores
    // it instead of treating it as a stamp still in flight. The
    // grouped correct classifier and the incorrect standalone
    // classifier still count 2 at accuracy 1 / 2.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const firstParent = new AssertionsResult({});
    firstParent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    firstParent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    let capturedStamp: unknown;
    await firstParent.testResult(async (_scores, context) => {
      capturedStamp = context!.componentResults![2].metadata?.componentResultProvenance;
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: JSON.parse(JSON.stringify(context!.componentResults)) as GradingResult[],
      };
    });
    expect(typeof capturedStamp).toBe('string');
    const secondParent = new AssertionsResult({});
    secondParent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    const wrong = classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0);
    wrong.metadata = { ...wrong.metadata, componentResultProvenance: capturedStamp };
    secondParent.addResult({ index: 1, result: wrong });
    const result = await secondParent.testResult(async () => ({
      pass: true,
      score: 1,
      reason: 'custom scoring',
    }));
    expect(wrong.metadata?.componentResultProvenance).toBe(capturedStamp);
    const summary = calculateGraderCalibration([{ gradingResult: result }]);
    expect(summary).toBeDefined();
    expect(summary!.scoredAssertions).toBe(2);
    expect(summary!.accuracy).toBeCloseTo(0.5);
  });

  it('does not serialize every subtree for deeply nested grader results', () => {
    // 2,000 nested wrappers with no classifier anywhere: keying each
    // occurrence by its whole serialized subtree made this quadratic
    // (tens of seconds for a roughly 216 KB result), stalling every
    // summary export. Interned bottom-up identities keep it linear, so
    // this returns promptly; the test timeout is the regression check.
    let node: GradingResult = { pass: true, score: 1, reason: 'leaf' };
    for (let i = 0; i < 2000; i++) {
      node = {
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        assertion: { type: 'javascript', value: 'return { pass: true };' },
        componentResults: [node],
      };
    }
    // Mimic the one-level flattening testResult() emits at the top:
    // [outermost wrapper, shallow copy of the next wrapper]. The tree
    // is passed as built rather than through a JSON round-trip:
    // JSON.stringify itself recurses and overflows the smaller stack
    // on some platforms at this depth, which is not the calculator
    // behavior under test.
    const nextWrapper = (node.componentResults as GradingResult[])[0];
    const flattenedTop = {
      componentResults: [node, { ...nextWrapper }],
    };
    const summary = calculateGraderCalibration([{ gradingResult: flattenedTop }]);
    expect(summary).toBeUndefined();
  });

  it('terminates when nested copies depend on each other', async () => {
    // A scorer places two flattened group copies in separate wrappers,
    // puts the original second group beneath the first copy, and the
    // original first group beneath the second copy, while the
    // originals themselves remain leaves. Each copy looks redundant
    // only because of the occurrence beneath the other copy, so
    // resolving one as a copy withdraws the support for the other
    // and the pair must not oscillate forever. Neither copy is
    // skipped: both copies and both originals are traversed, 4
    // scored at accuracy 1 / 2, before and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const groupA: GradingResult = {
      ...classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1),
      componentResults: [{ pass: true, score: 1, reason: 'leaf ok' }],
    };
    const groupB: GradingResult = {
      ...classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
      componentResults: [{ pass: true, score: 1, reason: 'leaf ok' }],
    };
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: { pass: true, score: 1, reason: 'grader ok', componentResults: [groupA] },
    });
    parent.addResult({
      index: 1,
      result: { pass: true, score: 1, reason: 'grader ok', componentResults: [groupB] },
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const components = context!.componentResults!;
      const copyA = components[1];
      const copyB = components[3];
      groupA.componentResults = [];
      groupB.componentResults = [];
      copyA.componentResults = [groupB];
      copyB.componentResults = [groupA];
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [
          { pass: true, score: 1, reason: 'wrapper ok', componentResults: [copyA] },
          { pass: true, score: 1, reason: 'wrapper ok', componentResults: [copyB] },
        ],
      };
    });
    expect(parentResult.pass).toBe(true);
    expect(parentResult.metadata?.componentResultsNestedCopyEntries).toEqual({
      '0': [],
      '1': [],
    });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(4);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('preserves copy roles when a scorer promotes a nested list to the root', async () => {
    // An embedded aggregate already holds a flattened list: a group
    // with one correct classifier, the flattened copy of that
    // classifier, and an incorrect classifier. A scorer that returns
    // that nested list as the root list, in process or as serialized
    // clones, retains the copy even though none of its entries were
    // in the outer flattened list: 2 scored at accuracy 1 / 2, not
    // 3 at 2 / 3, before and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    for (const serialized of [false, true]) {
      const inner = new AssertionsResult({});
      inner.addResult({
        index: 0,
        result: {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
        },
      });
      inner.addResult({
        index: 1,
        result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
      });
      const parent = new AssertionsResult({});
      parent.addResult({ index: 0, result: await inner.testResult() });
      const parentResult = await parent.testResult(async (_scores, context) => {
        const components = serialized
          ? (JSON.parse(JSON.stringify(context!.componentResults)) as GradingResult[])
          : context!.componentResults!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: components[0].componentResults,
        };
      });
      expect(parentResult.metadata?.componentResultsFlattened).toBeUndefined();
      expect(parentResult.metadata?.componentResultsCopyEntries).toEqual([1]);
      for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.excludedAssertions).toBe(0);
        expect(summary!.accuracy).toBeCloseTo(0.5);
      }
    }
  });

  it('detects a serialized scorer mutation of a nested component list', async () => {
    // The assert-set holds an empty group, an independent correct
    // classifier, and an incorrect one. A Python scorer receives the
    // flattened list as JSON, appends a correct classifier beneath
    // the empty group inside the set, and returns the clones. The
    // original objects are untouched, so the change is visible only
    // by comparing the returned identity-resolved lists against the
    // snapshot: the added classifier is genuine, 3 scored at
    // accuracy 2 / 3, not 2 at 0.5, before and after JSON.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const correct = () => classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1);
    const set = new AssertionsResult({
      parentAssertionSet: {
        index: 0,
        assertionSet: {
          type: 'assert-set',
          assert: [
            { type: 'classifier', value: 'cat' },
            { type: 'classifier', value: 'dog' },
          ],
        },
      },
    });
    set.addResult({
      index: 0,
      result: { pass: true, score: 1, reason: 'group ok', componentResults: [] },
    });
    set.addResult({ index: 1, result: correct() });
    set.addResult({
      index: 2,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: await set.testResult() });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const clones = JSON.parse(JSON.stringify(context!.componentResults)) as GradingResult[];
      clones[0].componentResults![0].componentResults!.push(correct());
      return { pass: true, score: 1, reason: 'custom scoring', componentResults: clones };
    });
    expect(parentResult.metadata?.componentResultsNestedCopyEntries).toEqual({ '0': [] });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
  });

  it('preserves array metadata when stamping provenance', async () => {
    // A custom grader can return array metadata. Stamping provenance
    // must not replace it with a plain object: the scorer still sees
    // the array it was given, and the stored result keeps it.
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'grader ok',
        metadata: ['tag'] as unknown as GradingResult['metadata'],
      },
    });
    let scorerSawTag = false;
    const parentResult = await parent.testResult(async (_scores, context) => {
      const metadata = context!.componentResults![0].metadata as unknown as string[];
      scorerSawTag = Array.isArray(metadata) && metadata.includes('tag');
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: context!.componentResults,
      };
    });
    expect(scorerSawTag).toBe(true);
    expect(parentResult.componentResults![0].metadata).toEqual(['tag']);
  });

  it('reserves provenance claims for retained stamped entries', async () => {
    // A scorer prepends a shallow clone of the flattened copy while
    // retaining the supplied flattened list. The retained stamped
    // entry keeps its provenance claim, so the clone is a genuine
    // scorer addition: 3 scored at accuracy 2 / 3, the same as
    // appending the clone, before and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const components = context!.componentResults!;
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [{ ...components[1] }, ...components],
      };
    });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
  });

  it('counts a repeated retained flattened copy as a genuine addition', async () => {
    // A scorer returns the received list with the flattened copy
    // repeated: [...components, components[1]]. The first copy is
    // redundant beside the group holding the original, and the
    // repeat is a scorer addition, so the correct grouped
    // classifier, the incorrect standalone classifier, and the
    // repeated correct copy are 3 scored at accuracy 2 / 3, the
    // same as serializing the returned list inside the callback,
    // before and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const components = context!.componentResults!;
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [...components, components[1]],
      };
    });
    expect(parentResult.metadata?.componentResultsCopyEntries).toEqual([1]);
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
    // With the original group removed, the first copy is the
    // surviving evaluation and the repeat counts beside it: the
    // correct copy twice and the incorrect standalone classifier
    // are 3 scored at accuracy 2 / 3, with no copy recorded.
    const orphanParent = new AssertionsResult({});
    orphanParent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    orphanParent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const orphanResult = await orphanParent.testResult(async (_scores, context) => {
      const components = context!.componentResults!;
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [components[1], components[1], components[2]],
      };
    });
    expect(orphanResult.metadata?.componentResultsCopyEntries).toEqual([]);
    for (const candidate of [orphanResult, JSON.parse(JSON.stringify(orphanResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
  });

  it('records copy roles when a scoring callback edits a copy and throws', async () => {
    // A scorer edits the flattened copy's reason in place and then
    // throws. The retained list stands with the edit, so its copy
    // roles are recorded as a successful callback records them:
    // the correct grouped classifier and the incorrect standalone
    // classifier are 2 scored at accuracy 1 / 2, not 3 at 2 / 3,
    // before and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      context!.componentResults![1].reason = 'edited by scorer';
      throw new Error('scorer failed');
    });
    expect(parentResult.pass).toBe(false);
    expect(parentResult.reason).toBe('Scoring function error: scorer failed');
    expect(parentResult.metadata?.componentResultsCopyEntries).toEqual([1]);
    expect(JSON.stringify(parentResult)).not.toContain('componentResultProvenance');
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
    // A scorer that repeats the copy in place and then throws
    // leaves that repeat in the retained list as a genuine
    // addition: 3 scored at accuracy 2 / 3, with only the first
    // copy recorded as redundant.
    const pushedParent = new AssertionsResult({});
    pushedParent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    pushedParent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const pushedResult = await pushedParent.testResult(async (_scores, context) => {
      const components = context!.componentResults!;
      components[1].reason = 'edited by scorer';
      components.push(components[1]);
      throw new Error('scorer failed');
    });
    expect(pushedResult.pass).toBe(false);
    expect(pushedResult.metadata?.componentResultsCopyEntries).toEqual([1]);
    for (const candidate of [pushedResult, JSON.parse(JSON.stringify(pushedResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
  });

  it('resolves clones spliced into the retained list when no list is returned', async () => {
    // A scorer replaces the received list contents with clones of
    // itself and returns no component list, so the retained clones
    // are the effective list: the correct grouped classifier and
    // the incorrect standalone classifier are 2 scored at accuracy
    // 1 / 2, with no provenance stamp left behind, before and after
    // a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const components = context!.componentResults!;
      components.splice(0, components.length, ...structuredClone(components));
      return { pass: true, score: 1, reason: 'custom scoring' };
    });
    expect(parentResult.metadata?.componentResultsCopyEntries).toEqual([1]);
    expect(JSON.stringify(parentResult)).not.toContain('componentResultProvenance');
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('resolves root and nested copy decisions against the same tree', async () => {
    // A scorer empties an embedded aggregate original group, moves
    // its flattened group copy beneath a fresh wrapper, and retains
    // the flattened classifier copy at the root. The nested group
    // copy is skipped because its empty original survives, so the
    // classifier inside it supports nothing and the root classifier
    // copy is the surviving occurrence: 2 scored at accuracy 1 / 2,
    // before and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const inner = new AssertionsResult({});
    inner.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    const aggregate = await inner.testResult();
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: aggregate });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const components = context!.componentResults!;
      components[0].componentResults![0].componentResults = [];
      components[0].componentResults!.splice(1, 1);
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [
          components[0],
          { pass: true, score: 1, reason: 'wrapper ok', componentResults: [components[1]] },
          components[2],
          components[3],
        ],
      };
    });
    expect(parentResult.metadata?.componentResultsCopyEntries).toEqual([]);
    // The embedded aggregate list at path 0 also records its
    // refreshed empty roles: its saved copy index pointed at the
    // flattened classifier copy the scorer removed from it.
    expect(parentResult.metadata?.componentResultsNestedCopyEntries).toEqual({
      '0': [],
      '1': [0],
    });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('terminates when joint root and nested copy roles would oscillate', async () => {
    // A scorer rewires four received leaves into an acyclic shared
    // tree: it returns [aCopy, c, bCopy, dCopy] and assigns child
    // lists c: [a], bCopy: [cCopy], cCopy: [d], and dCopy: [bCopy].
    // Counting support reached through a skipped root copy as
    // genuine made the joint resolver alternate between root copy
    // indexes [0] and [0, 2] forever, hanging evaluation. The
    // settled reading skips aCopy (a survives beneath c) and bCopy
    // (b survives as the repeat beneath dCopy), and skips the
    // cCopy beneath that repeat (c survives at the root), so each
    // of the four evaluations counts once, before and after a JSON
    // round trip.
    function classifierResult(label: string): GradingResult {
      return {
        pass: true,
        score: 1,
        reason: label,
        assertion: { type: 'classifier', value: label },
        metadata: { classification: { [label]: 1 } },
      };
    }
    const leaves = ['a', 'b', 'c', 'd'].map(classifierResult);
    const parent = new AssertionsResult({});
    leaves.forEach((leaf, index) => {
      parent.addResult({
        index,
        result: { pass: true, score: 1, reason: `group ${index}`, componentResults: [leaf] },
      });
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const components = context!.componentResults!;
      const aCopy = components[1];
      const bCopy = components[3];
      const cCopy = components[5];
      const dCopy = components[7];
      const [a, , c, d] = leaves;
      c.componentResults = [a];
      bCopy.componentResults = [cCopy];
      cCopy.componentResults = [d];
      dCopy.componentResults = [bCopy];
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [aCopy, c, bCopy, dCopy],
      };
    });
    expect(parentResult.pass).toBe(true);
    expect(parentResult.metadata?.componentResultsCopyEntries).toEqual([0, 2]);
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(4);
      expect(summary!.excludedAssertions).toBe(0);
      expect(summary!.accuracy).toBeCloseTo(1);
    }
  });

  it('stops ancestor searches after finding a genuine root', async () => {
    // Distinct leaves referenced both directly and beneath one
    // shared deep branch: every flattened leaf copy is redundant
    // through its direct genuine reference, so the ancestor search
    // must not retraverse the branch's whole chain per leaf. That
    // retraversal was quadratic in leaf count times wrapper
    // depth; stopping at the genuine root keeps aggregation
    // near-linear. The check is a counted-work growth ratio
    // between two scales: quadrupling both counts multiplies
    // near-linear work by about four, while the quadratic
    // retraversal multiplies by about sixteen. The ratio bound
    // sits between the two growth rates. Counted work is
    // deterministic; repeated runs count identically and
    // the least-work run is kept only to keep the diff small.
    const run = async (leafCount: number, wrapperCount: number): Promise<number> => {
      const leaves: GradingResult[] = [];
      const parent = new AssertionsResult({});
      for (let index = 0; index < leafCount; index++) {
        const leaf: GradingResult = {
          pass: true,
          score: 1,
          reason: `leaf ${index}`,
          assertion: { type: 'classifier', value: `label ${index}` },
          metadata: { classification: { [`label ${index}`]: 1 } },
        };
        leaves.push(leaf);
        parent.addResult({
          index,
          result: { pass: true, score: 1, reason: `group ${index}`, componentResults: [leaf] },
        });
      }
      let work = 0;
      const stopWork = startWorkCounter();
      let parentResult: GradingResult;
      try {
        parentResult = await parent.testResult(async (_scores, context) => {
          const components = context!.componentResults!;
          let branch: GradingResult = {
            pass: true,
            score: 1,
            reason: 'branch base',
            componentResults: leaves,
          };
          for (let index = 0; index < wrapperCount; index++) {
            branch = {
              pass: true,
              score: 1,
              reason: `wrapper ${index}`,
              componentResults: [branch],
            };
          }
          const copies = components.filter((_component, index) => index % 2 === 1);
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [...leaves, branch, ...copies],
          };
        });
        work = stopWork();
      } catch (error) {
        stopWork();
        throw error;
      }
      expect(parentResult.pass).toBe(true);
      expect(parentResult.metadata?.componentResultsCopyEntries).toHaveLength(leafCount);
      return work;
    };
    await run(1000, 100);
    let small = Number.POSITIVE_INFINITY;
    let large = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 3; round++) {
      small = Math.min(small, await run(5000, 500));
      large = Math.min(large, await run(20000, 2000));
    }
    expect(large / Math.max(small, 1)).toBeLessThan(8);
  });

  it('counts repeated copies across component list boundaries', async () => {
    // A scorer returns two fresh wrappers, one holding the original
    // group plus its flattened classifier child and another holding
    // that same child again. The repeat is a genuine added
    // occurrence across the list boundary: 3 scored at accuracy
    // 2 / 3, the same as serializing the returned list inside the
    // callback, before and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    parent.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const components = context!.componentResults!;
      const wrap = (kids: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: kids,
      });
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [
          wrap([components[0], components[1]]),
          wrap([components[1]]),
          components[2],
        ],
      };
    });
    expect(parentResult.metadata?.componentResultsNestedCopyEntries?.['0']).toEqual([1]);
    expect(parentResult.metadata?.componentResultsNestedCopyEntries?.['1']).toEqual([]);
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(3);
      expect(summary!.accuracy).toBeCloseTo(2 / 3);
    }
  });

  it('preserves supporting occurrences beyond the second alias path', async () => {
    // A shared wrapper is reached first beneath two nested copy
    // candidates and then along a genuine retained path. The
    // genuine path supports skipping the classifier flattened copy,
    // so the correct shared classifier and the incorrect standalone
    // classifier are 2 scored at accuracy 1 / 2, before and after a
    // JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const shared: GradingResult = {
      pass: true,
      score: 1,
      reason: 'shared wrapper',
      componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
    };
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: { pass: true, score: 1, reason: 'holder one', componentResults: [shared] },
    });
    parent.addResult({
      index: 1,
      result: { pass: true, score: 1, reason: 'holder two', componentResults: [shared] },
    });
    parent.addResult({
      index: 2,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared.componentResults![0]],
      },
    });
    parent.addResult({
      index: 3,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const components = context!.componentResults!;
      components[1].componentResults = [shared];
      components[3].componentResults = [shared];
      const wrap = (kids: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: kids,
      });
      return {
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [
          wrap([components[1]]),
          wrap([components[3]]),
          shared,
          wrap([components[5]]),
          components[6],
        ],
      };
    });
    expect(parentResult.metadata?.componentResultsNestedCopyEntries?.['3']).toEqual([0]);
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('settles copies of a shared child in an embedded aggregate without quadratic roots', async () => {
    // An already aggregated result holds many groups sharing one
    // child, and embedding it emits a group copy and a leaf copy
    // per group. Every leaf copy is settled by the genuine
    // aggregate root, so resolving roles must not copy the full
    // candidate root set per leaf: the quadratic version takes
    // seconds and hundreds of megabytes at this width, so the test
    // timeout is the regression check.
    const child: GradingResult = {
      pass: true,
      score: 1,
      reason: 'pass',
      assertion: { type: 'classifier', value: 'cat' },
      metadata: { classification: { cat: 0.8, dog: 0.2 } },
    };
    const inner = new AssertionsResult({});
    for (let index = 0; index < 2_000; index++) {
      inner.addResult({
        index,
        result: { pass: true, score: 1, reason: 'group ok', componentResults: [child] },
      });
    }
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: await inner.testResult() });
    parent.addResult({
      index: 1,
      result: {
        pass: false,
        score: 0,
        reason: 'fail',
        assertion: { type: 'classifier', value: 'dog' },
        metadata: { classification: { cat: 0.6, dog: 0.4 } },
      },
    });
    const parentResult = await parent.testResult();
    expect(parentResult.metadata?.componentResultsCopyEntries).toHaveLength(4_000);
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2_001);
      expect(summary!.accuracy).toBeCloseTo(2_000 / 2_001);
    }
  });

  it('refreshes saved copy indexes after a scorer removes the last nested copy', async () => {
    // The embedded aggregate recorded copy index 1 for the flattened
    // copy of the grouped classifier, with the incorrect sibling at
    // index 2. Removing that last copy moves the sibling into index
    // 1, so the saved indexes must be refreshed: one correct grouped
    // classifier and one incorrect sibling score two at 0.5, not one
    // at 1.
    const correct: GradingResult = {
      pass: true,
      score: 1,
      reason: 'pass',
      assertion: { type: 'classifier', value: 'cat' },
      metadata: { classification: { cat: 0.8, dog: 0.2 } },
    };
    const incorrect: GradingResult = {
      pass: false,
      score: 0,
      reason: 'fail',
      assertion: { type: 'classifier', value: 'dog' },
      metadata: { classification: { cat: 0.6, dog: 0.4 } },
    };
    const inner = new AssertionsResult({});
    inner.addResult({
      index: 0,
      result: { pass: true, score: 1, reason: 'group ok', componentResults: [correct] },
    });
    inner.addResult({ index: 1, result: incorrect });
    const innerResult = await inner.testResult();
    expect(innerResult.metadata?.componentResultsCopyEntries).toEqual([1]);
    expect(innerResult.metadata?.assertionSet).toBeUndefined();

    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: innerResult });
    const parentResult = await parent.testResult(async (_scores, context) => {
      const embedded = context!.componentResults![0];
      embedded.componentResults!.splice(1, 1);
      return { pass: true, score: 1, reason: 'custom scoring' };
    });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('does not score a selected component again at the aggregate root', async () => {
    // Selecting an existing classifier result as the final verdict
    // copies its assertion and classification onto the aggregate
    // while the original component list is retained. That selection
    // is not another classifier execution: one correct and one
    // incorrect assertion score two at 0.5, not three at 1 / 3.
    const parent = new AssertionsResult({});
    parent.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'pass',
        assertion: { type: 'classifier', value: 'cat' },
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      },
    });
    parent.addResult({
      index: 1,
      result: {
        pass: false,
        score: 0,
        reason: 'fail',
        assertion: { type: 'classifier', value: 'dog' },
        metadata: { classification: { cat: 0.6, dog: 0.4 } },
      },
    });
    const parentResult = await parent.testResult(
      async (_scores, context) => context!.componentResults![1],
    );
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });
  it('retains copy roles for an aggregate constructed inside a scorer', async () => {
    // A scorer can build and return a fresh runAssertions aggregate
    // instead of promoting the list it received. That aggregate's
    // flattened copy of the assert-set classifier is known to the
    // copy registry even though none of its entries was received by
    // this call, so its list is flattened, not raw: one correct
    // grouped classifier and one incorrect standalone classifier
    // score two at 0.5, not three at 2 / 3, before and after a JSON
    // round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const outer = new AssertionsResult({});
    outer.addResult({ index: 0, result: { pass: true, score: 1, reason: 'placeholder' } });
    const parentResult = await outer.testResult(async () => {
      const set = new AssertionsResult({
        parentAssertionSet: {
          index: 0,
          assertionSet: {
            type: 'assert-set',
            assert: [{ type: 'classifier', value: 'cat' }],
          },
        },
      });
      set.addResult({
        index: 0,
        result: classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1),
      });
      const inner = new AssertionsResult({});
      inner.addResult({ index: 0, result: await set.testResult() });
      inner.addResult({
        index: 1,
        result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
      });
      return inner.testResult();
    });
    expect(parentResult.metadata?.componentResultsCopyEntries).toEqual([1]);
    expect(parentResult.metadata?.componentResultsFlattened).toBeUndefined();
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('shares copy allowances between root and nested lists', async () => {
    // Appending a wrapper around the flattened classifier copy
    // repeats that copy entry across a list boundary: the root
    // occurrence is the redundant copy and the wrapped occurrence
    // is a genuine addition, so the correct grouped classifier,
    // the incorrect standalone classifier, and the repeat score
    // three at 2 / 3. Returning the same list through a JSON clone
    // inside the callback reads the same way, before and after a
    // JSON round trip of the stored result.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    for (const serialized of [false, true]) {
      const parent = new AssertionsResult({});
      parent.addResult({
        index: 0,
        result: {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
        },
      });
      parent.addResult({
        index: 1,
        result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
      });
      const parentResult = await parent.testResult(async (_scores, context) => {
        const components = context!.componentResults!;
        const returned: GradingResult = {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            ...components,
            {
              pass: true,
              score: 1,
              reason: 'wrapper ok',
              componentResults: [components[1]],
            },
          ],
        };
        return serialized ? JSON.parse(JSON.stringify(returned)) : returned;
      });
      expect(parentResult.metadata?.componentResultsCopyEntries).toEqual([1]);
      if (!serialized) {
        // In process the wrapped occurrence is recorded as a repeat
        // with no copy indexes; through a JSON clone it resolves
        // past the provenance allowance as a genuine entry instead,
        // so no nested roles are recorded for the wrapper. Either
        // way the repeat counts.
        expect(parentResult.metadata?.componentResultsNestedCopyEntries?.['3']).toEqual([]);
      }
      for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    }
  });

  it('refreshes saved nested-map roles after a list mutation', async () => {
    // An aggregate whose scorer wrapped its supplied flattened list
    // records only a nested copy map for the wrapper, with no copy
    // indexes of its own. Removing the wrapper's flattened
    // classifier copy in an outer scorer moves the incorrect
    // sibling into the saved copy index, so the addressed list's
    // roles must be refreshed: one correct grouped classifier and
    // one incorrect sibling score two at 0.5, not one at 1, before
    // and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const inner = new AssertionsResult({});
    inner.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    inner.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const innerResult = await inner.testResult(async (_scores, context) => ({
      pass: true,
      score: 1,
      reason: 'custom scoring',
      componentResults: [
        {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: context!.componentResults!,
        },
      ],
    }));
    expect(innerResult.metadata?.componentResultsCopyEntries).toBeUndefined();
    expect(innerResult.metadata?.componentResultsNestedCopyEntries).toEqual({ '0': [1] });

    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: innerResult });
    const parentResult = await parent.testResult(async (_scores, context) => {
      context!.componentResults![0].componentResults![0].componentResults!.splice(1, 1);
      return { pass: true, score: 1, reason: 'custom scoring' };
    });
    expect(parentResult.metadata?.componentResultsNestedCopyEntries).toEqual({ '0.0': [] });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('detects a promoted classifier beneath retained groups', async () => {
    // Selecting a classifier nested inside two retained groups as
    // the final verdict copies it onto the aggregate root while
    // the groups holding it stay in the list, and no immediate
    // root entry resolves to it. That selection is not another
    // classifier execution, in process or through a serialized
    // selection: one correct and one incorrect assertion score
    // two at 0.5, not three at 2 / 3, before and after a JSON
    // round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    for (const serialized of [false, true]) {
      const parent = new AssertionsResult({});
      parent.addResult({
        index: 0,
        result: {
          pass: true,
          score: 1,
          reason: 'grader ok',
          componentResults: [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
            },
          ],
        },
      });
      parent.addResult({
        index: 1,
        result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
      });
      const parentResult = await parent.testResult(async (_scores, context) => {
        const selected = context!.componentResults![0].componentResults![0].componentResults![0];
        return serialized ? JSON.parse(JSON.stringify(selected)) : selected;
      });
      expect(parentResult.metadata?.promotedComponentResult).toBe(true);
      for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(0.5);
      }
    }
  });

  it('coalesces alias support before expanding nested candidate groups', async () => {
    // A grader reusing one child throughout its list emits a copy
    // per alias, and moving each copy into its own wrapper makes
    // every copy a nested candidate sharing one canonical identity.
    // Each alias occurrence under the retained grader records the
    // same support for the whole candidate group, so recording it
    // per alias rescans the group every time: the quadratic version
    // The check is a counted collection-work growth ratio:
    // quadrupling the width multiplies near-linear work by
    // about four and the quadratic rescan by about sixteen,
    // so the bound sits between the two.
    const run = async (width: number): Promise<number> => {
      const child: GradingResult = { pass: true, score: 1, reason: 'child ok' };
      const parent = new AssertionsResult({});
      parent.addResult({
        index: 0,
        result: {
          pass: true,
          score: 1,
          reason: 'grader ok',
          componentResults: Array(width).fill(child),
        },
      });
      let work = 0;
      const stopWork = startWorkCounter();
      let parentResult: GradingResult;
      try {
        parentResult = await parent.testResult(async (_scores, context) => {
          const components = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              components[0],
              ...components.slice(1).map((copy) => ({
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: [copy],
              })),
            ],
          };
        });
        work = stopWork();
      } catch (error) {
        stopWork();
        throw error;
      }
      const nested = parentResult.metadata?.componentResultsNestedCopyEntries ?? {};
      expect(Object.keys(nested)).toHaveLength(width);
      expect(nested['1']).toEqual([0]);
      expect(nested[String(width)]).toEqual([0]);
      return work;
    };
    await run(1000);
    let small = Number.POSITIVE_INFINITY;
    let large = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 3; round++) {
      small = Math.min(small, await run(5000));
      large = Math.min(large, await run(20_000));
    }
    expect(large / Math.max(small, 1)).toBeLessThan(8);
  });
  it('refreshes saved nested-map roles after a list reorder', async () => {
    // An aggregate recording a nested copy map for its first entry
    // keeps that map when an outer scorer reverses its list. The
    // entry that moves into the saved path inherits the stale
    // indexes unless its roles are refreshed at its current path,
    // even though its own list never changed: the grouped correct
    // classifier and incorrect sibling in the wrapper, plus the
    // correct and incorrect classifiers in the other group, score
    // four at 0.5, not three at 2 / 3, before and after a JSON
    // round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    const inner = new AssertionsResult({});
    inner.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
      },
    });
    inner.addResult({
      index: 1,
      result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
    });
    const innerResult = await inner.testResult(async (_scores, context) => ({
      pass: true,
      score: 1,
      reason: 'custom scoring',
      componentResults: [
        {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: context!.componentResults!,
        },
        {
          pass: true,
          score: 1,
          reason: 'other ok',
          componentResults: [
            classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1),
            classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
          ],
        },
      ],
    }));
    expect(innerResult.metadata?.componentResultsNestedCopyEntries).toEqual({ '0': [1] });

    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: innerResult });
    const parentResult = await parent.testResult(async (_scores, context) => {
      context!.componentResults![0].componentResults!.reverse();
      return { pass: true, score: 1, reason: 'custom scoring' };
    });
    expect(parentResult.metadata?.componentResultsNestedCopyEntries).toEqual({
      '0.0': [],
      '0.1': [1],
    });
    for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
      const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(4);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
  });

  it('searches a shared subtree once for a promoted selection', async () => {
    // A selected classifier absent from the final list leaves the
    // promoted search walking the whole retained tree. A shared
    // chain doubling at every level is walked once per path
    // through it unless searched entries are memoized, which is
    // exponential in the depth. The bound below separates the
    // memoized search's counted work from the exponential
    // walk's; counted work is deterministic.
    let shared: GradingResult = {
      pass: true,
      score: 1,
      reason: 'leaf ok',
      componentResults: [
        {
          pass: true,
          score: 1,
          reason: 'pass',
          assertion: { type: 'classifier', value: 'cat' },
          metadata: { classification: { cat: 0.8, dog: 0.2 } },
        },
      ],
    };
    for (let level = 0; level < 24; level++) {
      shared = {
        pass: true,
        score: 1,
        reason: `level ${level} ok`,
        componentResults: [shared, shared],
      };
    }
    const run = async (): Promise<{ work: number; result: GradingResult }> => {
      const parent = new AssertionsResult({});
      parent.addResult({
        index: 0,
        result: {
          pass: true,
          score: 1,
          reason: 'grader ok',
          componentResults: [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [
                {
                  pass: true,
                  score: 1,
                  reason: 'pass',
                  assertion: { type: 'classifier', value: 'cat' },
                  metadata: { classification: { cat: 0.8, dog: 0.2 } },
                },
              ],
            },
          ],
        },
      });
      parent.addResult({
        index: 1,
        result: {
          pass: false,
          score: 0,
          reason: 'fail',
          assertion: { type: 'classifier', value: 'dog' },
          metadata: { classification: { cat: 0.6, dog: 0.4 } },
        },
      });
      const stopWork = startWorkCounter();
      let result: GradingResult;
      try {
        result = await parent.testResult(async (_scores, context) => {
          const components = context!.componentResults!;
          const selected = components[0].componentResults![0].componentResults![0];
          return { ...selected, componentResults: [shared, components[2]] };
        });
        return { work: stopWork(), result };
      } catch (error) {
        stopWork();
        throw error;
      }
    };
    let leastWork!: { work: number; result: GradingResult };
    for (let round = 0; round < 3; round++) {
      const runResult = await run();
      if (!leastWork || runResult.work < leastWork.work) {
        leastWork = runResult;
      }
    }
    // Measured counted work 340. Removing memoization is
    // caught by suite timeout, not this counter.
    expect(leastWork.work).toBeLessThan(2000);
    expect(leastWork.result.metadata?.promotedComponentResult).toBeUndefined();
  });
  it('carries saved nested copy roles by identity after a JSON reload', async () => {
    // An aggregate reloaded from persistence keeps its saved
    // nested copy map, but its copy entries are no longer known to
    // the in-process copy registry. Editing an unrelated sibling,
    // reordering the aggregate list, or removing the group holding
    // the original must not erase or misplace those roles: the
    // grouped correct classifier and incorrect sibling in the
    // wrapper plus the correct and incorrect classifiers in the
    // other group score four at 0.5, and removing the incorrect
    // classifier from the other group scores three at 2 / 3,
    // before and after a JSON round trip.
    function classifierResult(
      expected: string,
      classification: Record<string, number>,
      pass: boolean,
      score: number,
    ): GradingResult {
      return {
        pass,
        score,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification },
      };
    }
    async function reloadedAggregate(): Promise<GradingResult> {
      const inner = new AssertionsResult({});
      inner.addResult({
        index: 0,
        result: {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1)],
        },
      });
      inner.addResult({
        index: 1,
        result: classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
      });
      const innerResult = await inner.testResult(async (_scores, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [
          {
            pass: true,
            score: 1,
            reason: 'wrapper ok',
            componentResults: context!.componentResults!,
          },
          {
            pass: true,
            score: 1,
            reason: 'other ok',
            componentResults: [
              classifierResult('cat', { cat: 0.8, dog: 0.2 }, true, 1),
              classifierResult('dog', { cat: 0.6, dog: 0.4 }, false, 0),
            ],
          },
        ],
      }));
      return JSON.parse(JSON.stringify(innerResult));
    }
    const cases: {
      edit: (aggregate: GradingResult) => void;
      scored: number;
      accuracy: number;
    }[] = [
      {
        edit: (aggregate) => {
          aggregate.componentResults![1].componentResults!.push({
            pass: true,
            score: 1,
            reason: 'extra ok',
          });
        },
        scored: 4,
        accuracy: 0.5,
      },
      {
        edit: (aggregate) => {
          aggregate.componentResults![1].componentResults!.splice(1, 1);
        },
        scored: 3,
        accuracy: 2 / 3,
      },
      {
        edit: (aggregate) => {
          aggregate.componentResults!.reverse();
        },
        scored: 4,
        accuracy: 0.5,
      },
      {
        edit: (aggregate) => {
          aggregate.componentResults![0].componentResults!.splice(0, 1);
        },
        scored: 4,
        accuracy: 0.5,
      },
    ];
    for (const { edit, scored, accuracy } of cases) {
      const parent = new AssertionsResult({});
      parent.addResult({ index: 0, result: await reloadedAggregate() });
      const parentResult = await parent.testResult(async (_scores, context) => {
        edit(context!.componentResults![0]);
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(scored);
        expect(summary!.accuracy).toBeCloseTo(accuracy);
      }
    }
  });
  it('pairs reloaded copies one to one, including direct copy indexes', async () => {
    // Look-alike classifiers for different labels and identical
    // classifiers in sibling groups must keep distinct originals
    // after a JSON reload: removing the first group from the
    // wrapper leaves its copy as the surviving evaluation and the
    // second copy skipped, so two evaluations score. Direct saved
    // copy indexes on a reloaded aggregate likewise survive an
    // edit inside its group.
    function classifierResult(expected: string): GradingResult {
      return {
        pass: true,
        score: 1,
        reason: 'pass',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      };
    }
    for (const second of ['cow', 'cat']) {
      const inner = new AssertionsResult({});
      inner.addResult({
        index: 0,
        result: {
          pass: true,
          score: 1,
          reason: 'first group ok',
          componentResults: [classifierResult('cat')],
        },
      });
      inner.addResult({
        index: 1,
        result: {
          pass: true,
          score: 1,
          reason: 'second group ok',
          componentResults: [classifierResult(second)],
        },
      });
      const aggregate: GradingResult = JSON.parse(
        JSON.stringify(
          await inner.testResult(async (_scores, context) => ({
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              {
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: context!.componentResults!,
              },
            ],
          })),
        ),
      );
      const parent = new AssertionsResult({});
      parent.addResult({ index: 0, result: aggregate });
      const parentResult = await parent.testResult(async (_scores, context) => {
        context!.componentResults![0].componentResults![0].componentResults!.splice(0, 1);
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      const summary = calculateGraderCalibration([
        { gradingResult: JSON.parse(JSON.stringify(parentResult)) },
      ]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.accuracy).toBeCloseTo(second === 'cat' ? 1 : 0.5);
    }
    const inner = new AssertionsResult({});
    inner.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifierResult('cat')],
      },
    });
    inner.addResult({
      index: 1,
      result: {
        pass: false,
        score: 0,
        reason: 'fail',
        assertion: { type: 'classifier', value: 'dog' },
        metadata: { classification: { cat: 0.6, dog: 0.4 } },
      },
    });
    const aggregate: GradingResult = JSON.parse(JSON.stringify(await inner.testResult()));
    const parent = new AssertionsResult({});
    parent.addResult({ index: 0, result: aggregate });
    const parentResult = await parent.testResult(async (_scores, context) => {
      context!.componentResults![0].componentResults![0].componentResults!.push({
        pass: true,
        score: 1,
        reason: 'extra ok',
      });
      return { pass: true, score: 1, reason: 'custom scoring' };
    });
    const summary = calculateGraderCalibration([
      { gradingResult: JSON.parse(JSON.stringify(parentResult)) },
    ]);
    expect(summary).toBeDefined();
    expect(summary!.scoredAssertions).toBe(2);
    expect(summary!.accuracy).toBeCloseTo(0.5);
  });
  it('pairs reloaded copies with originals outside the addressed list', async () => {
    // The original can sit beside the wrapper holding its copy,
    // and identical unannotated leaves under groups carrying
    // different assertions are different evaluations. After a
    // JSON reload, appending to the wrapper, reversing the
    // aggregate, or removing the dog group must keep the cat and
    // dog evaluations each counted once at 0.5.
    function classifierResult(expected: string, pass = true): GradingResult {
      return {
        pass,
        score: pass ? 1 : 0,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      };
    }
    async function embed(
      aggregate: GradingResult,
      edit: (aggregate: GradingResult) => void,
    ): Promise<ReturnType<typeof calculateGraderCalibration>> {
      const parent = new AssertionsResult({});
      parent.addResult({ index: 0, result: JSON.parse(JSON.stringify(aggregate)) });
      const parentResult = await parent.testResult(async (_scores, context) => {
        edit(context!.componentResults![0]);
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      return calculateGraderCalibration([
        { gradingResult: JSON.parse(JSON.stringify(parentResult)) },
      ]);
    }
    async function outsideAggregate(): Promise<GradingResult> {
      const inner = new AssertionsResult({});
      inner.addResult({
        index: 0,
        result: {
          pass: true,
          score: 1,
          reason: 'cat group ok',
          componentResults: [classifierResult('cat')],
        },
      });
      inner.addResult({ index: 1, result: classifierResult('dog', false) });
      return inner.testResult(async (_scores, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [
          context!.componentResults![0],
          {
            pass: true,
            score: 1,
            reason: 'wrapper ok',
            componentResults: [context!.componentResults![1], context!.componentResults![2]],
          },
        ],
      }));
    }
    for (const edit of [
      (aggregate: GradingResult) => {
        aggregate.componentResults![1].componentResults!.push({
          pass: true,
          score: 1,
          reason: 'extra ok',
        });
      },
      (aggregate: GradingResult) => {
        aggregate.componentResults!.reverse();
      },
    ]) {
      const summary = await embed(await outsideAggregate(), edit);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    }
    const leaf = (): GradingResult => ({
      pass: true,
      score: 1,
      reason: 'pass',
      metadata: { classification: { cat: 0.8, dog: 0.2 } },
    });
    const inner = new AssertionsResult({});
    inner.addResult({
      index: 0,
      result: {
        pass: true,
        score: 1,
        reason: 'cat group ok',
        assertion: { type: 'classifier', value: 'cat' },
        componentResults: [leaf()],
      },
    });
    inner.addResult({
      index: 1,
      result: {
        pass: true,
        score: 1,
        reason: 'dog group ok',
        assertion: { type: 'classifier', value: 'dog' },
        componentResults: [leaf()],
      },
    });
    const aggregate = await inner.testResult(async (_scores, context) => ({
      pass: true,
      score: 1,
      reason: 'custom scoring',
      componentResults: [
        {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: [
            context!.componentResults![0],
            context!.componentResults![2],
            context!.componentResults![3],
            context!.componentResults![1],
          ],
        },
      ],
    }));
    const summary = await embed(aggregate, (candidate) => {
      candidate.componentResults![0].componentResults!.splice(1, 1);
    });
    expect(summary).toBeDefined();
    expect(summary!.scoredAssertions).toBe(2);
    expect(summary!.accuracy).toBeCloseTo(0.5);
    expect(summary!.labels).toEqual(expect.arrayContaining(['cat', 'dog']));
  });

  it('pairs misaligned reloaded copies and deep saved aggregates in linear time', async () => {
    // Copies stored in reverse order must pair from the head of
    // their content queue, not rescan a bucket per copy, and a
    // deep chain of saved aggregates must be indexed once, not
    // rewalked per saved target. Quadrupling either shape
    // multiplies a rescan sixteenfold while the keyed pass
    // grows near the fourfold size increase, so each ratio
    // bound sits at the geometric midpoint between those
    // growth rates rather than on a fixed wall-clock budget.
    const runReversed = async (count: number): Promise<{ work: number; result: GradingResult }> => {
      const groups: GradingResult[] = [];
      const copies: GradingResult[] = [];
      for (let index = 0; index < count; index++) {
        const leaf: GradingResult = {
          pass: true,
          score: 1,
          reason: 'Assertion passed',
          assertion: { type: 'classifier', value: `label${index}` },
          metadata: { classification: { cat: 0.8, dog: 0.2 } },
        };
        groups.push({
          pass: true,
          score: 1,
          reason: `group${index} ok`,
          componentResults: [leaf],
        });
        copies.push({ ...leaf });
      }
      const aggregate: GradingResult = {
        pass: true,
        score: 1,
        reason: 'aggregate ok',
        componentResults: [
          {
            pass: true,
            score: 1,
            reason: 'wrapper ok',
            componentResults: [...groups, ...copies.reverse()],
          },
        ],
        metadata: {
          componentResultsNestedCopyEntries: {
            '0': Array.from({ length: count }, (_, index) => count + index),
          },
        },
      };
      const parent = new AssertionsResult({});
      parent.addResult({ index: 0, result: JSON.parse(JSON.stringify(aggregate)) });
      const stopWork = startWorkCounter();
      let result: GradingResult;
      try {
        result = await parent.testResult(async (_scores, context) => {
          context!.componentResults![0].componentResults![0].componentResults!.push({
            pass: true,
            score: 1,
            reason: 'extra ok',
          });
          return { pass: true, score: 1, reason: 'custom scoring' };
        });
        return { work: stopWork(), result };
      } catch (error) {
        stopWork();
        throw error;
      }
    };
    await runReversed(250);
    let smallReversed = Number.POSITIVE_INFINITY;
    let largeReversed!: { work: number; result: GradingResult };
    for (let round = 0; round < 3; round++) {
      smallReversed = Math.min(smallReversed, (await runReversed(1000)).work);
      const largeRun = await runReversed(4000);
      if (!largeReversed || largeRun.work < largeReversed.work) {
        largeReversed = largeRun;
      }
    }
    expect(largeReversed.work / Math.max(smallReversed, 1)).toBeLessThan(8);
    expect(largeReversed.result.metadata?.componentResultsNestedCopyEntries?.['0.0']).toHaveLength(
      4000,
    );
    const runDeep = async (levels: number): Promise<number> => {
      let node: GradingResult = {
        pass: true,
        score: 1,
        reason: 'leaf group ok',
        componentResults: [
          {
            pass: true,
            score: 1,
            reason: 'pass',
            assertion: { type: 'classifier', value: 'cat' },
            metadata: { classification: { cat: 0.8, dog: 0.2 } },
          },
        ],
      };
      for (let level = 0; level < levels; level++) {
        node = {
          pass: true,
          score: 1,
          reason: `level${level} ok`,
          componentResults: [
            node,
            {
              pass: true,
              score: 1,
              reason: 'pass',
              assertion: { type: 'classifier', value: 'cat' },
              metadata: { classification: { cat: 0.8, dog: 0.2 } },
            },
          ],
          metadata: { componentResultsNestedCopyEntries: { '': [1] } },
        };
      }
      const deepParent = new AssertionsResult({});
      deepParent.addResult({ index: 0, result: JSON.parse(JSON.stringify(node)) });
      const stopWork = startWorkCounter();
      try {
        await deepParent.testResult(async (_scores, context) => {
          context!.componentResults![0].componentResults!.push({
            pass: true,
            score: 1,
            reason: 'extra ok',
          });
          return { pass: true, score: 1, reason: 'custom scoring' };
        });
        return stopWork();
      } catch (error) {
        stopWork();
        throw error;
      }
    };
    await runDeep(25);
    let smallDeep = Number.POSITIVE_INFINITY;
    let largeDeep = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 3; round++) {
      smallDeep = Math.min(smallDeep, await runDeep(100));
      largeDeep = Math.min(largeDeep, await runDeep(400));
    }
    expect(largeDeep / Math.max(smallDeep, 1)).toBeLessThan(8);
  });
  it('scores reloaded multi-level aggregates once per genuine evaluation', async () => {
    // Wrapping an aggregate in another aggregate emits copies of
    // its children beside it, and reloading the inner aggregate
    // from persistence must not make those copies genuine again at
    // any depth: the grouped correct classifier and the incorrect
    // sibling score two at 0.5 however many levels wrap them, and
    // two genuine copies of the base score four at 0.5. The same
    // holds for a legacy inner aggregate stored before copy
    // provenance was recorded, whose recorded roles stay
    // authoritative while its lists are unmutated, and in every
    // scorer mode.
    function classifierResult(expected: string, pass: boolean): GradingResult {
      return {
        pass,
        score: pass ? 1 : 0,
        reason: pass ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: {
          classification: pass ? { cat: 0.8, dog: 0.2 } : { cat: 0.6, dog: 0.4 },
        },
      };
    }
    async function baseResult(): Promise<GradingResult> {
      const base = new AssertionsResult({});
      base.addResult({
        index: 0,
        result: {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifierResult('cat', true)],
        },
      });
      base.addResult({ index: 1, result: classifierResult('dog', false) });
      return base.testResult();
    }
    async function aggregateOf(results: GradingResult[]): Promise<GradingResult> {
      const aggregate = new AssertionsResult({});
      results.forEach((result, index) => aggregate.addResult({ index, result }));
      return aggregate.testResult();
    }
    function stripProvenance(result: GradingResult): GradingResult {
      const clone: GradingResult = JSON.parse(JSON.stringify(result));
      const stack = [clone];
      while (stack.length > 0) {
        const node = stack.pop()!;
        if (node.metadata) {
          delete node.metadata.componentResultCopyProvenance;
          delete node.metadata.promotedComponentPath;
        }
        for (const child of node.componentResults ?? []) {
          stack.push(child);
        }
      }
      return clone;
    }
    const shapes: { inner: () => Promise<GradingResult>; scored: number }[] = [
      { inner: async () => aggregateOf([await baseResult()]), scored: 2 },
      {
        inner: async () => aggregateOf([await aggregateOf([await baseResult()])]),
        scored: 2,
      },
      {
        inner: async () => {
          const base = await baseResult();
          return aggregateOf([base, base]);
        },
        scored: 4,
      },
    ];
    for (const { inner, scored } of shapes) {
      for (const legacy of [false, true]) {
        for (const mode of ['none', 'noop', 'append', 'reverse'] as const) {
          const reloaded = legacy
            ? stripProvenance(await inner())
            : (JSON.parse(JSON.stringify(await inner())) as GradingResult);
          const outer = new AssertionsResult({});
          outer.addResult({ index: 0, result: reloaded });
          const outerResult =
            mode === 'none'
              ? await outer.testResult()
              : await outer.testResult(async (_scores, context) => {
                  if (mode === 'append') {
                    context!.componentResults!.push({
                      pass: true,
                      score: 1,
                      reason: 'extra ok',
                    });
                  } else if (mode === 'reverse') {
                    context!.componentResults!.reverse();
                  }
                  return { pass: true, score: 1, reason: 'custom scoring' };
                });
          for (const candidate of [outerResult, JSON.parse(JSON.stringify(outerResult))]) {
            const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
            expect(summary).toBeDefined();
            expect(summary!.scoredAssertions).toBe(scored);
            expect(summary!.accuracy).toBeCloseTo(0.5);
            expect(summary!.labels).toEqual(expect.arrayContaining(['cat', 'dog']));
          }
        }
      }
    }
    // Provenance is recorded with the copy roles, and malformed
    // provenance is ignored wholesale instead of skipping a genuine
    // entry or throwing.
    const base = await baseResult();
    expect(base.metadata?.componentResultCopyProvenance).toEqual([
      { copyPath: [1], originalPath: [0, 0] },
    ]);
    const corrupted: GradingResult = JSON.parse(JSON.stringify(await aggregateOf([base])));
    corrupted.componentResults![0].metadata!.componentResultCopyProvenance = [
      { copyPath: [99], originalPath: [0, 0] },
    ];
    const corruptedOuter = new AssertionsResult({});
    corruptedOuter.addResult({ index: 0, result: corrupted });
    const corruptedSummary = calculateGraderCalibration([
      { gradingResult: await corruptedOuter.testResult() },
    ]);
    expect(corruptedSummary!.scoredAssertions).toBe(2);
    expect(corruptedSummary!.accuracy).toBeCloseTo(0.5);
    // Removing the group holding the original after a reload: with
    // recorded provenance the flattened copy substitutes and both
    // evaluations still score. A legacy aggregate has no recorded
    // original to substitute from, so the copy stays skipped, the
    // bounded undercount documented on the provenance field.
    for (const legacy of [false, true]) {
      const inner = await aggregateOf([await baseResult()]);
      const reloaded = legacy
        ? stripProvenance(inner)
        : (JSON.parse(JSON.stringify(inner)) as GradingResult);
      const outer = new AssertionsResult({});
      outer.addResult({ index: 0, result: reloaded });
      const outerResult = await outer.testResult(async (_scores, context) => {
        context!.componentResults![0].componentResults![0].componentResults!.splice(0, 1);
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      const summary = calculateGraderCalibration([
        { gradingResult: JSON.parse(JSON.stringify(outerResult)) },
      ]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(legacy ? 1 : 2);
      expect(summary!.accuracy).toBeCloseTo(legacy ? 0 : 0.5);
    }
  });

  describe('copy provenance regressions', () => {
    const distribution = { cat: 0.8, dog: 0.2 };

    function classifier(expected: string): GradingResult {
      return {
        pass: expected === 'cat',
        score: expected === 'cat' ? 1 : 0,
        reason: expected === 'cat' ? 'pass' : 'fail',
        assertion: { type: 'classifier', value: expected },
        metadata: { classification: distribution },
      };
    }

    function harmless(): GradingResult {
      return {
        pass: true,
        score: 1,
        reason: 'pass',
        assertion: { type: 'contains', value: 'x' },
      };
    }

    async function aggregate(
      results: GradingResult[],
      scoringFunction?: Parameters<AssertionsResult['testResult']>[0],
    ): Promise<GradingResult> {
      const parent = new AssertionsResult({});
      results.forEach((result, index) => parent.addResult({ index, result }));
      return parent.testResult(scoringFunction);
    }

    function expectCanonical(result: GradingResult, excludedAssertions = 0): void {
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.excludedAssertions).toBe(excludedAssertions);
        expect(summary!.accuracy).toBeCloseTo(0.5);
        expect(summary!.brierScore).toBeCloseTo(0.68);
        expect(summary!.expectedCalibrationError).toBeCloseTo(0.3);
        expect(summary!.confusionMatrix).toEqual({
          cat: { cat: 1, dog: 0 },
          dog: { cat: 1, dog: 0 },
        });
      }
    }

    // Largest argument count of any single Array.prototype.push
    // call while fn runs. Appending a wide candidate list with
    // an argument spread, push(...candidates), shows up here
    // as one call carrying the whole list, which is what
    // exceeds the engine argument limit at larger widths.
    // Counting it directly keeps the spread regressions below
    // deterministic at a fixture size that fits the suite
    // timeout, instead of relying on a width past the limit
    // of whichever engine runs the suite.
    async function maxPushArguments(fn: () => Promise<void>): Promise<number> {
      const original = Array.prototype.push;
      let largest = 0;
      Array.prototype.push = function (this: unknown[], ...args: unknown[]) {
        largest = Math.max(largest, args.length);
        return original.apply(this, args);
      } as typeof Array.prototype.push;
      try {
        await fn();
      } finally {
        Array.prototype.push = original;
      }
      return largest;
    }

    async function promotedAggregate(children: GradingResult[]): Promise<GradingResult> {
      return aggregate(children, async (_scores, context) => context!.componentResults![0]);
    }

    it('5069463930 refreshes a promoted path when an outer scorer reorders descendants', async () => {
      const inner = await promotedAggregate([classifier('cat'), classifier('dog')]);
      expect(inner.metadata?.promotedComponentPath).toEqual([0]);
      expectCanonical(inner);

      const outer = await aggregate([inner], async (_scores, context) => {
        context!.componentResults![0].componentResults!.reverse();
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      expect(outer.componentResults![0].metadata?.promotedComponentPath).toEqual([1]);
      expectCanonical(outer);
    });

    it('5112077132 uses promoted-aware contexts when resolving verdict paths', () => {
      // Outer promoted cat verdict points through an inner
      // promoted dog aggregate to an unannotated leaf. Main
      // traversal scores the leaf under cat; path validation
      // must do the same instead of inheriting dog from the
      // intermediate promoted node, or the outer root scores
      // again: three at 2 / 3 instead of two at 1 / 2.
      const leaf: GradingResult = {
        pass: true,
        score: 1,
        reason: 'leaf',
        metadata: { classification: distribution },
      };
      const inner: GradingResult = {
        pass: false,
        score: 0,
        reason: 'inner promoted dog',
        assertion: { type: 'classifier', value: 'dog' },
        metadata: { classification: distribution, promotedComponentResult: true },
        componentResults: [leaf],
      };
      const promoted: GradingResult = {
        pass: true,
        score: 1,
        reason: 'outer promoted cat',
        assertion: { type: 'classifier', value: 'cat' },
        metadata: {
          classification: distribution,
          promotedComponentResult: true,
          promotedComponentPath: [0, 0],
        },
        componentResults: [inner],
      };
      const outer: GradingResult = {
        pass: true,
        score: 1,
        reason: 'cat group',
        assertion: { type: 'classifier', value: 'cat' },
        componentResults: [promoted, classifier('dog')],
      };
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5112587415 uses the terminal promoted node own context', () => {
      const terminal: GradingResult = {
        pass: true,
        score: 1,
        reason: 'terminal promoted cat',
        assertion: { type: 'classifier', value: 'cat' },
        metadata: { classification: distribution, promotedComponentResult: true },
        componentResults: [classifier('cat'), classifier('dog')],
      };
      const wrapper: GradingResult = {
        pass: true,
        score: 1,
        reason: 'javascript wrapper',
        assertion: { type: 'javascript', value: 'return true' },
        componentResults: [terminal],
      };
      const promoted: GradingResult = {
        pass: true,
        score: 1,
        reason: 'outer promoted cat',
        assertion: { type: 'classifier', value: 'cat' },
        metadata: {
          classification: distribution,
          promotedComponentResult: true,
          promotedComponentPath: [0, 0],
        },
        componentResults: [wrapper],
      };
      const outer: GradingResult = {
        pass: true,
        score: 1,
        reason: 'cat group',
        componentResults: [promoted],
      };
      // Two wrappers deep: intermediate promoted dog discarded,
      // terminal promoted cat own context settles.
      const deep: GradingResult = JSON.parse(JSON.stringify(outer));
      deep.componentResults![0].metadata!.promotedComponentPath = [0, 0, 0];
      deep.componentResults![0].componentResults = [
        {
          pass: false,
          score: 0,
          reason: 'intermediate promoted dog',
          assertion: { type: 'classifier', value: 'dog' },
          metadata: { classification: distribution, promotedComponentResult: true },
          componentResults: [wrapper],
        },
      ];
      for (const candidate of [
        outer,
        JSON.parse(JSON.stringify(outer)),
        deep,
        JSON.parse(JSON.stringify(deep)),
      ]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5112928270 indexes a promoted aggregate under each child inheritance', async () => {
      // The same promoted aggregate retained directly and under
      // a javascript wrapper: its own assertion key is identical
      // in both places, but its children inherit no context in
      // one and javascript in the other. Merging the two
      // occurrence contexts indexes only one descendant context
      // and leaves a redundant emitted group copy genuine: five
      // observations at 3 / 5 instead of four at 1 / 2, in
      // either input order, live and after persistence.
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      });
      const inner = await aggregate(
        [group(), classifier('dog')],
        async (_s, context) =>
          context!.componentResults!.find((entry) => entry.assertion?.value === 'dog')!,
      );
      const jsWrap = (entry: GradingResult): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'javascript wrapper',
        assertion: { type: 'javascript', value: 'return true' },
        componentResults: [entry],
      });
      for (const inputs of [
        [inner, jsWrap(inner)],
        [jsWrap(inner), inner],
      ]) {
        const outer = await aggregate(inputs);
        for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(4);
          expect(summary!.accuracy).toBeCloseTo(1 / 2);
        }
      }
    });

    it('5112928278 allocates a serialized copy claim to the supported occurrence', async () => {
      // A scorer that JSON-serializes its return loses the
      // nested copy identity before role resolution runs: the
      // unsupported root clone consumed the sole stamp
      // allowance in traversal order, so the supported nested
      // clone beside the original resolved as a raw addition
      // and scored again, four at 3 / 4 instead of the
      // in-process three at 2 / 3, in either order.
      const shared = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const wrap = (entries: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: entries,
      });
      for (const serialize of [false, true]) {
        for (const mirror of [false, true]) {
          const result = await aggregate(
            [group(), group(), classifier('dog')],
            async (_s, context) => {
              const received = context!.componentResults!;
              const returned = mirror
                ? [wrap([shared, received[1]]), received[1], received[4]]
                : [received[1], wrap([shared, received[1]]), received[4]];
              return {
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: serialize ? JSON.parse(JSON.stringify(returned)) : returned,
              };
            },
          );
          for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
            const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
            expect(summary!.scoredAssertions).toBe(3);
            expect(summary!.accuracy).toBeCloseTo(2 / 3);
          }
        }
      }
    });

    it('5112928278 keeps serialized repeats genuine past the supported claim', async () => {
      // Support priority spends the one allowance on the
      // first supported nested clone only: a second nested
      // clone in the same list, and a clone in a sibling
      // wrapper after it, are genuine repeats in the
      // serialized return exactly as in process.
      const shared = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const wrap = (entries: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: entries,
      });
      for (const returned of [
        (received: GradingResult[]) => [
          received[1],
          wrap([shared, received[1], received[1]]),
          received[4],
        ],
        (received: GradingResult[]) => [
          received[1],
          wrap([shared, received[1]]),
          wrap([received[1]]),
          received[4],
        ],
      ]) {
        const result = await aggregate(
          [group(), group(), classifier('dog')],
          async (_s, context) => ({
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: JSON.parse(JSON.stringify(returned(context!.componentResults!))),
          }),
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(4);
          expect(summary!.accuracy).toBeCloseTo(3 / 4);
        }
      }
    });

    it('5113070259 does not reuse a skipped root copy allowance nested', async () => {
      // Retaining the group already skips its root copy, so the
      // supported nested occurrence of the same copy is a
      // genuine repeat, not a second skip sharing one
      // allowance: four observations at 3 / 4, either order,
      // live, scorer-serialized, and after persistence. Two
      // nested occurrences are both genuine. Two supported
      // copy identities in one list each skip beside the
      // original while the unskipped root copy scores, three
      // at 2 / 3 in either labelling. Duplicating the whole
      // returned list duplicates its reading, except that a
      // root copy skipped in the first half is a genuine
      // repeat in the second, so the retained-group
      // duplication reads nine at 7 / 9, not twice four.
      // Fresh equal objects with no copy lineage are
      // independent observations, not a duplication.
      const shared = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const wrap = (entries: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: entries,
      });
      const cases: {
        returned: (received: GradingResult[]) => GradingResult[];
        scored: number;
        accuracy: number;
      }[] = [
        {
          returned: (r) => [r[0], r[1], wrap([shared, r[1]]), r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          returned: (r) => [r[0], wrap([shared, r[1]]), r[1], r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          returned: (r) => [r[2], r[3], wrap([shared, r[3]]), r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          returned: (r) => [r[0], r[1], wrap([shared, r[1], r[1]]), r[4]],
          scored: 5,
          accuracy: 4 / 5,
        },
        {
          returned: (r) => [r[1], wrap([shared, r[1], r[3]]), r[4]],
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          returned: (r) => [r[3], wrap([shared, r[3], r[1]]), r[4]],
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          returned: (r) => [wrap([shared, r[1], r[3]]), r[1], r[4]],
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          returned: (r) => [wrap([shared, r[3], r[1]]), r[3], r[4]],
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          // Root holds the copy skipped beside its group and
          // again as a genuine repeat: the nested occurrence
          // stays genuine in either root order.
          returned: (r) => [r[0], r[1], r[1], wrap([shared, r[1]]), r[4]],
          scored: 5,
          accuracy: 4 / 5,
        },
        {
          returned: (r) => [r[1], r[0], r[1], wrap([shared, r[1]]), r[4]],
          scored: 5,
          accuracy: 4 / 5,
        },
        {
          returned: (r) => [r[1], wrap([r[1], r[3], shared]), r[4]],
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          returned: (r) => [r[1], r[3], wrap([shared, r[1], r[3]]), r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          returned: (r) => {
            const list = [r[1], wrap([shared, r[1]]), r[4]];
            return [...list, ...list];
          },
          scored: 6,
          accuracy: 4 / 6,
        },
        {
          returned: (r) => {
            const list = [wrap([shared, r[1]]), r[4]];
            return [...list, ...list];
          },
          scored: 4,
          accuracy: 2 / 4,
        },
        {
          returned: (r) => {
            const list = [r[0], r[1], wrap([shared, r[1]]), r[4]];
            return [...list, ...list];
          },
          scored: 9,
          accuracy: 7 / 9,
        },
      ];
      for (const serialize of [false, true]) {
        for (const { returned, scored, accuracy } of cases) {
          const result = await aggregate(
            [group(), group(), classifier('dog')],
            async (_s, context) => {
              const list = returned(context!.componentResults!);
              return {
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: serialize ? JSON.parse(JSON.stringify(list)) : list,
              };
            },
          );
          for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
            const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
            expect(summary!.scoredAssertions).toBe(scored);
            expect(summary!.accuracy).toBeCloseTo(accuracy);
          }
        }
        // Negative: fresh equal halves with no copy lineage
        // keep every observation.
        for (const returned of [
          () => [classifier('cat'), classifier('dog'), classifier('cat'), classifier('dog')],
          () => [group(), classifier('dog'), group(), classifier('dog')],
        ]) {
          const result = await aggregate([group(), group(), classifier('dog')], async () => {
            const list = returned();
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: serialize ? JSON.parse(JSON.stringify(list)) : list,
            };
          });
          for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
            const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
            expect(summary!.scoredAssertions).toBe(4);
            expect(summary!.accuracy).toBeCloseTo(2 / 4);
          }
        }
      }
    });

    it('5113216438 preserves promoted child context in selection snapshots', async () => {
      // A promoted cat path crosses a promoted dog aggregate to
      // an unannotated leaf. The snapshot must record the leaf
      // under the enclosing cat context, not dog, or a no-op
      // outer scorer clears the promotion and the root scores
      // again: three at 2 / 3 instead of two at 1 / 2.
      const leaf: GradingResult = {
        pass: true,
        score: 1,
        reason: 'leaf',
        metadata: { classification: distribution },
      };
      const inner: GradingResult = {
        pass: false,
        score: 0,
        reason: 'inner promoted dog',
        assertion: { type: 'classifier', value: 'dog' },
        metadata: { classification: distribution, promotedComponentResult: true },
        componentResults: [leaf],
      };
      const promoted: GradingResult = {
        pass: true,
        score: 1,
        reason: 'outer promoted cat',
        assertion: { type: 'classifier', value: 'cat' },
        metadata: {
          classification: distribution,
          promotedComponentResult: true,
          promotedComponentPath: [0, 0],
        },
        componentResults: [inner],
      };
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'cat group',
        assertion: { type: 'classifier', value: 'cat' },
        componentResults: [promoted, classifier('dog')],
      };
      const result = await aggregate([group], async (_s, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: context!.componentResults,
      }));
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5113216443 transfers an unsupported nested copy claim to a supported list', async () => {
      // The first nested occurrence has no original beside it
      // and only reserves the allowance; the supported
      // occurrence beside the original in a distinct nested
      // list takes it and skips, exactly as the serialized
      // return reads: three at 2 / 3, not four at 3 / 4. A
      // supported claim is spent: a second supported list and
      // a second unsupported list each score their repeat.
      const shared = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const wrap = (entries: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: entries,
      });
      const cases: {
        returned: (received: GradingResult[]) => GradingResult[];
        scored: number;
        accuracy: number;
      }[] = [
        { returned: (r) => [wrap([r[3]]), wrap([r[3], shared]), r[4]], scored: 3, accuracy: 2 / 3 },
        { returned: (r) => [wrap([shared, r[3]]), wrap([r[3]]), r[4]], scored: 3, accuracy: 2 / 3 },
        {
          returned: (r) => [wrap([shared, r[3]]), wrap([shared, r[3]]), r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
        { returned: (r) => [wrap([r[3]]), wrap([r[3]]), r[4]], scored: 3, accuracy: 2 / 3 },
        { returned: (r) => [wrap([r[1]]), wrap([shared, r[1]]), r[4]], scored: 3, accuracy: 2 / 3 },
        {
          // The second unsupported occurrence is genuine and
          // spends the allowance, so the later supported
          // occurrence is genuine too: no double transfer.
          returned: (r) => [wrap([r[3]]), wrap([r[3]]), wrap([shared, r[3]]), r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
      ];
      for (const serialize of [false, true]) {
        for (const { returned, scored, accuracy } of cases) {
          const result = await aggregate(
            [group(), group(), classifier('dog')],
            async (_s, context) => {
              const list = returned(context!.componentResults!);
              return {
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: serialize ? JSON.parse(JSON.stringify(list)) : list,
              };
            },
          );
          for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
            const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
            expect(summary!.scoredAssertions).toBe(scored);
            expect(summary!.accuracy).toBeCloseTo(accuracy);
          }
        }
      }
    });

    it('5113502395 reserves the supporting original past reparented clones', async () => {
      // Two nested clones of the shared original exhaust its
      // stamp allowance in traversal order, leaving the
      // standalone original beside the emitted copy
      // unresolved as support, so the serialized return
      // counted the copy again: five at 4 / 5 instead of the
      // in-process four at 3 / 4. The supporting occurrence
      // claims ahead of reparented clones of the same entry,
      // in either order and for either group's copy, and a
      // supporting occurrence in a nested list beside the
      // copy is reserved the same way.
      const shared = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const wrap = (entries: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: entries,
      });
      const cases: {
        returned: (received: GradingResult[]) => GradingResult[];
        scored: number;
        accuracy: number;
      }[] = [
        {
          returned: (r) => [wrap([shared, shared]), shared, r[1], r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          returned: (r) => [shared, wrap([shared, shared]), r[1], r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          returned: (r) => [wrap([shared, shared]), shared, r[3], r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          returned: (r) => [wrap([shared, shared, shared]), shared, r[1], r[4]],
          scored: 5,
          accuracy: 4 / 5,
        },
        {
          returned: (r) => [wrap([shared, shared]), wrap([shared, r[1]]), r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
        // Support at the root for a nested copy, and support
        // beside one copy while the other copy sits at the
        // root: reservation is not limited to an original
        // beside its copy in one list.
        {
          returned: (r) => [wrap([shared, shared]), shared, wrap([r[1]]), r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          returned: (r) => [wrap([shared, shared]), r[1], wrap([shared, r[3]]), r[4]],
          scored: 5,
          accuracy: 4 / 5,
        },
        // One standalone original supports one skip; the
        // second group's copy still counts. Two standalone
        // originals support both skips.
        {
          returned: (r) => [wrap([shared, shared]), shared, r[1], r[3], r[4]],
          scored: 5,
          accuracy: 4 / 5,
        },
        {
          returned: (r) => [wrap([shared, shared]), shared, shared, r[1], r[3], r[4]],
          scored: 5,
          accuracy: 4 / 5,
        },
        // Over-supply: more standalone originals than copies
        // reserve only as many as there are copies; the rest
        // keep normal order and count as genuine repeats.
        {
          returned: (r) => [wrap([shared, shared]), shared, shared, shared, r[1], r[4]],
          scored: 6,
          accuracy: 5 / 6,
        },
        // No standalone original: the copy counts in both
        // readings, and a nested original is not standalone
        // support either.
        { returned: (r) => [wrap([shared, shared]), r[1], r[4]], scored: 4, accuracy: 3 / 4 },
        {
          returned: (r) => [wrap([shared, shared]), wrap([shared]), r[1], r[4]],
          scored: 5,
          accuracy: 4 / 5,
        },
      ];
      for (const serialize of [false, true]) {
        for (const { returned, scored, accuracy } of cases) {
          const result = await aggregate(
            [group(), group(), classifier('dog')],
            async (_s, context) => {
              const list = returned(context!.componentResults!);
              return {
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: serialize ? JSON.parse(JSON.stringify(list)) : list,
              };
            },
          );
          for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
            const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
            expect(summary!.scoredAssertions).toBe(scored);
            expect(summary!.accuracy).toBeCloseTo(accuracy);
          }
        }
      }
    });

    it('5113812821 marks a list-local skipped copy as having spent its allowance', async () => {
      // The first copy is already skipped in its own list
      // beside its retained group, but that claim was marked
      // unsupported because its sibling is the group, not the
      // original, so the supported list took the allowance
      // again and both copies skipped: three at 2 / 3 live
      // instead of the serialized four at 3 / 4. A recorded
      // skip spends the allowance on every support path; an
      // unrecorded unsupported reserve still transfers.
      const shared = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const wrap = (entries: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: entries,
      });
      const cases: {
        returned: (received: GradingResult[]) => GradingResult[];
        scored: number;
        accuracy: number;
      }[] = [
        {
          returned: (r) => [wrap([r[0], r[1]]), wrap([shared, r[1]]), r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          returned: (r) => [wrap([shared, r[1]]), wrap([r[0], r[1]]), r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          returned: (r) => [wrap([r[2], r[3]]), wrap([shared, r[3]]), r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          returned: (r) => [wrap([wrap([r[0], r[1]])]), wrap([shared, r[1]]), r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          returned: (r) => [wrap([r[0], r[1]]), wrap([shared, r[1], r[3]]), r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
        // Cross-group sibling is not recorded, so the
        // supported list still takes the one allowance.
        {
          returned: (r) => [wrap([r[2], r[1]]), wrap([shared, r[1]]), r[4]],
          scored: 4,
          accuracy: 3 / 4,
        },
      ];
      for (const serialize of [false, true]) {
        for (const { returned, scored, accuracy } of cases) {
          const result = await aggregate(
            [group(), group(), classifier('dog')],
            async (_s, context) => {
              const list = returned(context!.componentResults!);
              return {
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: serialize ? JSON.parse(JSON.stringify(list)) : list,
              };
            },
          );
          for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
            const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
            expect(summary!.scoredAssertions).toBe(scored);
            expect(summary!.accuracy).toBeCloseTo(accuracy);
          }
        }
      }
    });

    it('5113812825 preserves promoted selections across inherited contexts', async () => {
      // An unannotated promoted aggregate selecting a
      // distribution-only entry, retained directly and under
      // a classifier wrapper: the snapshot kept only the
      // first occurrence assertion key, so refresh rewrote
      // the shared record to an outside path and the wrapped
      // root scored again beside its selected entry after
      // persistence or serialization: four at 2 / 4 instead
      // of three at 1 / 3 with one excluded, in either
      // order. Each occurrence refreshes against its own
      // effective inherited context.
      const makePromoted = async (): Promise<GradingResult> => {
        const selected: GradingResult = {
          pass: true,
          score: 1,
          reason: 'distribution only',
          metadata: { classification: distribution },
        };
        return aggregate([selected, classifier('dog')], async (_s, context) => {
          return context!.componentResults![0];
        });
      };
      const wrapAs = (value: string, entries: GradingResult[]): GradingResult => ({
        pass: value === 'cat',
        score: value === 'cat' ? 1 : 0,
        reason: 'wrapper ok',
        assertion: { type: 'classifier', value },
        componentResults: entries,
      });
      const cases: {
        inputs: (p: GradingResult) => GradingResult[];
        scored: number;
        accuracy: number;
        excluded: number;
      }[] = [
        { inputs: (p) => [p, wrapAs('cat', [p])], scored: 3, accuracy: 1 / 3, excluded: 1 },
        { inputs: (p) => [wrapAs('cat', [p]), p], scored: 3, accuracy: 1 / 3, excluded: 1 },
        { inputs: (p) => [p, wrapAs('dog', [p])], scored: 3, accuracy: 0, excluded: 1 },
        {
          inputs: (p) => [wrapAs('cat', [p]), wrapAs('dog', [p])],
          scored: 4,
          accuracy: 1 / 4,
          excluded: 2,
        },
        {
          inputs: (p) => [wrapAs('dog', [p]), wrapAs('cat', [p])],
          scored: 4,
          accuracy: 1 / 4,
          excluded: 2,
        },
        {
          inputs: (p) => [p, wrapAs('cat', [p]), wrapAs('dog', [p])],
          scored: 5,
          accuracy: 1 / 5,
          excluded: 2,
        },
        // Same-context sharing is preserved.
        {
          inputs: (p) => [wrapAs('cat', [p]), wrapAs('cat', [p])],
          scored: 4,
          accuracy: 2 / 4,
          excluded: 2,
        },
        { inputs: (p) => [p, p], scored: 2, accuracy: 0, excluded: 0 },
      ];
      for (const serialize of [false, true]) {
        for (const { inputs, scored, accuracy, excluded } of cases) {
          const promoted = await makePromoted();
          expect(promoted.metadata?.promotedComponentPath).toEqual([0]);
          const result = await aggregate(inputs(promoted), async (_s, context) => ({
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: serialize
              ? JSON.parse(JSON.stringify(context!.componentResults))
              : context!.componentResults,
          }));
          for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
            const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
            expect(summary!.scoredAssertions).toBe(scored);
            expect(summary!.accuracy).toBeCloseTo(accuracy);
            expect(summary!.excludedAssertions).toBe(excluded);
          }
          // Persisted metadata: no occurrence record names an
          // outside path.
          const persisted = JSON.stringify(result);
          expect(persisted).not.toContain('"promotedComponentPath":[-1');
        }
      }
    });

    it('5113999494 rebases copied origin records after serialized scoring', async () => {
      // A scorer that JSON-round-trips the received list
      // hands back clones of the group, its flattened copy,
      // and the sibling. The copy clone was recorded skipped
      // in the inner aggregate, but the origin record copied
      // onto it still named the pre-serialization group,
      // which is not in the returned tree, so aggregating
      // the inner result again counted the newly emitted
      // copy of the already-skipped leaf: three at 2 / 3
      // instead of two at 1 / 2, including after persisting
      // the outer result. Reloading the inner result first
      // read two. The copied lineage must name the returned
      // group clone, so the copy stays skipped in every
      // later aggregation, and a filtered-out group leaves
      // the copy as the surviving genuine occurrence.
      const group = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: children,
      });
      const wrap = (entries: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: entries,
      });
      const clone = (entry: GradingResult): GradingResult =>
        JSON.parse(JSON.stringify(entry)) as GradingResult;
      const expectReading = (result: GradingResult, scored: number, accuracy: number): void => {
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(scored);
          expect(summary!.accuracy).toBeCloseTo(accuracy);
          expect(summary!.excludedAssertions).toBe(0);
        }
      };
      // Each case builds a fresh inner aggregate, then reads
      // the outer no-scorer aggregation of it. The oracle is
      // the reload control and the genuine-leaf decomposition
      // stated per case, never the live reading.
      const cases: {
        inner: () => Promise<GradingResult>;
        scored: number;
        accuracy: number;
      }[] = [
        {
          // Exact shape: correct leaf in a group, incorrect
          // sibling, JSON-echo scorer. Two genuine leaves.
          inner: () =>
            aggregate([group([classifier('cat')]), classifier('dog')], async (_s, context) => ({
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: JSON.parse(JSON.stringify(context!.componentResults)),
            })),
          scored: 2,
          accuracy: 1 / 2,
        },
        {
          // Order mirror: sibling first.
          inner: () =>
            aggregate([classifier('dog'), group([classifier('cat')])], async (_s, context) => ({
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: JSON.parse(JSON.stringify(context!.componentResults)),
            })),
          scored: 2,
          accuracy: 1 / 2,
        },
        {
          // The returned clones in reverse order: the rebase
          // follows the corresponding returned group, not
          // the saved position.
          inner: () =>
            aggregate([group([classifier('cat')]), classifier('dog')], async (_s, context) => {
              const received = context!.componentResults!;
              return {
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: JSON.parse(
                  JSON.stringify([received[2], received[1], received[0]]),
                ),
              };
            }),
          scored: 2,
          accuracy: 1 / 2,
        },
        {
          // Two distinct correct leaves in one group: each
          // emitted copy recounts on the broken reading, so
          // the outer count rises by two, not one.
          inner: () =>
            aggregate(
              [group([classifier('cat'), classifier('cat')]), classifier('dog')],
              async (_s, context) => ({
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: JSON.parse(JSON.stringify(context!.componentResults)),
              }),
            ),
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          // Filtered parent: the scorer drops the group
          // clone, so the copy clone is the surviving
          // occurrence of the leaf and counts once. No
          // corresponding returned group exists, and no
          // orphan lineage may resurrect a skip.
          inner: () =>
            aggregate([group([classifier('cat')]), classifier('dog')], async (_s, context) => {
              const received = context!.componentResults!;
              return {
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: JSON.parse(JSON.stringify([received[1], received[2]])),
              };
            }),
          scored: 2,
          accuracy: 1 / 2,
        },
        {
          // Duplicated copy clone: exactly one copy
          // occurrence is skipped, the duplicate counts.
          inner: () =>
            aggregate([group([classifier('cat')]), classifier('dog')], async (_s, context) => {
              const received = context!.componentResults!;
              return {
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: JSON.parse(
                  JSON.stringify([received[0], received[1], received[1], received[2]]),
                ),
              };
            }),
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          // Several corresponding groups: two distinct
          // clones of the group beside one copy clone. The
          // leaf counts once per group occurrence and the
          // copy stays skipped; the correspondence must not
          // resolve silently by position to a group the
          // copy does not stand for.
          inner: () =>
            aggregate([group([classifier('cat')]), classifier('dog')], async (_s, context) => {
              const received = context!.componentResults!;
              const returned = JSON.parse(JSON.stringify(received)) as GradingResult[];
              const secondGroup = JSON.parse(JSON.stringify(received[0])) as GradingResult;
              return {
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: [returned[0], secondGroup, returned[1], returned[2]],
              };
            }),
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          // Partial serialization: only the group crosses
          // JSON, the copy stays live. The live copy's
          // origin names the pre-serialization group while
          // the tree holds its clone.
          inner: () =>
            aggregate([group([classifier('cat')]), classifier('dog')], async (_s, context) => {
              const received = context!.componentResults!;
              return {
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: [clone(received[0]), received[1], received[2]],
              };
            }),
          scored: 2,
          accuracy: 1 / 2,
        },
        {
          // Live echo pin: the origin parent is in the
          // returned tree and the reading must not move.
          inner: () =>
            aggregate([group([classifier('cat')]), classifier('dog')], async (_s, context) => ({
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: context!.componentResults,
            })),
          scored: 2,
          accuracy: 1 / 2,
        },
        {
          // The group and copy clones retained under a
          // fresh wrapper.
          inner: () =>
            aggregate([group([classifier('cat')]), classifier('dog')], async (_s, context) => {
              const received = JSON.parse(
                JSON.stringify(context!.componentResults),
              ) as GradingResult[];
              return {
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: [wrap([received[0], received[1]]), received[2]],
              };
            }),
          scored: 2,
          accuracy: 1 / 2,
        },
      ];
      for (const { inner, scored, accuracy } of cases) {
        const innerResult = await inner();
        expectReading(innerResult, scored, accuracy);
        const outer = await aggregate([innerResult]);
        expectReading(outer, scored, accuracy);
        // Re-aggregating the outer result, live and
        // reloaded, must not compound or heal silently.
        expectReading(await aggregate([outer]), scored, accuracy);
        const reloadedInner = await inner();
        expectReading(
          await aggregate([JSON.parse(JSON.stringify(reloadedInner))]),
          scored,
          accuracy,
        );
      }
      // Double serialization: a JSON-echo scorer over the
      // inner result, then a no-scorer outer aggregation.
      // Each level rebases onto its own returned clones.
      const inner = await aggregate(
        [group([classifier('cat')]), classifier('dog')],
        async (_s, context) => ({
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: JSON.parse(JSON.stringify(context!.componentResults)),
        }),
      );
      const middle = await aggregate([inner], async (_s, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: JSON.parse(JSON.stringify(context!.componentResults)),
      }));
      expectReading(middle, 2, 1 / 2);
      expectReading(await aggregate([middle]), 2, 1 / 2);
      // The caller's original records are not mutated by
      // the rebase: the group and leaf handed in read
      // exactly as before the aggregation.
      const leaf = classifier('cat');
      const originalGroup = group([leaf]);
      const sibling = classifier('dog');
      const before = JSON.stringify([originalGroup, sibling]);
      const untouched = await aggregate([originalGroup, sibling], async (_s, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: JSON.parse(JSON.stringify(context!.componentResults)),
      }));
      expect(JSON.stringify([originalGroup, sibling])).toBe(before);
      expectReading(await aggregate([untouched]), 2, 1 / 2);
    });

    it('5113999502 revokes pending candidates when transferring a copy allowance', async () => {
      // The sole emitted copy first stands alone in a
      // wrapper, where it only reserves the allowance as a
      // pending candidate, and then beside its original in
      // a second wrapper, which takes the allowance and
      // skips. The pending entry was still in the candidate
      // list at transfer time, so later resolution also
      // skipped it against the retained group: three at
      // 2 / 3 instead of four at 3 / 4, including after
      // persistence. Serializing the identical return read
      // four. Transferring the allowance must revoke the
      // pending candidate tied to that claim, and only that
      // candidate: a second identity's pending candidate
      // still skips against its own retained group.
      const group = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: children,
      });
      const wrap = (entries: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: entries,
      });
      const expectReading = (result: GradingResult, scored: number, accuracy: number): void => {
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(scored);
          expect(summary!.accuracy).toBeCloseTo(accuracy);
          expect(summary!.excludedAssertions).toBe(0);
        }
      };
      // One group: received [g, copy, bad]. Every case runs
      // live and serialized; the serialized reading is the
      // oracle control and both must agree.
      const oneGroup: {
        returned: (received: GradingResult[], leaf: GradingResult) => GradingResult[];
        scored: number;
        accuracy: number;
      }[] = [
        {
          // Exact shape.
          returned: (r, leaf) => [wrap([r[1]]), r[0], wrap([r[1], leaf]), r[2]],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          // Supported first mirror: the allowance is spent
          // before the pending occurrence, which counts.
          returned: (r, leaf) => [wrap([r[1], leaf]), r[0], wrap([r[1]]), r[2]],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          // Pending only, no transfer: the candidate still
          // skips against the retained group. Revocation
          // must not blanket-clear candidates.
          returned: (r) => [wrap([r[1]]), r[0], r[2]],
          scored: 2,
          accuracy: 1 / 2,
        },
        {
          // Two pending occurrences before the transfer:
          // both count, exactly one copy occurrence skips.
          returned: (r, leaf) => [wrap([r[1]]), wrap([r[1]]), r[0], wrap([r[1], leaf]), r[2]],
          scored: 5,
          accuracy: 4 / 5,
        },
        {
          // Pending on both sides of the transfer.
          returned: (r, leaf) => [wrap([r[1]]), r[0], wrap([r[1], leaf]), wrap([r[1]]), r[2]],
          scored: 5,
          accuracy: 4 / 5,
        },
        {
          // A second supported list after the transfer
          // counts its copy; revocation does not re-arm.
          returned: (r, leaf) => [wrap([r[1]]), r[0], wrap([r[1], leaf]), wrap([r[1], leaf]), r[2]],
          scored: 6,
          accuracy: 5 / 6,
        },
        {
          // No retained group: the pending occurrence is
          // genuine once the supported occurrence takes the
          // allowance, exactly as serialized.
          returned: (r, leaf) => [wrap([r[1]]), wrap([r[1], leaf]), r[2]],
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          // Deep pending occurrence.
          returned: (r, leaf) => [wrap([wrap([r[1]])]), r[0], wrap([r[1], leaf]), r[2]],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          // Recorded-with-support first: the list-local
          // skip beside the retained group spends the
          // allowance and the supported occurrence counts.
          returned: (r, leaf) => [wrap([r[0], r[1]]), wrap([r[1], leaf]), r[2]],
          scored: 4,
          accuracy: 3 / 4,
        },
      ];
      for (const serialize of [false, true]) {
        for (const { returned, scored, accuracy } of oneGroup) {
          const leaf = classifier('cat');
          const result = await aggregate(
            [group([leaf]), classifier('dog')],
            async (_s, context) => {
              const list = returned(context!.componentResults!, leaf);
              return {
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: serialize ? JSON.parse(JSON.stringify(list)) : list,
              };
            },
          );
          expectReading(result, scored, accuracy);
        }
      }
      // Every order of the exact shape's four entries reads
      // the same: the pending candidate is revoked whether
      // it stands before or after the transfer and wherever
      // the retained group sits.
      const orders = [
        [0, 1, 2, 3],
        [0, 2, 1, 3],
        [1, 0, 2, 3],
        [1, 2, 0, 3],
        [2, 0, 1, 3],
        [2, 1, 0, 3],
        [3, 0, 1, 2],
        [3, 2, 1, 0],
      ];
      for (const order of orders) {
        const leaf = classifier('cat');
        const result = await aggregate([group([leaf]), classifier('dog')], async (_s, context) => {
          const received = context!.componentResults!;
          const parts = [wrap([received[1]]), received[0], wrap([received[1], leaf]), received[2]];
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: order.map((index) => parts[index]),
          };
        });
        expectReading(result, 4, 3 / 4);
      }
      // The exact shape's recorded indexes: only the
      // supported list records the skip; the revoked
      // pending list records nothing.
      {
        const leaf = classifier('cat');
        const result = await aggregate([group([leaf]), classifier('dog')], async (_s, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              wrap([received[1]]),
              received[0],
              wrap([received[1], leaf]),
              received[2],
            ],
          };
        });
        expectReading(result, 4, 3 / 4);
        const nested = result.metadata?.componentResultsNestedCopyEntries as
          | Record<string, number[]>
          | undefined;
        expect(nested?.['0'] ?? []).toEqual([]);
        expect(nested?.['2']).toEqual([0]);
        // The revoked occurrence extracted alone is a
        // genuine leaf.
        expectReading(await aggregate([result.componentResults![0]]), 1, 1);
      }
      // Two groups sharing the leaf: received
      // [g1, c1, g2, c2, bad]. Only c1 transfers, so c2's
      // pending candidate still skips against g2; a blanket
      // revocation would read six. When both transfer,
      // both pending occurrences count.
      const twoGroups: {
        returned: (received: GradingResult[], leaf: GradingResult) => GradingResult[];
        scored: number;
        accuracy: number;
      }[] = [
        {
          returned: (r, leaf) => [wrap([r[1]]), wrap([r[3]]), r[0], r[2], wrap([r[1], leaf]), r[4]],
          scored: 5,
          accuracy: 4 / 5,
        },
        {
          returned: (r, leaf) => [
            wrap([r[1]]),
            wrap([r[3]]),
            r[0],
            r[2],
            wrap([r[1], leaf]),
            wrap([r[3], leaf]),
            r[4],
          ],
          scored: 7,
          accuracy: 6 / 7,
        },
      ];
      for (const serialize of [false, true]) {
        for (const { returned, scored, accuracy } of twoGroups) {
          const leaf = classifier('cat');
          const result = await aggregate(
            [group([leaf]), group([leaf]), classifier('dog')],
            async (_s, context) => {
              const list = returned(context!.componentResults!, leaf);
              return {
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: serialize ? JSON.parse(JSON.stringify(list)) : list,
              };
            },
          );
          expectReading(result, scored, accuracy);
        }
      }
    });

    it('5113999494 and 5113999502 crossed fixture separates the two fixes', async () => {
      // One tree carrying both defects: a pending copy of
      // the second group's leaf transfers to a supported
      // list beside the retained second group, while the
      // first group and its copy return as JSON clones.
      // The first reading is short by the pending skip;
      // re-aggregating it recounts the cloned copy, so the
      // two errors cancel in the outer count alone. The
      // separating assertions are the first reading, the
      // outer recorded copy indexes, and the nested
      // recorded indexes: each fix alone leaves one of
      // them wrong, and only both together read five at
      // 4 / 5 with the pending list recording nothing and
      // every emitted outer copy recorded skipped.
      const group = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: children,
      });
      const wrap = (entries: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: entries,
      });
      const leafOne = classifier('cat');
      const leafTwo = classifier('cat');
      const result = await aggregate(
        [group([leafOne]), group([leafTwo]), classifier('dog')],
        async (_s, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              wrap([received[3]]),
              received[2],
              wrap([received[3], leafTwo]),
              JSON.parse(JSON.stringify(received[0])),
              JSON.parse(JSON.stringify(received[1])),
              received[4],
            ],
          };
        },
      );
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(5);
        expect(summary!.accuracy).toBeCloseTo(4 / 5);
      }
      const nested = result.metadata?.componentResultsNestedCopyEntries as
        | Record<string, number[]>
        | undefined;
      expect(nested?.['0'] ?? []).toEqual([]);
      expect(nested?.['2']).toEqual([0]);
      const outer = await aggregate([result]);
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(5);
        expect(summary!.accuracy).toBeCloseTo(4 / 5);
      }
      expect(outer.metadata?.componentResultsCopyEntries).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it('5113999494 and 5113999502 round2 holders, B9, sibling lineage, historic rows', async () => {
      // Round 2 folds the fix-seat Major: the B9 shape moved
      // under Fix B, so it gets its own regression here with
      // the holder and recorded indexes asserted, not counts
      // alone; sibling lineage is probed with one group
      // dropped and with one group live beside a cloned
      // sibling; and the historic classes the plan added
      // (same object and cycle, persisted records without
      // stamps, scorer throw and retry, stale indexes,
      // concurrency, cache reset, same wrapper twice) each
      // get a row whose oracle is stated before the reading.
      const group = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: children,
      });
      const wrap = (entries: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: entries,
      });
      const clone = (entry: GradingResult): GradingResult =>
        JSON.parse(JSON.stringify(entry)) as GradingResult;
      const expectReading = (result: GradingResult, scored: number, accuracy: number): void => {
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(scored);
          expect(summary!.accuracy).toBeCloseTo(accuracy);
          expect(summary!.excludedAssertions).toBe(0);
        }
      };
      const provenance = (result: GradingResult) => result.metadata?.componentResultCopyProvenance;
      const nested = (result: GradingResult) =>
        result.metadata?.componentResultsNestedCopyEntries as Record<string, number[]> | undefined;

      // B9: two groups share the leaf; received
      // [g1, c1, g2, c2, bad] and the scorer returns
      // [wrap([c1]), wrap([g1, c1]), wrap([leaf, c1]), bad].
      // The pending first wrap and the recorded-with-support
      // second wrap both read genuine once the supported
      // third wrap spends the one allowance: five at 4 / 5,
      // the serialized identical return is the oracle, and
      // only the supported list records the skip, at index
      // 1 beside the leaf. On the pushed v42 tree this read
      // four at 3 / 4 with the pending list recording [0].
      for (const serialize of [false, true]) {
        const leaf = classifier('cat');
        const result = await aggregate(
          [group([leaf]), group([leaf]), classifier('dog')],
          async (_s, context) => {
            const received = context!.componentResults!;
            const list = [
              wrap([received[1]]),
              wrap([received[0], received[1]]),
              wrap([leaf, received[1]]),
              received[4],
            ];
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: serialize ? JSON.parse(JSON.stringify(list)) : list,
            };
          },
        );
        expectReading(result, 5, 4 / 5);
        expect(result.metadata?.componentResultsCopyEntries).toEqual([]);
        expect(nested(result)?.['0'] ?? []).toEqual([]);
        expect(nested(result)?.['1'] ?? []).toEqual([]);
        expect(nested(result)?.['2']).toEqual([1]);
        expect(provenance(result)).toEqual([{ copyPath: [2, 1], originalPath: [1, 0, 0] }]);
        expectReading(await aggregate([result]), 5, 4 / 5);
      }

      // Holder, parent, and index assertions for Fix A. The
      // exact serialized shape records the copy at root
      // index 1 with its original under the returned group
      // clone at [0, 0]; the outer aggregation records every
      // emitted copy and names each original in the inner
      // list. A filtered group leaves no recorded copy and
      // no provenance: the copy is the surviving genuine
      // occurrence. Two distinct group clones beside one
      // copy clone record the copy once, holder at group
      // level, never resolved silently by position to a
      // second skip. A live copy beside a cloned group
      // records the same holder as the fully serialized
      // shape, including the nested record in the outer
      // aggregation.
      {
        const inner = await aggregate(
          [group([classifier('cat')]), classifier('dog')],
          async (_s, context) => ({
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: JSON.parse(JSON.stringify(context!.componentResults)),
          }),
        );
        expectReading(inner, 2, 1 / 2);
        expect(inner.metadata?.componentResultsCopyEntries).toEqual([1]);
        expect(provenance(inner)).toEqual([{ copyPath: [1], originalPath: [0, 0] }]);
        const outer = await aggregate([inner]);
        expectReading(outer, 2, 1 / 2);
        expect(outer.metadata?.componentResultsCopyEntries).toEqual([1, 2, 3]);
        expect(provenance(outer)).toEqual([
          { copyPath: [1], originalPath: [0, 0] },
          { copyPath: [2], originalPath: [0, 1] },
          { copyPath: [3], originalPath: [0, 2] },
        ]);
      }
      {
        const inner = await aggregate(
          [group([classifier('cat')]), classifier('dog')],
          async (_s, context) => {
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: JSON.parse(JSON.stringify([received[1], received[2]])),
            };
          },
        );
        expectReading(inner, 2, 1 / 2);
        expect(inner.metadata?.componentResultsCopyEntries).toEqual([]);
        expect(provenance(inner)).toBeUndefined();
        const outer = await aggregate([inner]);
        expectReading(outer, 2, 1 / 2);
        expect(outer.metadata?.componentResultsCopyEntries).toEqual([1, 2]);
      }
      {
        const inner = await aggregate(
          [group([classifier('cat')]), classifier('dog')],
          async (_s, context) => {
            const received = context!.componentResults!;
            const returned = JSON.parse(JSON.stringify(received)) as GradingResult[];
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [returned[0], clone(received[0]), returned[1], returned[2]],
            };
          },
        );
        expectReading(inner, 3, 2 / 3);
        expect(inner.metadata?.componentResultsCopyEntries).toEqual([2]);
        expect(provenance(inner)).toEqual([{ copyPath: [2], originalPath: [0, 0] }]);
        expectReading(await aggregate([inner]), 3, 2 / 3);
      }
      {
        const inner = await aggregate(
          [group([classifier('cat')]), classifier('dog')],
          async (_s, context) => {
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [clone(received[0]), received[1], received[2]],
            };
          },
        );
        expectReading(inner, 2, 1 / 2);
        expect(inner.metadata?.componentResultsCopyEntries).toEqual([1]);
        expect(provenance(inner)).toEqual([{ copyPath: [1], originalPath: [0, 0] }]);
        const outer = await aggregate([inner]);
        expectReading(outer, 2, 1 / 2);
        expect(outer.metadata?.componentResultsCopyEntries).toEqual([1, 2, 3]);
        expect(nested(outer)?.['0']).toEqual([1]);
        expect(provenance(outer)).toContainEqual({
          copyPath: [0, 1],
          originalPath: [0, 0, 0],
        });
      }

      // Holder and index assertions for Fix B, including the
      // same wrapper object returned twice. Two pending
      // occurrences of one wrapper list expand under
      // persistence into two occurrences, so both read
      // genuine once the supported list spends the
      // allowance: five at 4 / 5, the serialized identical
      // return, with only the supported list recording.
      {
        const leaf = classifier('cat');
        const result = await aggregate([group([leaf]), classifier('dog')], async (_s, context) => {
          const received = context!.componentResults!;
          const pending = wrap([received[1]]);
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              pending,
              pending,
              received[0],
              wrap([received[1], leaf]),
              received[2],
            ],
          };
        });
        expectReading(result, 5, 4 / 5);
        expect(nested(result)?.['0'] ?? []).toEqual([]);
        expect(nested(result)?.['1'] ?? []).toEqual([]);
        expect(nested(result)?.['3']).toEqual([0]);
        expect(provenance(result)).toEqual([{ copyPath: [3, 0], originalPath: [2, 0] }]);
      }

      // Sibling lineage. Dropping the first group while
      // keeping the second group and both copies: the leaf
      // counts once per surviving group occurrence plus the
      // sibling, three at 2 / 3, through two further
      // aggregations, live and serialized. The surviving
      // copy records against the second group at [1, 0] in
      // the inner list; the dropped group's copy records
      // nothing and counts as the genuine occurrence it now
      // is. One group live beside a cloned sibling group,
      // and the mirror, keep both holders exact in the
      // outer provenance: the second copy names the leaf
      // under the second group, not the first.
      for (const serialize of [false, true]) {
        const leaf = classifier('cat');
        const inner = await aggregate(
          [group([leaf]), group([leaf]), classifier('dog')],
          async (_s, context) => {
            const received = context!.componentResults!;
            const list = [received[1], received[2], received[3], received[4]];
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: serialize ? JSON.parse(JSON.stringify(list)) : list,
            };
          },
        );
        expectReading(inner, 3, 2 / 3);
        expect(inner.metadata?.componentResultsCopyEntries).toEqual([2]);
        expect(provenance(inner)).toEqual([{ copyPath: [2], originalPath: [1, 0] }]);
        const outer = await aggregate([inner]);
        expectReading(outer, 3, 2 / 3);
        expect(outer.metadata?.componentResultsCopyEntries).toEqual([1, 2, 3, 4]);
        expectReading(await aggregate([outer]), 3, 2 / 3);
      }
      for (const cloneFirst of [false, true]) {
        const leaf = classifier('cat');
        const inner = await aggregate(
          [group([leaf]), group([leaf]), classifier('dog')],
          async (_s, context) => {
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: cloneFirst
                ? [clone(received[0]), received[1], received[2], received[3], received[4]]
                : [received[0], received[1], clone(received[2]), received[3], received[4]],
            };
          },
        );
        expectReading(inner, 3, 2 / 3);
        expect(inner.metadata?.componentResultsCopyEntries).toEqual([1, 3]);
        expect(provenance(inner)).toEqual([
          { copyPath: [1], originalPath: [0, 0] },
          { copyPath: [3], originalPath: [2, 0] },
        ]);
        const outer = await aggregate([inner]);
        expectReading(outer, 3, 2 / 3);
        expect(outer.metadata?.componentResultsCopyEntries).toEqual([1, 2, 3, 4, 5]);
        expect(nested(outer)?.['0']).toEqual([1, 3]);
        expect(provenance(outer)).toContainEqual({
          copyPath: [0, 3],
          originalPath: [0, 2, 0],
        });
        expectReading(await aggregate([outer]), 3, 2 / 3);
      }
    });

    it('5113999494 both sibling groups serialized keep copies skipped through outer aggregations', async () => {
      // Round 3 residual: both groups cloned with both
      // copies live read inner and outer three at 2 / 3 but
      // the second outer five at 4 / 5, while reloading the
      // outer result first read three. The same copy role
      // records a nested skip at every aggregation level,
      // and each level spent the one genuine occurrence
      // under its group again, so the root copy of that
      // role read genuine. One group live beside a cloned
      // sibling already read three throughout, as did both
      // copies cloned. The oracle is the reloaded reading
      // and the hand count: one leaf per group plus the
      // sibling, three at 2 / 3 at every level, with every
      // emitted copy recorded and each holder naming its
      // own group.
      const group = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: children,
      });
      const clone = (entry: GradingResult): GradingResult =>
        JSON.parse(JSON.stringify(entry)) as GradingResult;
      const expectReading = (result: GradingResult, scored: number, accuracy: number): void => {
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(scored);
          expect(summary!.accuracy).toBeCloseTo(accuracy);
          expect(summary!.excludedAssertions).toBe(0);
        }
      };
      const provenance = (result: GradingResult) => result.metadata?.componentResultCopyProvenance;
      const nested = (result: GradingResult) =>
        result.metadata?.componentResultsNestedCopyEntries as Record<string, number[]> | undefined;
      const makeInner = async (groupCount: number, order?: number[]): Promise<GradingResult> => {
        const leaf = classifier('cat');
        return aggregate(
          [...Array.from({ length: groupCount }, () => group([leaf])), classifier('dog')],
          async (_s, context) => {
            const received = context!.componentResults!;
            const list: GradingResult[] = [];
            for (let index = 0; index < groupCount; index++) {
              list.push(clone(received[index * 2]), received[index * 2 + 1]);
            }
            list.push(received[received.length - 1]);
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: order ? order.map((index) => list[index]) : list,
            };
          },
        );
      };

      // Exact residual, plus the reversed list and the
      // groups and copies swapped: holders follow the
      // returned entries, not positions.
      for (const [order, holders] of [
        [undefined, [0, 2]],
        [
          [4, 3, 2, 1, 0],
          [2, 4],
        ],
        [
          [2, 1, 0, 3, 4],
          [2, 0],
        ],
        [
          [0, 3, 2, 1, 4],
          [2, 0],
        ],
      ] as [number[] | undefined, number[]][]) {
        const inner = await makeInner(2, order);
        expectReading(inner, 3, 2 / 3);
        expect(inner.metadata?.componentResultsCopyEntries).toEqual([1, 3]);
        const outer = await aggregate([inner]);
        expectReading(outer, 3, 2 / 3);
        expect(outer.metadata?.componentResultsCopyEntries).toEqual([1, 2, 3, 4, 5]);
        expect(nested(outer)?.['0']).toEqual([1, 3]);
        expect(provenance(outer)).toContainEqual({
          copyPath: [0, 1],
          originalPath: [0, holders[0], 0],
        });
        expect(provenance(outer)).toContainEqual({
          copyPath: [0, 3],
          originalPath: [0, holders[1], 0],
        });
        const outer2 = await aggregate([outer]);
        expectReading(outer2, 3, 2 / 3);
        expect(outer2.metadata?.componentResultsCopyEntries).toEqual([1, 2, 3, 4, 5, 6]);
        expect(nested(outer2)?.['0']).toEqual([1, 2, 3, 4, 5]);
        expect(nested(outer2)?.['0.0']).toEqual([1, 3]);
        expect(provenance(outer2)).toContainEqual({
          copyPath: [0, 0, 3],
          originalPath: [0, 0, holders[1], 0],
        });
        const outer3 = await aggregate([outer2]);
        expectReading(outer3, 3, 2 / 3);
        expect(outer3.metadata?.componentResultsCopyEntries).toEqual([1, 2, 3, 4, 5, 6, 7]);
        expectReading(await aggregate([clone(outer)]), 3, 2 / 3);
        expectReading(await aggregate([await aggregate([clone(inner)])]), 3, 2 / 3);
      }

      // Three and four serialized groups: one leaf per
      // group plus the sibling at every level.
      for (const groupCount of [3, 4]) {
        const inner = await makeInner(groupCount);
        expectReading(inner, groupCount + 1, groupCount / (groupCount + 1));
        const outer = await aggregate([inner]);
        expectReading(outer, groupCount + 1, groupCount / (groupCount + 1));
        const outer2 = await aggregate([outer]);
        expectReading(outer2, groupCount + 1, groupCount / (groupCount + 1));
        expect(outer2.metadata?.componentResultsCopyEntries).toEqual(
          Array.from({ length: groupCount * 2 + 2 }, (_value, index) => index + 1),
        );
        expectReading(await aggregate([outer2]), groupCount + 1, groupCount / (groupCount + 1));
      }

      // Over-correction guards: dropping one serialized
      // group leaves its copy genuine, three at 2 / 3 with
      // only the surviving group's copy recorded, and a
      // duplicated copy in the outer list is a genuine
      // addition, four at 3 / 4.
      for (const drop of [0, 2]) {
        const leaf = classifier('cat');
        const inner = await aggregate(
          [group([leaf]), group([leaf]), classifier('dog')],
          async (_s, context) => {
            const received = context!.componentResults!;
            const list = [
              clone(received[0]),
              received[1],
              clone(received[2]),
              received[3],
              received[4],
            ].filter((_entry, index) => index !== drop);
            return { pass: true, score: 1, reason: 'custom scoring', componentResults: list };
          },
        );
        expectReading(inner, 3, 2 / 3);
        expect(inner.metadata?.componentResultsCopyEntries).toEqual([drop === 0 ? 2 : 1]);
        const outer = await aggregate([inner]);
        expectReading(outer, 3, 2 / 3);
        expectReading(await aggregate([outer]), 3, 2 / 3);
      }
      {
        const inner = await makeInner(2);
        const outer = await aggregate([inner], async (_s, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [...received, received[2]],
          };
        });
        expectReading(outer, 4, 3 / 4);
        expect(outer.metadata?.componentResultsCopyEntries).toEqual([1, 2, 3, 4, 5]);
        expectReading(await aggregate([outer]), 4, 3 / 4);
      }

      // Partial retention still competes: an outer scorer
      // returning the inner aggregate with only the first
      // group's copy again leaves that copy settled twice
      // for one candidate at the next level, four at 3 / 4,
      // while returning both copies is the complete
      // re-emission and stays three.
      for (const [keep, scored] of [
        [[0, 2], 4],
        [[0, 2, 4], 3],
      ] as [number[], number][]) {
        const inner = await makeInner(2);
        const outer = await aggregate([inner], async (_s, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: keep.map((index) => received[index]),
          };
        });
        expectReading(outer, 3, 2 / 3);
        expectReading(await aggregate([outer]), scored, (scored - 1) / scored);
      }
    });

    it('5113999494 round4 split-complete retention and rebased role identity', async () => {
      // Two sibling groups share one correct classifier
      // beside an incorrect one: three observations at
      // 2 / 3, live or with the groups serialized and the
      // copies live. Two residuals broke the next default
      // flattening while reloading first read the oracle.
      // Split-complete retention: a middle aggregate keeps
      // only the first group's copy and an outer scorer
      // returns only the second group's copy beside it, so
      // no single ancestor list re-emits every inner copy
      // role, but the ancestor lists together do; the
      // flattening read four at 3 / 4. Rebasing: a scorer
      // returning a serialized aggregate beside the live
      // rest rebased the live copies onto fresh origin
      // records, so the same copy role stopped matching
      // the role settled below and the flattening read
      // five or seven at 4 / 5 or 6 / 7. Guards: retaining
      // only some copies at every level still competes
      // (the two-level partial reads four), and returning
      // both copies again above a partial middle counts
      // the repeated first copy (four, five with three
      // groups).
      const group = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: children,
      });
      const clone = (entry: GradingResult): GradingResult =>
        JSON.parse(JSON.stringify(entry)) as GradingResult;
      const expectReading = (result: GradingResult, scored: number): void => {
        for (const candidate of [result, clone(result)]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(scored);
          expect(summary!.accuracy).toBeCloseTo((scored - 1) / scored);
          expect(summary!.excludedAssertions).toBe(0);
        }
      };
      const nested = (result: GradingResult) =>
        result.metadata?.componentResultsNestedCopyEntries as Record<string, number[]> | undefined;
      const makeInner = async (cloneGroups: boolean, groupCount = 2): Promise<GradingResult> => {
        const leaf = classifier('cat');
        const inputs = [
          ...Array.from({ length: groupCount }, () => group([leaf])),
          classifier('dog'),
        ];
        if (!cloneGroups) {
          return aggregate(inputs);
        }
        return aggregate(inputs, async (_s, context) => {
          const received = context!.componentResults!;
          const list: GradingResult[] = [];
          for (let index = 0; index < groupCount; index++) {
            list.push(clone(received[index * 2]), received[index * 2 + 1]);
          }
          list.push(received[received.length - 1]);
          return { pass: true, score: 1, reason: 'custom scoring', componentResults: list };
        });
      };
      // Received flattening: [inner, group1, copy1, group2,
      // copy2, ..., bad]. Keep only the first copy, both
      // copies, or neither beside the inner aggregate.
      const makeMiddle = async (
        inner: GradingResult,
        keep: 'first' | 'both' | 'none',
      ): Promise<GradingResult> =>
        aggregate([inner], async (_s, context) => {
          const received = context!.componentResults!;
          const list =
            keep === 'first'
              ? [received[0], received[2]]
              : keep === 'both'
                ? [received[0], received[2], received[4]]
                : [received[0]];
          return { pass: true, score: 1, reason: 'custom scoring', componentResults: list };
        });

      for (const cloneGroups of [false, true]) {
        // Two-level partial guard: the middle keeps only
        // the first copy, so flattening it counts the
        // second group's leaf again, four at 3 / 4.
        const guardMiddle = await makeMiddle(await makeInner(cloneGroups), 'first');
        expectReading(guardMiddle, 3);
        expectReading(await aggregate([guardMiddle]), 4);

        // Split-complete: middle keeps the first copy,
        // the outer scorer returns only the second copy
        // beside the middle aggregate. Together the
        // ancestor lists re-emit every inner role, so the
        // next flattening stays three. Keeping both or
        // neither at the middle already read three.
        for (const keep of ['first', 'both', 'none'] as const) {
          const inner = await makeInner(cloneGroups);
          const middle = await makeMiddle(inner, keep);
          const outer = await aggregate([middle, inner], async (_s, context) => {
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [received[0], received[7]],
            };
          });
          expectReading(outer, 3);
          const flattened = await aggregate([outer]);
          expectReading(flattened, 3);
          if (keep === 'first') {
            expect(nested(flattened)).toEqual({ '0': [1], '0.0': [1], '0.0.0': [1, 3] });
          }
          expectReading(await aggregate([clone(outer)]), 3);
        }

        // Returning both copies above the partial middle
        // counts the repeated first copy: four, and the
        // flattening preserves four. Three groups read
        // five the same way.
        {
          const inner = await makeInner(cloneGroups);
          const middle = await makeMiddle(inner, 'first');
          const outer = await aggregate([middle, inner], async (_s, context) => {
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [received[0], received[5], received[7]],
            };
          });
          expectReading(outer, 4);
          const flattened = await aggregate([outer]);
          expectReading(flattened, 4);
          expect(nested(flattened)).toEqual({ '0': [2], '0.0': [1], '0.0.0': [1, 3] });
        }
        {
          const inner = await makeInner(cloneGroups, 3);
          const middle = await makeMiddle(inner, 'first');
          const outer = await aggregate([middle, inner], async (_s, context) => {
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [received[0], received[5], received[7], received[9]],
            };
          });
          expectReading(outer, 5);
          const flattened = await aggregate([outer]);
          expectReading(flattened, 5);
          expect(nested(flattened)).toEqual({ '0': [2, 3], '0.0': [1], '0.0.0': [1, 3, 5] });
        }

        // Rebasing at the outer level: the scorer returns
        // a serialized middle aggregate beside the live
        // rest. The outer aggregate reads three and the
        // next flattening must too.
        {
          const inner = await makeInner(cloneGroups);
          const middle = await aggregate([inner]);
          const outer = await aggregate([middle], async (_s, context) => {
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [clone(received[0]), ...received.slice(1)],
            };
          });
          expectReading(outer, 3);
          expectReading(await aggregate([outer]), 3);
          expectReading(await aggregate([clone(outer)]), 3);
        }

        // Rebasing at the middle level: the very next
        // aggregation already broke, and the wrong reading
        // persisted through reload.
        {
          const inner = await makeInner(cloneGroups);
          const middle = await aggregate([inner], async (_s, context) => {
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [clone(received[0]), ...received.slice(1)],
            };
          });
          expectReading(middle, 3);
          const outer = await aggregate([middle]);
          expectReading(outer, 3);
          expectReading(await aggregate([clone(outer)]), 3);
          expectReading(await aggregate([outer]), 3);
        }

        // Cloning a single received entry beside the live
        // rest is the same rebasing trigger one level
        // down: index 1 is the inner aggregate copy,
        // index 2 the first leaf copy.
        for (const index of [1, 2]) {
          const inner = await makeInner(cloneGroups);
          const middle = await aggregate([inner]);
          const outer = await aggregate([middle], async (_s, context) => {
            const received = [...context!.componentResults!];
            received[index] = clone(received[index]);
            return { pass: true, score: 1, reason: 'custom scoring', componentResults: received };
          });
          expectReading(outer, 3);
          expectReading(await aggregate([outer]), 3);
        }
      }
    });

    it('5113999494 origin support does not borrow a same-assertion sibling', async () => {
      // Two groups share one leaf a, each beside a distinct
      // sibling leaf under the same assertion: g1 = [a, b1],
      // g2 = [a, b2], plus an incorrect leaf. A scorer
      // returning both groups cloned with a removed plus a
      // copy of a leaves that copy as the sole surviving a
      // occurrence, while b1 and b2 are separate
      // observations: four at 3 / 4, copy genuine. Borrowing
      // origin support across identities on assertion alone
      // skipped the copy against b1's support and read
      // three at 2 / 3, persisting through the next
      // flattening and reload. Guards: removing only the
      // siblings leaves a surviving in both groups, so the
      // copy stays redundant (three); removing a from only
      // the first group leaves the copy as that group's
      // surviving a occurrence beside the second group's
      // own a (five); a copy of b1 stays redundant while b1
      // survives (three).
      const group = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: children,
      });
      const clone = (entry: GradingResult): GradingResult =>
        JSON.parse(JSON.stringify(entry)) as GradingResult;
      const leaf = (reason: string): GradingResult => ({ ...classifier('cat'), reason });
      const expectReading = (result: GradingResult, scored: number): void => {
        for (const candidate of [result, clone(result)]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(scored);
          expect(summary!.accuracy).toBeCloseTo((scored - 1) / scored);
          expect(summary!.excludedAssertions).toBe(0);
        }
      };
      // Received flattening: [g1, a, b1, g2, a, b2, bad].
      const run = async (
        transform: (received: GradingResult[]) => GradingResult[],
      ): Promise<GradingResult> => {
        const shared = leaf('a');
        return aggregate(
          [group([shared, leaf('b1')]), group([shared, leaf('b2')]), classifier('dog')],
          async (_s, context) => ({
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: transform(context!.componentResults!),
          }),
        );
      };
      const without = (entry: GradingResult, ...reasons: string[]): GradingResult => {
        const copy = clone(entry);
        copy.componentResults = copy.componentResults!.filter(
          (child) => !reasons.includes(child.reason),
        );
        return copy;
      };

      const genuine = await run((received) => [
        without(received[0], 'a'),
        without(received[3], 'a'),
        clone(received[1]),
        received[6],
      ]);
      expectReading(genuine, 4);
      expect(genuine.metadata?.componentResultsCopyEntries).toEqual([]);
      expectReading(await aggregate([genuine]), 4);
      expectReading(await aggregate([clone(genuine)]), 4);

      // Live copy and shallow-live groups read the same.
      expectReading(
        await run((received) => [
          without(received[0], 'a'),
          without(received[3], 'a'),
          received[1],
          received[6],
        ]),
        4,
      );
      expectReading(
        await run((received) => [
          {
            ...received[0],
            componentResults: received[0].componentResults!.filter((child) => child.reason !== 'a'),
          },
          {
            ...received[3],
            componentResults: received[3].componentResults!.filter((child) => child.reason !== 'a'),
          },
          clone(received[1]),
          received[6],
        ]),
        4,
      );

      // Both copies retained, one per group occurrence:
      // both genuine beside b1, b2, and the incorrect leaf.
      expectReading(
        await run((received) => [
          without(received[0], 'a'),
          without(received[3], 'a'),
          clone(received[1]),
          clone(received[4]),
          received[6],
        ]),
        5,
      );

      // Guards: a survives in both groups, the copy is
      // redundant; a removed from the first group only, the
      // copy is that group's surviving occurrence; a copy
      // of the surviving sibling is redundant.
      const redundant = await run((received) => [
        without(received[0], 'b1'),
        without(received[3], 'b2'),
        clone(received[1]),
        received[6],
      ]);
      expectReading(redundant, 3);
      expect(redundant.metadata?.componentResultsCopyEntries).toEqual([2]);
      expectReading(
        await run((received) => [
          without(received[0], 'a'),
          clone(received[3]),
          clone(received[1]),
          received[6],
        ]),
        5,
      );
      expectReading(
        await run((received) => [
          without(received[0], 'a'),
          without(received[3], 'a'),
          clone(received[2]),
          received[6],
        ]),
        3,
      );

      // A third same-assertion sibling c in the first
      // group, never retained as a copy: g1 = [a, b1, c],
      // g2 = [a, b2]. Both groups cloned with a removed
      // plus a copy of a reads five, the copy genuine
      // beside b1, c, and b2. The same reading holds when
      // c sits below the flattened level inside a nested
      // group, so no copy of c was ever emitted, and when
      // the scorer adds a fresh same-assertion leaf inside
      // the cloned first group: neither sibling lends its
      // support to skip the copy.
      const runWithC = async (
        nested: boolean,
        transform: (received: GradingResult[]) => GradingResult[],
      ): Promise<GradingResult> => {
        const shared = leaf('a');
        const first = nested
          ? group([shared, leaf('b1'), group([leaf('c')])])
          : group([shared, leaf('b1'), leaf('c')]);
        return aggregate(
          [first, group([shared, leaf('b2')]), classifier('dog')],
          async (_s, context) => ({
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: transform(context!.componentResults!),
          }),
        );
      };
      // Received flattening, either way:
      // [g1, a, b1, c-or-nested-group, g2, a, b2, bad].
      for (const nested of [false, true]) {
        const withC = await runWithC(nested, (received) => [
          without(received[0], 'a'),
          without(received[4], 'a'),
          clone(received[1]),
          received[7],
        ]);
        expectReading(withC, 5);
        expect(withC.metadata?.componentResultsCopyEntries).toEqual([]);
        expectReading(await aggregate([withC]), 5);
        expectReading(await aggregate([clone(withC)]), 5);
      }
      expectReading(
        await runWithC(false, (received) => {
          const first = without(received[0], 'a');
          first.componentResults!.push(leaf('fresh'));
          return [first, without(received[4], 'a'), clone(received[1]), received[7]];
        }),
        6,
      );
    });

    it('5113999494 and 5113999502 round2 historic rows', async () => {
      const group = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: children,
      });
      const clone = (entry: GradingResult): GradingResult =>
        JSON.parse(JSON.stringify(entry)) as GradingResult;
      const expectReading = (result: GradingResult, scored: number, accuracy: number): void => {
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(scored);
          expect(summary!.accuracy).toBeCloseTo(accuracy);
          expect(summary!.excludedAssertions).toBe(0);
        }
      };

      // Same object and cycle rows. The same group object
      // twice scores the leaf per occurrence; the same leaf
      // twice scores per slot; a group containing itself
      // and the leaf terminates and scores the leaf once
      // beside the sibling; a cyclic wrapper returned by a
      // scorer terminates with the copy beside its group
      // skipped exactly once.
      {
        const leaf = classifier('cat');
        const sharedGroup = group([leaf]);
        const sameGroup = await aggregate([sharedGroup, sharedGroup, classifier('dog')]);
        expectReading(sameGroup, 3, 2 / 3);
        expect(sameGroup.metadata?.componentResultsCopyEntries).toEqual([1, 3]);
        expectReading(await aggregate([leaf, leaf, classifier('dog')]), 3, 2 / 3);
        const cyclic: GradingResult = {
          pass: true,
          score: 1,
          reason: 'cyclic group',
          componentResults: [],
        };
        cyclic.componentResults = [cyclic, classifier('cat')];
        const cyclicResult = await aggregate([cyclic, classifier('dog')]);
        expect(
          calculateGraderCalibration([{ gradingResult: cyclicResult }])!.scoredAssertions,
        ).toBe(2);
        const cyclicLeaf = classifier('cat');
        const cyclicWrapper = await aggregate(
          [group([cyclicLeaf]), classifier('dog')],
          async (_s, context) => {
            const received = context!.componentResults!;
            const wrapper: GradingResult = {
              pass: true,
              score: 1,
              reason: 'cyclic wrapper',
              componentResults: [],
            };
            wrapper.componentResults = [wrapper, received[1]];
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [wrapper, received[0], received[2]],
            };
          },
        );
        expect(
          calculateGraderCalibration([{ gradingResult: cyclicWrapper }])!.scoredAssertions,
        ).toBe(2);
      }

      // Persisted records without stamps, stale indexes, and
      // forged provenance. Stripping the provenance stamp,
      // the copy provenance, or both from a persisted inner
      // result still reads two at 1 / 2 in the outer
      // aggregation, the legacy indexes-only reading. A
      // negative recorded index is filtered and a stale
      // nested map is ignored, both still two. A stale
      // out-of-range root index invalidates the recorded
      // role for that list only and reads the bounded
      // legacy three, without crashing and with the outer
      // recorded indexes exact. A forged stamp id invents
      // no original, and an edited original path naming the
      // incorrect sibling invalidates the provenance record
      // instead of pairing the copy with it: both read two.
      {
        const buildInner = async (): Promise<GradingResult> =>
          aggregate([group([classifier('cat')]), classifier('dog')], async (_s, context) => ({
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: JSON.parse(JSON.stringify(context!.componentResults)),
          }));
        const strip = (entry: GradingResult, keys: string[]): void => {
          if (entry.metadata) {
            for (const key of keys) {
              delete (entry.metadata as Record<string, unknown>)[key];
            }
          }
          for (const child of entry.componentResults ?? []) {
            strip(child, keys);
          }
        };
        for (const keys of [
          ['componentResultProvenance'],
          ['componentResultCopyProvenance'],
          ['componentResultProvenance', 'componentResultCopyProvenance'],
          [
            'componentResultProvenance',
            'componentResultCopyProvenance',
            'componentResultsNestedCopyEntries',
          ],
        ]) {
          const persisted = clone(await buildInner());
          strip(persisted, keys);
          expectReading(persisted, 2, 1 / 2);
          const outer = await aggregate([persisted]);
          expectReading(outer, 2, 1 / 2);
          expect(outer.metadata?.componentResultsCopyEntries).toEqual([1, 2, 3]);
        }
        const negative = clone(await buildInner());
        negative.metadata!.componentResultsCopyEntries = [-1, 1];
        expectReading(await aggregate([negative]), 2, 1 / 2);
        const staleNested = clone(await buildInner());
        staleNested.metadata!.componentResultsNestedCopyEntries = { '9': [0], '0': [99] };
        expectReading(await aggregate([staleNested]), 2, 1 / 2);
        const staleRoot = clone(await buildInner());
        staleRoot.metadata!.componentResultsCopyEntries = [99];
        const staleOuter = await aggregate([staleRoot]);
        expectReading(staleOuter, 3, 2 / 3);
        expect(staleOuter.metadata?.componentResultsCopyEntries).toEqual([1, 2, 3]);
        const forgedStamp = clone(await buildInner());
        const forge = (entry: GradingResult): void => {
          if (entry.metadata?.componentResultProvenance !== undefined) {
            entry.metadata.componentResultProvenance = 'forged-id';
          }
          for (const child of entry.componentResults ?? []) {
            forge(child);
          }
        };
        forge(forgedStamp);
        expectReading(await aggregate([forgedStamp]), 2, 1 / 2);
        const editedPath = clone(await buildInner());
        editedPath.metadata!.componentResultCopyProvenance = [{ copyPath: [1], originalPath: [2] }];
        const editedOuter = await aggregate([editedPath]);
        expectReading(editedOuter, 2, 1 / 2);
        expect(editedOuter.metadata?.componentResultsCopyEntries).toEqual([1, 2, 3]);
      }

      // A malformed null child inside the returned group
      // clone is normalized away and does not break the
      // holder search: the live copy beside it still
      // records against the group and reads two at 1 / 2
      // through the outer aggregation.
      {
        const inner = await aggregate(
          [group([classifier('cat')]), classifier('dog')],
          async (_s, context) => {
            const received = context!.componentResults!;
            const returnedGroup = clone(received[0]);
            returnedGroup.componentResults = [
              null as unknown as GradingResult,
              returnedGroup.componentResults![0],
            ];
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [returnedGroup, received[1], received[2]],
            };
          },
        );
        expectReading(inner, 2, 1 / 2);
        expect(inner.metadata?.componentResultsCopyEntries).toEqual([1]);
        expectReading(await aggregate([inner]), 2, 1 / 2);
      }

      // Scorer throw, no list, and empty list, each followed
      // by a retry over the same input objects: the failed
      // or partial pass leaves no state that moves the
      // retry, which reads the serialized oracle two at
      // 1 / 2 through the outer aggregation.
      for (const mode of ['throw', 'no-list', 'empty'] as const) {
        const leaf = classifier('cat');
        const inputs = [group([leaf]), classifier('dog')];
        const first = await aggregate(inputs, async () => {
          if (mode === 'throw') {
            throw new Error('scorer boom');
          }
          return mode === 'empty'
            ? { pass: true, score: 1, reason: 'custom scoring', componentResults: [] }
            : { pass: true, score: 1, reason: 'custom scoring' };
        });
        if (mode !== 'empty') {
          expectReading(first, 2, 1 / 2);
        }
        const retry = await aggregate(inputs, async (_s, context) => ({
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: JSON.parse(JSON.stringify(context!.componentResults)),
        }));
        expectReading(retry, 2, 1 / 2);
        expect(retry.metadata?.componentResultsCopyEntries).toEqual([1]);
        expectReading(await aggregate([retry]), 2, 1 / 2);
      }
    });

    it('5113999494 and 5113999502 round2 concurrency and cache reset', async () => {
      const group = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: children,
      });
      const wrap = (entries: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: entries,
      });
      const expectReading = (result: GradingResult, scored: number, accuracy: number): void => {
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(scored);
          expect(summary!.accuracy).toBeCloseTo(accuracy);
          expect(summary!.excludedAssertions).toBe(0);
        }
      };
      const nested = (result: GradingResult) =>
        result.metadata?.componentResultsNestedCopyEntries as Record<string, number[]> | undefined;

      // Concurrency and cache reset. Parallel aggregations
      // over the same input objects, serialized and pending
      // transfer shapes interleaved, each read their oracle
      // with exact recorded indexes; alternating the two
      // shapes over the same objects three times never
      // drifts, so no module-level cache carries a role
      // from one aggregation into the next.
      {
        const leaf = classifier('cat');
        const inputs = [group([leaf]), classifier('dog')];
        const serialized = () =>
          aggregate(inputs, async (_s, context) => {
            await Promise.resolve();
            await Promise.resolve();
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: JSON.parse(JSON.stringify(context!.componentResults)),
            };
          });
        const transfer = () =>
          aggregate(inputs, async (_s, context) => {
            await Promise.resolve();
            await Promise.resolve();
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                wrap([received[1]]),
                received[0],
                wrap([received[1], leaf]),
                received[2],
              ],
            };
          });
        const [first, second, third, fourth] = await Promise.all([
          serialized(),
          transfer(),
          serialized(),
          transfer(),
        ]);
        for (const result of [first, third]) {
          expectReading(result, 2, 1 / 2);
          expect(result.metadata?.componentResultsCopyEntries).toEqual([1]);
        }
        for (const result of [second, fourth]) {
          expectReading(result, 4, 3 / 4);
          expect(nested(result)?.['0'] ?? []).toEqual([]);
          expect(nested(result)?.['2']).toEqual([0]);
        }
        for (let round = 0; round < 3; round++) {
          const inner = await serialized();
          expectReading(await aggregate([inner]), 2, 1 / 2);
          const pending = await transfer();
          expectReading(pending, 4, 3 / 4);
          expect(nested(pending)?.['2']).toEqual([0]);
        }
      }
    });

    it('5113999494 round2 origin parent collection', async () => {
      const group = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: children,
      });
      const clone = (entry: GradingResult): GradingResult =>
        JSON.parse(JSON.stringify(entry)) as GradingResult;
      const expectReading = (result: GradingResult, scored: number, accuracy: number): void => {
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(scored);
          expect(summary!.accuracy).toBeCloseTo(accuracy);
          expect(summary!.excludedAssertions).toBe(0);
        }
      };
      const nested = (result: GradingResult) =>
        result.metadata?.componentResultsNestedCopyEntries as Record<string, number[]> | undefined;

      // Garbage collection of the origin parent. The live
      // copy beside a cloned group is retained with a fresh
      // clone of that group while the inner result and the
      // cloned group it names are dropped; after forced
      // collection the recorded copy's origin parent is
      // gone, correspondence falls back to the canonical
      // surrogate, finds no unique returned entry, and the
      // lineage is dropped exactly as when the parent is
      // still alive but outside the tree: three at 2 / 3
      // with the same recorded indexes either way, so the
      // reading does not depend on collection timing. Where
      // the runtime cannot expose gc, the alive reading is
      // still asserted.
      {
        const build = async (): Promise<{
          owner: GradingResult;
          probes: WeakRef<GradingResult>[];
        }> => {
          const inner = await aggregate(
            [group([classifier('cat')]), classifier('dog')],
            async (_s, context) => {
              const received = context!.componentResults!;
              return {
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: [clone(received[0]), received[1], received[2]],
              };
            },
          );
          const owner: GradingResult = {
            pass: true,
            score: 1,
            reason: 'owner',
            componentResults: [
              clone(inner.componentResults![0]),
              inner.componentResults![1],
              inner.componentResults![2],
            ],
            metadata: {
              componentResultsCopyEntries: [1],
              componentResultCopyProvenance: [{ copyPath: [1], originalPath: [0, 0] }],
            },
          };
          return { owner, probes: [new WeakRef(inner), new WeakRef(inner.componentResults![0])] };
        };
        const { owner, probes } = await build();
        const { setFlagsFromString } = await import('node:v8');
        const { runInNewContext } = await import('node:vm');
        setFlagsFromString('--expose_gc');
        const gc = runInNewContext('gc') as (() => void) | undefined;
        if (typeof gc === 'function') {
          for (let attempt = 0; attempt < 30; attempt++) {
            gc();
            await new Promise((resolve) => setImmediate(resolve));
            const pressure = Array.from({ length: 100_000 }, (_, index) => ({ index }));
            if (pressure.length === 0) {
              break;
            }
          }
          gc();
        }
        const outer = await aggregate([owner]);
        expectReading(outer, 3, 2 / 3);
        expect(outer.metadata?.componentResultsCopyEntries).toEqual([1, 3]);
        expect(nested(outer)?.['0']).toEqual([1]);
        // Collection is observed only after the reading, so
        // dereferencing a probe cannot keep the parent alive
        // for the aggregation above.
        if (typeof gc === 'function') {
          expect(probes.map((probe) => probe.deref())).toEqual([undefined, undefined]);
        }
      }
    });

    it('collects exact-halves subtrees without an argument spread', async () => {
      // The serialized exact-halves check walks each half's
      // subtree; spreading a wide child list into one push
      // call exceeds the engine argument limit at larger
      // widths. The push-argument counter catches that shape
      // directly at a fixture width inside the suite timeout.
      const shared = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const width = 20000;
      let result!: GradingResult;
      const largestPush = await maxPushArguments(async () => {
        result = await aggregate([group(), group(), classifier('dog')], async (_s, context) => {
          const received = context!.componentResults!;
          const wide: GradingResult = {
            pass: true,
            score: 1,
            reason: 'wrapper ok',
            componentResults: Array.from({ length: width }, () => shared),
          };
          const list = [wide, received[4], wide, received[4]];
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: JSON.parse(JSON.stringify(list)),
          };
        });
      });
      expect(result.pass).toBe(true);
      expect(largestPush).toBeLessThan(width / 2);
    });

    it('5069463930 clears a promoted record when the selected occurrence is removed', async () => {
      // An identical twin remains: the root is the surviving
      // occurrence of the selected evaluation and scores beside
      // the twin, so three assertions score at 2 / 3.
      const inner = await promotedAggregate([
        classifier('cat'),
        classifier('cat'),
        classifier('dog'),
      ]);
      const outer = await aggregate([inner], async (_scores, context) => {
        context!.componentResults![0].componentResults!.splice(0, 1);
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      // The selected occurrence survives as the flattened copy
      // beside the embedded aggregate, so the root stays
      // suppressed through a path recorded relative to the
      // embedded root: up to the holding aggregate, then index 1
      // in its list.
      expect(outer.componentResults![0].metadata?.promotedComponentResult).toBe(true);
      expect(outer.componentResults![0].metadata?.promotedComponentPath).toEqual([-1, 1]);
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5069463930 refreshes a supplied promoted aggregate returned as the root', async () => {
      const reordered = await aggregate(
        [await promotedAggregate([classifier('cat'), classifier('dog')])],
        async (_scores, context) => {
          const embedded = context!.componentResults![0];
          embedded.componentResults!.reverse();
          return embedded;
        },
      );
      expect(reordered.metadata?.promotedComponentResult).toBe(true);
      expect(reordered.metadata?.promotedComponentPath).toEqual([1]);
      expectCanonical(reordered);

      const removed = await aggregate(
        [await promotedAggregate([classifier('cat'), classifier('dog')])],
        async (_scores, context) => {
          const embedded = context!.componentResults![0];
          embedded.componentResults!.splice(0, 1);
          return embedded;
        },
      );
      expect(removed.metadata?.promotedComponentResult).toBeUndefined();
      expect(removed.metadata?.promotedComponentPath).toBeUndefined();
      expectCanonical(removed);
    });

    it('5069463930 keeps the legacy promoted reading after a reorder', async () => {
      const inner = await promotedAggregate([classifier('cat'), classifier('dog')]);
      delete inner.metadata!.promotedComponentPath;
      const outer = await aggregate([inner], async (_scores, context) => {
        context!.componentResults![0].componentResults!.reverse();
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      expect(outer.componentResults![0].metadata?.promotedComponentResult).toBe(true);
      expect(outer.componentResults![0].metadata?.promotedComponentPath).toBeUndefined();
      expectCanonical(outer);
    });

    it('5069913220 records a serialized direct selection as promoted', async () => {
      // A Python scoring function returns the first received
      // component as JSON, with no component list of its own. The
      // retained original must not claim the sole provenance
      // allowance ahead of the returned clone, or the promotion
      // goes unrecorded and the root scores beside both retained
      // classifiers: three assertions at 2 / 3 instead of two at
      // 1 / 2.
      const result = await aggregate(
        [classifier('cat'), classifier('dog')],
        async (_scores, context) =>
          JSON.parse(JSON.stringify(context!.componentResults))![0] as GradingResult,
      );
      expect(result.metadata?.promotedComponentResult).toBe(true);
      expect(result.metadata?.promotedComponentPath).toEqual([0]);
      expectCanonical(result);
    });

    it('5069913225 keeps promoted provenance resolvable outside the owner list', async () => {
      const inner = await promotedAggregate([classifier('cat'), classifier('dog')]);
      const outer = await aggregate([inner], async (_scores, context) => {
        context!.componentResults![0].componentResults!.splice(0, 1);
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      // The selected classifier survives only as the flattened
      // copy beside the embedded aggregate. The recorded path
      // reaches it from the embedded root: up to the holding
      // aggregate, then index 1 in its list. Without a resolvable
      // record the embedded root scores beside that copy and the
      // retained dog classifier: three assertions at 2 / 3
      // instead of two at 1 / 2.
      expect(outer.componentResults![0].metadata?.promotedComponentResult).toBe(true);
      expect(outer.componentResults![0].metadata?.promotedComponentPath).toEqual([-1, 1]);
      expectCanonical(outer);

      // Wrapping the result again keeps the relative record
      // resolvable, in process and after a JSON reload.
      const wrapped = await aggregate([outer]);
      expectCanonical(wrapped);

      // A later scorer can retain only the flattened copies,
      // reordered, after a JSON reload. The copy of the embedded
      // aggregate then holds the relative record at a new
      // position, and its path is refreshed from there instead
      // of naming the copy itself.
      const reloaded: GradingResult = JSON.parse(JSON.stringify(outer));
      const copiesOnly = await aggregate([reloaded], async (_scores, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [
          context!.componentResults![3],
          context!.componentResults![1],
          context!.componentResults![2],
        ],
      }));
      expect(copiesOnly.componentResults![1].metadata?.promotedComponentPath).toEqual([-1, 2]);
      expectCanonical(copiesOnly);

      // Removing the surviving copy in a later scoring run
      // clears the record, and the embedded root becomes the
      // surviving occurrence of the selected classifier.
      const removed = await aggregate([outer], async (_scores, context) => {
        context!.componentResults![0].componentResults!.splice(1, 1);
        context!.componentResults!.splice(2, 1);
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      expect(
        removed.componentResults![0].componentResults![0].metadata?.promotedComponentResult,
      ).toBeUndefined();
      expectCanonical(removed);
    });

    it('5069913229 restores saved copy identities without rescanning subtrees', async () => {
      // A saved result whose copied branch holds wrappers with
      // four leaves each. Pairing the copied branch with its
      // original must compare each descendant pair once:
      // rescanning the remaining subtree at every descendant
      // is quadratic in the wrapper count, so quadrupling the
      // count multiplies that work sixteenfold while pairing
      // each descendant once grows near the fourfold increase.
      // The ratio bound sits at the geometric midpoint between
      // those growth rates rather than an absolute bound, and the scales run interleaved three times
      // each keeping the least-work run. The two branches are
      // built side by side with distinct nodes, the shape a
      // JSON reload produces, because stringifying a branch
      // this deep recurses in the test itself and overflows
      // the smaller Windows stack before production code runs.
      const run = async (wrappers: number): Promise<{ work: number; result: GradingResult }> => {
        let branch: GradingResult = harmless();
        let copiedBranch: GradingResult = harmless();
        for (let wrapper = 0; wrapper < wrappers; wrapper++) {
          branch = {
            ...harmless(),
            componentResults: [
              classifier('cat'),
              classifier('cat'),
              classifier('cat'),
              classifier('cat'),
              branch,
            ],
          };
          copiedBranch = {
            ...harmless(),
            componentResults: [
              classifier('cat'),
              classifier('cat'),
              classifier('cat'),
              classifier('cat'),
              copiedBranch,
            ],
          };
        }
        const saved: GradingResult = {
          pass: true,
          score: 1,
          reason: 'pass',
          componentResults: [branch, copiedBranch],
          metadata: {
            componentResultsCopyEntries: [1],
            componentResultCopyProvenance: [{ copyPath: [1], originalPath: [0] }],
          },
        };
        const stopWork = startWorkCounter();
        let result: GradingResult;
        try {
          result = await aggregate([saved], async () => ({
            pass: true,
            score: 1,
            reason: 'custom scoring',
          }));
          return { work: stopWork(), result };
        } catch (error) {
          stopWork();
          throw error;
        }
      };
      await run(100);
      let small = Number.POSITIVE_INFINITY;
      let large!: { work: number; result: GradingResult };
      for (let round = 0; round < 3; round++) {
        small = Math.min(small, (await run(375)).work);
        const largeRun = await run(1500);
        if (!large || largeRun.work < large.work) {
          large = largeRun;
        }
      }
      expect(large.work / Math.max(small, 1)).toBeLessThan(8);
      const summary = calculateGraderCalibration([{ gradingResult: large.result }]);
      expect(summary!.scoredAssertions).toBe(6000);
      expect(summary!.accuracy).toBe(1);
    });

    it('5070051430 revalidates a saved copy when its external original is removed', async () => {
      // The original correct classifier sits under one wrapper of a
      // reloaded aggregate and its recorded copy under another,
      // beside the incorrect sibling. An outer scorer empties the
      // original wrapper: neither the copy list nor its recorded
      // path changes, but the copy is now the only surviving
      // correct classifier and must score beside the incorrect
      // sibling, in process and after persistence.
      const saved: GradingResult = {
        pass: true,
        score: 1,
        reason: 'pass',
        componentResults: [
          {
            pass: true,
            score: 1,
            reason: 'original wrapper ok',
            componentResults: [classifier('cat')],
          },
          {
            pass: true,
            score: 1,
            reason: 'copy wrapper ok',
            componentResults: [classifier('cat'), classifier('dog')],
          },
        ],
        metadata: {
          componentResultsNestedCopyEntries: { '1': [0] },
          componentResultCopyProvenance: [{ copyPath: [1, 0], originalPath: [0, 0] }],
        },
      };
      const reloaded: GradingResult = JSON.parse(JSON.stringify(saved));
      const result = await aggregate([reloaded], async (_scores, context) => {
        context!.componentResults![0].componentResults![0].componentResults = [];
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      expectCanonical(result);
    });

    it('5070051437 preserves copy roles when a serialized scorer repeats a whole list', async () => {
      // A scorer that returns two wrappers around the whole
      // received flattened list duplicates each genuine evaluation
      // once, and the flattened copy inside each list stays a
      // copy: the grouped correct classifier and the incorrect
      // sibling score twice each. The serialized form must read
      // the same as the in-process repeated wrapper, before and
      // after persistence.
      for (const serialized of [false, true]) {
        const result = await aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [classifier('cat')],
            },
            classifier('dog'),
          ],
          async (_scores, context) => {
            const received = context!.componentResults!;
            const list = () =>
              serialized ? (JSON.parse(JSON.stringify(received)) as GradingResult[]) : received;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                { pass: true, score: 1, reason: 'first wrapper ok', componentResults: list() },
                { pass: true, score: 1, reason: 'second wrapper ok', componentResults: list() },
              ],
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(4);
          expect(summary!.accuracy).toBeCloseTo(0.5);
        }
      }
    });

    it('5070186762 counts a repeated standalone copy in fresh wrappers as genuine', async () => {
      // Two fresh wrappers each holding only the flattened copy
      // are not repeats of a received list: the first copy is the
      // redundant occurrence and the second is a genuine addition,
      // so the grouped correct classifier, the incorrect sibling,
      // and the repeated copy score three at 2 / 3. The serialized
      // form of the same return already reads that way.
      for (const serialized of [false, true]) {
        const result = await aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [classifier('cat')],
            },
            classifier('dog'),
          ],
          async (_scores, context) => {
            const received = context!.componentResults!;
            const copy = () =>
              serialized ? (JSON.parse(JSON.stringify(received[1])) as GradingResult) : received[1];
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                received[0],
                received[2],
                { pass: true, score: 1, reason: 'first wrapper ok', componentResults: [copy()] },
                { pass: true, score: 1, reason: 'second wrapper ok', componentResults: [copy()] },
              ],
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
      }
    });

    it('5070186778 refreshes many promoted selections without rescanning the tree', async () => {
      // Many embedded aggregates with promoted selections whose
      // selected child an outer scorer removes: refreshing each
      // selection must not rebuild and search the whole final
      // tree per owner, which made this shape quadratic. The
      // check is a counted collection-work growth ratio rather than an absolute bound,
      // : quadrupling the owner
      // count multiplies near-linear work by about four and
      // the quadratic rescan by about sixteen, so the bound
      // sits between the two.
      const run = async (count: number): Promise<number> => {
        const inners: GradingResult[] = [];
        for (let index = 0; index < count; index++) {
          inners.push(await promotedAggregate([classifier('cat'), classifier('dog')]));
        }
        let work = 0;
        const stopWork = startWorkCounter();
        let result: GradingResult;
        try {
          result = await aggregate(inners, async (_scores, context) => {
            for (const entry of context!.componentResults!) {
              if (entry.metadata?.promotedComponentResult === true) {
                entry.componentResults!.splice(0, 1);
              }
            }
            return { pass: true, score: 1, reason: 'custom scoring' };
          });
          work = stopWork();
        } catch (error) {
          stopWork();
          throw error;
        }
        const summary = calculateGraderCalibration([{ gradingResult: result }]);
        expect(summary!.scoredAssertions).toBe(2 * count);
        expect(summary!.accuracy).toBeCloseTo(0.5);
        return work;
      };
      await run(200);
      let small = Number.POSITIVE_INFINITY;
      let large = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 3; round++) {
        small = Math.min(small, await run(1000));
        large = Math.min(large, await run(4000));
      }
      expect(large / Math.max(small, 1)).toBeLessThan(8);
    });

    it('5070290983 preserves explicit null metadata while stamping provenance', async () => {
      // A grader result with explicit metadata null is a sentinel
      // a scoring function can rely on: stamping must not turn it
      // into an object for the scorer, and cleanup must not delete
      // the property from the retained result.
      const result = await aggregate(
        [
          {
            pass: true,
            score: 1,
            reason: 'pass',
            metadata: null,
          } as unknown as GradingResult,
        ],
        async (_scores, context) => {
          const entry = context!.componentResults![0];
          return {
            pass: entry.metadata === null,
            score: entry.metadata === null ? 1 : 0,
            reason: 'custom scoring',
          };
        },
      );
      expect(result.pass).toBe(true);
      expect(result.score).toBe(1);
      expect(result.componentResults![0].metadata).toBeNull();
    });

    it('5070290986 reconciles a root copy claim with whole list repeats', async () => {
      // Two wrappers around the whole received list plus the
      // flattened copy standing alone at the root: each wrapper
      // scores the grouped correct classifier and the incorrect
      // sibling with its internal copy skipped, and the root copy
      // is a genuine addition, five at 3 / 5.
      for (const serialized of [false, true]) {
        const result = await aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [classifier('cat')],
            },
            classifier('dog'),
          ],
          async (_scores, context) => {
            const received = context!.componentResults!;
            const list = () =>
              serialized
                ? (JSON.parse(JSON.stringify(received)) as GradingResult[])
                : [...received];
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                { pass: true, score: 1, reason: 'first wrapper ok', componentResults: list() },
                { pass: true, score: 1, reason: 'second wrapper ok', componentResults: list() },
                received[1],
              ],
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(5);
          expect(summary!.accuracy).toBeCloseTo(3 / 5);
        }
      }
    });

    it('5070290987 snapshots received list signatures before the scorer runs', async () => {
      // A scorer that edits the received array in place must not
      // turn fresh one entry wrappers around the copy into whole
      // list repeats of the mutated array: the second wrapper copy
      // is a genuine addition, three at 2 / 3.
      const result = await aggregate(
        [
          {
            pass: true,
            score: 1,
            reason: 'group ok',
            componentResults: [classifier('cat')],
          },
          classifier('dog'),
        ],
        async (_scores, context) => {
          const received = context!.componentResults!;
          const [group, copy, bad] = received;
          received.splice(0, received.length, copy);
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              group,
              bad,
              { pass: true, score: 1, reason: 'first wrapper ok', componentResults: [copy] },
              { pass: true, score: 1, reason: 'second wrapper ok', componentResults: [copy] },
            ],
          };
        },
      );
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5070453209 resolves serialized support before occurrence claims', async () => {
      // A scorer that moves the original inner group under its
      // flattened group copy and returns the copy beside the
      // original: the clone beneath the copy must not spend the
      // original allowance and leave the root original raw, or
      // the copy scores beside its own original.
      for (const serialized of [false, true]) {
        const result = await aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: 'outer ok',
              componentResults: [
                {
                  pass: true,
                  score: 1,
                  reason: 'inner ok',
                  componentResults: [classifier('cat')],
                },
              ],
            },
            classifier('dog'),
          ],
          async (_scores, context) => {
            const received = serialized
              ? (JSON.parse(JSON.stringify(context!.componentResults)) as GradingResult[])
              : context!.componentResults!;
            const original = received[0].componentResults![0];
            const copy = received[1];
            const bad = received[2];
            copy.componentResults = [original];
            const returned = [copy, original, bad];
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              // A serialized scorer return duplicates the shared
              // original into two clones, one beneath the copy
              // and one at the root.
              componentResults: serialized
                ? (JSON.parse(JSON.stringify(returned)) as GradingResult[])
                : returned,
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(2);
          expect(summary!.accuracy).toBeCloseTo(0.5);
        }
      }
    });

    it('5070453213 reuses assertion keys across inherited descendants', async () => {
      // Every leaf inherits the group assertion, whose script
      // value is large: keying each descendant by serializing the
      // whole script made aggregation quadratic in memory and
      // time for a small result.
      const leaves: GradingResult[] = Array.from({ length: 5000 }, () => ({
        pass: true,
        score: 1,
        reason: 'leaf',
      }));
      const result = await aggregate([
        {
          pass: true,
          score: 1,
          reason: 'group ok',
          assertion: { type: 'javascript', value: 'x'.repeat(10000) },
          componentResults: [
            { pass: true, score: 1, reason: 'inner ok', componentResults: leaves },
          ],
        } as GradingResult,
      ]);
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run, though that alone does not
      // promise a slower regression crosses it.
      expect(result.pass).toBe(true);
    });

    it('5070562458 keeps orphaned repeated copies as genuine observations', async () => {
      // The original group is removed and the flattened copy
      // occurs twice, wrapped and at the root: with no original
      // surviving, one copy is the surviving evaluation and the
      // other is a genuine addition, three at 2 / 3.
      for (const serialized of [false, true]) {
        const result = await aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [classifier('cat')],
            },
            classifier('dog'),
          ],
          async (_scores, context) => {
            const received = context!.componentResults!;
            const copy = received[1];
            const bad = received[2];
            const returned = [
              { pass: true, score: 1, reason: 'wrapper ok', componentResults: [copy, bad] },
              copy,
            ];
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: serialized
                ? (JSON.parse(JSON.stringify(returned)) as GradingResult[])
                : returned,
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
      }
    });

    it('5070562463 invalidates whole list marks after array mutations', async () => {
      // A list marked as a whole list repeat in an inner
      // aggregation is shrunk to the copy alone in an outer
      // scorer: the stale mark must not exempt the second
      // wrapper copy from repeat counting.
      const inner = await aggregate(
        [
          {
            pass: true,
            score: 1,
            reason: 'group ok',
            componentResults: [classifier('cat')],
          },
          classifier('dog'),
        ],
        async (_scores, context) => ({
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            {
              pass: true,
              score: 1,
              reason: 'wrapper ok',
              componentResults: context!.componentResults!,
            },
          ],
        }),
      );
      const result = await aggregate([inner], async (_scores, context) => {
        const list = context!.componentResults![0].componentResults![0].componentResults!;
        const [group, copy, bad] = list;
        list.splice(0, list.length, copy);
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            group,
            bad,
            { pass: true, score: 1, reason: 'first wrapper ok', componentResults: [copy] },
            { pass: true, score: 1, reason: 'second wrapper ok', componentResults: list },
          ],
        };
      });
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5104020800 keeps a leaf copy whose origin group copy was filtered out', async () => {
      // Two groups share one correct classifier beside an
      // incorrect one. The outer scorer retains only emitted
      // copies: the first group copy, the leaf copy emitted
      // beside the second group, and the incorrect copy. The
      // leaf is the second group's surviving occurrence, so
      // three observations at 2 / 3 score, live and after a
      // JSON round trip, as reloading the inner aggregate
      // before the outer aggregation already reads. Retaining
      // a leaf beside its own group copy stays redundant: two
      // observations at 1 / 2.
      const buildInner = (): Promise<GradingResult> => {
        const shared = classifier('cat');
        const group = (): GradingResult => ({
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [shared],
        });
        return aggregate([group(), group(), classifier('dog')]);
      };
      const retainCopies = (
        inner: GradingResult,
        indexes: readonly number[],
      ): Promise<GradingResult> =>
        aggregate([inner], async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: indexes.map((index) => received[index]),
          };
        });
      const expectSummary = (result: GradingResult, scored: number, accuracy: number): void => {
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(scored);
          expect(summary!.accuracy).toBeCloseTo(accuracy);
        }
      };
      for (const reload of [false, true]) {
        const inner = await buildInner();
        const outer = await retainCopies(
          reload ? (JSON.parse(JSON.stringify(inner)) as GradingResult) : inner,
          [1, 4, 5],
        );
        expectSummary(outer, 3, 2 / 3);
      }
      // Sibling discovery order must not change the verdict:
      // the same retained copies in reversed order count the
      // same three observations.
      for (const indexes of [
        [5, 4, 1],
        [4, 5, 1],
        [5, 1, 4],
        [1, 5, 4],
        [4, 1, 5],
      ] as const) {
        expectSummary(await retainCopies(await buildInner(), indexes), 3, 2 / 3);
      }
      for (const indexes of [
        [1, 2, 5],
        [3, 4, 5],
      ] as const) {
        expectSummary(await retainCopies(await buildInner(), indexes), 2, 0.5);
      }
      // Wrapping the first group copy beside the second
      // group's leaf keeps three observations, in the mid
      // result and through an outer aggregation retaining
      // copies of it; wrapping the second group copy beside
      // its own leaf stays redundant at two.
      for (const [wrapIndex, scored, accuracy] of [
        [1, 3, 2 / 3],
        [3, 2, 0.5],
      ] as const) {
        const mid = await aggregate([await buildInner()], async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              {
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: [received[wrapIndex]],
              },
              received[4],
              received[5],
            ],
          };
        });
        expectSummary(mid, scored, accuracy);
        expectSummary(await retainCopies(mid, [1, 2, 3]), scored, accuracy);
        const reloadedMid = JSON.parse(JSON.stringify(mid)) as GradingResult;
        expectSummary(await retainCopies(reloadedMid, [1, 2, 3]), scored, accuracy);
      }
    });

    it('5104020809 does not retain entries trimmed from a marked whole list', async () => {
      // A scorer wraps its complete received list, marking it
      // as a whole list repeat, and a later scorer trims that
      // same list in place while retaining the wrapper. The
      // mark must not keep the removed entries alive.
      const collected = new Set<number>();
      const registry = new FinalizationRegistry<number>((index) => {
        collected.add(index);
      });
      const build = async (): Promise<{
        result: GradingResult;
        probes: WeakRef<GradingResult>[];
      }> => {
        const inner = await aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: `group ok ${'x'.repeat(1024)}`,
              componentResults: [classifier('cat')],
            },
            {
              ...classifier('dog'),
              reason: `fail ${'y'.repeat(1024)}`,
            },
          ],
          async (_scores, context) => ({
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              {
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: context!.componentResults!,
              },
            ],
          }),
        );
        const list = inner.componentResults![0].componentResults!;
        const probes = [new WeakRef(list[0]), new WeakRef(list[2])];
        registry.register(list[0], 0);
        registry.register(list[2], 1);
        list.splice(0, list.length, list[1]);
        return { result: inner, probes };
      };
      const { result, probes } = await build();
      expect(result.componentResults![0].componentResults).toHaveLength(1);
      const { setFlagsFromString } = await import('node:v8');
      const { runInNewContext } = await import('node:vm');
      // This sets the flag for the whole test worker; it only
      // exposes gc and changes no other behaviour.
      setFlagsFromString('--expose_gc');
      const gc = runInNewContext('gc') as
        | ((options?: { type: string; execution: string }) => void)
        | undefined;
      if (typeof gc !== 'function') {
        // Exposing gc after startup is not reliable on every
        // runtime; without it this test cannot prove
        // collection either way.
        return;
      }
      // Collection is observed through the registry, never
      // by dereferencing a probe inside the loop. The most
      // likely cause of the Node 26 CI failure is that a
      // dereferenced value lingered in a stack or context
      // slot that conservative scanning in a large heap
      // worker treats as a root, so each check may have
      // refreshed the very retention it was waiting to see
      // end; the old loop already yielded between checks,
      // so the deref alone cannot explain it,
      // and the failure could not be reproduced locally.
      // Allocation pressure between collections encourages
      // a major cycle to complete in that heap and may
      // overwrite stale slots; the pressure array is built
      // in a helper so its frame is gone before collecting.
      const pressure = (attempt: number): number =>
        new Array<number>(1_000_000).fill(attempt)[999_999];
      for (let attempt = 0; attempt < 50 && collected.size < 2; attempt++) {
        await new Promise((resolve) => setImmediate(resolve));
        pressure(attempt);
        try {
          gc({ type: 'major', execution: 'sync' });
        } catch {
          gc();
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      // Registry callbacks run as separately posted tasks,
      // so a collection on the last attempt may not have
      // reported yet; poll with yields before reading the
      // set, so a late callback is not raced.
      for (let attempt = 0; attempt < 50 && collected.size < 2; attempt++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(collected.size).toBe(2);
      expect(probes.map((probe) => probe.deref())).toEqual([undefined, undefined]);
    });

    it('keeps whole list repeats when the received list grows in place', async () => {
      // A scorer appends to the received owner's list in place
      // and returns two serialized clones of that owner holding
      // the original contents, beside the standalone copy. The
      // clones repeat the received list as it was received, so
      // the internal copy roles stand in each repeat and the
      // standalone copy is a genuine addition: five at 3 / 5,
      // as the same return without the append reads.
      const inner = await aggregate(
        [
          {
            pass: true,
            score: 1,
            reason: 'group ok',
            componentResults: [classifier('cat')],
          },
          classifier('dog'),
        ],
        async (_scores, context) => ({
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            {
              pass: true,
              score: 1,
              reason: 'wrapper ok',
              componentResults: context!.componentResults!,
            },
          ],
        }),
      );
      const result = await aggregate([inner], async (_scores, context) => {
        const owner = context!.componentResults!.find((entry) => entry.reason === 'wrapper ok')!;
        const original = [...owner.componentResults!];
        owner.componentResults!.push(original[2]);
        const clone = (): GradingResult =>
          JSON.parse(JSON.stringify({ ...owner, componentResults: original })) as GradingResult;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [clone(), clone(), original[1]],
        };
      });
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(5);
        expect(summary!.accuracy).toBeCloseTo(3 / 5);
      }
    });

    it('5070562467 reconciles nested standalone copies with whole list repeats', async () => {
      // A standalone copy in a fresh wrapper beside a whole list
      // repeat: the internal copy keeps its skipped role and
      // the standalone copy is a genuine addition, five at 0.6.
      for (const serialized of [false, true]) {
        const result = await aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [classifier('cat')],
            },
            classifier('dog'),
          ],
          async (_scores, context) => {
            const received = context!.componentResults!;
            const [group, copy, bad] = received;
            const returned = [
              group,
              bad,
              { pass: true, score: 1, reason: 'standalone ok', componentResults: [copy] },
              {
                pass: true,
                score: 1,
                reason: 'repeat ok',
                componentResults: [...received],
              },
            ];
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: serialized
                ? (JSON.parse(JSON.stringify(returned)) as GradingResult[])
                : returned,
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(5);
          expect(summary!.accuracy).toBeCloseTo(0.6);
        }
      }
    });

    it('5070562470 defers descendant claims beneath restored copy entries', async () => {
      // A reloaded aggregate holds the original group, its saved
      // copy, and the incorrect sibling. A serialized scorer
      // moves the original under the saved copy and returns the
      // copy beside the original: the clone beneath the restored
      // copy must not spend the original allowance.
      for (const serialized of [false, true]) {
        const inner = await aggregate([
          {
            pass: true,
            score: 1,
            reason: 'outer ok',
            componentResults: [
              {
                pass: true,
                score: 1,
                reason: 'group ok',
                componentResults: [classifier('cat')],
              },
            ],
          },
          classifier('dog'),
        ]);
        const reloaded: GradingResult = JSON.parse(JSON.stringify(inner));
        const result = await aggregate([reloaded], async (_scores, context) => {
          const received = context!.componentResults!;
          const embedded = received[0].componentResults!;
          const original = embedded[0].componentResults![0];
          const savedCopy = embedded[1];
          const bad = embedded[2];
          savedCopy.componentResults = [original];
          const returned = [savedCopy, original, bad];
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: serialized
              ? (JSON.parse(JSON.stringify(returned)) as GradingResult[])
              : returned,
          };
        });
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(2);
          expect(summary!.accuracy).toBeCloseTo(0.5);
        }
      }
    });

    it('5070681776 retains genuine repeat roles across a no-op scoring pass', async () => {
      // The inner scorer returns the group and the incorrect
      // sibling beside two wrappers holding only the flattened
      // copy: the first wrapper child is the redundant copy and
      // the second is a genuine addition, three at 2 / 3. A
      // second aggregation whose scorer changes no lists must
      // preserve those per occurrence roles instead of marking
      // both received wrapper lists as whole list repeats.
      const buildInner = () =>
        aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [classifier('cat')],
            },
            classifier('dog'),
          ],
          async (_scores, context) => {
            const received = context!.componentResults!;
            const copy = received[1];
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                received[0],
                received[2],
                { pass: true, score: 1, reason: 'first wrapper ok', componentResults: [copy] },
                { pass: true, score: 1, reason: 'second wrapper ok', componentResults: [copy] },
              ],
            };
          },
        );
      const inner = await buildInner();
      for (const candidate of [inner, JSON.parse(JSON.stringify(inner))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
      for (const serialized of [false, true]) {
        const outer = await aggregate([await buildInner()], async (_scores, context) => ({
          pass: true,
          score: 1,
          reason: 'custom scoring',
          ...(serialized
            ? {
                componentResults: JSON.parse(
                  JSON.stringify(context!.componentResults),
                ) as GradingResult[],
              }
            : {}),
        }));
        for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
      }
    });

    it('5070790690 matches shared child copies to their originating occurrences', async () => {
      // Two groups reuse the same correct classifier result, so
      // flattening emits two distinct child copies. Dropping the
      // first group while retaining both copies leaves the copy
      // from the dropped group as a genuine occurrence beside
      // the surviving group occurrence and the incorrect
      // sibling, three at 2 / 3.
      const shared = classifier('cat');
      const result = await aggregate(
        [
          { pass: true, score: 1, reason: 'first group ok', componentResults: [shared] },
          { pass: true, score: 1, reason: 'second group ok', componentResults: [shared] },
          classifier('dog'),
        ],
        async (_scores, context) => ({
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: context!.componentResults!.slice(1),
        }),
      );
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5070790698 stamps cross realm plain metadata before provenance', async () => {
      // A grader result built in another realm carries plain
      // metadata whose prototype is not this realm Object
      // prototype. It still stamps, so a serialized scorer
      // returning the received list unchanged does not turn the
      // flattened copy into a fresh evaluation.
      const { runInNewContext } = await import('node:vm');
      const crossRealm = runInNewContext(
        `({ pass: true, score: 1, reason: 'group ok', componentResults: [{ pass: true, score: 1, reason: 'pass', assertion: { type: 'classifier', value: 'cat' }, metadata: { classification: { cat: 0.8, dog: 0.2 } } }] })`,
      ) as GradingResult;
      const result = await aggregate([crossRealm, classifier('dog')], async (_scores, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: JSON.parse(JSON.stringify(context!.componentResults)) as GradingResult[],
      }));
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(0.5);
      }
    });

    it('5070988653 persists per origin paths for shared child copies', async () => {
      // Two groups reuse the same classifier child. Each emitted
      // copy records the occurrence in its own originating
      // group, so after a JSON reload retaining only the second
      // group, its copy, and the incorrect sibling scores two
      // at 1 / 2 instead of three at 2 / 3.
      const shared = classifier('cat');
      const inner = await aggregate([
        { pass: true, score: 1, reason: 'first group ok', componentResults: [shared] },
        { pass: true, score: 1, reason: 'second group ok', componentResults: [shared] },
        classifier('dog'),
      ]);
      expect(inner.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [1], originalPath: [0, 0] },
        { copyPath: [3], originalPath: [2, 0] },
      ]);
      const reloaded: GradingResult = JSON.parse(JSON.stringify(inner));
      const outer = await aggregate([reloaded], async (_scores, context) => {
        const embedded = context!.componentResults![0].componentResults!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [embedded[2], embedded[3], embedded[4]],
        };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(0.5);
      }
    });

    it('5071063359 prunes skipped copies from the origin parent search', async () => {
      // The scorer nests the retained group beneath its flattened
      // child copy and returns the copy beside the group. The
      // recorded original path must name the occurrence in the
      // outside group, not the one inside its own copy, or the
      // provenance is rejected after a reload and the copy stays
      // skipped as legacy when the outside group is removed.
      const inner = await aggregate(
        [
          {
            pass: true,
            score: 1,
            reason: 'group ok',
            componentResults: [classifier('cat')],
          },
          classifier('dog'),
        ],
        async (_scores, context) => {
          const received = context!.componentResults!;
          const group = received[0];
          const copy = received[1];
          const bad = received[2];
          copy.componentResults = [group];
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [copy, group, bad],
          };
        },
      );
      expect(inner.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [0], originalPath: [1, 0] },
      ]);
      const reloaded: GradingResult = JSON.parse(JSON.stringify(inner));
      const outer = await aggregate([reloaded], async (_scores, context) => {
        const embedded = context!.componentResults![0].componentResults!;
        embedded.splice(1, 1);
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(0.5);
      }
    });

    it('5071063354 locates origin children in the returned parent', async () => {
      // A serialized scorer reverses a retained group children.
      // Each copy records its original at the returned index, so
      // removing the original correct child after a reload leaves
      // its copy as the genuine occurrence, three at 1 / 3.
      const inner = await aggregate(
        [
          {
            pass: true,
            score: 1,
            reason: 'group ok',
            componentResults: [classifier('cat'), classifier('dog')],
          },
          classifier('dog'),
        ],
        async (_scores, context) => {
          const returned = JSON.parse(JSON.stringify(context!.componentResults)) as GradingResult[];
          returned[0].componentResults!.reverse();
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: returned,
          };
        },
      );
      expect(inner.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [1], originalPath: [0, 1] },
        { copyPath: [2], originalPath: [0, 0] },
      ]);
      const reloaded: GradingResult = JSON.parse(JSON.stringify(inner));
      const outer = await aggregate([reloaded], async (_scores, context) => {
        const embedded = context!.componentResults![0].componentResults!;
        embedded[0].componentResults!.splice(1, 1);
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(1 / 3);
      }
    });

    it('5071261645 preserves sibling occurrence indexes for shared children', async () => {
      // One group holds the same child in two slots, so flattening
      // emits two copies originating at different sibling indexes.
      // Removing only the first original after a reload leaves one
      // copy genuine beside the surviving original and the
      // incorrect sibling, three at 2 / 3.
      const shared = classifier('cat');
      const inner = await aggregate([
        { pass: true, score: 1, reason: 'group ok', componentResults: [shared, shared] },
        classifier('dog'),
      ]);
      expect(inner.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [1], originalPath: [0, 0] },
        { copyPath: [2], originalPath: [0, 1] },
      ]);
      const reloaded: GradingResult = JSON.parse(JSON.stringify(inner));
      const outer = await aggregate([reloaded], async (_scores, context) => {
        const embedded = context!.componentResults![0].componentResults!;
        embedded[0].componentResults!.splice(0, 1);
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5071261652 recognizes serialized owners before repeat exemptions', async () => {
      // Two wrapper levels hold the flattened copy beside its
      // group, with another copy and an incorrect sibling at the
      // root: three observations at 2 / 3. A scorer that only
      // JSON round trips the received list must not mark the
      // cloned wrapper list as a whole list repeat and rewrite
      // the genuine nested role to skipped.
      const buildInner = () =>
        aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [classifier('cat')],
            },
            classifier('dog'),
          ],
          async (_scores, context) => {
            const received = context!.componentResults!;
            const group = received[0];
            const copy = received[1];
            const bad = received[2];
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                {
                  pass: true,
                  score: 1,
                  reason: 'outer wrapper ok',
                  componentResults: [
                    {
                      pass: true,
                      score: 1,
                      reason: 'inner wrapper ok',
                      componentResults: [copy, group],
                    },
                  ],
                },
                copy,
                bad,
              ],
            };
          },
        );
      const inner = await buildInner();
      for (const candidate of [inner, JSON.parse(JSON.stringify(inner))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
      const outer = await aggregate([await buildInner()], async (_scores, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: JSON.parse(JSON.stringify(context!.componentResults)) as GradingResult[],
      }));
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5071261658 merges saved nested copy indexes with keyed membership', async () => {
      // A saved aggregate with many copies in one nested list
      // restores roles with keyed membership. Counted
      // collection work at eight times the copies grows
      // about eightfold on the keyed path. Array scans are
      // not counted here; keyed membership is the guard.
      // Counts are deterministic, with no slack term.
      async function aggregateSaved(
        count: number,
      ): Promise<{ work: number; result: GradingResult }> {
        const copies: GradingResult[] = Array.from({ length: count }, () => classifier('cat'));
        const saved: GradingResult = {
          pass: true,
          score: 1,
          reason: 'aggregate ok',
          componentResults: [
            { pass: true, score: 1, reason: 'wrapper ok', componentResults: copies },
            classifier('dog'),
          ],
          metadata: {
            componentResultCopyProvenance: copies.map((_copy, index) => ({
              copyPath: [0, index],
              originalPath: null,
            })),
            componentResultsNestedCopyEntries: {
              '0': copies.map((_copy, index) => index),
            },
          },
        };
        const stopWork = startWorkCounter();
        let result: GradingResult;
        try {
          result = await aggregate([saved]);
          return { work: stopWork(), result };
        } catch (error) {
          stopWork();
          throw error;
        }
      }
      await aggregateSaved(2_000);
      let smallWork = Number.POSITIVE_INFINITY;
      let largeWork = Number.POSITIVE_INFINITY;
      let largeResult: GradingResult | undefined;
      for (let round = 0; round < 3; round++) {
        smallWork = Math.min(smallWork, (await aggregateSaved(10_000)).work);
        const large = await aggregateSaved(80_000);
        largeWork = Math.min(largeWork, large.work);
        largeResult = large.result;
      }
      // Measured counted work: 300,028 at 10,000 copies and
      // 2,400,028 at 80,000 (ratio 8); quadratic scan part
      // alone would grow 64x. No slack term: counts are exact.
      expect(largeWork).toBeLessThan(smallWork * 20);
      const summary = calculateGraderCalibration([{ gradingResult: largeResult! }]);
      expect(summary!.scoredAssertions).toBe(1);
    });

    it('5071375971 retains source slot ranks when sibling copies are filtered', async () => {
      // A group holds the same child in two slots and the scorer
      // keeps only the second emitted copy. That copy records the
      // second original, so removing the first original after a
      // reload leaves two observations at 1 / 2.
      const shared = classifier('cat');
      const inner = await aggregate(
        [
          { pass: true, score: 1, reason: 'group ok', componentResults: [shared, shared] },
          classifier('dog'),
        ],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [received[0], received[2], received[3]],
          };
        },
      );
      expect(inner.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [1], originalPath: [0, 1] },
      ]);
      const reloaded: GradingResult = JSON.parse(JSON.stringify(inner));
      const outer = await aggregate([reloaded], async (_scores, context) => {
        const embedded = context!.componentResults![0].componentResults!;
        embedded[0].componentResults!.splice(0, 1);
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(0.5);
      }
    });

    it('5071375978 preserves genuine roles when recopying a surviving orphan', async () => {
      // Removing the group leaves the flattened copy as the
      // genuine occurrence inside the inner aggregate. A later
      // aggregation emitting a fresh copy of it, with the inner
      // aggregate and the copy itself returned beside it, keeps
      // three observations at 2 / 3.
      const inner = await aggregate(
        [
          {
            pass: true,
            score: 1,
            reason: 'group ok',
            componentResults: [classifier('cat')],
          },
          classifier('dog'),
        ],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [received[1], received[2]],
          };
        },
      );
      const outer = await aggregate([inner], async (_scores, context) => {
        const received = context!.componentResults!;
        const innerEntry = received[0];
        const copy = innerEntry.componentResults![0];
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [received[1], innerEntry, copy],
        };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5071375984 preserves nested copy roles on serialized repeated owners', async () => {
      // The inner scorer wraps its complete received list. An
      // outer serialized scorer returns that wrapper beside the
      // inner aggregate itself, repeating the owner subtree. The
      // internal flattened copy keeps its skipped role in both
      // occurrences, four observations at 1 / 2.
      const inner = await aggregate(
        [
          {
            pass: true,
            score: 1,
            reason: 'group ok',
            componentResults: [classifier('cat')],
          },
          classifier('dog'),
        ],
        async (_scores, context) => ({
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            {
              pass: true,
              score: 1,
              reason: 'wrapper ok',
              componentResults: context!.componentResults!,
            },
          ],
        }),
      );
      const outer = await aggregate([inner], async (_scores, context) => {
        const received = context!.componentResults!;
        const innerEntry = received[0];
        const wrapper = innerEntry.componentResults![0];
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: JSON.parse(JSON.stringify([wrapper, innerEntry])) as GradingResult[],
        };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(4);
        expect(summary!.accuracy).toBeCloseTo(0.5);
      }
    });

    it('5071589028 records provenance for a wide shared child group', async () => {
      // A group holding many references to the same child emits a
      // copy per slot. Recording their origin paths must not
      // spread the group into a call.
      const shared: GradingResult = { pass: true, score: 1, reason: 'child ok' };
      const result = await aggregate([
        {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: Array.from({ length: 150_000 }, () => shared),
        },
      ]);
      expect(result.pass).toBe(true);
      expect(result.metadata?.componentResultCopyProvenance).toHaveLength(150_000);
    });

    it('5071589039 ranks shared children among matching source slots', async () => {
      // A leading unrelated child makes the second shared slot
      // absolute index 2 but matching rank 1. Retaining only its
      // emitted copy records the second original, so removing the
      // first original after a reload leaves two at 1 / 2.
      const shared = classifier('cat');
      const neutral: GradingResult = { pass: true, score: 1, reason: 'neutral ok' };
      const inner = await aggregate(
        [
          {
            pass: true,
            score: 1,
            reason: 'group ok',
            componentResults: [neutral, shared, shared],
          },
          classifier('dog'),
        ],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [received[0], received[3], received[4]],
          };
        },
      );
      expect(inner.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [1], originalPath: [0, 2] },
      ]);
      const reloaded: GradingResult = JSON.parse(JSON.stringify(inner));
      const outer = await aggregate([reloaded], async (_scores, context) => {
        const embedded = context!.componentResults![0].componentResults!;
        embedded[0].componentResults!.splice(1, 1);
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(0.5);
      }
    });

    it('5071589042 keeps genuine nested roles when repeating serialized owners', async () => {
      // The inner aggregate holds a genuine additional copy role
      // nested in two wrappers, three observations at 2 / 3.
      // Repeating the serialized inner aggregate preserves both
      // occurrences, six at 2 / 3.
      const inner = await aggregate(
        [
          {
            pass: true,
            score: 1,
            reason: 'group ok',
            componentResults: [classifier('cat')],
          },
          classifier('dog'),
        ],
        async (_scores, context) => {
          const received = context!.componentResults!;
          const group = received[0];
          const copy = received[1];
          const bad = received[2];
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              {
                pass: true,
                score: 1,
                reason: 'outer wrapper ok',
                componentResults: [
                  {
                    pass: true,
                    score: 1,
                    reason: 'inner wrapper ok',
                    componentResults: [copy, group],
                  },
                ],
              },
              copy,
              bad,
            ],
          };
        },
      );
      const outer = await aggregate([inner], async (_scores, context) => {
        const innerEntry = context!.componentResults![0];
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: JSON.parse(JSON.stringify([innerEntry, innerEntry])) as GradingResult[],
        };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(6);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5071843373 refreshes empty copy roles when a nested list gains a copy', async () => {
      // The inner scorer returns the group, the incorrect
      // classifier, and two wrappers around the flattened copy.
      // The first wrapper copy is skipped and the second is a
      // genuine additional occurrence recorded with no copy
      // indexes, three observations at 2 / 3. The next scorer
      // moves the newly emitted flattened group copy into that
      // last wrapper and retains only the inner aggregate. The
      // received genuine slot keeps its role and the moved copy
      // is skipped, so the count stays three at 2 / 3.
      const wrap = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: children,
      });
      const inner = await aggregate(
        [
          {
            pass: true,
            score: 1,
            reason: 'group ok',
            componentResults: [classifier('cat')],
          },
          classifier('dog'),
        ],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [received[0], received[2], wrap([received[1]]), wrap([received[1]])],
          };
        },
      );
      for (const candidate of [inner, JSON.parse(JSON.stringify(inner))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
      const outer = await aggregate([inner], async (_scores, context) => {
        const received = context!.componentResults!;
        const innerEntry = received[0];
        innerEntry.componentResults![3].componentResults!.push(received[1]);
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [innerEntry],
        };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5071843382 distinguishes repeated occurrences of the same origin parent', async () => {
      // One group object stands at two grader slots beside an
      // incorrect classifier, three observations at 2 / 3. Each
      // emitted copy records its own parent occurrence, so after
      // a JSON reload retaining only the second group, its copy,
      // and the incorrect classifier leaves two at 1 / 2.
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const inner = await aggregate([group, group, classifier('dog')]);
      expect(inner.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [1], originalPath: [0, 0] },
        { copyPath: [3], originalPath: [2, 0] },
      ]);
      const reloaded: GradingResult = JSON.parse(JSON.stringify(inner));
      const outer = await aggregate([reloaded], async (_scores, context) => {
        const embedded = context!.componentResults![0].componentResults!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [embedded[2], embedded[3], embedded[4]],
        };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5071843392 preserves genuine slots in mixed nested copy role lists', async () => {
      // The inner wrapper holds the flattened copy twice: the
      // first is skipped and the second is a genuine additional
      // occurrence, recorded indexes [0], three observations at
      // 2 / 3. A serialized callback returning the inner
      // aggregate twice preserves both roles in each occurrence,
      // six at 2 / 3.
      const inner = await aggregate(
        [
          {
            pass: true,
            score: 1,
            reason: 'group ok',
            componentResults: [classifier('cat')],
          },
          classifier('dog'),
        ],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              received[0],
              received[2],
              {
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: [received[1], received[1]],
              },
            ],
          };
        },
      );
      for (const candidate of [inner, JSON.parse(JSON.stringify(inner))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
      const outer = await aggregate([inner], async (_scores, context) => {
        const innerEntry = context!.componentResults![0];
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: JSON.parse(JSON.stringify([innerEntry, innerEntry])) as GradingResult[],
        };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(6);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('records the direct parent occurrence beside a nested alias of the same group', async () => {
      // One group object stands nested inside a wrapper and also
      // directly beside it. The scorer removes the flattened
      // copy of the group emitted by the wrapper and retains
      // the copy emitted by the direct group, so the recorded
      // path names the direct occurrence, not the nested alias
      // traversal reaches first. Three observations at 2 / 3,
      // and removing the wrapper after a JSON reload leaves
      // the direct group, its copy, and the incorrect sibling
      // at two and 1 / 2.
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const wrapper: GradingResult = {
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: [group],
      };
      const inner = await aggregate(
        [wrapper, group, classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [received[0], received[2], received[3], received[4]],
          };
        },
      );
      expect(inner.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [2], originalPath: [1, 0] },
      ]);
      for (const candidate of [inner, JSON.parse(JSON.stringify(inner))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
      const reloaded: GradingResult = JSON.parse(JSON.stringify(inner));
      const outer = await aggregate([reloaded], async (_scores, context) => {
        const embedded = context!.componentResults![0].componentResults!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [embedded[1], embedded[2], embedded[3]],
        };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('prunes a shared unrelated branch when a parent rank is missing', async () => {
      // The same group stands twice and the scorer retains the
      // first group, the copy emitted by the second group, and
      // the incorrect sibling, so the copy names a parent rank
      // no surviving occurrence holds. Beside them stands a
      // shared branch of 25 distinct wrappers and one leaf whose paths
      // double at each level. Searching it path by path for
      // the missing rank would visit tens of millions of
      // frames; a branch holding no needed parent is settled
      // once per distinct wrapper, and the copy records the
      // surviving group occurrence as its origin.
      let branch: GradingResult = harmless();
      for (let level = 0; level < 25; level++) {
        branch = {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: [branch, branch],
        };
      }
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const inner = await aggregate([group, group, classifier('dog')], async (_scores, context) => {
        const received = context!.componentResults!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [received[0], received[3], received[4], branch],
        };
      });
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      expect(inner.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [1], originalPath: [0, 0] },
      ]);
    });

    it('keeps a nested alias out of the direct rank beside another parent copy', async () => {
      // A copy from a second group is moved into the wrapper
      // holding the nested alias. That unrelated copy gives no
      // evidence about the first group, so the copy beside the
      // direct group still records the direct occurrence, and
      // removing the wrapper after a JSON reload leaves two
      // observations at 1 / 2.
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const other: GradingResult = {
        pass: true,
        score: 1,
        reason: 'other ok',
        componentResults: [classifier('cat')],
      };
      const wrapper: GradingResult = {
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: [group],
      };
      const inner = await aggregate(
        [wrapper, group, other, classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          received[0].componentResults = [received[0].componentResults![0], received[5]];
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [received[0], received[2], received[3], received[4], received[6]],
          };
        },
      );
      expect(inner.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [2], originalPath: [1, 0] },
        { copyPath: [0, 1], originalPath: [3, 0] },
      ]);
      const reloaded: GradingResult = JSON.parse(JSON.stringify(inner));
      const outer = await aggregate([reloaded], async (_scores, context) => {
        const embedded = context!.componentResults![0].componentResults!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [embedded[1], embedded[2], embedded[4]],
        };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('prunes a shared branch holding an already satisfied parent', async () => {
      // One group rank is missing while a second group is
      // already fully matched beside its copy. The shared
      // branch holds that satisfied group at its base, which
      // cannot supply the missing rank, so the branch is
      // settled once per distinct wrapper instead of being
      // searched path by path.
      const satisfied: GradingResult = {
        pass: true,
        score: 1,
        reason: 'satisfied ok',
        componentResults: [classifier('cat')],
      };
      let branch: GradingResult = satisfied;
      for (let level = 0; level < 25; level++) {
        branch = {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: [branch, branch],
        };
      }
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const inner = await aggregate(
        [group, group, satisfied, classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              received[0],
              received[3],
              received[4],
              received[5],
              received[6],
              branch,
            ],
          };
        },
      );
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      expect(inner.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [1], originalPath: [0, 0] },
        { copyPath: [3], originalPath: [2, 0] },
      ]);
    });

    it('reuses shared branch edges while a parent is partly matched', async () => {
      // A high rank copy needs many occurrences of its group,
      // and each occurrence stands in the same wide shared
      // wrapper beside thousands of harmless entries. Checking
      // every wrapper entry again for each occurrence is
      // quadratic in the shared representation. Once a wrapper
      // is checked, later visits follow only the entry that
      // can supply the group.
      const count = 2000;
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const leaf = harmless();
      const wrapper: GradingResult = {
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: [group, ...Array.from({ length: count }, () => leaf)],
      };
      const inner = await aggregate(
        [...Array.from({ length: count }, () => group), classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              received[count * 2 - 1],
              ...Array.from({ length: count }, () => wrapper),
              received[count * 2],
            ],
          };
        },
      );
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      expect(inner.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [0], originalPath: [count, 0, 0] },
      ]);
    });

    it('prunes a shared branch holding only an internal cycle', async () => {
      // A self referencing entry at the base of a shared
      // branch holds no needed group. The cycle is internal
      // to the branch, so the branch settles once per distinct
      // wrapper instead of expanding along every path when an
      // unrelated parent rank is missing.
      const cyclic: GradingResult = { ...harmless(), reason: 'cyclic ok' };
      cyclic.componentResults = [cyclic];
      let branch: GradingResult = cyclic;
      for (let level = 0; level < 25; level++) {
        branch = {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: [branch, branch],
        };
      }
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const inner = await aggregate(
        [group, group, branch, classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [received[0], received[3], received[received.length - 1], branch],
          };
        },
      );
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      expect(inner.metadata?.componentResultCopyProvenance?.[0]).toEqual({
        copyPath: [1],
        originalPath: [0, 0],
      });
    });

    it('bounds candidate paths in a deep wide parent list', async () => {
      // One copy needs only the first occurrence of its group,
      // but the group stands thousands of times in a list
      // nested thousands of wrappers deep. Building a full
      // path for every candidate before keeping the first is
      // quadratic in the returned tree size.
      const count = 8000;
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const listHolder: GradingResult = {
        pass: true,
        score: 1,
        reason: 'list ok',
        componentResults: [],
      };
      let nested: GradingResult = listHolder;
      for (let level = 0; level < count; level++) {
        nested = {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: [nested],
        };
      }
      const inner = await aggregate([group, classifier('dog')], async (_scores, context) => {
        const received = context!.componentResults!;
        listHolder.componentResults = [...Array.from({ length: count }, () => group), received[1]];
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [nested, received[2]],
        };
      });
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      const provenance = inner.metadata?.componentResultCopyProvenance ?? [];
      expect(provenance).toHaveLength(1);
      expect(provenance[0].copyPath).toHaveLength(count + 2);
      expect(provenance[0].copyPath.at(-1)).toBe(count);
      expect(provenance[0].originalPath).toHaveLength(count + 3);
      expect(provenance[0].originalPath?.at(-2)).toBe(0);
    });

    it('recognizes filtered child copies when a parent rank is missing', async () => {
      // Two groups each emit two child copies. Keeping the
      // first child copy from the first group and the second
      // child copy from the second group, with only one group
      // surviving, leaves the second copy without a parent
      // occurrence at its rank. The surviving original child
      // is still recognized, so both copies are skipped and
      // three observations remain at 2 / 3, in both rank
      // combinations and after a reload.
      const build = async (keepFirstChildOfFirst: boolean) => {
        const group: GradingResult = {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifier('cat'), classifier('cat')],
        };
        return aggregate([group, group, classifier('dog')], async (_scores, context) => {
          const received = context!.componentResults!;
          const firstCopy = keepFirstChildOfFirst ? received[1] : received[2];
          const secondCopy = keepFirstChildOfFirst ? received[5] : received[4];
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [received[0], firstCopy, secondCopy, received[6]],
          };
        });
      };
      for (const keepFirstChildOfFirst of [true, false]) {
        const inner = await build(keepFirstChildOfFirst);
        for (const candidate of [inner, JSON.parse(JSON.stringify(inner))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
        const again = await aggregate(
          [JSON.parse(JSON.stringify(inner)) as GradingResult],
          async (_scores, context) => ({
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: JSON.parse(
              JSON.stringify(context!.componentResults),
            ) as GradingResult[],
          }),
        );
        const summary = calculateGraderCalibration([{ gradingResult: again }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('orders parent candidates by traversal across qualifying lists', async () => {
      // Both the root list and a nested list hold a retained
      // copy from the same group, and the group stands in
      // both lists. Traversal reaches the nested occurrence
      // first, so the first copy records the nested path and
      // the second copy records the direct path. Retaining
      // either occurrence with its copy after a reload leaves
      // two observations at 1 / 2.
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const inner = await aggregate([group, group, classifier('dog')], async (_scores, context) => {
        const received = context!.componentResults!;
        const wrapper: GradingResult = {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: [group, received[1]],
        };
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [wrapper, received[2], received[3], received[4]],
        };
      });
      expect(inner.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [2], originalPath: [1, 0] },
        { copyPath: [0, 1], originalPath: [0, 0, 0] },
      ]);
      const reloaded: GradingResult = JSON.parse(JSON.stringify(inner));
      const keepDirect = await aggregate([reloaded], async (_scores, context) => {
        const embedded = context!.componentResults![0].componentResults!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [embedded[1], embedded[2], embedded[3]],
        };
      });
      const directSummary = calculateGraderCalibration([{ gradingResult: keepDirect }]);
      expect(directSummary!.scoredAssertions).toBe(2);
      expect(directSummary!.accuracy).toBeCloseTo(1 / 2);
      const reloadedAgain: GradingResult = JSON.parse(JSON.stringify(inner));
      const keepNested = await aggregate([reloadedAgain], async (_scores, context) => {
        const embedded = context!.componentResults![0].componentResults!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [embedded[0], embedded[3]],
        };
      });
      const nestedSummary = calculateGraderCalibration([{ gradingResult: keepNested }]);
      expect(nestedSummary!.scoredAssertions).toBe(2);
      expect(nestedSummary!.accuracy).toBeCloseTo(1 / 2);
    });

    it('prunes a shared branch below an external ancestor cycle', async () => {
      // The shared branch leads back to an ancestor above it
      // and holds no needed group, while an unrelated parent
      // rank is missing. The branch settles from its reachable
      // contents instead of expanding along every path to the
      // ancestor.
      const ancestor: GradingResult = {
        pass: true,
        score: 1,
        reason: 'ancestor ok',
        componentResults: [],
      };
      let branch: GradingResult = {
        pass: true,
        score: 1,
        reason: 'branch base',
        componentResults: [ancestor, ancestor],
      };
      for (let level = 0; level < 25; level++) {
        branch = {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: [branch, branch],
        };
      }
      ancestor.componentResults = [branch];
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const inner = await aggregate(
        [group, group, ancestor, classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [received[0], received[3], received[received.length - 1], ancestor],
          };
        },
      );
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      expect(inner.metadata?.componentResultCopyProvenance?.[0]).toEqual({
        copyPath: [1],
        originalPath: [0, 0],
      });
    });

    it('prunes a shared branch whose only route crosses an ancestor', async () => {
      // The ancestor holds a shared branch and the group the
      // search needs, in that order. The branch leads back to
      // the ancestor, so it cannot reach the group without
      // revisiting the ancestor. The asserts check the
      // recorded provenance for the retained copy.
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const ancestor: GradingResult = {
        pass: true,
        score: 1,
        reason: 'ancestor ok',
        componentResults: [],
      };
      const inner = await aggregate(
        [group, group, ancestor, classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          let branch: GradingResult = {
            pass: true,
            score: 1,
            reason: 'branch base',
            componentResults: [ancestor, ancestor],
          };
          for (let level = 0; level < 25; level++) {
            branch = {
              pass: true,
              score: 1,
              reason: 'wrapper ok',
              componentResults: [branch, branch],
            };
          }
          ancestor.componentResults = [branch, group];
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [received[3], ancestor, received[received.length - 1]],
          };
        },
      );
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      expect(inner.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [1], originalPath: [0, 0] },
        { copyPath: [3], originalPath: [2, 0] },
      ]);
    });

    it('keeps high rank deep candidate paths compact', async () => {
      // Only the copy from the last of many group occurrences
      // is retained, in a deep list holding the group many
      // times. One provenance path is needed, so building a
      // full path for every candidate occurrence is quadratic
      // in the returned tree.
      const count = 8000;
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const listHolder: GradingResult = {
        pass: true,
        score: 1,
        reason: 'list ok',
        componentResults: [],
      };
      let nested: GradingResult = listHolder;
      for (let level = 0; level < count; level++) {
        nested = {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: [nested],
        };
      }
      const inner = await aggregate(
        [...Array.from({ length: count }, () => group), classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          listHolder.componentResults = [
            ...Array.from({ length: count }, () => group),
            received[count * 2 - 1],
          ];
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [nested, received[count * 2]],
          };
        },
      );
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      const provenance = inner.metadata?.componentResultCopyProvenance ?? [];
      expect(provenance).toHaveLength(1);
      expect(provenance[0].originalPath?.at(-2)).toBe(count - 1);
    });

    it('keeps high rank deep fallback paths compact', async () => {
      // The same high rank copy stands outside the deep list,
      // so the fallback search counts the group occurrences
      // in the list. Only the occurrence at the retained rank
      // needs a full path.
      const count = 8000;
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      let nested: GradingResult = {
        pass: true,
        score: 1,
        reason: 'list ok',
        componentResults: Array.from({ length: count }, () => group),
      };
      for (let level = 0; level < count; level++) {
        nested = {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: [nested],
        };
      }
      const inner = await aggregate(
        [...Array.from({ length: count }, () => group), classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [received[count * 2 - 1], nested, received[count * 2]],
          };
        },
      );
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      const provenance = inner.metadata?.componentResultCopyProvenance ?? [];
      expect(provenance).toHaveLength(1);
      expect(provenance[0].originalPath?.at(-2)).toBe(count - 1);
    });

    it('bounds reachability work for a chain of satisfied parents', async () => {
      // Many distinct groups stand beside their retained
      // copies, so their ranks are already satisfied, and the
      // same groups form a deep chain. One unrelated missing
      // rank forces the fallback search. Reachability work
      // for the satisfied chain must not build a set per
      // group holding every group below it.
      const count = 2000;
      const groups: GradingResult[] = Array.from({ length: count }, () => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      }));
      const missing: GradingResult = {
        pass: true,
        score: 1,
        reason: 'missing ok',
        componentResults: [classifier('cat')],
      };
      const inner = await aggregate(
        [...groups, missing, missing, classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          for (let index = count - 2; index >= 0; index--) {
            groups[index].componentResults = [
              groups[index].componentResults![0],
              groups[index + 1],
            ];
          }
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              ...received.slice(0, count * 2),
              received[count * 2],
              received[count * 2 + 3],
              received[count * 2 + 4],
            ],
          };
        },
      );
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      const provenance = inner.metadata?.componentResultCopyProvenance ?? [];
      expect(provenance.at(-1)).toEqual({
        copyPath: [count * 2 + 1],
        originalPath: [count * 2, 0],
      });
    });

    it('keeps reachability summaries compact when fallback demand is positive', async () => {
      // Many distinct groups form a deep chain inside one
      // wrapper while only their retained copies stand at the
      // root, so every group has fallback demand. Reachability
      // work for the chain must not build a set per group
      // holding every group below it.
      const count = 2000;
      const groups: GradingResult[] = Array.from({ length: count }, () => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      }));
      const inner = await aggregate(groups, async (_scores, context) => {
        const received = context!.componentResults!;
        for (let index = count - 2; index >= 0; index--) {
          groups[index].componentResults = [groups[index].componentResults![0], groups[index + 1]];
        }
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            ...received.filter((_entry, index) => index % 2 === 1),
            {
              pass: true,
              score: 1,
              reason: 'wrapper ok',
              componentResults: [groups[0]],
            },
          ],
        };
      });
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      const provenance = inner.metadata?.componentResultCopyProvenance ?? [];
      expect(provenance).toHaveLength(count);
      expect(provenance[0]).toEqual({ copyPath: [0], originalPath: [count, 0, 0] });
      expect(provenance.at(-1)?.copyPath).toEqual([count - 1]);
      expect(provenance.at(-1)?.originalPath).toHaveLength(count + 2);
    });

    it('prunes a shared branch after fallback demand is satisfied', async () => {
      // One group is matched during the fallback search, then
      // the same group stands at the base of a shared branch
      // while another group rank remains missing. The branch
      // settles once instead of expanding along every path to
      // the already matched group, at rank zero and at a high
      // rank alike.
      for (const highRank of [false, true]) {
        const group: GradingResult = {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifier('cat')],
        };
        const missing: GradingResult = {
          pass: true,
          score: 1,
          reason: 'missing ok',
          componentResults: [classifier('cat')],
        };
        let branch: GradingResult = group;
        for (let level = 0; level < 25; level++) {
          branch = {
            pass: true,
            score: 1,
            reason: 'wrapper ok',
            componentResults: [branch, branch],
          };
        }
        const inner = await aggregate(
          [group, group, missing, missing, classifier('dog')],
          async (_scores, context) => {
            const received = context!.componentResults!;
            const holder: GradingResult = {
              pass: true,
              score: 1,
              reason: 'holder ok',
              componentResults: highRank ? [group, group] : [group],
            };
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                received[highRank ? 3 : 1],
                holder,
                branch,
                received[7],
                received[8],
              ],
            };
          },
        );
        // No fixed wall-clock budget here. The suite
        // timeout bounds the run. A regression that expands
        // every path or rescans shared work does far more
        // work than the cached search on this structure,
        // though that alone does not promise it crosses the
        // timeout. The asserts below check the recorded
        // provenance.
        expect(inner.metadata?.componentResultCopyProvenance?.[0]).toEqual({
          copyPath: [0],
          originalPath: highRank ? [1, 1, 0] : [1, 0, 0],
        });
      }
    });

    it('prunes a cyclic shared branch after fallback demand is satisfied', async () => {
      // The group is matched during fallback, then stands in
      // a two node cycle at the base of a shared branch while
      // another rank remains missing. Only the cycle ancestor
      // blocks the branch, so the wrappers above it settle
      // instead of expanding along every path.
      for (const highRank of [false, true]) {
        const group: GradingResult = {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifier('cat')],
        };
        const missing: GradingResult = {
          pass: true,
          score: 1,
          reason: 'missing ok',
          componentResults: [classifier('cat')],
        };
        const cycleA: GradingResult = { ...harmless(), componentResults: [] };
        const cycleB: GradingResult = { ...harmless(), componentResults: [cycleA] };
        cycleA.componentResults = [cycleB, group];
        let branch: GradingResult = cycleA;
        for (let level = 0; level < 25; level++) {
          branch = {
            pass: true,
            score: 1,
            reason: 'wrapper ok',
            componentResults: [branch, branch],
          };
        }
        const inner = await aggregate(
          [group, group, missing, missing, classifier('dog')],
          async (_scores, context) => {
            const received = context!.componentResults!;
            const holder: GradingResult = {
              pass: true,
              score: 1,
              reason: 'holder ok',
              componentResults: highRank ? [group, group] : [group],
            };
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                received[highRank ? 3 : 1],
                holder,
                branch,
                received[7],
                received[8],
              ],
            };
          },
        );
        // No fixed wall-clock budget here. The suite
        // timeout bounds the run. A regression that expands
        // every path or rescans shared work does far more
        // work than the cached search on this structure,
        // though that alone does not promise it crosses the
        // timeout. The asserts below check the recorded
        // provenance.
        expect(inner.metadata?.componentResultCopyProvenance).toEqual([
          { copyPath: [1], originalPath: [0, 0] },
          { copyPath: [3], originalPath: [2, 0] },
          { copyPath: [5], originalPath: [4, 0] },
          { copyPath: [7], originalPath: [6, 0] },
        ]);
      }
    });

    it('follows a deep productive cycle without repeated searches', async () => {
      // A chain of wrappers forms one cycle with the needed
      // group at the bottom. Finding the group once gives a
      // route the descent can follow, instead of searching
      // the remaining chain from every wrapper.
      const count = 8000;
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const wrappers: GradingResult[] = Array.from({ length: count }, () => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: [],
      }));
      for (let index = 0; index < count - 1; index++) {
        wrappers[index].componentResults = [wrappers[index + 1]];
      }
      wrappers[count - 1].componentResults = [wrappers[0], group];
      const inner = await aggregate([group, group, classifier('dog')], async (_scores, context) => {
        const received = context!.componentResults!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [received[3], wrappers[0], received[4]],
        };
      });
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      const provenance = inner.metadata?.componentResultCopyProvenance ?? [];
      expect(provenance).toEqual([
        { copyPath: [1], originalPath: [0, 0] },
        { copyPath: [3], originalPath: [2, 0] },
      ]);
    });

    it('keeps genuine duplicate roles by count when identical entries change', async () => {
      // The inner wrapper holds the same flattened copy object
      // twice: the first is skipped and the second is a genuine
      // additional occurrence, three observations at 2 / 3.
      // Identical references carry no occurrence identity, so
      // removing either entry leaves the same surviving entry
      // and the recorded genuine count stands: three at 2 / 3
      // either way. Prepending the same entry adds a fresh
      // genuine occurrence beside the recorded pair, four at
      // 3 / 4. After a JSON reload the two entries are distinct
      // objects, so removing the first keeps the genuine entry
      // at three and removing the second keeps only the
      // skipped entry at two and 1 / 2, and a further
      // aggregation after that removal keeps the count.
      const buildInner = () =>
        aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [classifier('cat')],
            },
            classifier('dog'),
          ],
          async (_scores, context) => {
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                received[0],
                received[2],
                {
                  pass: true,
                  score: 1,
                  reason: 'wrapper ok',
                  componentResults: [received[1], received[1]],
                },
              ],
            };
          },
        );
      const mutateWrapper = async (
        source: GradingResult,
        mutate: (list: GradingResult[]) => void,
      ): Promise<GradingResult> =>
        aggregate([source], async (_scores, context) => {
          const innerEntry = context!.componentResults![0];
          mutate(innerEntry.componentResults![2].componentResults!);
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [innerEntry],
          };
        });
      for (const removeFirst of [true, false]) {
        const outer = await mutateWrapper(await buildInner(), (list) => {
          if (removeFirst) {
            list.shift();
          } else {
            list.pop();
          }
        });
        for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
      }
      const prepended = await mutateWrapper(await buildInner(), (list) => {
        list.unshift(list[0]);
      });
      for (const candidate of [prepended, JSON.parse(JSON.stringify(prepended))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(4);
        expect(summary!.accuracy).toBeCloseTo(3 / 4);
      }
      const reloadedFirst: GradingResult = JSON.parse(JSON.stringify(await buildInner()));
      const keptGenuine = await mutateWrapper(reloadedFirst, (list) => {
        list.shift();
      });
      for (const candidate of [keptGenuine, JSON.parse(JSON.stringify(keptGenuine))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
      const reloadedSecond: GradingResult = JSON.parse(JSON.stringify(await buildInner()));
      const keptSkipped = await mutateWrapper(reloadedSecond, (list) => {
        list.pop();
      });
      for (const candidate of [keptSkipped, JSON.parse(JSON.stringify(keptSkipped))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
      const again = await aggregate(
        [JSON.parse(JSON.stringify(keptGenuine)) as GradingResult],
        async (_scores, context) => ({
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: JSON.parse(
            JSON.stringify(context!.componentResults),
          ) as GradingResult[],
        }),
      );
      for (const candidate of [again, JSON.parse(JSON.stringify(again))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
      const againSkipped = await aggregate(
        [JSON.parse(JSON.stringify(keptSkipped)) as GradingResult],
        async (_scores, context) => ({
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: JSON.parse(
            JSON.stringify(context!.componentResults),
          ) as GradingResult[],
        }),
      );
      for (const candidate of [againSkipped, JSON.parse(JSON.stringify(againSkipped))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    async function refreshedAggregate(): Promise<GradingResult> {
      const inner = await aggregate([
        {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifier('cat')],
        },
        classifier('dog'),
      ]);
      return aggregate([inner], async (_scores, context) => {
        // Remove the flattened child; the genuine incorrect
        // classifier moves into the index the inner record names,
        // and the outer record settles the embedded list as
        // holding no copies.
        context!.componentResults![0].componentResults!.splice(1, 1);
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
    }

    it('5069463939 honors an ancestor override when rebuilding saved provenance', async () => {
      const refreshed = await refreshedAggregate();
      expect(refreshed.metadata?.componentResultsNestedCopyEntries).toEqual({ '0': [] });
      expectCanonical(refreshed);

      for (const legacyOuter of [false, true]) {
        const reloaded: GradingResult = JSON.parse(JSON.stringify(refreshed));
        if (legacyOuter) {
          // Indexes alone are the record: without provenance the
          // ancestor override still suppresses the inner record.
          delete reloaded.metadata!.componentResultCopyProvenance;
        }
        const appended = await aggregate([reloaded], async (_scores, context) => {
          context!.componentResults![0].componentResults!.push(harmless());
          return { pass: true, score: 1, reason: 'custom scoring' };
        });
        expectCanonical(appended);
      }

      // The same override when the ancestor record also holds a
      // recorded copy elsewhere, so its provenance is valid and
      // not empty: the empty list it settled still overrides the
      // embedded list's own older record after a reload.
      const innerWithCopy = await aggregate([
        {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifier('cat')],
        },
        classifier('dog'),
      ]);
      const outerWithCopy = await aggregate(
        [
          innerWithCopy,
          {
            pass: true,
            score: 1,
            reason: 'group ok',
            componentResults: [classifier('dog')],
          },
        ],
        async (_scores, context) => {
          context!.componentResults![0].componentResults!.splice(1, 1);
          return { pass: true, score: 1, reason: 'custom scoring' };
        },
      );
      expect(outerWithCopy.metadata?.componentResultsNestedCopyEntries?.['0']).toEqual([]);
      expect(outerWithCopy.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [1], originalPath: [0, 0] },
        { copyPath: [2], originalPath: [0, 0, 0] },
        { copyPath: [3], originalPath: [0, 1] },
        { copyPath: [5], originalPath: [4, 0] },
      ]);
      const reloadedWithCopy: GradingResult = JSON.parse(JSON.stringify(outerWithCopy));
      const appendedWithCopy = await aggregate([reloadedWithCopy], async (_scores, context) => {
        context!.componentResults![0].componentResults![0].componentResults!.push(harmless());
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      for (const candidate of [appendedWithCopy, JSON.parse(JSON.stringify(appendedWithCopy))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(1 / 3);
      }

      const reloaded: GradingResult = JSON.parse(JSON.stringify(refreshed));
      const appendedClassifier = await aggregate([reloaded], async (_scores, context) => {
        context!.componentResults![0].componentResults!.push(classifier('dog'));
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      for (const candidate of [
        appendedClassifier,
        JSON.parse(JSON.stringify(appendedClassifier)),
      ]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(1 / 3);
      }
    });

    it('5069463944 includes inherited assertions in canonical copy identities', async () => {
      const sharedChild: GradingResult = {
        pass: true,
        score: 1,
        reason: 'pass',
        metadata: { classification: distribution },
      };
      const group = (expected: string): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        assertion: { type: 'classifier', value: expected },
        componentResults: [sharedChild],
      });
      const sliced = await aggregate([group('cat'), group('dog')], async (_scores, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: context!.componentResults!.slice(1),
      }));
      expectCanonical(sliced, 1);

      // The same shape after a JSON reload: provenance recorded
      // for each copy names the occurrence beneath the group
      // carrying its own expected class, so removing that group
      // on a later pass leaves its copy genuine.
      const recorded = await aggregate([group('cat'), group('dog')]);
      const reloaded: GradingResult = JSON.parse(JSON.stringify(recorded));
      const regrouped = await aggregate([reloaded], async (_scores, context) => {
        context!.componentResults![0].componentResults!.splice(0, 1);
        return { pass: true, score: 1, reason: 'custom scoring' };
      });
      expectCanonical(regrouped, 2);
    });

    it('5069463944 still deduplicates a copy under one inherited assertion', async () => {
      const child: GradingResult = {
        pass: true,
        score: 1,
        reason: 'pass',
        metadata: { classification: distribution },
      };
      const grouped: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        assertion: { type: 'classifier', value: 'cat' },
        componentResults: [child],
      };
      expectCanonical(await aggregate([grouped, classifier('dog')]), 1);
      const removed = await aggregate([grouped, classifier('dog')], async (_scores, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: context!.componentResults!.slice(1),
      }));
      expectCanonical(removed, 0);
    });

    it('5069463942 reconstructs paths only for identities referenced by copies', async () => {
      // A deep genuine branch beside one shallow recorded copy:
      // aggregation must not materialize an ancestry array for
      // every node in the branch.
      let deep: GradingResult = {
        pass: true,
        score: 1,
        reason: 'leaf ok',
        componentResults: Array.from({ length: 10 }, () => harmless()),
      };
      for (let level = 0; level < 2000; level++) {
        deep = {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: [deep, ...Array.from({ length: 9 }, () => harmless())],
        };
      }
      const inner = await aggregate([
        {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifier('cat')],
        },
        classifier('dog'),
      ]);
      const outer = await aggregate([deep, inner]);
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      expect(outer.metadata?.componentResultCopyProvenance).toEqual([
        ...Array.from({ length: 10 }, (_entry, index) => ({
          copyPath: [index + 1],
          originalPath: [0, index],
        })),
        { copyPath: [12], originalPath: [11, 0] },
        { copyPath: [13], originalPath: [11, 1] },
        { copyPath: [14], originalPath: [11, 2] },
        { copyPath: [11, 1], originalPath: [11, 0, 0] },
      ]);
      const summary = calculateGraderCalibration([{ gradingResult: outer }]);
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.accuracy).toBeCloseTo(0.5);
    });

    it('bounds fallback search under a distinct alias of an ancestor', async () => {
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const inner = await aggregate([group, group, classifier('dog')]);
      const alias: GradingResult = {
        pass: true,
        score: 1,
        reason: 'alias ok',
        componentResults: [classifier('cat')],
      };
      Object.defineProperty(alias, 'metadata', {
        value: {
          componentResultCopyProvenance: [{ copyPath: [0], originalPath: [0] }],
        },
      });
      let shared: GradingResult = {
        pass: true,
        score: 1,
        reason: 'shared ok',
        componentResults: [alias, alias],
      };
      for (let level = 0; level < 25; level++) {
        shared = {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: [shared, shared],
        };
      }
      const parent: GradingResult = {
        pass: true,
        score: 1,
        reason: 'parent ok',
        componentResults: [shared],
      };
      const outer = await aggregate([inner, parent]);
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      expect(outer.metadata?.componentResultCopyProvenance).toEqual([
        ...Array.from({ length: 5 }, (_entry, index) => ({
          copyPath: [index + 1],
          originalPath: [0, index],
        })),
        { copyPath: [7], originalPath: [6, 0] },
        { copyPath: [0, 1], originalPath: [0, 0, 0] },
        { copyPath: [0, 3], originalPath: [0, 2, 0] },
      ]);
    });

    it('counts a deep shared productive chain without repeated descents', async () => {
      const count = 2000;
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const received = Array.from({ length: count }, () => group);
      const inner = await aggregate([...received, classifier('dog')]);
      let chain: GradingResult = group;
      for (let level = 0; level < count; level++) {
        chain = {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: [chain],
        };
      }
      const outer = await aggregate([inner, ...Array.from({ length: count }, () => chain)]);
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      expect(outer.metadata?.componentResultCopyProvenance).toEqual([
        ...Array.from({ length: count * 2 + 1 }, (_entry, index) => ({
          copyPath: [index + 1],
          originalPath: [0, index],
        })),
        ...Array.from({ length: count }, (_entry, index) => ({
          copyPath: [count * 2 + 3 + index * 2],
          originalPath: [count * 2 + 2 + index * 2, 0],
        })),
        ...Array.from({ length: count }, (_entry, index) => ({
          copyPath: [0, index * 2 + 1],
          originalPath: [0, index * 2, 0],
        })),
      ]);
    });

    it('does not recount a sibling reserved occurrence through the contribution cache', async () => {
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const wrapper = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: children,
      });
      const result = await aggregate(
        [group, group, group, group, classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          const copy = received[received.length - 2];
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              wrapper([group]),
              wrapper([group, copy]),
              wrapper([group]),
              wrapper([group]),
              received[received.length - 1],
            ],
          };
        },
      );
      const provenance = result.metadata?.componentResultCopyProvenance ?? [];
      expect(provenance).toEqual([
        {
          copyPath: [1, 1],
          originalPath: [3, 0, 0],
        },
      ]);
    });

    it('counts a deep shared chain supplying two parents without repeated descents', async () => {
      const count = 1000;
      const groupA: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group a ok',
        componentResults: [classifier('cat')],
      };
      const groupB: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group b ok',
        componentResults: [classifier('cat')],
      };
      let chain: GradingResult = {
        pass: true,
        score: 1,
        reason: 'base ok',
        componentResults: [groupA, groupB],
      };
      for (let level = 0; level < count; level++) {
        chain = {
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: [chain],
        };
      }
      const result = await aggregate(
        [
          ...Array.from({ length: count }, () => groupA),
          ...Array.from({ length: count }, () => groupB),
          classifier('dog'),
        ],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              received[count * 2 - 1],
              received[count * 4 - 1],
              ...Array.from({ length: count }, () => chain),
              received[received.length - 1],
            ],
          };
        },
      );
      // No fixed wall-clock budget here. The suite
      // timeout bounds the run. A regression that expands
      // every path or rescans shared work does far more
      // work than the cached search on this structure,
      // though that alone does not promise it crosses the
      // timeout. The asserts below check the recorded
      // provenance.
      const provenance = result.metadata?.componentResultCopyProvenance ?? [];
      const prefix = [count + 1, ...Array.from({ length: count }, () => 0)];
      expect(provenance).toHaveLength(2);
      expect(provenance).toContainEqual({
        copyPath: [0],
        originalPath: [...prefix, 0, 0],
      });
      expect(provenance).toContainEqual({
        copyPath: [1],
        originalPath: [...prefix, 1, 0],
      });
    });

    it('5080900450 keeps a serialized verdict clone out of component allowances', async () => {
      // A serialized scorer selects the correct classifier as its
      // verdict and returns a filtered list still holding that
      // classifier beside the incorrect sibling. The verdict clone
      // is not a list occurrence: claiming the sole provenance
      // allowance for it leaves the retained child reading as a
      // raw addition with no promoted path, so the root scores
      // beside both children. In process and serialized alike,
      // two assertions score at 1 / 2, before and after a JSON
      // round trip of the stored result.
      for (const serialized of [false, true]) {
        const result = await aggregate(
          [classifier('cat'), harmless(), classifier('dog')],
          async (_scores, context) => {
            const received = context!.componentResults!;
            const returned: GradingResult = {
              ...received[0],
              componentResults: [received[0], received[2]],
            };
            return serialized ? JSON.parse(JSON.stringify(returned)) : returned;
          },
        );
        expect(result.metadata?.promotedComponentResult).toBe(true);
        expect(result.metadata?.promotedComponentPath).toEqual([0]);
        expectCanonical(result);
      }
    });

    it('5080900457 preserves root-owned genuine slots on serialized owner repeats', async () => {
      // The inner aggregate records copy roles of its own: the
      // first flattened copy is skipped and its repeat beside it
      // is a genuine additional evaluation, so three assertions
      // score at 2 / 3. Repeating that owner through a serialized
      // outer scorer expands the owner as a whole: each repeat
      // keeps the genuine slot its own record settled, scoring
      // six at 2 / 3 in process, serialized, and after a JSON
      // round trip of the stored result.
      for (const serialized of [false, true]) {
        const group: GradingResult = {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifier('cat')],
        };
        const inner = await aggregate([group, classifier('dog')], async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [received[0], received[1], received[1], received[2]],
          };
        });
        expect(inner.metadata?.componentResultsCopyEntries).toEqual([1]);
        const outer = await aggregate([inner], async (_scores, context) => {
          const owner = context!.componentResults![0];
          const returned: GradingResult = {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [owner, owner],
          };
          return serialized ? JSON.parse(JSON.stringify(returned)) : returned;
        });
        for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(6);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
      }
    });

    it('5080900465 validates a repeated whole list once per provenance pass', async () => {
      // Two fresh wrappers around copies of the complete received
      // list repeat that list as a unit, so the flattened copies
      // in the second wrapper keep their copy roles. Validating
      // the marked list again for every copy in it rescans the
      // whole list per copy: quadrupling the width multiplies
      // that validation sixteenfold, while validating each
      // distinct list once per pass keeps the growth near the
      // fourfold width increase. The ratio bound sits between
      // those growth rates rather than an absolute bound.
      const run = async (groups: number): Promise<{ work: number; result: GradingResult }> => {
        const results = Array.from({ length: groups }, () => ({
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifier('cat')],
        }));
        const stopWork = startWorkCounter();
        let result: GradingResult;
        try {
          result = await aggregate(results, async (_scores, context) => {
            const received = context!.componentResults!;
            const wrapper = (): GradingResult => ({
              pass: true,
              score: 1,
              reason: 'wrapper ok',
              componentResults: [...received],
            });
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [wrapper(), wrapper()],
            };
          });
          return { work: stopWork(), result };
        } catch (error) {
          stopWork();
          throw error;
        }
      };
      await run(250);
      let small!: { work: number; result: GradingResult };
      let large!: { work: number; result: GradingResult };
      for (let round = 0; round < 3; round++) {
        const smallRun = await run(2000);
        if (!small || smallRun.work < small.work) {
          small = smallRun;
        }
        const largeRun = await run(8000);
        if (!large || largeRun.work < large.work) {
          large = largeRun;
        }
      }
      for (const [runResult, groups] of [
        [small.result, 2000],
        [large.result, 8000],
      ] as const) {
        const nested = runResult.metadata?.componentResultsNestedCopyEntries ?? {};
        expect(nested['0']).toHaveLength(groups);
        expect(nested['1']).toHaveLength(groups);
        expect(nested['1'][0]).toBe(1);
        expect(nested['1'][groups - 1]).toBe(groups * 2 - 1);
      }
      expect(large.work / Math.max(small.work, 1)).toBeLessThan(9);
    });

    it('5081245069 carries rendered labels into inherited classifier contexts', async () => {
      // A custom grader parent carries the templated classifier
      // assertion and its rendered label, while the child carrying
      // the distribution has no assertion of its own. The child
      // inherits both, so it scores against the rendered label,
      // not the literal template, before and after persistence.
      const parent: GradingResult = {
        pass: true,
        score: 1,
        reason: 'grader ok',
        assertion: { type: 'classifier', value: '{{label}}' },
        metadata: { renderedAssertionValue: 'cat' },
        componentResults: [
          {
            pass: true,
            score: 0.8,
            reason: 'child ok',
            metadata: { classification: distribution },
          },
        ],
      };
      const result = await aggregate([parent]);
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(1);
        expect(summary!.accuracy).toBeCloseTo(1);
        expect(summary!.brierScore).toBeCloseTo(0.08);
        expect(summary!.labels).toEqual(['cat']);
      }
      // A descendant with its own assertion keeps that assertion
      // and its own rendered label, not the parent context.
      const own = await aggregate([
        {
          ...parent,
          componentResults: [
            {
              pass: false,
              score: 0.2,
              reason: 'child ok',
              assertion: { type: 'classifier', value: '{{label}}' },
              metadata: {
                classification: distribution,
                renderedAssertionValue: 'dog',
              },
            },
          ],
        },
      ]);
      for (const candidate of [own, JSON.parse(JSON.stringify(own))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(1);
        expect(summary!.accuracy).toBeCloseTo(0);
        expect(summary!.brierScore).toBeCloseTo(1.28);
      }
    });

    it('5081245071 snapshots owner list signatures before the scorer runs', async () => {
      // A serialized scorer appends the group emitted child copy
      // to the group received list and returns the incorrect
      // sibling beside the group twice. Appending in place and
      // assigning the identical contents are the same returned
      // aggregate, so both score four observations at 3 / 4,
      // before and after persistence. Reading the owner received
      // signature from the mutated list grants a repeat
      // exemption the assigned form does not get.
      for (const append of [true, false]) {
        const group: GradingResult = {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifier('cat')],
        };
        const result = await aggregate([group, classifier('dog')], async (_scores, context) => {
          const received = context!.componentResults!;
          const receivedGroup = received[0];
          const copy = received[1];
          const bad = received[2];
          if (append) {
            receivedGroup.componentResults!.push(copy);
          } else {
            receivedGroup.componentResults = [receivedGroup.componentResults![0], copy];
          }
          return JSON.parse(
            JSON.stringify({
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [bad, receivedGroup, receivedGroup],
            }),
          ) as GradingResult;
        });
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(4);
          expect(summary!.accuracy).toBeCloseTo(3 / 4);
        }
      }
    });

    it('5081245074 uses keyed membership for recorded owner copy roles', async () => {
      // A serialized scorer returns one already flattened owner
      // unchanged. Checking each recorded copy role by scanning
      // the recorded index array makes that guard quadratic in
      // the copy count, even though only one owner returns.
      // Count linear membership scans over large arrays during
      // the outer aggregation instead of relying on a wall clock
      // budget: keyed membership needs none of them.
      const groups = 2000;
      const inner = await aggregate(
        Array.from({ length: groups }, () => ({
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifier('cat')],
        })),
      );
      const originalIncludes = Array.prototype.includes;
      let largeScans = 0;
      Array.prototype.includes = function (this: unknown[], ...args: [unknown, number?]) {
        if (this.length >= groups) {
          largeScans++;
        }
        return originalIncludes.apply(this, args);
      } as typeof Array.prototype.includes;
      let result: GradingResult;
      try {
        result = await aggregate(
          [inner],
          async (_scores, context) =>
            JSON.parse(
              JSON.stringify({
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults: context!.componentResults,
              }),
            ) as GradingResult,
        );
      } finally {
        Array.prototype.includes = originalIncludes;
      }
      const owner = result.componentResults![0];
      expect(owner.componentResults).toHaveLength(groups * 2);
      expect(owner.metadata?.componentResultsCopyEntries).toHaveLength(groups);
      expect(largeScans).toBeLessThan(groups / 10);
    });

    it('5112077126 checks copy support beside the original with keyed lookup', async () => {
      // A wide wrapper holding many copies beside the genuine
      // original, with an unskipped root copy claiming first:
      // checking support by scanning the wrapper list for
      // every copy is quadratic. Count large some-scans during
      // aggregation; the keyed genuine-surrogate set needs
      // none. Restoring the per-copy some-scan makes this red.
      const shared = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const copies = 2000;
      let wideResult: GradingResult | undefined;
      const originalSome = Array.prototype.some;
      let largeScans = 0;
      Array.prototype.some = function (this: unknown[], ...args: [never, unknown?]) {
        if (this.length >= copies) {
          largeScans++;
        }
        return originalSome.apply(this, args);
      } as typeof Array.prototype.some;
      try {
        wideResult = await aggregate([group(), group(), classifier('dog')], async (_s, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              received[1],
              {
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: [shared, ...Array.from({ length: copies }, () => received[1])],
              },
              received[4],
            ],
          };
        });
      } finally {
        Array.prototype.some = originalSome;
      }
      expect(largeScans).toBeLessThan(10);
      // 5112587423: only the first supported nested copy is
      // skipped; the remaining slots in the wide list are
      // genuine repeats and score.
      const wideSummary = calculateGraderCalibration([{ gradingResult: wideResult! }]);
      expect(wideSummary!.scoredAssertions).toBe(copies + 2);
      expect(wideSummary!.accuracy).toBeCloseTo((copies + 1) / (copies + 2));
      // Orphan: root copy first, nested copy with no original
      // beside it stays a genuine repeat, so both copies and
      // the incorrect classifier score.
      const orphan = await aggregate([group(), group(), classifier('dog')], async (_s, context) => {
        const received = context!.componentResults!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            received[1],
            { pass: true, score: 1, reason: 'wrapper ok', componentResults: [received[1]] },
            received[4],
          ],
        };
      });
      const orphanSummary = calculateGraderCalibration([{ gradingResult: orphan }]);
      expect(orphanSummary!.scoredAssertions).toBe(3);
      expect(orphanSummary!.accuracy).toBeCloseTo(2 / 3);
    });

    it('5082540148 carries the rendered label on a retained flattened copy', async () => {
      // The parent carries the templated classifier assertion
      // and its rendered label; the unannotated child carrying
      // the distribution inherits the assertion on its flattened
      // copy. A scorer retaining only that copy leaves it as the
      // surviving occurrence, so it scores against the rendered
      // label, not the literal template, before and after
      // persistence. The child's own metadata survives the carry.
      const parent: GradingResult = {
        pass: true,
        score: 1,
        reason: 'grader ok',
        assertion: { type: 'classifier', value: '{{label}}' },
        metadata: { renderedAssertionValue: 'cat' },
        componentResults: [
          {
            pass: true,
            score: 0.8,
            reason: 'child ok',
            metadata: { classification: distribution, graderOutputs: { raw: 'kept' } },
          },
        ],
      };
      const result = await aggregate([parent], async (_scores, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [context!.componentResults![1]],
      }));
      expect(result.componentResults).toHaveLength(1);
      expect(result.componentResults![0].metadata?.renderedAssertionValue).toBe('cat');
      expect(result.componentResults![0].metadata?.classification).toEqual(distribution);
      expect(result.componentResults![0].metadata?.graderOutputs).toEqual({ raw: 'kept' });
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(1);
        expect(summary!.accuracy).toBeCloseTo(1);
        expect(summary!.brierScore).toBeCloseTo(0.08);
        expect(summary!.labels).toEqual(['cat']);
      }
    });

    it('5082540135 matches copy support to the originating parent occurrence', async () => {
      // The same group stands at two slots beside an incorrect
      // classifier: three observations at 2 / 3. A scorer
      // dropping the first group occurrence but retaining both
      // emitted copies leaves the surviving group supporting
      // only its own copy; the other copy is the surviving
      // occurrence of the dropped group, so three observations
      // at 2 / 3 remain, before and after persistence.
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const result = await aggregate(
        [group, group, classifier('dog')],
        async (_scores, context) => ({
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: context!.componentResults!.slice(1),
        }),
      );
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5082540135 supports one copy per surviving occurrence across three slots', async () => {
      // The same group stands at three slots beside an incorrect
      // classifier: four observations at 3 / 4. A scorer dropping
      // the first two group occurrences but retaining all three
      // emitted copies and the incorrect classifier leaves the
      // surviving group supporting only its own copy; the other
      // two copies are the surviving occurrences of the dropped
      // groups, so four observations at 3 / 4 remain, before and
      // after persistence.
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const result = await aggregate(
        [group, group, group, classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            // Received order: group, copy, group, copy, group,
            // copy, incorrect classifier. Drop the first two
            // groups; keep every copy, the third group, and the
            // incorrect classifier.
            componentResults: [received[1], received[3], received[4], received[5], received[6]],
          };
        },
      );
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(4);
        expect(summary!.accuracy).toBeCloseTo(3 / 4);
      }
    });

    it('5084096105 keeps origin support when the other emitted copy is filtered', async () => {
      // Two distinct groups reuse the same correct classifier
      // child beside an incorrect classifier: three observations
      // at 2 / 3. A scorer returning only the first group's
      // emitted copy, the second group, and the incorrect
      // classifier drops the first group and the second emitted
      // copy. The surviving copy is the first group's surviving
      // occurrence, so the second group must not suppress it:
      // three observations at 2 / 3 remain, before and after
      // persistence.
      const shared = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const result = await aggregate(
        [group(), group(), classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          // Received order: first group, its copy, second group,
          // its copy, incorrect classifier.
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [received[1], received[2], received[4]],
          };
        },
      );
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5084096117 accepts a genuine orphan occurrence as nested copy support', async () => {
      // The inner scorer removes the group, so the retained
      // flattened copy is the genuine occurrence inside the inner
      // aggregate, beside an incorrect classifier. An outer
      // scorer returning the inner aggregate beside a wrapper
      // holding a fresh copy of that orphan adds no observation:
      // two observations at 1 / 2, before and after persistence.
      const inner = await aggregate(
        [
          {
            pass: true,
            score: 1,
            reason: 'group ok',
            componentResults: [classifier('cat')],
          },
          classifier('dog'),
        ],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [received[1], received[2]],
          };
        },
      );
      expect(inner.metadata?.componentResultsCopyEntries).toEqual([]);
      const outer = await aggregate([inner], async (_scores, context) => {
        const received = context!.componentResults!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            received[0],
            {
              pass: true,
              score: 1,
              reason: 'wrapper ok',
              componentResults: [received[1]],
            },
          ],
        };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(0.5);
      }
    });

    it('5085791431 matches nested copy support to its originating occurrence', async () => {
      // Two distinct groups reuse the same correct classifier
      // child beside an incorrect classifier: three observations
      // at 2 / 3. A scorer returning a wrapper holding only the
      // first group's emitted copy, the second group, and the
      // incorrect classifier drops the first group and the second
      // emitted copy. The wrapped copy is the first group's
      // surviving occurrence, so the second group's child must
      // not suppress it: three observations at 2 / 3 remain,
      // before and after persistence.
      const shared = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const result = await aggregate(
        [group(), group(), classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          // Received order: first group, its copy, second group,
          // its copy, incorrect classifier.
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              {
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: [received[1]],
              },
              received[2],
              received[4],
            ],
          };
        },
      );
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('standalone occurrence settles a nested copy after a group occurrence', async () => {
      // Two groups reuse the same classifier child, and a plain
      // wrapper beside them holds that child as a standalone
      // genuine occurrence. A scorer keeping only the first
      // group's emitted copy inside a wrapper, the second
      // group, the plain wrapper, and an incorrect classifier
      // leaves two genuine correct occurrences, so the wrapped
      // copy is redundant: three observations at 2 / 3. The
      // shared subtree is walked under the second group
      // before the plain wrapper, and that group walk must
      // not dominate the standalone walk, which settles
      // every copy.
      const shared: GradingResult = {
        pass: true,
        score: 1,
        reason: 'shared ok',
        componentResults: [classifier('cat')],
      };
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const result = await aggregate(
        [group(), group(), classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              {
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: [received[1]],
              },
              received[2],
              {
                pass: true,
                score: 1,
                reason: 'plain wrapper ok',
                componentResults: [shared],
              },
              received[4],
            ],
          };
        },
      );
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5085791439 does not rescan recorded copy indexes per sibling', async () => {
      // A saved aggregate list recording every entry as a copy
      // sits beside two groups reusing one child, and a scorer
      // wrapping the first group's emitted copy makes the nested
      // support walk traverse that whole list. Checking each
      // sibling against the recorded index array by scanning it
      // is quadratic in the list width, so quadrupling the width
      // multiplies that work sixteenfold while keyed membership
      // keeps growth near the fourfold width increase. The ratio
      // bound sits between those growth rates rather than on a
      // fixed wall-clock budget.
      const run = async (width: number): Promise<number> => {
        const shared = harmless();
        const group = (): GradingResult => ({
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [shared],
        });
        const owner: GradingResult = {
          pass: true,
          score: 1,
          reason: 'owner ok',
          componentResults: Array.from({ length: width }, () => harmless()),
          metadata: {
            componentResultsCopyEntries: Array.from({ length: width }, (_entry, index) => index),
          },
        };
        const stopWork = startWorkCounter();
        try {
          await aggregate([group(), group(), owner], async (_scores, context) => {
            const received = context!.componentResults!;
            // Received order: first group, its copy, second group,
            // its copy, owner, then the owner's emitted copies.
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                {
                  pass: true,
                  score: 1,
                  reason: 'wrapper ok',
                  componentResults: [received[1]],
                },
                received[2],
                received[4],
              ],
            };
          });
          return stopWork();
        } catch (error) {
          stopWork();
          throw error;
        }
      };
      await run(1000);
      // The bound is the geometric midpoint between the
      // fourfold growth of keyed membership and the
      // sixteenfold growth of rescanning per sibling.
      let small = Number.POSITIVE_INFINITY;
      let large = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 3; round++) {
        small = Math.min(small, await run(6000));
        large = Math.min(large, await run(24000));
      }
      expect(large / Math.max(small, 1)).toBeLessThan(8);
    });

    it('5084096124 does not rescan origin multiplicity per copy candidate', async () => {
      // Many distinct groups reuse one child, so every emitted
      // copy shares one occurrence identity with a distinct
      // originating parent. Reading the identity's whole origin
      // map for each candidate is quadratic: quadrupling the
      // group count multiplies that work sixteenfold, while
      // settling each identity once keeps growth near the
      // fourfold width increase. The ratio bound sits between
      // those growth rates rather than an absolute bound.
      const run = async (groups: number): Promise<number> => {
        const shared = harmless();
        const results = Array.from({ length: groups }, () => ({
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [shared],
        }));
        const stopWork = startWorkCounter();
        try {
          await aggregate(results);
          return stopWork();
        } catch (error) {
          stopWork();
          throw error;
        }
      };
      await run(250);
      let small = Number.POSITIVE_INFINITY;
      let large = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 3; round++) {
        small = Math.min(small, await run(6000));
        large = Math.min(large, await run(24000));
      }
      expect(large / Math.max(small, 1)).toBeLessThan(9);
    });

    it('5090729380 preserves each orphaned copy originating occurrence', async () => {
      // Two distinct groups reuse the same correct classifier
      // child beside an incorrect classifier: three observations
      // at 2 / 3. A scorer returning a wrapper holding the first
      // group's emitted copy, the second group's emitted copy at
      // the root, and the incorrect classifier drops both
      // groups. Each orphaned copy is its own group's surviving
      // occurrence, so the root copy must not suppress the
      // wrapped copy as a standalone genuine entry: three
      // observations at 2 / 3 remain, before and after
      // persistence.
      // The same shape with the copies swapped, wrapper
      // holding the second group's copy beside the first
      // group's copy at the root, keeps both occurrences too.
      for (const wrappedIndex of [1, 3]) {
        const shared = classifier('cat');
        const group = (): GradingResult => ({
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [shared],
        });
        const result = await aggregate(
          [group(), group(), classifier('dog')],
          async (_scores, context) => {
            const received = context!.componentResults!;
            // Received order: first group, its copy, second
            // group, its copy, incorrect classifier.
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                {
                  pass: true,
                  score: 1,
                  reason: 'wrapper ok',
                  componentResults: [received[wrappedIndex]],
                },
                received[wrappedIndex === 1 ? 3 : 1],
                received[4],
              ],
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
        // Re-aggregating the result, in process or after a
        // JSON reload, keeps both originating occurrences:
        // the inner list recorded no copies, so the orphaned
        // copy there stands genuine in the outer aggregation
        // instead of being recomputed as a copy beside the
        // other originating occurrence.
        for (const input of [result, JSON.parse(JSON.stringify(result))]) {
          const outer = await aggregate([input]);
          for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
            const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
            expect(summary).toBeDefined();
            expect(summary!.scoredAssertions).toBe(3);
            expect(summary!.accuracy).toBeCloseTo(2 / 3);
          }
        }
      }
      // A fresh entry carrying the inner aggregate's recorded
      // metadata, with a copy of the root orphan inserted
      // into its list by an outer scorer, does not inherit
      // the genuine reading: the inserted copy is redundant
      // beside the orphan it copies, so three observations
      // at 2 / 3 remain instead of four.
      const shared = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const inner = await aggregate(
        [group(), group(), classifier('dog')],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              {
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: [received[1]],
              },
              received[3],
              received[4],
            ],
          };
        },
      );
      const outer = await aggregate([inner], async (_scores, context) => {
        const received = context!.componentResults!;
        // Received order: inner aggregate, then its flattened
        // copies. Insert the copy of the root orphan into a
        // fresh entry carrying the inner recorded metadata.
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            {
              ...inner,
              componentResults: [...inner.componentResults!, received[2]],
            },
          ],
        };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5090729388 does not rescan origin expansions per shared branch', async () => {
      // Many distinct groups reuse one child and a scorer wraps
      // each emitted copy in a fresh component group, so every
      // occurrence of the shared original carries a different
      // originating group and no earlier expansion dominates a
      // later one. Rescanning every retained expansion for each
      // occurrence is quadratic in the group count:
      // quadrupling the groups multiplies that work
      // sixteenfold, while keyed expansion lookup keeps growth
      // near the fourfold width increase. The ratio bound sits
      // between those growth rates rather than on a fixed
      // wall-clock budget.
      const run = async (groups: number): Promise<number> => {
        // A shared branch, not only a shared leaf, so the
        // expansion lookup itself is exercised at every
        // occurrence and not only the leaf skip.
        const shared: GradingResult = {
          pass: true,
          score: 1,
          reason: 'branch ok',
          componentResults: [harmless()],
        };
        const results = Array.from({ length: groups }, () => ({
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [shared],
        }));
        const stopWork = startWorkCounter();
        try {
          await aggregate(results, async (_scores, context) => {
            const received = context!.componentResults!;
            const returned: GradingResult[] = [];
            for (let index = 0; index < received.length; index += 2) {
              returned.push(received[index], {
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: [received[index + 1]],
              });
            }
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: returned,
            };
          });
          return stopWork();
        } catch (error) {
          stopWork();
          throw error;
        }
      };
      await run(250);
      let small = Number.POSITIVE_INFINITY;
      let large = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 3; round++) {
        small = Math.min(small, await run(1000));
        large = Math.min(large, await run(4000));
      }
      expect(large / Math.max(small, 1)).toBeLessThan(8);
    });

    it('5093268911 retains origin lineage for serialized parent repeats', async () => {
      // Two groups share one correct classifier child beside an
      // incorrect classifier. A serialized scorer drops the
      // first group, repeats the second group, wraps the first
      // group's emitted copy, and keeps the incorrect
      // classifier: four observations at 3 / 4, as the identical
      // in-process return reads. The repeated second-group
      // clone is past its received occurrence allowance, but
      // its stamped lineage still names the second group, so
      // the child inside it must not read as a standalone
      // genuine entry suppressing the first group's copy.
      const shared = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const result = await aggregate(
        [group(), group(), classifier('dog')],
        async (_scores, context) => {
          const received = JSON.parse(
            JSON.stringify(context!.componentResults!),
          ) as GradingResult[];
          // Received order: first group, its copy, second
          // group, its copy, incorrect classifier. Each entry
          // below is its own serialized clone.
          const clone = (entry: GradingResult): GradingResult =>
            JSON.parse(JSON.stringify(entry)) as GradingResult;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              clone(received[2]),
              clone(received[2]),
              {
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: [clone(received[1])],
              },
              clone(received[4]),
            ],
          };
        },
      );
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(4);
        expect(summary!.accuracy).toBeCloseTo(3 / 4);
      }
    });

    it('5093268903 keys nested copy origins by their emitted source slot', async () => {
      // One group holds the same correct classifier at two
      // child slots beside an incorrect classifier. A scorer
      // drops the group, wraps the first slot's emitted copy,
      // keeps the second slot's copy at the root, and keeps
      // the incorrect classifier: three observations at
      // 2 / 3. The root copy is the second slot's surviving
      // occurrence, so it must not suppress the first slot's
      // wrapped copy through their shared originating group.
      // Swapping the slots keeps both occurrences too.
      for (const wrappedIndex of [1, 2]) {
        const shared = classifier('cat');
        const result = await aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [shared, shared],
            },
            classifier('dog'),
          ],
          async (_scores, context) => {
            const received = context!.componentResults!;
            // Received order: group, first slot copy, second
            // slot copy, incorrect classifier.
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                {
                  pass: true,
                  score: 1,
                  reason: 'wrapper ok',
                  componentResults: [received[wrappedIndex]],
                },
                received[wrappedIndex === 1 ? 2 : 1],
                received[3],
              ],
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
      }
      // The group retained beside a wrapper holding the
      // first slot's copy settles that copy from the first
      // slot inside the group: three observations at 2 / 3,
      // the two slots and the incorrect classifier.
      {
        const shared = classifier('cat');
        const result = await aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [shared, shared],
            },
            classifier('dog'),
          ],
          async (_scores, context) => {
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                received[0],
                {
                  pass: true,
                  score: 1,
                  reason: 'wrapper ok',
                  componentResults: [received[1]],
                },
                received[3],
              ],
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
      }
      // One group object standing at two slots emits copies
      // of two parent ranks. Retaining one group occurrence
      // beside wrappers holding both copies settles only one
      // rank: the retained child, the other rank's surviving
      // copy, and the incorrect classifier are three
      // observations at 2 / 3.
      {
        const shared = classifier('cat');
        const group: GradingResult = {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [shared],
        };
        const result = await aggregate(
          [group, group, classifier('dog')],
          async (_scores, context) => {
            const received = context!.componentResults!;
            // Received order: group, its first copy, group,
            // its second copy, incorrect classifier.
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                received[0],
                {
                  pass: true,
                  score: 1,
                  reason: 'wrapper ok',
                  componentResults: [received[1]],
                },
                {
                  pass: true,
                  score: 1,
                  reason: 'wrapper ok',
                  componentResults: [received[3]],
                },
                received[4],
              ],
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
      }
      // Dropping the first occurrence of the same group
      // object and retaining the second beside a wrapper
      // holding the second copy settles that copy from the
      // genuine child inside the retained group, although
      // the walk reaches that occurrence first: the retained
      // child and the incorrect classifier are two
      // observations at 1 / 2.
      {
        const shared = classifier('cat');
        const group: GradingResult = {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [shared],
        };
        const result = await aggregate(
          [group, group, classifier('dog')],
          async (_scores, context) => {
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                received[2],
                {
                  pass: true,
                  score: 1,
                  reason: 'wrapper ok',
                  componentResults: [received[3]],
                },
                received[4],
              ],
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(2);
          expect(summary!.accuracy).toBeCloseTo(1 / 2);
        }
      }
      // Dropping two earlier occurrences of the same group
      // object and retaining the later two beside wrappers
      // holding their copies settles both copies, one per
      // genuine occurrence: the two retained children and
      // the incorrect classifier are three observations at
      // 2 / 3. The same shape with a retained group inside
      // one shared branch object repeated twice settles
      // both copies too.
      for (const sharedBranch of [false, true]) {
        const shared = classifier('cat');
        const group: GradingResult = {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [shared],
        };
        const result = await aggregate(
          [group, group, group, group, classifier('dog')],
          async (_scores, context) => {
            const received = context!.componentResults!;
            // Received order: group and its copy four times,
            // then the incorrect classifier.
            const branch: GradingResult = {
              pass: true,
              score: 1,
              reason: 'branch ok',
              componentResults: [received[4]],
            };
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                ...(sharedBranch ? [branch, branch] : [received[4], received[6]]),
                {
                  pass: true,
                  score: 1,
                  reason: 'wrapper ok',
                  componentResults: [received[5]],
                },
                {
                  pass: true,
                  score: 1,
                  reason: 'wrapper ok',
                  componentResults: [received[7]],
                },
                received[8],
              ],
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
      }
    });

    it('5093268893 appends origin candidates without an argument spread', async () => {
      // A group holding many references to one child emits a
      // copy per reference. A scorer retaining the group while
      // moving each emitted copy into its own wrapper makes
      // every copy an origin candidate of that group, and
      // appending those candidates with an argument spread
      // exceeds the engine argument limit at larger widths,
      // turning the passing result into a scoring failure at
      // score 0. The push-argument counter catches that append
      // shape directly, so the fixture does not need a width
      // past the engine limit or a raised per-test timeout.
      const shared = classifier('cat');
      const width = 20000;
      let result!: GradingResult;
      const largestPush = await maxPushArguments(async () => {
        result = await aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: Array.from({ length: width }, () => shared),
            },
          ],
          async (_scores, context) => {
            const received = context!.componentResults!;
            const returned: GradingResult[] = [received[0]];
            for (let index = 1; index < received.length; index++) {
              returned.push({
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: [received[index]],
              });
            }
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: returned,
            };
          },
        );
      });
      expect(result.pass).toBe(true);
      expect(result.score).toBeGreaterThan(0);
      expect(largestPush).toBeLessThan(width / 2);
    });

    it('5093268884 does not clone the full nested-role map for every child', () => {
      // An outer record already carries every sibling path,
      // and each inner aggregate owns a local nested-copy map
      // whose rebased path is already in that record, so no
      // child needs a clone of the whole map. Cloning it per
      // child is quadratic in the aggregate count:
      // quadrupling the count multiplies that work
      // sixteenfold, while reusing the inherited map keeps
      // growth near the fourfold width increase. The ratio
      // bound sits between those growth rates rather than on
      // a fixed wall-clock budget.
      const build = (count: number): GradingResult => {
        const nestedCopyEntries: Record<string, number[]> = {};
        const componentResults: GradingResult[] = [];
        for (let index = 0; index < count; index++) {
          nestedCopyEntries[`${index}.0`] = [0];
          componentResults.push({
            pass: true,
            score: 1,
            reason: 'aggregate ok',
            metadata: { componentResultsNestedCopyEntries: { '0': [0] } },
            componentResults: [classifier('cat')],
          });
        }
        return {
          pass: true,
          score: 1,
          reason: 'root ok',
          metadata: { componentResultsNestedCopyEntries: nestedCopyEntries },
          componentResults,
        };
      };
      const run = (count: number): number => {
        const gradingResult = build(count);
        let work = 0;
        let summary: ReturnType<typeof calculateGraderCalibration>;
        const stopWork = startWorkCounter();
        try {
          summary = calculateGraderCalibration([{ gradingResult }]);
          work = stopWork();
        } catch (error) {
          stopWork();
          throw error;
        }
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(count);
        return work;
      };
      run(250);
      let small = Number.POSITIVE_INFINITY;
      let large = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 3; round++) {
        small = Math.min(small, run(1500));
        large = Math.min(large, run(6000));
      }
      expect(large / Math.max(small, 1)).toBeLessThan(8);
    });

    it('5093941374 uses consistent source-slot identities for nested copy support', async () => {
      // Two groups each hold the same correct and incorrect
      // classifier children. A scorer retains the first group
      // and wraps its two emitted copies: two observations at
      // 1 / 2. The emitted child index is a rank among matching
      // child objects, so both copies record child index 0;
      // support descending into the retained group must key
      // each slot by the child identity as well, or the second
      // child cannot support its own copy and three
      // observations at 1 / 3 remain, before and after
      // persistence.
      const correct = classifier('cat');
      const incorrect = classifier('dog');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [correct, incorrect],
      });
      const wrap = (entry: GradingResult): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: [entry],
      });
      const result = await aggregate([group(), group()], async (_scores, context) => {
        const received = context!.componentResults!;
        // Received order: first group, its correct copy, its
        // incorrect copy, second group, its copies.
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [received[0], wrap(received[1]), wrap(received[2])],
        };
      });
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5093941385 reserves descendant allowances for retained owners', async () => {
      // Two groups each hold the same correct and incorrect
      // classifier children. A serialized scorer repeats the
      // second group, keeps the first group's emitted correct
      // copy, and retains the first group: six observations at
      // 1 / 2, as the identical in-process return reads. The
      // exempt whole-list repeat claims must not spend the
      // child allowances the retained first group's children
      // need, or its emitted copy counts again and seven
      // observations at 4 / 7 remain, including after a JSON
      // reload.
      const correct = classifier('cat');
      const incorrect = classifier('dog');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [correct, incorrect],
      });
      const result = await aggregate([group(), group()], async (_scores, context) => {
        const received = JSON.parse(JSON.stringify(context!.componentResults!)) as GradingResult[];
        const clone = (entry: GradingResult): GradingResult =>
          JSON.parse(JSON.stringify(entry)) as GradingResult;
        // Received order: first group, its correct copy, its
        // incorrect copy, second group, its copies.
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            clone(received[3]),
            clone(received[3]),
            clone(received[1]),
            clone(received[0]),
          ],
        };
      });
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(6);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5102648905 preserves descendant claims for repeated single-child owners', async () => {
      // Two single-child groups share one correct classifier.
      // A serialized scorer repeats the first group, retains
      // the second group and its emitted copy, and keeps an
      // incorrect classifier: four observations at 3 / 4, as
      // the identical in-process return reads. The repeated
      // first group's child must not spend the allowance the
      // retained second group's child needs, or the emitted
      // copy counts again and five observations at 4 / 5
      // remain, including after a JSON reload.
      const correct = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [correct],
      });
      for (const serialized of [false, true]) {
        const result = await aggregate(
          [group(), group(), classifier('dog')],
          async (_scores, context) => {
            const received = (
              serialized
                ? JSON.parse(JSON.stringify(context!.componentResults!))
                : context!.componentResults!
            ) as GradingResult[];
            const clone = (entry: GradingResult): GradingResult =>
              serialized ? (JSON.parse(JSON.stringify(entry)) as GradingResult) : entry;
            // Received order: first group, its copy, second
            // group, its copy, incorrect classifier.
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                clone(received[0]),
                clone(received[0]),
                clone(received[2]),
                clone(received[3]),
                clone(received[4]),
              ],
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(4);
          expect(summary!.accuracy).toBeCloseTo(3 / 4);
        }
      }
    });

    it('5093941391 propagates nested-copy decisions through a dependency queue', async () => {
      // Each group holds its own child entry. A
      // scorer wraps every emitted copy and moves each group
      // beneath the next copy, removing the last group, so a
      // copy's supporting original survives only beneath the
      // next copy and decisions settle from the last copy
      // backward. Rescanning every candidate per settled
      // decision is quadratic: quadrupling the chain
      // multiplies that work sixteenfold, while the
      // dependency queue keeps growth near the fourfold
      // chain increase, so the bound sits at the geometric
      // midpoint between those growth rates.
      const run = async (count: number): Promise<number> => {
        const groups: GradingResult[] = Array.from({ length: count }, () => ({
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [harmless()],
        }));
        let work = 0;
        const stopWork = startWorkCounter();
        let result: GradingResult;
        try {
          result = await aggregate(groups, async (_scores, context) => {
            const received = context!.componentResults!;
            // Received order alternates group and its emitted
            // copy. Wrap each copy; every copy after the first
            // also holds the previous group beneath it.
            const wrappers: GradingResult[] = [];
            for (let index = 0; index < count; index++) {
              const copy = received[2 * index + 1];
              if (index > 0) {
                copy.componentResults = [received[2 * (index - 1)]];
              }
              wrappers.push({
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: [copy],
              });
            }
            return { pass: true, score: 1, reason: 'custom scoring', componentResults: wrappers };
          });
          work = stopWork();
        } catch (error) {
          stopWork();
          throw error;
        }
        expect(result.pass).toBe(true);
        return work;
      };
      await run(250);
      let small = Number.POSITIVE_INFINITY;
      let large = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 3; round++) {
        small = Math.min(small, await run(4000));
        large = Math.min(large, await run(16000));
      }
      expect(large / Math.max(small, 1)).toBeLessThan(8);
    });

    it('5094209023 keeps a surviving orphan genuine under a new wrapper', async () => {
      const inner = await aggregate(
        [
          {
            pass: true,
            score: 1,
            reason: 'group ok',
            componentResults: [classifier('cat')],
          },
          classifier('dog'),
        ],
        async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [received[1], received[2]],
          };
        },
      );
      expect(inner.metadata?.componentResultsCopyEntries).toEqual([]);
      const outer = await aggregate([inner], async (_scores, context) => {
        const innerEntry = context!.componentResults![0];
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            {
              pass: true,
              score: 1,
              reason: 'wrapper ok',
              componentResults: [innerEntry.componentResults![0]],
            },
            innerEntry,
          ],
        };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('8258017403 keeps a surviving orphan genuine when lifted to the root', async () => {
      // Two groups share one correct classifier. The inner scorer
      // retains a wrapper holding that classifier, the flattened
      // copy emitted for the second group, and an incorrect
      // classifier; with no group retained, the copy is the
      // surviving occurrence of the second group evaluation and
      // the inner list records no copies, so three observations
      // score at 2 / 3. The next scorer lifts that orphan into
      // the root list beside a wrapper holding the inner
      // aggregate. The lifted entry keeps the genuine role the
      // inner list recorded instead of resolving as a root copy
      // against the classifier inside the wrapper: four
      // observations at 3 / 4, the same reading reloading the
      // inner aggregate first gives, before and after a JSON
      // round trip.
      const buildInner = () => {
        const shared = classifier('cat');
        return aggregate(
          [
            { pass: true, score: 1, reason: 'first group ok', componentResults: [shared] },
            { pass: true, score: 1, reason: 'second group ok', componentResults: [shared] },
            classifier('dog'),
          ],
          async (_scores, context) => {
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                {
                  pass: true,
                  score: 1,
                  reason: 'wrapper ok',
                  componentResults: [shared],
                },
                received[3],
                received[4],
              ],
            };
          },
        );
      };
      for (const mode of ['live', 'reload'] as const) {
        const built = await buildInner();
        expect(built.metadata?.componentResultsCopyEntries).toEqual([]);
        const inner = mode === 'reload' ? JSON.parse(JSON.stringify(built)) : built;
        const outer = await aggregate([inner], async (_scores, context) => {
          const innerEntry = context!.componentResults![0];
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              innerEntry.componentResults![1],
              {
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: [innerEntry],
              },
            ],
          };
        });
        expect(outer.metadata?.componentResultsCopyEntries).toEqual([]);
        for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(4);
          expect(summary!.excludedAssertions).toBe(0);
          expect(summary!.accuracy).toBeCloseTo(3 / 4);
        }
      }
    });

    it('5094209012 appends a large cyclic component without spreading it', async () => {
      // The push-argument counter catches a spread append of
      // the cyclic component directly, so the fixture does not
      // need a count past the engine argument limit or a
      // raised per-test timeout.
      const count = 20_000;
      const groups: GradingResult[] = Array.from({ length: count }, () => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [harmless()],
      }));
      let result!: GradingResult;
      const largestPush = await maxPushArguments(async () => {
        result = await aggregate(groups, async (_scores, context) => {
          const received = context!.componentResults!;
          const copies: GradingResult[] = [];
          for (let index = 0; index < count; index++) {
            const copy = received[2 * index + 1];
            copy.componentResults = [received[2 * ((index + 1) % count)]];
            copies.push(copy);
          }
          // One wrapper holding every copy still forms the same
          // single strongly connected component of count
          // candidates. Each copy holds the next group, whose
          // child supports only the next copy, so every
          // candidate depends on the next and none settles
          // first: the recorded nested roles below settle all
          // of them genuine through the cyclic component append,
          // which used to spread the whole component into one
          // push call.
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              { pass: true, score: 1, reason: 'wrapper ok', componentResults: copies },
            ],
          };
        });
      });
      expect(result.pass).toBe(true);
      expect(result.score).toBe(1);
      expect(result.componentResults?.[0].componentResults).toHaveLength(count);
      expect(result.metadata?.componentResultsNestedCopyEntries).toEqual({ '0': [] });
      expect(largestPush).toBeLessThan(count / 2);
    });

    it('5094209023 keeps a fresh emitted copy a copy under a new wrapper', async () => {
      // The orphan settled genuine in the inner list, but the copy
      // aggregation emits beside the inner aggregate in the outer
      // list is a different entry with its own recorded copy role.
      // Moving that emitted copy under a new wrapper must not
      // borrow the orphan genuine role: the inner cat and dog
      // score, two observations at 1 / 2, before and after a JSON
      // round trip. A scorer-made duplicate of the orphan itself
      // is the opposite case, a genuine addition beyond the
      // provenance allowance, and scores three at 2 / 3.
      const buildInner = () =>
        aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [classifier('cat')],
            },
            classifier('dog'),
          ],
          async (_scores, context) => {
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [received[1], received[2]],
            };
          },
        );
      for (const mode of ['emitted', 'duplicate'] as const) {
        const inner = await buildInner();
        const outer = await aggregate([inner], async (_scores, context) => {
          const received = context!.componentResults!;
          const innerEntry = received[0];
          const held = mode === 'emitted' ? received[1] : { ...innerEntry.componentResults![0] };
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [
              {
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: [held],
              },
              innerEntry,
            ],
          };
        });
        for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(mode === 'emitted' ? 2 : 3);
          expect(summary!.accuracy).toBeCloseTo(mode === 'emitted' ? 1 / 2 : 2 / 3);
        }
      }
    });

    it('5094209023 lets a recorded skipped role win over a genuine role elsewhere', async () => {
      // The same orphan entry is genuine in the inner aggregate
      // list and recorded as a skipped copy in a saved aggregate
      // list beside the group holding its original. The recorded
      // skipped role stands in its own list and claims the copy
      // allowance ahead of the reparented occurrence, which then
      // reads as the genuine repeat a scorer added: group cat,
      // wrapper cat, and dog score, three observations at 2 / 3,
      // before and after a JSON round trip.
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const inner = await aggregate([group, classifier('dog')], async (_scores, context) => {
        const received = context!.componentResults!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [received[1], received[2]],
        };
      });
      const orphan = inner.componentResults![0];
      const saved: GradingResult = {
        pass: true,
        score: 1,
        reason: 'saved aggregate',
        componentResults: [group, orphan, classifier('dog')],
        metadata: { componentResultsCopyEntries: [1] },
      };
      const outer = await aggregate([inner, saved], async (_scores, context) => {
        const received = context!.componentResults!;
        const savedEntry = received.find((entry) => entry.reason === 'saved aggregate')!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            {
              pass: true,
              score: 1,
              reason: 'wrapper ok',
              componentResults: [orphan],
            },
            savedEntry,
          ],
        };
      });
      expect(outer.metadata?.componentResultsNestedCopyEntries).toEqual({
        '0': [],
        '1': [1],
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5094209023 keeps repeat and allowance roles beside a reparented orphan', async () => {
      // Whole-list repeats of the inner list count their genuine
      // evaluations once per repeat, six observations at 1 / 2
      // beside the inner aggregate. An emitted copy beside the
      // reparented orphan still claims its copy role instead of
      // borrowing the orphan allowance, three observations at
      // 2 / 3 with the emitted copy recorded at the root.
      const buildInner = () =>
        aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [classifier('cat')],
            },
            classifier('dog'),
          ],
          async (_scores, context) => {
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [received[1], received[2]],
            };
          },
        );
      const wrap = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: children,
      });
      const repeatedInner = await buildInner();
      const repeated = await aggregate([repeatedInner], async (_scores, context) => {
        const innerEntry = context!.componentResults![0];
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            wrap([...innerEntry.componentResults!]),
            wrap([...innerEntry.componentResults!]),
            innerEntry,
          ],
        };
      });
      for (const candidate of [repeated, JSON.parse(JSON.stringify(repeated))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(6);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
      const allowanceInner = await buildInner();
      const allowance = await aggregate([allowanceInner], async (_scores, context) => {
        const received = context!.componentResults!;
        const innerEntry = received[0];
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [wrap([innerEntry.componentResults![0]]), received[1], innerEntry],
        };
      });
      expect(allowance.metadata?.componentResultsCopyEntries).toEqual([1]);
      for (const candidate of [allowance, JSON.parse(JSON.stringify(allowance))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5102931904 follows skipped-slot provenance for nested copies', async () => {
      // The inner aggregate holds a group, the same emitted
      // copy in two slots with only the first recorded as a
      // copy, and an incorrect classifier. An outer scorer
      // retains the inner aggregate and moves the newly
      // emitted copy of the recorded slot under a fresh
      // wrapper: support follows that slot's provenance to
      // the group occurrence, so three observations at 2 / 3
      // score, as retaining the copy at the root or reloading
      // the inner aggregate first already read.
      const buildInner = () =>
        aggregate(
          [
            {
              pass: true,
              score: 1,
              reason: 'group ok',
              componentResults: [classifier('cat')],
            },
            classifier('dog'),
          ],
          async (_scores, context) => {
            const received = context!.componentResults!;
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [received[0], received[1], received[1], received[2]],
            };
          },
        );
      for (const mode of ['wrapper', 'root', 'reload'] as const) {
        const built = await buildInner();
        expect(built.metadata?.componentResultsCopyEntries).toEqual([1]);
        const inner = mode === 'reload' ? JSON.parse(JSON.stringify(built)) : built;
        const outer = await aggregate([inner], async (_scores, context) => {
          const received = context!.componentResults!;
          const held = received[2];
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults:
              mode === 'root'
                ? [received[0], held]
                : [
                    received[0],
                    {
                      pass: true,
                      score: 1,
                      reason: 'wrapper ok',
                      componentResults: [held],
                    },
                  ],
          };
        });
        for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
      }
    });

    it('5103268398 shares origin slot consumption between root and nested copies', async () => {
      // One group object stands at two input slots beside an
      // incorrect classifier, so flattening emits two copies of
      // its correct child. The scorer retains one group
      // occurrence, wraps the second copy, and retains the first
      // copy at the root. The retained group child settles only
      // one of those copies: the other copy is the dropped group
      // occurrence, so three observations at 2 / 3 score, before
      // and after a JSON round trip, as keeping both copies at
      // the root or in wrappers already reads. The same sharing
      // applies when the first copy is settled inside a wrapper
      // holding the retained group instead of at the root.
      const wrap = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: children,
      });
      for (const mode of ['root', 'nested', 'list-local', 'list-local-root'] as const) {
        const group: GradingResult = {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifier('cat')],
        };
        const result = await aggregate(
          [group, group, classifier('dog')],
          async (_scores, context) => {
            const received = context!.componentResults!;
            const firstCopy = received[1];
            const secondCopy = received[3];
            const bad = received[4];
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults:
                mode === 'root'
                  ? [received[0], wrap([secondCopy]), firstCopy, bad]
                  : mode === 'nested'
                    ? [received[0], wrap([secondCopy]), wrap([firstCopy]), bad]
                    : mode === 'list-local'
                      ? [wrap([received[0], firstCopy]), wrap([secondCopy]), bad]
                      : [wrap([received[0], firstCopy]), secondCopy, bad],
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
      }
    });

    it('5103268398 records nested slots under a shared wrapper twice', async () => {
      // One wrapper holding a retained group and its emitted
      // copy stands at two slots, beside the third emitted copy
      // at the root and an incorrect classifier. Each wrapper
      // occurrence settles its copy against its group child, so
      // the root copy is the third genuine occurrence: four
      // observations at 3 / 4, before and after a JSON round
      // trip, as two distinct wrappers already read. Recording
      // the shared wrapper's skipped slot only once spends one
      // group occurrence twice and loses the root copy.
      const wrap = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: children,
      });
      for (const shared of [true, false]) {
        const group: GradingResult = {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifier('cat')],
        };
        const result = await aggregate(
          [group, group, group, classifier('dog')],
          async (_scores, context) => {
            const received = context!.componentResults!;
            const first = wrap([received[0], received[1]]);
            const second = shared ? first : wrap([received[2], received[3]]);
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [first, second, received[5], received[6]],
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(4);
          expect(summary!.accuracy).toBeCloseTo(3 / 4);
        }
      }
    });

    it('5103268411 caches recorded copy slots while following origins', async () => {
      // An inner aggregate records one skipped copy slot per
      // group. An outer scorer retains that aggregate and wraps
      // the newly emitted copy of every recorded slot, so
      // following each copy back to its group reads the inner
      // recorded slot list. Reading that list from scratch per
      // copy is quadratic in the group count: quadrupling the
      // count multiplies that work sixteenfold, while caching
      // the validated slot set per owner keeps growth near the
      // fourfold width increase. The ratio bound sits between
      // those growth rates rather than on a fixed budget.
      const run = async (count: number): Promise<number> => {
        const groups: GradingResult[] = Array.from({ length: count }, () => ({
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [harmless()],
        }));
        const inner = await aggregate(groups, async (_scores, context) => {
          const received = context!.componentResults!;
          const retained: GradingResult[] = [];
          for (let index = 0; index < count; index++) {
            retained.push(received[2 * index], received[2 * index + 1], received[2 * index + 1]);
          }
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: retained,
          };
        });
        const stopWork = startWorkCounter();
        try {
          const outer = await aggregate([inner], async (_scores, context) => {
            const received = context!.componentResults!;
            const retained: GradingResult[] = [received[0]];
            for (let index = 0; index < count; index++) {
              retained.push({
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: [received[1 + 3 * index + 1]],
              });
            }
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: retained,
            };
          });
          expect(outer.pass).toBe(true);
          return stopWork();
        } catch (error) {
          stopWork();
          throw error;
        }
      };
      await run(250);
      let small = Number.POSITIVE_INFINITY;
      let large = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 3; round++) {
        small = Math.min(small, await run(1000));
        large = Math.min(large, await run(4000));
      }
      // Quadratic growth quadruples to sixteenfold and linear
      // growth to fourfold; the bound sits between them.
      expect(large / Math.max(small, 1)).toBeLessThan(8);
    });

    // Force collection where the runtime exposes gc; where
    // it cannot, the collection tests skip instead of
    // failing on the missing hook.
    async function collectGarbage(): Promise<boolean> {
      const { setFlagsFromString } = await import('node:v8');
      const { runInNewContext } = await import('node:vm');
      setFlagsFromString('--expose_gc');
      const gc = runInNewContext('gc') as (() => void) | undefined;
      if (typeof gc !== 'function') {
        return false;
      }
      // Enough cycles, with allocation pressure between
      // them, for a group promoted to old space by earlier
      // tests in the suite to actually be collected: ten
      // bare cycles left it alive when the suite heap was
      // large, which read as the group being retained. The
      // length check keeps the allocation from being
      // optimized away.
      for (let i = 0; i < 30; i++) {
        gc();
        await new Promise((resolve) => setImmediate(resolve));
        const pressure = Array.from({ length: 100_000 }, (_, index) => ({ index }));
        if (pressure.length === 0) {
          return false;
        }
      }
      gc();
      return true;
    }

    async function retainedGroupShape(
      indexes: number[],
      probes?: WeakRef<GradingResult>[],
    ): Promise<GradingResult> {
      const shared = classifier('cat');
      const group = (): GradingResult => {
        const entry: GradingResult = {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [shared],
        };
        probes?.push(new WeakRef(entry));
        return entry;
      };
      const inner = await aggregate([group(), group(), classifier('dog')]);
      return aggregate([inner], async (_scores, context) => {
        const received = context!.componentResults!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: indexes.map((index) => received[index]),
        };
      });
    }

    it('5104644937 follows inherited origins for a nested single copy candidate', async () => {
      // The retained list holds the first group copy, the
      // second group's leaf copy, and the incorrect
      // classifier. Wrapping only the leaf copy in the next
      // aggregation still leaves three observations at 2 / 3:
      // the leaf stands for the second group, not for the
      // first group beside it.
      const mid = await retainedGroupShape([1, 4, 5]);
      const result = await aggregate([mid], async (_scores, context) => {
        const received = context!.componentResults!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            received[1],
            { pass: true, score: 1, reason: 'wrapper ok', componentResults: [received[2]] },
            received[3],
          ],
        };
      });
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
      // Control: wrapping the first group's own leaf copy
      // beside that group is redundant, so two observations
      // at 1 / 2 remain.
      const controlMid = await retainedGroupShape([1, 2, 5]);
      const control = await aggregate([controlMid], async (_scores, context) => {
        const received = context!.componentResults!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            received[1],
            { pass: true, score: 1, reason: 'wrapper ok', componentResults: [received[2]] },
            received[3],
          ],
        };
      });
      for (const candidate of [control, JSON.parse(JSON.stringify(control))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5104644943 keeps a promoted verdict assertion out of sibling contexts', async () => {
      // Selecting the top-level incorrect classifier as the
      // verdict promotes its assertion to the root. The
      // unannotated assert-set sibling, even carrying a
      // distribution of its own, must not inherit that
      // assertion: its correct classifier child and the
      // promoted incorrect classifier are the two scored
      // observations, with nothing excluded.
      const set = new AssertionsResult({
        parentAssertionSet: {
          index: 0,
          assertionSet: { type: 'assert-set', assert: [{ type: 'classifier', value: 'cat' }] },
        },
      });
      set.addResult({ index: 0, result: classifier('cat') });
      const setResult = await set.testResult();
      setResult.metadata = { ...setResult.metadata, classification: distribution };
      const parentResult = await aggregate([setResult, classifier('dog')], async (_s, context) => {
        const received = context!.componentResults!;
        return received.find((entry) => entry.assertion?.value === 'dog')!;
      });
      expect(parentResult.metadata?.promotedComponentResult).toBe(true);
      for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.excludedAssertions).toBe(0);
        expect(summary!.accuracy).toBeCloseTo(0.5);
      }
    });

    it('5104644932 preserves source-slot lineage after origin parents are collected', async () => {
      // Control first: the first group's leaf copy beside
      // that group is redundant through the same final
      // aggregation, leaving two observations at 1 / 2.
      const controlMid = await retainedGroupShape([1, 2, 5]);
      const control = await aggregate([controlMid], async (_scores, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: context!.componentResults!.slice(1),
      }));
      for (const candidate of [control, JSON.parse(JSON.stringify(control))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
      // The retained list holds the first group copy, the
      // second group's leaf copy, and the incorrect
      // classifier: three observations at 2 / 3. Collecting
      // both originating groups before the final aggregation
      // must not lose the leaf copy's source slot, or the
      // surviving first group settles it as redundant and
      // only two observations at 1 / 2 remain.
      const probes: WeakRef<GradingResult>[] = [];
      const mid = await retainedGroupShape([1, 4, 5], probes);
      if (!(await collectGarbage())) {
        return;
      }
      expect(probes.map((probe) => probe.deref() !== undefined)).toEqual([false, false]);
      const result = await aggregate([mid], async (_scores, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: context!.componentResults!.slice(1),
      }));
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5104644932 keeps group identity when only one originating group is collected', async () => {
      // The sibling lineage is stamped while both groups are
      // alive. Collecting only one group afterwards, in
      // either order, must not split that group into a live
      // key and a surrogate key: the second group's leaf
      // beside the first group still counts three at 2 / 3,
      // and the first group's own leaf beside it stays
      // redundant at two at 1 / 2.
      async function shapeKeeping(
        indexes: number[],
        keepIndex: number,
      ): Promise<{ mid: GradingResult; kept: GradingResult; probes: WeakRef<GradingResult>[] }> {
        const shared = classifier('cat');
        const probes: WeakRef<GradingResult>[] = [];
        let kept: GradingResult | undefined;
        let groupIndex = 0;
        const group = (): GradingResult => {
          const entry: GradingResult = {
            pass: true,
            score: 1,
            reason: 'group ok',
            componentResults: [shared],
          };
          probes.push(new WeakRef(entry));
          if (groupIndex === keepIndex) {
            kept = entry;
          }
          groupIndex++;
          return entry;
        };
        const inner = await aggregate([group(), group(), classifier('dog')]);
        const mid = await aggregate([inner], async (_scores, context) => {
          const received = context!.componentResults!;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: indexes.map((index) => received[index]),
          };
        });
        return { mid, kept: kept!, probes };
      }
      for (const keepIndex of [0, 1]) {
        for (const [indexes, scored, accuracy] of [
          [[1, 4, 5], 3, 2 / 3],
          [[1, 2, 5], 2, 1 / 2],
        ] as const) {
          const { mid, kept, probes } = await shapeKeeping([...indexes], keepIndex);
          if (!(await collectGarbage())) {
            return;
          }
          expect(probes.map((probe) => probe.deref() !== undefined)).toEqual(
            keepIndex === 0 ? [true, false] : [false, true],
          );
          const result = await aggregate([mid], async (_scores, context) => ({
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: context!.componentResults!.slice(1),
          }));
          expect(kept.pass).toBe(true);
          for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
            const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
            expect(summary).toBeDefined();
            expect(summary!.scoredAssertions).toBe(scored);
            expect(summary!.accuracy).toBeCloseTo(accuracy);
          }
        }
      }
    });

    it('settles a wide list of distinct single-origin copies beside their groups', async () => {
      // Forty groups each hold their own correct classifier,
      // so every leaf copy has exactly one originating group
      // and no inherited multiplicity. Wrapping each leaf
      // copy beside its group in the final aggregation
      // leaves the forty group observations and the
      // incorrect classifier: plain single-origin copies
      // settle exactly as before, none reading as a foreign
      // group's surviving occurrence.
      const count = 40;
      const groups: GradingResult[] = Array.from({ length: count }, () => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      }));
      const inner = await aggregate([...groups, classifier('dog')]);
      const mid = await aggregate([inner], async (_scores, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: context!.componentResults!.slice(1),
      }));
      const result = await aggregate([mid], async (_scores, context) => {
        const received = context!.componentResults!;
        const retained: GradingResult[] = [];
        for (let index = 0; index < count; index++) {
          retained.push(received[1 + 2 * index], {
            pass: true,
            score: 1,
            reason: 'wrapper ok',
            componentResults: [received[2 + 2 * index]],
          });
        }
        retained.push(received[1 + 2 * count]);
        return { pass: true, score: 1, reason: 'custom scoring', componentResults: retained };
      });
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(count + 1);
        expect(summary!.accuracy).toBeCloseTo(count / (count + 1));
      }
    });

    it('5104644943 scores an annotated sibling under its own assertion beside a promoted verdict', async () => {
      // Control for the promoted-context fix: a sibling
      // carrying its own classifier assertion and
      // distribution scores under that assertion beside the
      // promoted incorrect verdict, and its correct child
      // scores too, so three observations at 2 / 3 with
      // nothing excluded. Inheriting the promoted assertion
      // would score the sibling as the incorrect class.
      const set = new AssertionsResult({
        parentAssertionSet: {
          index: 0,
          assertionSet: { type: 'assert-set', assert: [{ type: 'classifier', value: 'cat' }] },
        },
      });
      set.addResult({ index: 0, result: classifier('cat') });
      const setResult = await set.testResult();
      setResult.assertion = { type: 'classifier', value: 'cat' };
      setResult.metadata = { ...setResult.metadata, classification: distribution };
      const parentResult = await aggregate([setResult, classifier('dog')], async (_s, context) => {
        const received = context!.componentResults!;
        return received.find((entry) => entry.assertion?.value === 'dog')!;
      });
      expect(parentResult.metadata?.promotedComponentResult).toBe(true);
      for (const candidate of [parentResult, JSON.parse(JSON.stringify(parentResult))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.excludedAssertions).toBe(0);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5106006829 excludes a promoted verdict from flattened sibling copies', async () => {
      // Selecting the incorrect classifier as the verdict
      // promotes its assertion to the aggregate root. An
      // outer scorer retaining only the emitted children of
      // that aggregate must not hand the selected verdict
      // assertion to the unannotated sibling copy carrying
      // only the distribution: the incorrect classifier is
      // the one scored observation, live and after a JSON
      // round trip, exactly as the promoted aggregate
      // itself reads.
      const sibling: GradingResult = {
        pass: true,
        score: 1,
        reason: 'sibling ok',
        metadata: { classification: distribution },
      };
      const inner = await aggregate(
        [sibling, classifier('dog')],
        async (_s, context) =>
          context!.componentResults!.find((entry) => entry.assertion?.value === 'dog')!,
      );
      expect(inner.metadata?.promotedComponentResult).toBe(true);
      const result = await aggregate([inner], async (_s, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: context!.componentResults!.slice(1),
      }));
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(1);
        expect(summary!.excludedAssertions).toBe(0);
        expect(summary!.accuracy).toBeCloseTo(0);
      }
    });

    it('5110168393 excludes promoted verdict context when indexing copied groups', async () => {
      // An inner aggregate holds an unannotated group with a
      // correct classifier beside an incorrect top-level
      // classifier, and selecting the incorrect classifier
      // promotes its assertion to the inner root. Aggregating
      // the retained inner aggregate again, with no outer
      // scoring function, must keep two observations at 1 / 2:
      // indexing the group under the promoted assertion left
      // its emitted copy, which carries no assertion, looking
      // genuine beside it and counted the correct classifier
      // twice, live and after a JSON reload.
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [classifier('cat')],
      };
      const inner = await aggregate(
        [group, classifier('dog')],
        async (_s, context) =>
          context!.componentResults!.find((entry) => entry.assertion?.value === 'dog')!,
      );
      expect(inner.metadata?.promotedComponentResult).toBe(true);
      const outer = await aggregate([inner]);
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.excludedAssertions).toBe(0);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5110168402 reuses a templated assertion across rendered values', async () => {
      // One templated assertion object reused across grading
      // runs renders a fresh label each run. Only the latest
      // rendered context is retained per assertion, so a
      // discarded rendered value is not held for the life of
      // the assertion object; alternating labels still score
      // against the label each run rendered. The shared
      // distribution predicts cat, so a cat label scores
      // accuracy 1 and a dog label scores accuracy 0.
      const assertion: GradingResult['assertion'] = { type: 'classifier', value: '{{label}}' };
      for (const [rendered, accuracy] of [
        ['cat', 1],
        ['dog', 0],
        ['cat', 1],
      ] as const) {
        const parent: GradingResult = {
          pass: true,
          score: 1,
          reason: 'grader ok',
          assertion,
          metadata: { renderedAssertionValue: rendered },
          componentResults: [
            {
              pass: true,
              score: 0.8,
              reason: 'child ok',
              metadata: { classification: distribution },
            },
          ],
        };
        const result = await aggregate([parent]);
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(1);
          expect(summary!.accuracy).toBeCloseTo(accuracy);
          expect(summary!.labels).toContain(rendered);
        }
      }
      // Both rendered values in one tree under the same
      // assertion object: each child scores against its own
      // rendered label, one correct and one incorrect.
      const parentFor = (rendered: string): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'grader ok',
        assertion,
        metadata: { renderedAssertionValue: rendered },
        componentResults: [
          {
            pass: true,
            score: 0.8,
            reason: 'child ok',
            metadata: { classification: distribution },
          },
        ],
      });
      const both = await aggregate([parentFor('cat'), parentFor('dog')]);
      for (const candidate of [both, JSON.parse(JSON.stringify(both))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5106006833 reserves retained owner children before reparented clone claims', async () => {
      // Two groups share one correct classifier. A scorer
      // returns the first group, that group's child lifted
      // to the root, the second group, its emitted copy,
      // and an incorrect classifier: four observations at
      // 3 / 4 in process. Serializing each returned entry
      // on its own must read the same, including after a
      // JSON reload: the retained second group's child
      // claims its source slot before the reparented child
      // clone spends the last allowance for an original
      // child, or that child stays unresolved and the
      // emitted copy counts again, leaving five
      // observations at 4 / 5.
      for (const serialized of [false, true]) {
        const correct = classifier('cat');
        const group = (): GradingResult => ({
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [correct],
        });
        const result = await aggregate(
          [group(), group(), classifier('dog')],
          async (_s, context) => {
            const received = context!.componentResults!;
            const clone = (entry: GradingResult): GradingResult =>
              serialized ? (JSON.parse(JSON.stringify(entry)) as GradingResult) : entry;
            // Received order: first group, its copy, second
            // group, its copy, incorrect classifier.
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                clone(received[0]),
                clone(received[0].componentResults![0]),
                clone(received[2]),
                clone(received[3]),
                clone(received[4]),
              ],
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(4);
          expect(summary!.accuracy).toBeCloseTo(3 / 4);
        }
      }
    });

    it('5106006840 queues dependencies across root and nested copy decisions', async () => {
      // Emitted copies alternate between the root list and
      // a wrapper, each copy after the first holding the
      // previous original group beneath it and the last
      // group dropped, so root and nested decisions settle
      // only through each other from the last copy
      // backward. Recomputing the nested roles over the
      // whole tree for every settled root decision is
      // quadratic: quadrupling the chain multiplies that
      // work sixteenfold, while queueing keeps growth near
      // the fourfold chain increase, so the bound sits at
      // the geometric midpoint between those growth rates.
      // Every root copy counts and every wrapped copy is skipped.
      const run = async (count: number): Promise<number> => {
        const groups: GradingResult[] = Array.from({ length: count }, () => ({
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [harmless()],
        }));
        let work = 0;
        const stopWork = startWorkCounter();
        let result: GradingResult;
        try {
          result = await aggregate(groups, async (_s, context) => {
            const received = context!.componentResults!;
            const entries: GradingResult[] = [];
            for (let index = 0; index < count; index++) {
              const copy = received[2 * index + 1];
              if (index > 0) {
                copy.componentResults = [received[2 * (index - 1)]];
              }
              entries.push(
                index % 2 === 1
                  ? { pass: true, score: 1, reason: 'wrapper ok', componentResults: [copy] }
                  : copy,
              );
            }
            return { pass: true, score: 1, reason: 'custom scoring', componentResults: entries };
          });
          work = stopWork();
        } catch (error) {
          stopWork();
          throw error;
        }
        expect(result.metadata?.componentResultsCopyEntries).toEqual([]);
        expect(Object.keys(result.metadata?.componentResultsNestedCopyEntries ?? {})).toHaveLength(
          Math.floor(count / 2),
        );
        return work;
      };
      await run(201);
      let small = Number.POSITIVE_INFINITY;
      let large = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 3; round++) {
        small = Math.min(small, await run(1001));
        large = Math.min(large, await run(4001));
      }
      expect(large / Math.max(small, 1)).toBeLessThan(8);
    });

    it('5105758781 does not re-expand shared subtrees while recording copy provenance', async () => {
      // A scorer puts a shared acyclic branch tree ahead of
      // the retained group, its emitted copy, and an
      // incorrect classifier. Each branch level holds the
      // previous level twice, so the tree has 24 distinct
      // entries but 2^23 root to leaf paths. Recording the
      // copy provenance walks the branch tree looking for
      // the genuine occurrence behind it: expanding every
      // alias is exponential, while an exhausted subtree
      // revisited under the same assertion and skipped copy
      // context holds nothing new. The counted-work bound
      // below separates the two. The copy still records
      // against the classifier
      // inside the group behind the tree.
      const run = async (): Promise<{ work: number; result: GradingResult }> => {
        const group: GradingResult = {
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [classifier('cat')],
        };
        const stopWork = startWorkCounter();
        let result: GradingResult;
        try {
          result = await aggregate([group, classifier('dog')], async (_s, context) => {
            const received = context!.componentResults!;
            let branch: GradingResult = harmless();
            for (let level = 0; level < 23; level++) {
              branch = {
                pass: true,
                score: 1,
                reason: 'branch ok',
                componentResults: [branch, branch],
              };
            }
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [branch, ...received],
            };
          });
          return { work: stopWork(), result };
        } catch (error) {
          stopWork();
          throw error;
        }
      };
      let leastWork!: { work: number; result: GradingResult };
      for (let round = 0; round < 3; round++) {
        const runResult = await run();
        if (!leastWork || runResult.work < leastWork.work) {
          leastWork = runResult;
        }
      }
      // Measured counted work 499. Unmemoized expansion over
      // 2^23 paths is caught by suite timeout, not counter.
      expect(leastWork.work).toBeLessThan(1000);
      expect(leastWork.result.metadata?.componentResultsCopyEntries).toEqual([2]);
      expect(leastWork.result.metadata?.componentResultCopyProvenance).toEqual([
        { copyPath: [2], originalPath: [1, 0] },
      ]);
    });

    it('5107952122 retains inherited origin groups for multi-copy nested candidates', async () => {
      // Two groups share one correct classifier beside an
      // incorrect sibling in an inner aggregate. An outer
      // scorer retains the first group, wraps the second
      // group's emitted leaf copy, and keeps the incorrect
      // sibling: the wrapped copy is the second group's
      // surviving occurrence, so three observations at 2 / 3
      // score. Selecting only the immediate emitted parent
      // discarded the inherited groups, the followed origin
      // failed membership, and the first group's copy
      // suppressed the wrapped candidate at two observations,
      // while reloading the inner aggregate first read three.
      const shared = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const inner = await aggregate([group(), group(), classifier('dog')]);
      for (const reloadInner of [false, true]) {
        const outer = await aggregate(
          [reloadInner ? (JSON.parse(JSON.stringify(inner)) as GradingResult) : inner],
          async (_scores, context) => {
            const received = context!.componentResults!;
            // Received order: inner aggregate, first group,
            // its leaf copy, second group, its leaf copy,
            // incorrect classifier.
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                received[1],
                {
                  pass: true,
                  score: 1,
                  reason: 'wrapper ok',
                  componentResults: [received[4]],
                },
                received[5],
              ],
            };
          },
        );
        for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
      }
    });

    it('5107952126 reserves retained child identities after owner list reordering', async () => {
      // Two groups share a correct and an incorrect child. A
      // serialized scorer reverses the second group's child
      // list and returns both groups, the correct child lifted
      // to the root, and the second group's emitted correct
      // copy: five observations at 3 / 5, as the identical
      // in-process return reads. Reserving retained children
      // by their old absolute slot left the reordered correct
      // child unreserved, so the lifted clone spent its
      // allowance and the emitted copy counted again at six.
      const correct = classifier('cat');
      const incorrect = classifier('dog');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [correct, incorrect],
      });
      for (const mode of ['in-process', 'serialized', 'serialized-reordered'] as const) {
        const result = await aggregate([group(), group()], async (_scores, context) => {
          const received = context!.componentResults!;
          // Received order: first group, its correct and
          // incorrect copies, second group, its copies.
          if (mode === 'in-process') {
            received[3].componentResults!.reverse();
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [received[0], correct, received[3], received[4]],
            };
          }
          const cloned = JSON.parse(JSON.stringify(received)) as GradingResult[];
          if (mode === 'serialized-reordered') {
            cloned[3].componentResults!.reverse();
          }
          const lifted = JSON.parse(
            JSON.stringify(cloned[0].componentResults![0]),
          ) as GradingResult;
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [cloned[0], lifted, cloned[3], cloned[4]],
          };
        });
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(5);
          expect(summary!.accuracy).toBeCloseTo(3 / 5);
        }
      }
    });

    it('5111694872 does not rescan wide sibling lists for every copy identity', async () => {
      // Two retained groups share many distinct children.
      // Support calculation restricted to each identity's
      // genuine edges stays near-linear; rescanning both
      // groups' full child lists per identity is quadratic.
      // Correctness at scale only: no new timing assertion,
      // the existing timing family is unchanged.
      const count = 4000;
      const children = Array.from({ length: count }, () => classifier('cat'));
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: children,
      });
      const result = await aggregate([group(), group()]);
      const summary = calculateGraderCalibration([{ gradingResult: result }]);
      expect(summary).toBeDefined();
      expect(summary!.scoredAssertions).toBe(count * 2);
    });

    it('5113379721 indexes recorded siblings once instead of rescanning per copy identity', async () => {
      // Two groups share many distinct children in an inner
      // aggregate, and aggregating that aggregate again with
      // no scorer resolves each child's recorded sibling
      // origins. Rescanning every recorded slot for every
      // distinct identity is quadratic in the child count;
      // indexing the recorded siblings by canonical identity
      // and assertion once per parent list keeps the reads
      // linear. The Map/Set work counter cannot see a plain
      // array scan, so count numeric-index reads of the
      // inner list directly with a Proxy: the quadratic scan
      // reads it about 4 * count^2 times, every other pass
      // together a linear number of times. Quadrupling the
      // child count multiplies linear reads by about four
      // and quadratic reads by about thirteen at these
      // sizes, so the bound of six sits between those rates.
      const run = async (count: number, reloadInner: boolean): Promise<number> => {
        const children = Array.from({ length: count }, () => classifier('cat'));
        const group = (): GradingResult => ({
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: children,
        });
        const built = await aggregate([group(), group()]);
        const inner = reloadInner ? (JSON.parse(JSON.stringify(built)) as GradingResult) : built;
        let reads = 0;
        const original = inner.componentResults!;
        inner.componentResults = new Proxy(original, {
          get(target, prop, receiver) {
            if (typeof prop === 'string' && /^\d+$/.test(prop)) {
              reads++;
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        let outer: GradingResult;
        try {
          outer = await aggregate([inner]);
        } finally {
          inner.componentResults = original;
        }
        for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(count * 2);
          expect(summary!.accuracy).toBe(1);
        }
        return reads;
      };
      const small = await run(100, false);
      const large = await run(400, false);
      expect(large / Math.max(small, 1)).toBeLessThan(6);
      expect(large).toBeLessThan(400 * 250);
      // A JSON-reloaded inner aggregate scores the same
      // count; its copies carry no live origin records, so
      // this bound is a sanity check, not the guard above.
      const reloaded = await run(400, true);
      expect(reloaded).toBeLessThan(400 * 250);
    });

    it('5113502400 absorbs each sibling-origin bucket once per identity', async () => {
      // An inner aggregate holds many one-child groups
      // sharing one leaf, and aggregating it again with no
      // scorer resolves every emitted root copy against the
      // same sibling-origin sets. Re-absorbing those sets
      // into the discovered set for every copy is quadratic
      // in the group count even though every insert is a
      // duplicate, which the Map/Set work counter cannot
      // see because it counts only new inserts. Count every
      // Set add call instead: the repeated union adds about
      // ten per group squared, every other pass together a
      // linear number. Quadrupling the group count
      // multiplies linear adds by about four and quadratic
      // adds by about sixteen, so the bound of eight sits
      // between those rates. Measured after absorbing each
      // bucket once: 32,866 adds at 100 groups and 131,266
      // at 400, a ratio of 3.99, so the absolute cap of 400
      // adds per group sits above the measured linear rate
      // and below the quadratic count the ratio bound
      // already excludes.
      const shared = classifier('cat');
      const run = async (count: number): Promise<number> => {
        const groups: GradingResult[] = Array.from({ length: count }, () => ({
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [shared],
        }));
        const inner = await aggregate(groups);
        const originalAdd = Set.prototype.add;
        let adds = 0;
        Set.prototype.add = function <T>(this: Set<T>, value: T): Set<T> {
          adds++;
          return originalAdd.call(this, value);
        };
        let outer: GradingResult;
        try {
          outer = await aggregate([inner]);
        } finally {
          Set.prototype.add = originalAdd;
        }
        for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(count);
          expect(summary!.accuracy).toBe(1);
        }
        return adds;
      };
      const small = await run(100);
      const large = await run(400);
      expect(large / Math.max(small, 1)).toBeLessThan(8);
      expect(large).toBeLessThan(400 * 400);
    });

    it('5107952133 caches shared sibling origin sets across copy candidates', async () => {
      // An inner aggregate holds many one-child groups sharing
      // one leaf, and an outer scorer retains the aggregate
      // plus each emitted leaf copy under a fresh wrapper.
      // Every candidate names the same inherited sibling list:
      // rebuilding that origin set per candidate is quadratic
      // in the group count, while the shared memoized set
      // keeps growth near the width increase. Each wrapped
      // copy settles against its retained group, so exactly
      // one observation per group scores. The comparison
      // times equal total work, four runs at the small size
      // against one at the large size: near-linear work
      // takes about equal time either way, while the
      // quadratic rebuild takes about four times as long at
      // the large size, so the bound of two sits at the
      // geometric midpoint between those rates, exactly as
      // strict as a bound of eight on the plain ratio.
      const shared = classifier('cat');
      const run = async (count: number): Promise<number> => {
        const groups: GradingResult[] = Array.from({ length: count }, () => ({
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [shared],
        }));
        const inner = await aggregate(groups);
        let work = 0;
        let outer: GradingResult;
        const stopWork = startWorkCounter();
        try {
          outer = await aggregate([inner], async (_scores, context) => {
            const received = context!.componentResults!;
            // Received order: inner aggregate, then each group
            // followed by its emitted leaf copy.
            const returned: GradingResult[] = [received[0]];
            for (let index = 2; index < received.length; index += 2) {
              returned.push({
                pass: true,
                score: 1,
                reason: 'wrapper ok',
                componentResults: [received[index]],
              });
            }
            return { pass: true, score: 1, reason: 'custom scoring', componentResults: returned };
          });
          work = stopWork();
        } catch (error) {
          stopWork();
          throw error;
        }
        const summary = calculateGraderCalibration([{ gradingResult: outer }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(count);
        expect(summary!.accuracy).toBe(1);
        return work;
      };
      await run(500);
      // Equal-work comparison: four runs at the small size
      // against one at the large size count about the same
      // work on the near-linear path and about a quarter of
      // the large work on the quadratic path, so the bound
      // of two sits at the geometric midpoint.
      let small = Number.POSITIVE_INFINITY;
      let large = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 3; round++) {
        const measureSmall = async (): Promise<number> => {
          let smallTotal = 0;
          for (let repeat = 0; repeat < 4; repeat++) {
            smallTotal += await run(375);
          }
          return smallTotal;
        };
        // Alternate which side runs first so garbage left by
        // one side does not systematically inflate the other.
        if (round % 2 === 0) {
          small = Math.min(small, await measureSmall());
          large = Math.min(large, await run(1500));
        } else {
          large = Math.min(large, await run(1500));
          small = Math.min(small, await measureSmall());
        }
      }
      expect(large / Math.max(small, 1)).toBeLessThan(2);
    });

    it('absorbs only one settled copy of the same origin record per candidate', async () => {
      // Two groups share one correct classifier beside an
      // incorrect classifier in an inner aggregate: three
      // observations at 2 / 3. A middle scorer retaining the
      // inner aggregate and returning the first group's leaf
      // copy again, at the root or in a wrapper, re-emits the
      // copy role already settled inside the inner aggregate,
      // so that copy is absorbed and stays suppressed at
      // three. An outer scorer retaining that middle
      // aggregate and returning the leaf copy emitted beside
      // it again now faces two settled copies of the same
      // origin record inside the middle aggregate, one in
      // the inner aggregate and one at the middle root, for
      // one candidate. The candidate absorbs only one of
      // them; the second still competes for the first
      // group's genuine occurrence, so the candidate counts
      // as a fourth observation at 3 / 4, at the root and
      // in a wrapper, before and after persistence.
      // Absorbing both settled copies would suppress the
      // candidate and leave three.
      const wrap = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrapper ok',
        componentResults: children,
      });
      const buildMiddle = async (mode: 'root' | 'wrapper'): Promise<GradingResult> => {
        const shared = classifier('cat');
        const group = (): GradingResult => ({
          pass: true,
          score: 1,
          reason: 'group ok',
          componentResults: [shared],
        });
        const inner = await aggregate([group(), group(), classifier('dog')]);
        return aggregate([inner], async (_scores, context) => {
          const received = context!.componentResults!;
          // Received order: inner aggregate, first group, its
          // leaf copy, second group, its leaf copy, incorrect
          // classifier.
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults:
              mode === 'root' ? [received[0], received[2]] : [received[0], wrap([received[2]])],
          };
        });
      };
      for (const mode of ['root', 'wrapper'] as const) {
        const middle = await buildMiddle(mode);
        for (const candidate of [middle, JSON.parse(JSON.stringify(middle))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
      }
      for (const mode of ['root', 'wrapper'] as const) {
        const middle = await buildMiddle('root');
        const outer = await aggregate([middle], async (_scores, context) => {
          const received = context!.componentResults!;
          // Received order: middle aggregate, its inner
          // aggregate copy, the leaf copy emitted beside the
          // middle aggregate.
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults:
              mode === 'root' ? [received[0], received[2]] : [received[0], wrap([received[2]])],
          };
        });
        for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(4);
          expect(summary!.accuracy).toBeCloseTo(3 / 4);
        }
      }
    });

    it('reserves duplicate source slots by multiplicity for serialized clones', async () => {
      // The first group holds the shared correct classifier
      // at two child slots and the second group holds it at
      // one, beside an incorrect classifier. A scorer adding
      // a third occurrence to the first group and returning
      // both groups, the second group's emitted copy, and
      // the incorrect classifier leaves five observations at
      // 4 / 5: the three first-group children, the
      // second-group child, and the incorrect classifier,
      // with the emitted copy suppressed. A serialized
      // scorer returning the same shape reads the same in
      // either group order: the extra clone in the first
      // group is past that group's two source slots, so it
      // must not claim the retained-child allowance ahead of
      // the second group's child and leave the emitted copy
      // counted again at six.
      for (const mode of ['in-process', 'serialized'] as const) {
        for (const order of ['first-second', 'second-first'] as const) {
          const shared = classifier('cat');
          const first: GradingResult = {
            pass: true,
            score: 1,
            reason: 'first group ok',
            componentResults: [shared, shared],
          };
          const second: GradingResult = {
            pass: true,
            score: 1,
            reason: 'second group ok',
            componentResults: [shared],
          };
          const result = await aggregate(
            [first, second, classifier('dog')],
            async (_scores, context) => {
              const received = context!.componentResults!;
              // Received order: first group, its two emitted
              // copies, second group, its emitted copy,
              // incorrect classifier.
              const list =
                mode === 'in-process'
                  ? received
                  : (JSON.parse(JSON.stringify(received)) as GradingResult[]);
              list[0].componentResults!.push(
                mode === 'in-process'
                  ? shared
                  : (JSON.parse(JSON.stringify(list[0].componentResults![0])) as GradingResult),
              );
              return {
                pass: true,
                score: 1,
                reason: 'custom scoring',
                componentResults:
                  order === 'first-second'
                    ? [list[0], list[3], list[4], list[5]]
                    : [list[3], list[0], list[4], list[5]],
              };
            },
          );
          for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
            const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
            expect(summary).toBeDefined();
            expect(summary!.scoredAssertions).toBe(5);
            expect(summary!.accuracy).toBeCloseTo(4 / 5);
          }
        }
      }
    });

    it('5109121135 refreshes sibling origins after same-length recorded-entry replacement', async () => {
      // Two groups share one correct classifier beside an
      // incorrect sibling in an inner aggregate, and using that
      // aggregate once caches its recorded copies' sibling
      // origins. Replacing both group/copy pairs in place with
      // new groups sharing a different correct classifier keeps
      // the list length and recorded indexes, so a cache keyed
      // by that shape alone serves the old groups' origins for
      // the new copies. An outer scorer retaining the first new
      // group, wrapping the second group's leaf copy, and
      // keeping the incorrect sibling then reads two
      // observations at 1 / 2 instead of the three at 2 / 3 a
      // JSON reload of the replaced aggregate reads: the
      // wrapped copy is the second group's surviving
      // occurrence.
      const shared = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const inner = await aggregate([group(), group(), classifier('dog')]);
      // Inner order: first group, its leaf copy, second group,
      // its leaf copy, incorrect classifier.
      expect(inner.metadata?.componentResultsCopyEntries).toEqual([1, 3]);
      await aggregate([inner]);
      const replacementShared: GradingResult = {
        pass: true,
        score: 1,
        reason: 'pass',
        assertion: { type: 'classifier', value: 'cat' },
        metadata: { classification: { cat: 0.9, dog: 0.1 } },
      };
      const replacementGroup = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [replacementShared],
      });
      const replacement = await aggregate([
        replacementGroup(),
        replacementGroup(),
        classifier('dog'),
      ]);
      inner.componentResults!.splice(0, 4, ...replacement.componentResults!.slice(0, 4));
      for (const reloadInner of [false, true]) {
        const outer = await aggregate(
          [reloadInner ? (JSON.parse(JSON.stringify(inner)) as GradingResult) : inner],
          async (_scores, context) => {
            const received = context!.componentResults!;
            // Received order: inner aggregate, first group,
            // its leaf copy, second group, its leaf copy,
            // incorrect classifier.
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: [
                received[1],
                {
                  pass: true,
                  score: 1,
                  reason: 'wrapper ok',
                  componentResults: [received[4]],
                },
                received[5],
              ],
            };
          },
        );
        for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
      }
    });

    it('5110870678 pairs reloaded descendants with array assertion values', async () => {
      // A saved aggregate holds a wrapper around a group, the
      // recorded copy of that group, and the flattened copy of
      // the group's child, whose assertion value is an array
      // with a correct classifier beneath it, beside an
      // incorrect sibling. After a JSON reload the copied
      // child's array value is a distinct object with the same
      // contents, so comparing assertion values by reference
      // rejected pairing that subtree with its original. A
      // later scorer that removes the original wrapper and
      // retains the copied group plus its flattened child copy
      // then counted the classifier twice: three observations
      // at 2 / 3 instead of two at 1 / 2.
      const child = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'child ok',
        assertion: { type: 'contains', value: ['x'] },
        componentResults: [classifier('cat')],
      });
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [child()],
      });
      const saved: GradingResult = {
        pass: true,
        score: 1,
        reason: 'saved ok',
        componentResults: [
          {
            pass: true,
            score: 1,
            reason: 'wrapper ok',
            componentResults: [group()],
          },
          group(),
          child(),
          classifier('dog'),
        ],
        metadata: {
          componentResultsCopyEntries: [1, 2],
          componentResultCopyProvenance: [
            { copyPath: [1], originalPath: [0, 0] },
            { copyPath: [2], originalPath: [0, 0, 0] },
          ],
        },
      };
      const reloaded = JSON.parse(JSON.stringify(saved)) as GradingResult;
      const outer = await aggregate([reloaded], async (_scores, context) => {
        const received = context!.componentResults!;
        // Received order: saved aggregate, original wrapper,
        // copied group, flattened child copy, incorrect
        // classifier. Remove the original wrapper.
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [received[2], received[3], received[4]],
        };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary).toBeDefined();
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('8260092396 counts a detached original as support for a root copy', async () => {
      // Two groups share one correct classifier. A scorer that
      // drops both groups and returns the classifier itself, the
      // flattened copy emitted for the first group, and an
      // incorrect classifier keeps one correct observation
      // beside the incorrect one: two observations at 1 / 2,
      // the same reading wrapping the copy gives. Crediting
      // support only beneath the copy's old parent left the
      // standalone original supporting nothing, so the copy
      // counted again at three observations and 2 / 3, before
      // and after a JSON round trip. Keeping both emitted
      // copies beside the detached original leaves one copy as
      // the second group's surviving occurrence: three
      // observations at 2 / 3. Retaining the second group
      // instead of the detached original also reads three at
      // 2 / 3, because that group's classifier is its own
      // observation and does not support the first group's
      // copy. A wrapper holding the classifier beside the
      // second group's copy also reads three at 2 / 3: the
      // nested classifier is the first group's occurrence,
      // not standalone support for the second group's copy.
      const shared = classifier('cat');
      const group = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: [shared],
      });
      const cases: {
        returned: (received: GradingResult[]) => GradingResult[];
        scored: number;
        accuracy: number;
      }[] = [
        {
          returned: (received) => [shared, received[1], received[4]],
          scored: 2,
          accuracy: 1 / 2,
        },
        {
          returned: (received) => [
            {
              pass: true,
              score: 1,
              reason: 'wrapper ok',
              componentResults: [shared],
            },
            received[3],
            received[4],
          ],
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          // 5111694888: original and second-group copy each
          // moved under separate fresh wrappers keeps three
          // observations, as keeping the copy at the root does.
          returned: (received) => [
            { pass: true, score: 1, reason: 'wrapper ok', componentResults: [shared] },
            {
              pass: true,
              score: 1,
              reason: 'wrapper ok',
              componentResults: [received[3]],
            },
            received[4],
          ],
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          // Nested fresh wrappers scope like direct ones:
          // original two wrappers deep, copy under a separate
          // wrapper, keeps three observations.
          returned: (received) => [
            {
              pass: true,
              score: 1,
              reason: 'wrapper ok',
              componentResults: [
                { pass: true, score: 1, reason: 'wrapper ok', componentResults: [shared] },
              ],
            },
            { pass: true, score: 1, reason: 'wrapper ok', componentResults: [received[3]] },
            received[4],
          ],
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          // Original and copy inside the same fresh wrapper:
          // the original suppresses its copy there, two
          // observations.
          returned: (received) => [
            { pass: true, score: 1, reason: 'wrapper ok', componentResults: [shared, received[3]] },
            received[4],
          ],
          scored: 2,
          accuracy: 1 / 2,
        },
        {
          // 5112077126: the first group's copy at the root is
          // not skipped there, so it must not reserve the copy
          // allowance ahead of the same copy beside the
          // original inside a wrapper: three observations.
          returned: (received) => [
            { pass: true, score: 1, reason: 'wrapper ok', componentResults: [shared, received[1]] },
            received[1],
            received[4],
          ],
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          // Mirror order: root copy first, wrapper after.
          returned: (received) => [
            received[1],
            { pass: true, score: 1, reason: 'wrapper ok', componentResults: [shared, received[1]] },
            received[4],
          ],
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          returned: (received) => [shared, received[1], received[3], received[4]],
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          returned: (received) => [received[2], received[1], received[4]],
          scored: 3,
          accuracy: 2 / 3,
        },
        {
          // 5112587423: first nested copy beside original is
          // skipped and takes the allowance, second in same
          // list is a genuine repeat: four at 3 / 4.
          returned: (received) => [
            received[1],
            {
              pass: true,
              score: 1,
              reason: 'wrapper ok',
              componentResults: [shared, received[1], received[1]],
            },
            received[4],
          ],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          // Nested before root, same reading.
          returned: (received) => [
            {
              pass: true,
              score: 1,
              reason: 'wrapper ok',
              componentResults: [shared, received[1], received[1]],
            },
            received[1],
            received[4],
          ],
          scored: 4,
          accuracy: 3 / 4,
        },
        {
          // Sibling wrapper after supported nested copy: repeat.
          returned: (received) => [
            received[1],
            { pass: true, score: 1, reason: 'wrapper ok', componentResults: [shared, received[1]] },
            { pass: true, score: 1, reason: 'wrapper ok', componentResults: [received[1]] },
            received[4],
          ],
          scored: 4,
          accuracy: 3 / 4,
        },
      ];
      // Re-aggregating the detached shape keeps two
      // observations: copies of both the detached original
      // and its skipped copy are emitted beside the retained
      // aggregate, and neither counts again.
      const detached = await aggregate(
        [group(), group(), classifier('dog')],
        async (_scores, context) => ({
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [shared, context!.componentResults![1], context!.componentResults![4]],
        }),
      );
      for (const input of [detached, JSON.parse(JSON.stringify(detached))]) {
        const outer = await aggregate([input]);
        for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(2);
          expect(summary!.accuracy).toBeCloseTo(1 / 2);
        }
      }
      // A retained aggregate holding both groups, with both
      // emitted copies beside it, still reads three
      // observations: the aggregate's two group occurrences
      // settle both copies, and standalone support inside
      // the aggregate does not suppress a second surviving
      // occurrence beyond them.
      const plain = await aggregate([group(), group(), classifier('dog')]);
      for (const input of [plain, JSON.parse(JSON.stringify(plain))]) {
        const outer = await aggregate([input], async (_scores, context) => ({
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [
            context!.componentResults![0],
            context!.componentResults![2],
            context!.componentResults![4],
          ],
        }));
        for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(3);
          expect(summary!.accuracy).toBeCloseTo(2 / 3);
        }
      }
      for (const { returned, scored, accuracy } of cases) {
        const result = await aggregate(
          [group(), group(), classifier('dog')],
          async (_scores, context) => ({
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: returned(context!.componentResults!),
          }),
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(scored);
          expect(summary!.accuracy).toBeCloseTo(accuracy);
        }
      }
    });
    it('5114928466 excludes callable assertion fields from promoted identity', async () => {
      // A classifier assertion carrying a function-valued
      // transform, provider, config, or rubric loses that
      // callable when a scorer returns a JSON clone of the
      // selected leaf, while the retained component still
      // holds it. The promoted root duplicates that retained
      // component, so both readings score two observations at
      // 1 / 2; keying the promoted identity on the whole
      // assertion scored the root beside its component live
      // (three at 2 / 3) and merged them only after a reload.
      const expectReading = (
        result: GradingResult,
        scored: number,
        accuracy: number,
        excluded = 0,
      ): void => {
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(scored);
          expect(summary!.accuracy).toBeCloseTo(accuracy);
          expect(summary!.excludedAssertions).toBe(excluded);
        }
      };
      const withAssertion = (assertion: Record<string, unknown>): GradingResult => ({
        ...classifier('cat'),
        assertion: assertion as GradingResult['assertion'],
      });
      const callable = () => 'cat';
      for (const assertion of [
        { type: 'classifier', value: 'cat', transform: callable },
        { type: 'classifier', value: 'cat', contextTransform: callable },
        { type: 'classifier', value: 'cat', provider: callable },
        { type: 'classifier', value: 'cat', provider: { id: 'grader', callApi: callable } },
        { type: 'classifier', value: 'cat', config: { transform: callable } },
        { type: 'classifier', value: 'cat', rubricPrompt: callable },
        { type: 'classifier', value: 'cat', transform: 'output' },
        { type: 'classifier', value: 'cat', weight: 2, metric: 'm', threshold: 0.5 },
      ]) {
        const result = await aggregate(
          [withAssertion(assertion), classifier('dog')],
          async (_scores, context) =>
            JSON.parse(JSON.stringify(context!.componentResults![0])) as GradingResult,
        );
        expect(result.metadata?.promotedComponentPath).toEqual([0]);
        expectReading(result, 2, 1 / 2);
      }
      // A function value has no expected label on either side
      // of serialization: the retained component is excluded
      // once and the promoted root does not add a second
      // exclusion live. An object value holding a callable
      // reads the same way.
      for (const assertion of [
        { type: 'classifier', value: callable },
        { type: 'classifier', value: { label: 'cat', transform: callable } },
        { type: 'classifier', value: ['cat', callable] },
        { type: 'classifier', value: { toJSON: () => undefined } },
        { type: 'classifier', value: { label: 'cat', when: { toJSON: () => undefined } } },
      ]) {
        const result = await aggregate(
          [withAssertion(assertion), classifier('dog')],
          async (_scores, context) =>
            JSON.parse(JSON.stringify(context!.componentResults![0])) as GradingResult,
        );
        expect(result.metadata?.promotedComponentPath).toEqual([0]);
        expectReading(result, 1, 0, 1);
      }
      // Legacy promoted record with no path: the deep content
      // search uses the same calibration identity, so a
      // serialized root still aliases the retained component
      // holding the callable.
      const leaf = withAssertion({ type: 'classifier', value: 'cat', transform: callable });
      const legacy: GradingResult = {
        ...JSON.parse(JSON.stringify(leaf)),
        metadata: { classification: distribution, promotedComponentResult: true },
        componentResults: [leaf, classifier('dog')],
      };
      expectReading(legacy, 2, 1 / 2);
      // A flattened copy serialized beside its group: the
      // copy identity likewise ignores the callable the
      // original still holds.
      const manual: GradingResult = {
        pass: true,
        score: 1,
        reason: 'root',
        componentResults: [
          {
            pass: true,
            score: 1,
            reason: 'group',
            metadata: { assertionSet: true },
            componentResults: [leaf],
          },
          JSON.parse(JSON.stringify(leaf)) as GradingResult,
          classifier('dog'),
        ],
      };
      expectReading(manual, 2, 1 / 2);
      // Two genuinely distinct components differing only in
      // provider and metric still count twice: the identity
      // merges a component with its own alias, not with a
      // sibling evaluation.
      expectReading(
        await aggregate([
          withAssertion({ type: 'classifier', value: 'cat', provider: 'a', metric: 'm1' }),
          withAssertion({ type: 'classifier', value: 'cat', provider: 'b', metric: 'm2' }),
          classifier('dog'),
        ]),
        3,
        2 / 3,
      );
      // A forged promoted path naming a different classifier
      // still records nothing: the root counts beside both
      // retained components.
      const forged: GradingResult = {
        ...classifier('cat'),
        metadata: {
          classification: distribution,
          promotedComponentResult: true,
          promotedComponentPath: [1],
        },
        componentResults: [classifier('cat'), classifier('dog')],
      };
      expectReading(forged, 3, 2 / 3);
    });

    it('5114928470 preserves saved copy roles for distinct owners of a shared list', async () => {
      // Two received owners sharing one already-recorded
      // component list: in process both hold the same array
      // and its recorded copy is skipped at each owner, four
      // observations at 1 / 2. A scorer returning its list
      // through JSON expands the shared array into separate
      // arrays; neither owner occurs twice, so no whole-list
      // repeat marker applies, and the second owner's recorded
      // copy read as a genuine observation (five at 3 / 5,
      // preserved by persistence). The recorded role now
      // follows the recorded entry within its owner's list.
      const group = (children: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group ok',
        componentResults: children,
      });
      const expectReading = (result: GradingResult, scored: number, accuracy: number): void => {
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(scored);
          expect(summary!.accuracy).toBeCloseTo(accuracy);
          expect(summary!.excludedAssertions).toBe(0);
        }
      };
      const inner = async (): Promise<GradingResult> =>
        aggregate([group([classifier('cat')]), classifier('dog')]);
      const serialized = async (
        _scores: Record<string, number>,
        context: { componentResults?: GradingResult[] } | undefined,
      ): Promise<GradingResult> => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: JSON.parse(JSON.stringify(context!.componentResults)),
      });
      // Exact shape, both owner orders, and the recorded
      // nested indexes at each owner.
      for (const inputs of [
        async () => {
          const result = await inner();
          return [{ ...result }, result];
        },
        async () => {
          const result = await inner();
          return [result, { ...result }];
        },
      ]) {
        const result = await aggregate(await inputs(), serialized);
        expectReading(result, 4, 1 / 2);
        expect(result.metadata?.componentResultsNestedCopyEntries).toEqual({
          '0': [1],
          '4': [1],
        });
        expectReading(await aggregate([result]), 4, 1 / 2);
        expectReading(
          await aggregate([JSON.parse(JSON.stringify(result)) as GradingResult]),
          4,
          1 / 2,
        );
      }
      // Three owners of the shared list, serialized.
      {
        const result = await inner();
        const outer = await aggregate([{ ...result }, { ...result }, result], serialized);
        expectReading(outer, 6, 1 / 2);
        expect(outer.metadata?.componentResultsNestedCopyEntries).toEqual({
          '0': [1],
          '4': [1],
          '8': [1],
        });
      }
      // One owner live beside one serialized owner, either
      // way round: the expanded array still keeps its role.
      for (const serializedIndex of [0, 4]) {
        const result = await inner();
        const outer = await aggregate([{ ...result }, result], async (_scores, context) => {
          const returned = [...context!.componentResults!];
          returned[serializedIndex] = JSON.parse(JSON.stringify(returned[serializedIndex]));
          return { pass: true, score: 1, reason: 'custom scoring', componentResults: returned };
        });
        expectReading(outer, 4, 1 / 2);
        expect(outer.metadata?.componentResultsNestedCopyEntries).toEqual({
          '0': [1],
          '4': [1],
        });
      }
      // The role moves with the recorded entry when each
      // expanded owner list is reordered, filtered, or
      // extended the same way.
      for (const mutate of [
        (list: GradingResult[]) => list.reverse(),
        (list: GradingResult[]) => list.splice(2, 1),
        (list: GradingResult[]) => list.push(harmless()),
        (list: GradingResult[]) => {
          [list[1], list[2]] = [list[2], list[1]];
        },
      ]) {
        const result = await inner();
        const outer = await aggregate([{ ...result }, result], async (_scores, context) => {
          const returned = JSON.parse(JSON.stringify(context!.componentResults)) as GradingResult[];
          mutate(returned[0].componentResults!);
          mutate(returned[4].componentResults!);
          return { pass: true, score: 1, reason: 'custom scoring', componentResults: returned };
        });
        expectReading(outer, 4, 1 / 2);
      }
      // Only one expanded owner list changed, and owners
      // whose recorded roles come from a reloaded aggregate
      // rather than the in-process nested map.
      {
        const result = await inner();
        const outer = await aggregate([{ ...result }, result], async (_scores, context) => {
          const returned = JSON.parse(JSON.stringify(context!.componentResults)) as GradingResult[];
          returned[4].componentResults!.reverse();
          return { pass: true, score: 1, reason: 'custom scoring', componentResults: returned };
        });
        expectReading(outer, 4, 1 / 2);
        const reloaded = JSON.parse(JSON.stringify(await inner())) as GradingResult;
        expectReading(await aggregate([{ ...reloaded }, reloaded], serialized), 4, 1 / 2);
      }
      // An extra occurrence of the recorded copy past the
      // recorded count, added to each expanded owner list,
      // is a genuine addition at each owner.
      {
        const result = await inner();
        const outer = await aggregate([{ ...result }, result], async (_scores, context) => {
          const returned = JSON.parse(JSON.stringify(context!.componentResults)) as GradingResult[];
          for (const ownerIndex of [0, 4]) {
            const list = returned[ownerIndex].componentResults!;
            list.push(JSON.parse(JSON.stringify(list[1])) as GradingResult);
          }
          return { pass: true, score: 1, reason: 'custom scoring', componentResults: returned };
        });
        expectReading(outer, 6, 2 / 3);
        expect(outer.metadata?.componentResultsNestedCopyEntries).toEqual({
          '0': [1],
          '4': [1],
        });
      }
      // A standalone copy at the root beside its group, with
      // the shared owners serialized after it, reads the
      // same as the live return.
      {
        const result = await inner();
        const outer = await aggregate(
          [group([classifier('cat')]), result.componentResults![1], { ...result }, result],
          serialized,
        );
        expectReading(outer, 6, 2 / 3);
      }
      // Controls: distinct aggregates, the same owner twice,
      // and owners nested in wrappers all read four, live and
      // serialized; a standalone copy repeated in fresh
      // wrappers is still a genuine addition.
      expectReading(await aggregate([await inner(), await inner()], serialized), 4, 1 / 2);
      {
        const result = await inner();
        expectReading(await aggregate([result, result], serialized), 4, 1 / 2);
        const wrap = (entry: GradingResult): GradingResult => ({
          pass: true,
          score: 1,
          reason: 'wrapper ok',
          componentResults: [entry],
        });
        expectReading(await aggregate([wrap({ ...result }), wrap(result)], serialized), 4, 1 / 2);
        const copy = result.componentResults![1];
        expectReading(await aggregate([wrap(copy), wrap(copy), classifier('dog')]), 3, 2 / 3);
        expectReading(
          await aggregate([wrap(copy), wrap(copy), classifier('dog')], serialized),
          3,
          2 / 3,
        );
      }
    });

    it('5115094196 requires matching assertion context for sibling copy support', async () => {
      // A cat group holding an unannotated cat-predicting
      // child emits a leaf copy. A scorer dropping the group
      // and returning [copy, dogWrap([copy, child]), bad]
      // read three at 1 / 3: the child under the dog wrapper
      // was treated as support for the cat copy, so the
      // nested copy took the root occurrence allowance and
      // was suppressed against it, while serializing the
      // identical return read four at 1 / 2. Support now
      // requires the copy's own effective assertion.
      const child = (): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'cat child',
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      });
      const expectReading = (result: GradingResult, scored: number, accuracy: number): void => {
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary).toBeDefined();
          expect(summary!.scoredAssertions).toBe(scored);
          expect(summary!.accuracy).toBeCloseTo(accuracy);
        }
      };
      const run = async (wrapValue: string, serialize: boolean): Promise<GradingResult> => {
        const leaf = child();
        const group: GradingResult = {
          pass: true,
          score: 1,
          reason: 'cat group',
          assertion: { type: 'classifier', value: 'cat' },
          componentResults: [leaf],
        };
        // First aggregation emits the leaf copy beside the
        // group; the second scorer drops the group.
        await aggregate([group, classifier('dog')]);
        return aggregate([group, classifier('dog')], async (_scores, context) => {
          const copy = context!.componentResults![1];
          const wrap: GradingResult = {
            pass: wrapValue === 'cat',
            score: wrapValue === 'cat' ? 1 : 0,
            reason: `${wrapValue} wrap`,
            assertion: { type: 'classifier', value: wrapValue },
            componentResults: [copy, leaf],
          };
          const out = [copy, wrap, classifier('dog')];
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: serialize ? JSON.parse(JSON.stringify(out)) : out,
          };
        });
      };
      expectReading(await run('dog', false), 4, 1 / 2);
      expectReading(await run('dog', true), 4, 1 / 2);
      // Control: the same child under a cat wrapper is the
      // original beside its copy, so the nested copy skips
      // and the root occurrence counts.
      expectReading(await run('cat', false), 3, 2 / 3);
      expectReading(await run('cat', true), 3, 2 / 3);
    });

    it('5115094199 interns occurrence-state keys across inherited descendants', async () => {
      // Two thousand unannotated descendants inheriting a
      // 20,000-character javascript assertion serialized the
      // complete assertion-key pair on every provenance
      // visit: roughly 0.8 seconds for a 200 KB result.
      // Interned identifiers keep the state key small; the
      // reading is unchanged.
      const leaves = Array.from({ length: 2000 }, () => ({
        pass: true,
        score: 1,
        reason: 'leaf',
      }));
      const outer: GradingResult = {
        pass: true,
        score: 1,
        reason: 'outer',
        assertion: { type: 'javascript', value: 'x'.repeat(20000) },
        componentResults: [{ pass: true, score: 1, reason: 'inner', componentResults: leaves }],
      };
      const started = performance.now();
      const result = await aggregate([outer]);
      const elapsed = performance.now() - started;
      expect(result.componentResults).toHaveLength(2);
      expect(elapsed).toBeLessThan(400);
    });

    it('5115369795 starts promoted-path checks with the list inherited context', async () => {
      // A scorer labelling an unannotated distribution leaf
      // classifier: cat while retaining it beside an incorrect
      // sibling read one at 0: path validation started from
      // the root's new cat context, so the retained leaf
      // appeared to match and the surviving labelled root was
      // suppressed. The list inherits only the context from
      // above the promoted node, so root plus sibling read
      // two at 1 / 2, live and after persistence.
      const leaf: GradingResult = {
        pass: true,
        score: 1,
        reason: 'leaf',
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      };
      const result = await aggregate([leaf, classifier('dog')], async (_scores, context) => ({
        ...context!.componentResults![0],
        assertion: { type: 'classifier', value: 'cat' },
      }));
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
      // Control: selecting an annotated cat leaf is a true
      // promotion and still reads two at 1 / 2.
      const control = await aggregate(
        [classifier('cat'), classifier('dog')],
        async (_scores, context) => context!.componentResults![0],
      );
      const controlSummary = calculateGraderCalibration([{ gradingResult: control }]);
      expect(controlSummary!.scoredAssertions).toBe(2);
      expect(controlSummary!.accuracy).toBeCloseTo(1 / 2);
    });

    it('5115369808 refreshes selections using the promoted owner child context', async () => {
      // An unannotated promoted aggregate selecting a
      // distribution-only leaf, with a javascript assertion
      // supplied on its root, retained beneath a
      // classifier: cat parent: a no-op outer scorer
      // snapshotted the leaf under the inherited cat context,
      // but the refresh search started under the owner's
      // javascript context, missed it, and cleared the
      // promoted flag, reading one at 0 instead of two at
      // 1 / 2. The search now starts from the owner's child
      // context.
      const leaf: GradingResult = {
        pass: true,
        score: 1,
        reason: 'leaf',
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      };
      const inner = await aggregate([leaf, classifier('dog')], async (_scores, context) => ({
        ...context!.componentResults![0],
        assertion: { type: 'javascript', value: 'true' },
      }));
      const parent: GradingResult = {
        pass: true,
        score: 1,
        reason: 'cat parent',
        assertion: { type: 'classifier', value: 'cat' },
        componentResults: [inner],
      };
      const outer = await aggregate([parent], async (_scores, context) => ({
        pass: true,
        score: 1,
        reason: 'noop',
        componentResults: context!.componentResults,
      }));
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5115483405 uses child context when refreshing a returned promoted root', async () => {
      // A scorer labelling a distribution-only child
      // classifier: cat, retaining it and an incorrect
      // sibling, reports two at 1 / 2. A subsequent scorer
      // returning that aggregate unchanged as its verdict
      // read three at 2 / 3: the root refresh search started
      // in the root's cat context rather than the
      // snapshotted child's absent context, missed the
      // selection, and cleared the promoted flag, so the
      // child inherited cat beside the root. The search now
      // starts from the returned root's child context.
      const leaf: GradingResult = {
        pass: true,
        score: 1,
        reason: 'leaf',
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      };
      const inner = await aggregate([leaf, classifier('dog')], async (_scores, context) => ({
        ...context!.componentResults![0],
        assertion: { type: 'classifier', value: 'cat' },
      }));
      for (const input of [inner, JSON.parse(JSON.stringify(inner)) as GradingResult]) {
        const outer = await aggregate(
          [input],
          async (_scores, context) => context!.componentResults![0],
        );
        for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(2);
          expect(summary!.accuracy).toBeCloseTo(1 / 2);
        }
      }
    });

    it('5115573160 requires a classifier context before suppressing a promoted root', async () => {
      // Promoting an unannotated distribution leaf from a
      // javascript-annotated group as classifier: cat read
      // one at 0: the fallback treated the leaf's inherited
      // javascript assertion as proof it was already counted,
      // although the summary traversal ignores it. Only a
      // classifier context suppresses the root; labelled root
      // plus incorrect sibling read two at 1 / 2.
      const leaf: GradingResult = {
        pass: true,
        score: 1,
        reason: 'leaf',
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      };
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'js group',
        assertion: { type: 'javascript', value: 'true' },
        componentResults: [leaf],
      };
      const result = await aggregate([group, classifier('dog')], async () => ({
        ...leaf,
        assertion: { type: 'classifier', value: 'cat' },
      }));
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5115573163 includes child context in promoted-selection keys', async () => {
      // A promoted aggregate retained bare and inside a
      // classifier: dog wrapper through a no-op outer scorer
      // read five at 2 / 5 instead of four at 1 / 4: both
      // occurrences shared one owner assertion key although
      // their children inherit different contexts, so the
      // second snapshot was dropped. Selection keys now
      // carry owner plus child context.
      const leaf: GradingResult = {
        pass: true,
        score: 1,
        reason: 'leaf',
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      };
      const promoted = await aggregate([leaf, classifier('dog')], async (_scores, context) => ({
        ...context!.componentResults![0],
        assertion: { type: 'classifier', value: 'cat' },
      }));
      const wrap: GradingResult = {
        pass: false,
        score: 0,
        reason: 'dog wrap',
        assertion: { type: 'classifier', value: 'dog' },
        componentResults: [promoted],
      };
      const outer = await aggregate([promoted, wrap], async (_scores, context) => ({
        pass: true,
        score: 1,
        reason: 'noop',
        componentResults: context!.componentResults,
      }));
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(4);
        expect(summary!.accuracy).toBeCloseTo(1 / 4);
      }
    });

    it('5115573165 invalidates external promoted paths before reparenting their owner', async () => {
      // An aggregate selecting the first of two identical
      // correct classifiers acquires promotedComponentPath
      // [-1, 1] when an outer scorer removes the selected
      // child but retains its emitted copy. Passing only
      // that embedded aggregate, with an incorrect sibling,
      // to a subsequent aggregation read two at 1 / 2
      // instead of three at 2 / 3: the external path
      // resolved to the independent twin's flattened copy
      // and suppressed the surviving verdict against the
      // wrong execution. Such a promotion is cleared before
      // the new list is retained.
      const inner = await aggregate(
        [classifier('cat'), classifier('cat')],
        async (_scores, context) => context!.componentResults![0],
      );
      const outer = await aggregate([inner], async (_scores, context) => {
        const received = context!.componentResults!;
        const embedded = {
          ...received[0],
          componentResults: [received[0].componentResults![1]],
        };
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [embedded, received[1]],
        };
      });
      const detached = await aggregate([outer.componentResults![0], classifier('dog')]);
      for (const candidate of [detached, JSON.parse(JSON.stringify(detached))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5115667419 requires an expected label before suppressing a promoted root', async () => {
      const leaf: GradingResult = {
        pass: true,
        score: 1,
        reason: 'leaf',
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      };
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group',
        assertion: { type: 'classifier' },
        componentResults: [leaf],
      };
      const result = await aggregate([group, classifier('dog')], async () => ({
        ...leaf,
        assertion: { type: 'classifier', value: 'cat' },
      }));
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5115667421 matches assertion contexts when reserving original clone claims', async () => {
      const leaf: GradingResult = {
        pass: true,
        score: 1,
        reason: 'a',
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      };
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'cat group',
        assertion: { type: 'classifier', value: 'cat' },
        componentResults: [leaf],
      };
      for (const serialize of [true, false]) {
        const result = await aggregate([group, classifier('dog')], async (_scores, context) => {
          const copy = context!.componentResults![1];
          const wrap = (value: string): GradingResult => ({
            pass: value === 'cat',
            score: value === 'cat' ? 1 : 0,
            reason: `${value} wrap`,
            assertion: { type: 'classifier', value },
            componentResults: [copy, leaf],
          });
          const out = [wrap('dog'), wrap('cat'), classifier('dog')];
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: serialize ? JSON.parse(JSON.stringify(out)) : out,
          };
        });
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(4);
          expect(summary!.accuracy).toBeCloseTo(1 / 2);
        }
      }
    });

    it('5115667422 rejects external promotion paths that cross skipped copies', async () => {
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group',
        componentResults: [classifier('cat')],
      };
      const inner = await aggregate(
        [group, classifier('dog')],
        async (_scores, context) => context!.componentResults![0].componentResults![0],
      );
      const outer = await aggregate([inner], async (_scores, context) => {
        const received = context!.componentResults!;
        const embedded = { ...received[0], componentResults: [] };
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [embedded, received[1]],
        };
      });
      const embedded: GradingResult = {
        ...outer.componentResults![0],
        componentResults: [
          {
            pass: true,
            score: 1,
            reason: 'group',
            componentResults: [classifier('cat')],
          },
        ],
      };
      const detached = await aggregate([embedded, classifier('dog')]);
      for (const candidate of [detached, JSON.parse(JSON.stringify(detached))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5115771940 revalidates detached promotions when no copies are emitted', async () => {
      const inner = await aggregate(
        [classifier('cat'), classifier('cat')],
        async (_scores, context) => context!.componentResults![0],
      );
      const outer = await aggregate([inner], async (_scores, context) => {
        const received = context!.componentResults!;
        const embedded = { ...received[0], componentResults: [] };
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [embedded, received[1]],
        };
      });
      const detached = await aggregate([
        outer.componentResults![0],
        classifier('cat'),
        classifier('dog'),
      ]);
      for (const candidate of [detached, JSON.parse(JSON.stringify(detached))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
    });

    it('5115771942 keys promoted aliases by the effective expected label', async () => {
      const leaf: GradingResult = {
        pass: true,
        score: 1,
        reason: 'leaf',
        assertion: { type: 'classifier', value: '{{label}}' },
        metadata: {
          classification: { cat: 0.8, dog: 0.2 },
          renderedAssertionValue: 'cat',
        },
      };
      const result = await aggregate([leaf, classifier('dog')], async (_scores, context) => ({
        ...context!.componentResults![0],
        assertion: { type: 'classifier', value: 'cat' },
      }));
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5115864084 retains valid external selections during unscored reaggregation', async () => {
      const leaf = classifier('cat');
      const inner = await aggregate(
        [leaf, classifier('cat')],
        async (_scores, context) => context!.componentResults![0],
      );
      const outer = await aggregate([inner], async (_scores, context) => {
        const received = context!.componentResults!;
        const promoted = { ...received[0], componentResults: [] };
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [promoted, leaf, classifier('dog')],
        };
      });
      const reaggregated = await aggregate(outer.componentResults!);
      for (const candidate of [reaggregated, JSON.parse(JSON.stringify(reaggregated))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5115864089 shares ancestor frames instead of copying them for every child', async () => {
      const leaf: GradingResult = {
        pass: true,
        score: 1,
        reason: 'leaf',
        assertion: { type: 'contains', value: 'x' },
      };
      let node: GradingResult = {
        pass: true,
        score: 1,
        reason: 'level',
        componentResults: [leaf],
      };
      for (let level = 0; level < 1000; level++) {
        node = {
          pass: true,
          score: 1,
          reason: 'level',
          componentResults: [node, ...Array.from({ length: 40 }, () => leaf)],
        };
      }
      const started = performance.now();
      const result = await aggregate([node]);
      expect(result.componentResults).toHaveLength(42);
      expect(performance.now() - started).toBeLessThan(600);
    });

    it('5115953277 considers the returned root when refreshing promoted selections', async () => {
      const leaf = classifier('cat');
      const promoted = await aggregate(
        [leaf, classifier('dog')],
        async (_scores, context) => context!.componentResults![0],
      );
      const outer = await aggregate([promoted], async (_scores, context) => {
        const received = context!.componentResults!;
        const owner = received[0];
        owner.componentResults = [owner.componentResults![1]];
        return { ...received[1], componentResults: [owner] };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5115953281 preserves child assertion context after a selection is removed', async () => {
      const unannotated: GradingResult = {
        pass: true,
        score: 1,
        reason: 'b',
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      };
      const promoted = await aggregate(
        [classifier('cat'), unannotated],
        async (_scores, context) => context!.componentResults![0],
      );
      const outer = await aggregate([promoted, classifier('dog')], async (_scores, context) => {
        const received = context!.componentResults!;
        const owner = { ...received[0], componentResults: [unannotated] };
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [owner, classifier('dog')],
        };
      });
      for (const candidate of [outer, JSON.parse(JSON.stringify(outer))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5115954405 caps original-support reservations by each list copy demand', async () => {
      const leaf = classifier('cat');
      const group = (reason: string): GradingResult => ({
        pass: true,
        score: 1,
        reason,
        componentResults: [leaf],
      });
      for (const serialize of [true, false]) {
        const result = await aggregate(
          [group('g1'), group('g2'), classifier('dog')],
          async (_scores, context) => {
            const received = context!.componentResults!;
            const wrap = (children: GradingResult[]): GradingResult => ({
              pass: true,
              score: 1,
              reason: 'wrap',
              componentResults: children,
            });
            const out = [
              wrap([leaf, leaf, received[1]]),
              wrap([received[3], leaf]),
              classifier('dog'),
            ];
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: serialize ? JSON.parse(JSON.stringify(out)) : out,
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(4);
          expect(summary!.accuracy).toBeCloseTo(3 / 4);
        }
      }
    });

    it('5115954408 caches object-valued assertion keys within each traversal phase', async () => {
      const schema = {
        type: 'object',
        properties: Object.fromEntries(
          Array.from({ length: 2000 }, (_, index) => [
            `f${index}`,
            { type: 'string', description: 'x'.repeat(20) },
          ]),
        ),
      };
      const leaves = Array.from({ length: 800 }, () => ({
        pass: true,
        score: 1,
        reason: 'leaf',
      }));
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group',
        assertion: { type: 'is-json', value: schema },
        componentResults: [{ pass: true, score: 1, reason: 'inner', componentResults: leaves }],
      };
      const started = performance.now();
      const result = await aggregate([group]);
      expect(result.componentResults).toHaveLength(2);
      expect(performance.now() - started).toBeLessThan(600);
    });

    it('5116043361 honors saved child context when emitting flattened copies', async () => {
      const unannotated: GradingResult = {
        pass: true,
        score: 1,
        reason: 'b',
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      };
      const promoted = await aggregate(
        [classifier('cat'), unannotated],
        async (_scores, context) => context!.componentResults![0],
      );
      const outer = await aggregate([promoted, classifier('dog')], async (_scores, context) => {
        const owner = { ...context!.componentResults![0], componentResults: [unannotated] };
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [owner, classifier('dog')],
        };
      });
      const reaggregated = await aggregate([outer.componentResults![0], classifier('dog')]);
      for (const candidate of [reaggregated, JSON.parse(JSON.stringify(reaggregated))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5116043365 preserves external selection support across JSON reloads', async () => {
      const leaf = classifier('cat');
      const inner = await aggregate(
        [leaf, classifier('cat')],
        async (_scores, context) => context!.componentResults![0],
      );
      const outer = await aggregate([inner], async (_scores, context) => {
        const promoted = { ...context!.componentResults![0], componentResults: [] };
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [promoted, leaf, classifier('dog')],
        };
      });
      for (const inputs of [
        outer.componentResults!,
        JSON.parse(JSON.stringify(outer.componentResults)) as GradingResult[],
      ]) {
        const reaggregated = await aggregate(inputs);
        for (const candidate of [reaggregated, JSON.parse(JSON.stringify(reaggregated))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(2);
          expect(summary!.accuracy).toBeCloseTo(1 / 2);
        }
      }
    });

    it('5116043366 compares effective labels when matching flattened copy origins', async () => {
      const leaf: GradingResult = {
        pass: true,
        score: 1,
        reason: 'leaf',
        assertion: { type: 'classifier', value: '{{label}}' },
        metadata: {
          classification: { cat: 0.8, dog: 0.2 },
          renderedAssertionValue: 'cat',
        },
      };
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group',
        componentResults: [leaf],
      };
      const result = await aggregate([group, classifier('dog')], async (_scores, context) => {
        leaf.assertion = { type: 'classifier', value: 'cat' };
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: context!.componentResults,
        };
      });
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5116142273 ignores redundant rendered-label presence in promoted identity', async () => {
      const leaf: GradingResult = {
        pass: true,
        score: 1,
        reason: 'leaf',
        assertion: { type: 'classifier', value: '{{label}}' },
        metadata: {
          classification: { cat: 0.8, dog: 0.2 },
          renderedAssertionValue: 'cat',
        },
      };
      const result = await aggregate([leaf, classifier('dog')], async (_scores, context) => {
        const clone = {
          ...context!.componentResults![0],
          assertion: { type: 'classifier' as const, value: 'cat' },
          metadata: { ...context!.componentResults![0].metadata },
        };
        delete clone.metadata.renderedAssertionValue;
        return clone;
      });
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5116142277 rebases external promotion paths for nested owners', async () => {
      const leaf = classifier('cat');
      const inner = await aggregate(
        [leaf, classifier('cat')],
        async (_scores, context) => context!.componentResults![0],
      );
      const outer = await aggregate([inner], async (_scores, context) => {
        const promoted = { ...context!.componentResults![0], componentResults: [] };
        const wrap: GradingResult = {
          pass: true,
          score: 1,
          reason: 'wrap',
          componentResults: [promoted],
        };
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [wrap, leaf, classifier('dog')],
        };
      });
      const reaggregated = await aggregate(outer.componentResults!);
      for (const candidate of [reaggregated, JSON.parse(JSON.stringify(reaggregated))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5116142277 rebase leaves inputs unchanged on repeat and frozen inputs', async () => {
      const leaf = classifier('cat');
      const inner = await aggregate(
        [leaf, classifier('cat')],
        async (_scores, context) => context!.componentResults![0],
      );
      const outer = await aggregate([inner], async (_scores, context) => {
        const promoted = { ...context!.componentResults![0], componentResults: [] };
        const wrap: GradingResult = {
          pass: true,
          score: 1,
          reason: 'wrap',
          componentResults: [promoted],
        };
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [wrap, leaf, classifier('dog')],
        };
      });
      const inputs = outer.componentResults!;
      const snapshot = JSON.stringify(inputs);
      for (let attempt = 0; attempt < 2; attempt++) {
        const reaggregated = await aggregate(inputs);
        const summary = calculateGraderCalibration([{ gradingResult: reaggregated }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
        expect(JSON.stringify(inputs)).toBe(snapshot);
      }
      const frozen = JSON.parse(snapshot) as GradingResult[];
      const freezeDeep = (value: unknown): void => {
        if (value && typeof value === 'object') {
          Object.values(value).forEach(freezeDeep);
          Object.freeze(value);
        }
      };
      freezeDeep(frozen);
      const reaggregated = await aggregate(frozen);
      const summary = calculateGraderCalibration([{ gradingResult: reaggregated }]);
      expect(summary!.scoredAssertions).toBe(2);
      expect(summary!.accuracy).toBeCloseTo(1 / 2);
    });

    it('5116142273 keeps templated classifiers with different rendered labels distinct', async () => {
      const templated = (rendered: string): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'templated',
        assertion: { type: 'classifier', value: '{{label}}' },
        metadata: {
          classification: { cat: 0.8, dog: 0.2 },
          renderedAssertionValue: rendered,
        },
      });
      const result = await aggregate([templated('cat'), templated('dog')]);
      const summary = calculateGraderCalibration([{ gradingResult: result }]);
      expect(summary!.scoredAssertions).toBe(2);
    });

    it('5116142281 coordinates stamp claims across supported copy occurrences', async () => {
      const leaf = classifier('cat');
      const group = (reason: string): GradingResult => ({
        pass: true,
        score: 1,
        reason,
        componentResults: [leaf],
      });
      for (const serialize of [true, false]) {
        const result = await aggregate(
          [group('g1'), group('g2'), classifier('dog')],
          async (_scores, context) => {
            const received = context!.componentResults!;
            const wrap: GradingResult = {
              pass: true,
              score: 1,
              reason: 'wrap',
              componentResults: [received[3], leaf, received[1]],
            };
            const out = [received[3], leaf, wrap, classifier('dog')];
            return {
              pass: true,
              score: 1,
              reason: 'custom scoring',
              componentResults: serialize ? JSON.parse(JSON.stringify(out)) : out,
            };
          },
        );
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(4);
          expect(summary!.accuracy).toBeCloseTo(3 / 4);
        }
      }
    });

    it('5116394664 requires provenance before matching a fresh returned root', async () => {
      for (const mode of ['fresh', 'emitted', 'serialized'] as const) {
        const leaf = classifier('cat');
        const inner = await aggregate(
          [leaf, classifier('dog')],
          async (_scores, context) => context!.componentResults![0],
        );
        const result = await aggregate([inner], async (_scores, context) => {
          const owner = { ...context!.componentResults![0], componentResults: [classifier('dog')] };
          if (mode === 'fresh') {
            return { ...classifier('cat'), componentResults: [owner] };
          }
          const copy = context!.componentResults!.find(
            (entry) => entry !== context!.componentResults![0] && entry.reason === 'cat',
          )!;
          const root = { ...copy, componentResults: [owner] };
          return mode === 'serialized' ? JSON.parse(JSON.stringify(root)) : root;
        });
        const expected = mode === 'fresh' ? [3, 2 / 3] : [2, 1 / 2];
        for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(expected[0]);
          expect(summary!.accuracy).toBeCloseTo(expected[1]);
        }
      }
    });

    it('5116394668 reuses terminal provenance across multiple promoted owners', async () => {
      const leaf = classifier('cat');
      const inners: GradingResult[] = [];
      for (let i = 0; i < 3; i++) {
        inners.push(
          await aggregate(
            [leaf, classifier('dog')],
            async (_scores, context) => context!.componentResults![0],
          ),
        );
      }
      const outer = await aggregate(inners, async (_scores, context) => ({
        pass: true,
        score: 1,
        reason: 'custom scoring',
        componentResults: [
          ...context!
            .componentResults!.filter((entry) => entry.metadata?.promotedComponentResult === true)
            .slice(0, 3)
            .map((owner) => ({
              ...owner,
              componentResults: [],
            })),
          leaf,
          classifier('dog'),
        ],
      }));
      for (const inputs of [
        outer.componentResults!,
        JSON.parse(JSON.stringify(outer.componentResults!)) as GradingResult[],
      ]) {
        const reaggregated = await aggregate(inputs);
        for (const candidate of [reaggregated, JSON.parse(JSON.stringify(reaggregated))]) {
          const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
          expect(summary!.scoredAssertions).toBe(2);
          expect(summary!.accuracy).toBeCloseTo(1 / 2);
        }
      }
    });

    it('5116394674 carries incoming copy roles into unscored aggregation', async () => {
      const leaf = classifier('cat');
      const group = (reason: string): GradingResult => ({
        pass: true,
        score: 1,
        reason,
        componentResults: [leaf],
      });
      const lifted = await aggregate(
        [group('g1'), group('g2'), classifier('dog')],
        async (_s, context) => {
          const copies = context!.componentResults!.filter(
            (entry) => entry !== leaf && entry.reason === 'pass' && !entry.componentResults,
          );
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [leaf, ...copies, classifier('dog')],
          };
        },
      );
      const reaggregated = await aggregate(lifted.componentResults!);
      expect(reaggregated.metadata?.componentResultsCopyEntries).toEqual([2]);
      for (const candidate of [reaggregated, JSON.parse(JSON.stringify(reaggregated))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(2 / 3);
      }
      const single = await aggregate([group('g1'), classifier('dog')], async (_s, context) => {
        const copy = context!.componentResults!.find(
          (entry) => entry !== leaf && entry.reason === 'pass' && !entry.componentResults,
        )!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [leaf, copy],
        };
      });
      const wrap: GradingResult = {
        pass: true,
        score: 1,
        reason: 'wrap',
        componentResults: single.componentResults,
      };
      const nested = await aggregate([wrap, classifier('dog')]);
      for (const candidate of [nested, JSON.parse(JSON.stringify(nested))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5116394675 ignores redundant rendered metadata in copy-context keys', async () => {
      const leaf: GradingResult = {
        pass: true,
        score: 1,
        reason: 'leaf',
        assertion: { type: 'classifier', value: '{{label}}' },
        metadata: {
          classification: { cat: 0.8, dog: 0.2 },
          renderedAssertionValue: 'cat',
        },
      };
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group',
        componentResults: [leaf],
      };
      const result = await aggregate([group, classifier('dog')], async (_s, context) => {
        leaf.assertion = { type: 'classifier', value: 'cat' };
        delete leaf.metadata!.renderedAssertionValue;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: context!.componentResults,
        };
      });
      expect(result.metadata?.componentResultsCopyEntries).toEqual([1]);
      const reaggregated = await aggregate(result.componentResults!);
      for (const candidate of [result, reaggregated, JSON.parse(JSON.stringify(reaggregated))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5116394675 keeps templated classifiers rendering different labels distinct', async () => {
      const templated = (label: string, pass: boolean): GradingResult => ({
        pass,
        score: pass ? 1 : 0,
        reason: label,
        assertion: { type: 'classifier', value: '{{label}}' },
        metadata: {
          classification: { cat: 0.8, dog: 0.2 },
          renderedAssertionValue: label,
        },
      });
      const group = (leaf: GradingResult): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'group',
        componentResults: [leaf],
      });
      const result = await aggregate([
        group(templated('cat', true)),
        group(templated('dog', false)),
      ]);
      for (const candidate of [result, JSON.parse(JSON.stringify(result))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });

    it('5116725358 keys incoming-copy skips by assertion context', async () => {
      const shared: GradingResult = {
        pass: true,
        score: 1,
        reason: 'a',
        metadata: { classification: { cat: 0.8, dog: 0.2 } },
      };
      const group = (label: string): GradingResult => ({
        pass: label === 'cat',
        score: label === 'cat' ? 1 : 0,
        reason: `g-${label}`,
        assertion: { type: 'classifier', value: label },
        componentResults: [shared],
      });
      const first = await aggregate(
        [group('cat'), group('dog'), classifier('dog')],
        async (_s, context) => {
          const copies = context!.componentResults!.filter(
            (entry) => entry !== shared && !entry.componentResults && entry.reason === 'a',
          );
          shared.assertion = { type: 'classifier', value: 'cat' };
          return {
            pass: true,
            score: 1,
            reason: 'custom scoring',
            componentResults: [shared, ...copies, classifier('dog')],
          };
        },
      );
      expect(first.metadata?.componentResultsCopyEntries).toEqual([1]);
      const reaggregated = await aggregate(first.componentResults!);
      expect(reaggregated.metadata?.componentResultsCopyEntries).toEqual([1]);
      for (const candidate of [first, reaggregated, JSON.parse(JSON.stringify(reaggregated))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(3);
        expect(summary!.accuracy).toBeCloseTo(1 / 3);
      }
    });

    it('5116725362 clones nested holders before clearing promotion metadata', async () => {
      const selected = classifier('cat');
      const inner = await aggregate(
        [selected, classifier('dog')],
        async (_s, context) => context!.componentResults![0],
      );
      const outer = await aggregate([inner, selected, classifier('dog')], async (_s, context) => {
        const promoted = context!.componentResults!.find(
          (entry) => entry.metadata?.promotedComponentResult === true,
        )!;
        const wrap: GradingResult = {
          pass: true,
          score: 1,
          reason: 'wrap',
          componentResults: [{ ...promoted, componentResults: [] }],
        };
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [wrap, selected, classifier('dog')],
        };
      });
      const wrap = outer.componentResults!.find((entry) => entry.reason === 'wrap')!;
      Object.freeze(wrap.componentResults);
      const snapshot = JSON.stringify(outer);
      const childBefore = wrap.componentResults![0];
      const reaggregated = await aggregate([wrap]);
      const summary = calculateGraderCalibration([{ gradingResult: reaggregated }]);
      expect(summary!.scoredAssertions).toBe(1);
      expect(summary!.accuracy).toBe(1);
      expect(JSON.stringify(outer)).toBe(snapshot);
      expect(wrap.componentResults![0]).toBe(childBefore);
      expect(childBefore.metadata?.promotedComponentPath).toEqual([-1, -1, 1]);
      const original = calculateGraderCalibration([
        { gradingResult: JSON.parse(JSON.stringify(outer)) },
      ]);
      expect(original!.scoredAssertions).toBe(2);
      expect(original!.accuracy).toBeCloseTo(1 / 2);
    });

    it('5116394674 carries incoming copy roles through two nested holders', async () => {
      const leaf = classifier('cat');
      const group: GradingResult = {
        pass: true,
        score: 1,
        reason: 'group',
        componentResults: [leaf],
      };
      const single = await aggregate([group, classifier('dog')], async (_s, context) => {
        const copy = context!.componentResults!.find(
          (entry) => entry !== leaf && entry.reason === 'pass' && !entry.componentResults,
        )!;
        return {
          pass: true,
          score: 1,
          reason: 'custom scoring',
          componentResults: [leaf, copy],
        };
      });
      const wrap = (inner: GradingResult[]): GradingResult => ({
        pass: true,
        score: 1,
        reason: 'wrap',
        componentResults: inner,
      });
      const nested = await aggregate([wrap([wrap(single.componentResults!)]), classifier('dog')]);
      for (const candidate of [nested, JSON.parse(JSON.stringify(nested))]) {
        const summary = calculateGraderCalibration([{ gradingResult: candidate }]);
        expect(summary!.scoredAssertions).toBe(2);
        expect(summary!.accuracy).toBeCloseTo(1 / 2);
      }
    });
  });
});

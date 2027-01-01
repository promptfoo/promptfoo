import { describe, expect, it } from 'vitest';
import { accumulateNamedMetrics, backfillNamedScoreWeights } from '../../src/util/namedMetrics';

import type { GradingResult } from '../../src/types/index';
import type { NamedMetricAccumulator } from '../../src/util/namedMetrics';

const component = (metric?: string): GradingResult => ({
  pass: true,
  score: 1,
  reason: 'passed',
  assertion: { type: 'equals', value: 'ok', metric },
});

const empty = (): NamedMetricAccumulator => ({ namedScores: {}, namedScoresCount: {} });

describe('accumulateNamedMetrics', () => {
  it('keeps weighted totals, rendered assertion counts, zero weights and custom metrics', () => {
    const accumulator = empty();
    accumulateNamedMetrics(accumulator, {
      namedScores: { Accuracy: 0.75, Ignored: 0.5, custom: 0.25 },
      gradingResult: {
        ...component(),
        namedScoreWeights: { Accuracy: 4, Ignored: 0 },
        componentResults: [
          component('{{category}}'),
          component('Accuracy'),
          component('Ignored'),
          component(),
        ],
      },
      testVars: { category: 'Accuracy' },
    });
    expect(accumulator).toEqual({
      namedScores: { Accuracy: 3, Ignored: 0, custom: 0.25 },
      namedScoresCount: { Accuracy: 2, Ignored: 1, custom: 1 },
      namedScoreWeights: { Accuracy: 4, Ignored: 0, custom: 1 },
    });
  });

  it.each(['iterator', 'hole'])('counts indexed grades after custom scoring (%s)', (change) => {
    const componentResults = [component('Quality'), component('Quality')];
    if (change === 'iterator') {
      componentResults[Symbol.iterator] = () => [].values();
    } else {
      componentResults.length += 1;
    }
    const accumulator = empty();
    accumulateNamedMetrics(accumulator, {
      namedScores: { Quality: 1 },
      gradingResult: { ...component(), componentResults },
    });
    expect(accumulator.namedScoresCount).toEqual({ Quality: 2 });
  });

  it('counts each row with its own variables and preserves legacy unweighted sums', () => {
    const accumulator = empty();
    const gradingResult = {
      ...component(),
      componentResults: [component('{{category}}'), component('Accuracy')],
    };
    accumulateNamedMetrics(accumulator, {
      namedScores: { Accuracy: 1.5 },
      gradingResult,
      testVars: { category: 'Accuracy' },
    });
    accumulateNamedMetrics(accumulator, {
      namedScores: { Accuracy: 0.5, Completeness: 1 },
      gradingResult,
      testVars: { category: 'Completeness' },
    });
    expect(accumulator).toEqual({
      namedScores: { Accuracy: 2, Completeness: 1 },
      namedScoresCount: { Accuracy: 3, Completeness: 1 },
      namedScoreWeights: { Accuracy: 3, Completeness: 1 },
    });
  });

  it('keeps prototype names as numeric metrics when restoring a saved row', () => {
    const namedScores = { constructor: 1, toString: 1, ['__proto__']: 1 };
    const accumulator = empty();
    accumulateNamedMetrics(accumulator, { namedScores, gradingResult: null });
    expect(accumulator.namedScores).toEqual(namedScores);
    const saved = JSON.parse(JSON.stringify(accumulator));
    delete saved.namedScoreWeights;
    backfillNamedScoreWeights(saved);
    accumulateNamedMetrics(saved, { namedScores, gradingResult: null });
    const totals = { constructor: 2, toString: 2, ['__proto__']: 2 };
    expect(saved).toEqual({
      namedScores: totals,
      namedScoresCount: totals,
      namedScoreWeights: totals,
    });
  });

  it('leaves an empty row unchanged and counts ungraded named scores once', () => {
    const accumulator = empty();
    accumulateNamedMetrics(accumulator, { namedScores: {}, gradingResult: null });
    expect(accumulator).toEqual(empty());
    accumulateNamedMetrics(accumulator, {
      namedScores: { imported: 0.5 },
      gradingResult: undefined,
    });
    expect(accumulator).toEqual({
      namedScores: { imported: 0.5 },
      namedScoresCount: { imported: 1 },
      namedScoreWeights: { imported: 1 },
    });
  });
});

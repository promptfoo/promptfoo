import { expect, it } from 'vitest';
import { selectMaxScore } from '../../src/matchers/comparison';

import type { Assertion, GradingResult } from '../../src/types';

const unavailable = { unavailable: true };
const grade = (type: Assertion['type'], score: number): GradingResult => ({
  pass: true,
  score,
  reason: 'ok',
  assertion: { type },
});
const target = (...componentResults: GradingResult[]) => ({ gradingResult: { componentResults } });
const candidate = (score: number) => target(grade('contains', score));
function rank(targets: Parameters<typeof selectMaxScore>[1], value?: Assertion['value']) {
  return selectMaxScore(
    targets.map(() => ''),
    targets,
    { type: 'max-score', value },
  );
}
it.each([
  {
    name: 'unavailable target and negative score',
    targets: [unavailable, candidate(-1)],
    winner: 1,
  },
  { name: 'only unavailable targets', targets: [unavailable, unavailable], winner: -1 },
  {
    name: 'tie behind a lower score',
    targets: [candidate(-1), candidate(0), candidate(0)],
    winner: 1,
  },
  {
    name: 'negative scores below an explicit zero threshold',
    targets: [candidate(-2), candidate(-1)],
    threshold: 0,
    winner: -1,
  },
  {
    name: 'zero at an explicit zero threshold',
    targets: [candidate(-1), candidate(0)],
    threshold: 0,
    winner: 1,
  },
])('ranks $name', async ({ targets, threshold, winner }) => {
  const results = await rank(targets, { threshold });
  expect(results).toHaveLength(targets.length);
  results.forEach((result, index) =>
    expect(result).toMatchObject(
      index === winner ? { pass: true, score: 1 } : { pass: false, score: 0 },
    ),
  );
});
it.each(['average', 'sum'])(
  'keeps the first candidate when %s terms are permuted',
  async (method) => {
    const scores = [0.3, 0.2, 0.1].map((score) => grade('javascript', score));
    const reverse = scores.slice().reverse();
    const result = await rank([target(...scores), target(...reverse)], { method });
    expect(result.map((r) => r.pass)).toEqual([true, false]);
    expect(result[0].namedScores?.maxScore).toBe(result[1].namedScores?.maxScore);
  },
);

it('keeps equal scores at the cutoff when their weights are fractional', async () => {
  const result = await rank([target(grade('contains', 0.1), grade('equals', 0.1)), candidate(0)], {
    threshold: 0.1,
    weights: { contains: 0.7, equals: 0.3 },
  });
  expect(result[0]).toMatchObject({ pass: true, namedScores: { maxScore: 0.1 } });
});

it('preserves the contribution between cancelling signed scores', async () => {
  const scores = [1e16, 1, -1e16].map((score) => grade('javascript', score));
  const result = await rank([target(...scores), candidate(0.4)]);
  expect(result[0]).toMatchObject({ pass: false, namedScores: { maxScore: 1 / 3 } });
  expect(result[1].pass).toBe(true);
});

it('keeps an inclusive mean cutoff without treating a smaller score as equal', async () => {
  const atCutoff = target(...[0.7, 0.7, 0.7].map((score) => grade('javascript', score)));
  const result = await rank([candidate(0.7 - Number.EPSILON), atCutoff], { threshold: 0.7 });
  expect(result.map((r) => r.pass)).toEqual([false, true]);
  expect(result[1].namedScores?.maxScore).toBe(0.7);
});

it('uses only ordinary assertions and accounts for explicit zero weights, weighted mean and sum', async () => {
  const candidates = [
    target(
      grade('equals', 1),
      grade('contains', 0.5),
      grade('regex', 100),
      grade('max-score', 100),
      grade('select-best', 100),
    ),
    candidate(0.9),
  ];
  const weights = { equals: 3, regex: 0 };
  const mean = await rank(candidates, { weights });
  expect(mean[0]).toMatchObject({
    pass: false,
    reason: expect.stringMatching(/0\.875.*max.*0\.9/),
    namedScores: { maxScore: 0.875, assertionCount: 3, totalWeight: 4 },
  });
  expect(mean[1]).toMatchObject({
    pass: true,
    reason: expect.stringMatching(/highest.*0\.9/),
    namedScores: { maxScore: 0.9, assertionCount: 1, totalWeight: 1 },
  });
  const sum = await rank(candidates, { weights, method: 'sum' });
  expect(sum[0]).toMatchObject({ pass: true, namedScores: { maxScore: 3.5 } });
  expect(sum[1].pass).toBe(false);
  const tooHigh = await rank(candidates, { weights, threshold: 0.95 });
  expect(tooHigh[1]).toMatchObject({
    pass: false,
    reason: expect.stringContaining('below threshold 0.95'),
  });
});
it('requires two candidates and a meaningful score for each available target', async () => {
  await expect(rank([candidate(1)])).rejects.toThrow(/at least two/);
  await expect(
    rank([candidate(1), target(grade('select-best', 1), grade('max-score', 1))]),
  ).rejects.toThrow(/at least one other assertion/);
});

it.each(['2', true, null, NaN, Infinity, {}])(
  'rejects invalid weight %j even if all targets failed',
  async (weight) => {
    await expect(
      rank([unavailable, unavailable], { weights: { contains: weight } }),
    ).rejects.toThrow('weight for "contains" must be a finite number');
  },
);

it.each([{ weights: null }, { weights: [] }, { weights: false }, { weights: 'bad' }])(
  'rejects invalid weight map %j',
  async (value) => {
    await expect(rank([candidate(1), candidate(0)], value)).rejects.toThrow(
      'weights must be an object',
    );
  },
);

it.each(['average', 'sum'])('retains fractional and zero weights with %s', async (method) => {
  const result = await rank(
    [
      target(grade('contains', 1), grade('equals', 0)),
      target(grade('contains', 0), grade('equals', 1)),
    ],
    { method, weights: { contains: 0.5, equals: 0 } },
  );
  expect(result.map((r) => r.pass)).toEqual([true, false]);
  expect(result[0].namedScores).toMatchObject({
    maxScore: method === 'average' ? 1 : 0.5,
    totalWeight: 0.5,
  });
});

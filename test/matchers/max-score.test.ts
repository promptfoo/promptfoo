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

it('preserves the mean of equal scores at an inclusive cutoff', async () => {
  const repeated = (score: number) => target(...Array(3).fill(grade('javascript', score)));
  const result = await rank([repeated(0.7), candidate(0.7)], { threshold: 0.7 });
  expect(result.map((r) => r.pass)).toEqual([true, false]);
  expect(result[0].namedScores?.maxScore).toBe(0.7);

  // A naive average rounds three 0.1s up to the next representable number.
  const below = await rank([repeated(0.1), candidate(0)], { threshold: 0.10000000000000002 });
  expect(below.map((r) => r.pass)).toEqual([false, false]);
});

it('ignores zero-weight grades when checking for equal scores', async () => {
  const first = target(grade('regex', 1), grade('contains', 0.1), grade('equals', 0.1));
  const result = await rank([first, candidate(0)], {
    threshold: 0.1,
    weights: { regex: 0, contains: 0.7, equals: 0.3 },
  });
  expect(result[0]).toMatchObject({
    pass: true,
    namedScores: { maxScore: 0.1, assertionCount: 3, totalWeight: 1 },
  });
});

it('keeps the weighted quotient for different scores at the cutoff', async () => {
  const result = await rank([target(grade('contains', 0), grade('equals', 0.5)), candidate(0)], {
    threshold: 0.2,
    weights: { contains: 3, equals: 2 },
  });
  expect(result[0]).toMatchObject({ pass: true, namedScores: { maxScore: 0.2 } });
});

it('keeps a zero mean if equal scores have no positive total weight', async () => {
  const result = await rank([candidate(1), candidate(0)], { weights: { contains: 0 } });
  expect(result[0].namedScores).toMatchObject({ maxScore: 0, totalWeight: 0 });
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

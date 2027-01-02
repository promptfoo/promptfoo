import { expect, it } from 'vitest';
import { runAssertion, runAssertions } from '../../src/assertions';
import { selectMaxScore } from '../../src/matchers/comparison';

import type { Assertion, AssertionOrSet, GradingResult } from '../../src/types';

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

it.each(['average', 'sum'])(
  'ignores zero-weight assertions with %s even with a type weight',
  async (method) => {
    const measurement = (score: number): GradingResult => ({
      pass: true,
      score,
      reason: 'ok',
      assertion: { type: 'icontains', value: 'sorry', metric: 'apology', weight: 0 },
    });
    const result = await rank(
      [target(grade('contains', 1), measurement(0)), target(grade('contains', 1), measurement(1))],
      { method, weights: { icontains: 5 } },
    );
    expect(result.map((r) => r.pass)).toEqual([true, false]);
    expect(result[0].namedScores).toMatchObject({ maxScore: 1, totalWeight: 1, assertionCount: 2 });
  },
);

it.each(['average', 'sum'])(
  'ignores assertions inside a zero-weight assert-set with %s',
  async (method) => {
    const maxScore: Assertion = { type: 'max-score', value: { method } };
    const assert: AssertionOrSet[] = [
      maxScore,
      { type: 'contains', value: 'Paris' },
      {
        type: 'assert-set',
        weight: 0,
        assert: [{ type: 'icontains', value: 'sorry', metric: 'apology' }],
      },
    ];
    const outputs = ['Paris', 'Sorry, Paris'];
    const gradingResults = await Promise.all(
      outputs.map((output) =>
        runAssertions({ prompt: 'capital', providerResponse: { output }, test: { assert } }),
      ),
    );
    expect(gradingResults.map((r) => r.namedScores?.apology)).toEqual([0, 1]);

    const result = await selectMaxScore(
      outputs,
      gradingResults.map((gradingResult) => ({ gradingResult })),
      maxScore,
    );
    expect(result.map((r) => r.pass)).toEqual([true, false]);
    expect(result.map((r) => r.namedScores)).toMatchObject([
      { maxScore: 1, totalWeight: 1 },
      { maxScore: 1, totalWeight: 1 },
    ]);
  },
);

it.each([true, false])(
  'keeps delegated measurements out of ranking (nested: %s)',
  async (nested) => {
    const outputs = ['Paris', 'Sorry, Paris'];
    const assert: Assertion[] = [
      {
        type: 'javascript',
        weight: 0,
        metric: 'apology',
        value: (output: string) =>
          nested
            ? runAssertions({
                prompt: 'capital',
                providerResponse: { output },
                test: { assert: [{ type: 'icontains', value: 'sorry' }] },
              })
            : runAssertion({
                test: {},
                providerResponse: { output },
                assertion: { type: 'icontains', value: 'sorry' },
              }),
      },
      { type: 'contains', value: 'Paris' },
    ];
    const grades = await Promise.all(
      outputs.map((output) =>
        runAssertions({ prompt: 'capital', providerResponse: { output }, test: { assert } }),
      ),
    );
    expect(grades.map((grade) => grade.namedScores?.apology)).toEqual([0, 1]);

    const ranked = await rank(grades.map((gradingResult) => ({ gradingResult })));
    expect(ranked.map((result) => result.pass)).toEqual([true, false]);
    expect(ranked[0].namedScores).toMatchObject({
      maxScore: 1,
      totalWeight: 1,
      assertionCount: nested ? 3 : 2,
    });
  },
);

it('keeps scored siblings beside a measurement with nested details', async () => {
  const grades = await Promise.all(
    [0, 1].map((score) =>
      runAssertions({
        prompt: 'capital',
        providerResponse: { output: 'answer' },
        test: {
          assert: [
            {
              type: 'javascript',
              value: () => ({
                pass: true,
                score: 1,
                reason: 'scored parent',
                componentResults: [
                  {
                    ...grade('javascript', 1),
                    assertion: { type: 'javascript', weight: 0 },
                    componentResults: [grade('contains', 1)],
                  },
                  grade('contains', score),
                ],
              }),
            },
          ],
        },
      }),
    ),
  );
  const ranked = await rank(grades.map((gradingResult) => ({ gradingResult })));
  expect(ranked.map((result) => result.pass)).toEqual([false, true]);
  expect(ranked[1].namedScores).toMatchObject({ maxScore: 1, totalWeight: 2 });
});

it('ranks a saved zero-weight set and a fresh result the same on resume', async () => {
  const child = grade('icontains', 0);
  const set: GradingResult = {
    pass: true,
    score: 0,
    reason: 'saved',
    metadata: { assertionSet: { weight: 0 } },
    componentResults: [child],
  };
  const ranked = await rank([target(grade('contains', 1), set, child), candidate(1)]);
  expect(ranked.map((r) => r.pass)).toEqual([true, false]);
});

it('uses the scored wrapper weight when delegating to a zero-weight check', async () => {
  const graded = await Promise.all(
    ['no', 'yes'].map((output) =>
      runAssertions({
        prompt: 'question',
        providerResponse: { output },
        test: {
          assert: [
            {
              type: 'javascript',
              value: () =>
                runAssertion({
                  test: {},
                  providerResponse: { output },
                  assertion: { type: 'equals', value: 'yes', weight: 0 },
                }),
            },
          ],
        },
      }),
    ),
  );
  expect(graded.map((result) => result.score)).toEqual([0, 1]);
  const ranked = await rank(graded.map((gradingResult) => ({ gradingResult })));
  expect(ranked.map((result) => result.pass)).toEqual([false, true]);
});

it('inherits the scored wrapper weight only for details without their own weight', async () => {
  const graded = await Promise.all(
    [0, 1].map((score) => {
      const value = () => ({
        ...grade('javascript', 1),
        assertion: { type: 'javascript', weight: 0 },
        componentResults: [
          { pass: true, score, reason: 'inherited' },
          { ...grade('equals', 1 - score), assertion: { type: 'equals', weight: 0 } },
        ],
      });
      return runAssertions({
        prompt: 'question',
        providerResponse: { output: 'yes' },
        test: { assert: [{ type: 'javascript', value }] },
      });
    }),
  );
  const targets = graded.map((gradingResult) => ({ gradingResult }));
  for (const rows of [targets, JSON.parse(JSON.stringify(targets))]) {
    const ranked = await rank(rows);
    expect(ranked.map((result) => result.pass)).toEqual([false, true]);
    expect(ranked.map((result) => result.namedScores?.maxScore)).toEqual([0.5, 1]);
  }
});

it('keeps independent scores after unflattened custom measurements', async () => {
  const graded = await Promise.all(
    [0, 1].map((score) =>
      runAssertions({
        prompt: 'question',
        providerResponse: { output: 'yes' },
        test: { assert: [{ type: 'equals', value: 'yes' }] },
        assertScoringFunction: () => ({
          pass: true,
          score,
          reason: 'custom',
          componentResults: [
            {
              ...grade('javascript', 1),
              assertion: { type: 'javascript', weight: 0 },
              componentResults: [grade('contains', 1)],
            },
            grade('contains', score),
          ],
        }),
      }),
    ),
  );
  const ranked = await rank(graded.map((gradingResult) => ({ gradingResult })));
  expect(ranked.map((result) => result.pass)).toEqual([false, true]);
  expect(ranked[1].namedScores).toMatchObject({ maxScore: 1, totalWeight: 1 });
});

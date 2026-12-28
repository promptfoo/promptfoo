import { expect, it } from 'vitest';
import { ResultFailureReason } from '../../../src/types';
import {
  calculateRepeatStability,
  getWilsonScoreInterval,
  RepeatStabilityCalculator,
} from '../../../src/util/eval/repeatStability';
import { createEvaluateResult } from '../../factories/eval';
import { createGradingResult } from '../../factories/gradingResult';

import type { EvaluateResult, GradingResult } from '../../../src/types';

function repeat(repeatIndex: number, overrides: Partial<EvaluateResult> = {}) {
  return createEvaluateResult({ repeatGroupId: 'set', repeatIndex, ...overrides });
}

function grade(cachedResponse: boolean) {
  return createGradingResult({ metadata: { cachedResponse } });
}

it('ignores ordinary results and malformed repeat indices', () => {
  expect(
    calculateRepeatStability([
      createEvaluateResult({ repeatIndex: 0 }),
      createEvaluateResult({ repeatGroupId: 'set' }),
      repeat(-1),
      repeat(0.5),
    ]),
  ).toBeUndefined();
});

it('combines batches and excludes provider errors from the pass rate and Wilson interval', () => {
  const calculator = new RepeatStabilityCalculator();
  calculator.addResults([
    repeat(0),
    repeat(1, { success: false, failureReason: ResultFailureReason.ASSERT }),
  ]);
  calculator.addResults([
    repeat(2, { success: false, failureReason: ResultFailureReason.ERROR }),
    repeat(3),
  ]);
  const summary = calculator.getSummary();
  expect(summary).toMatchObject({
    totalGroups: 1,
    unstableGroups: 1,
    groupsWithErrors: 1,
    cachedResults: 0,
    groups: [{ repetitions: 4, passed: 2, failed: 1, errors: 1, passRate: 2 / 3, unstable: true }],
  });
  const interval = summary?.groups[0].passRateConfidenceInterval;
  expect(interval?.lower).toBeCloseTo(0.2077, 4);
  expect(interval?.upper).toBeCloseTo(0.9385, 4);
});

it('separates repeats by test group, prompt and provider identity including labels', () => {
  const a = { id: 'model', label: 'A' };
  const b = { id: 'model', label: 'B' };
  const other = { id: 'other', label: 'A' };
  const summary = calculateRepeatStability([
    repeat(0, { promptIdx: 1, provider: a }),
    repeat(0, { provider: b }),
    repeat(0, { provider: a }),
    repeat(0, { provider: other }),
    repeat(0, {
      repeatGroupId: 'previous',
      provider: a,
      failureReason: ResultFailureReason.ERROR,
      success: false,
      response: { cached: true },
    }),
  ]);
  expect(summary).toMatchObject({
    totalGroups: 5,
    unstableGroups: 0,
    groupsWithErrors: 1,
    cachedResults: 1,
    groups: [
      { repeatGroupId: 'previous', errors: 1, cached: 1 },
      { promptIdx: 0, provider: a },
      { promptIdx: 0, provider: b },
      { promptIdx: 0, provider: other },
      { promptIdx: 1, provider: a },
    ],
  });
  expect(summary?.groups[0].passRate).toBeUndefined();
});

it('finds cached grades beneath fresh parents, malformed children and a shared cycle', () => {
  let nested = grade(true);
  for (let depth = 0; depth < 200; depth++) {
    nested = { ...grade(false), componentResults: [nested] };
  }
  const cycle = grade(false);
  cycle.componentResults = [null, cycle, undefined, nested] as GradingResult[];
  const gradingResult = createGradingResult({ componentResults: [cycle, cycle] });
  const summary = calculateRepeatStability([
    repeat(0, { gradingResult }),
    repeat(1, { gradingResult }),
    repeat(2, {
      response: { cached: true },
      gradingResult: { ...grade(true), componentResults: [grade(true), grade(true)] },
    }),
    repeat(3, { gradingResult: grade(true) }),
  ]);
  expect(summary).toMatchObject({ cachedResults: 4, groups: [{ cached: 4 }] });
  expect(summary?.groups[0].passRateConfidenceInterval).toBeUndefined();
});

it('retains the interval for missing grades, sparse children and malformed array-like containers', () => {
  const malformed = { 0: grade(true), length: 1 };
  const components = Array<unknown>(1);
  components.push(grade(false), null, undefined, false, 0, 'historical', {
    componentResults: malformed,
  });
  const summary = calculateRepeatStability([
    repeat(0, { gradingResult: undefined }),
    repeat(1, {
      gradingResult: createGradingResult({
        componentResults: null,
        tokensUsed: { total: 100, prompt: 100, completion: 0, cached: 100, numRequests: 1 },
      }),
    }),
    repeat(2, {
      gradingResult: createGradingResult({
        componentResults: malformed as unknown as GradingResult[],
      }),
    }),
    repeat(3, {
      gradingResult: { ...grade(false), componentResults: components as GradingResult[] },
    }),
    repeat(4, { gradingResult: null }),
    repeat(5, { gradingResult: createGradingResult({ componentResults: [] }) }),
  ]);
  expect(summary).toMatchObject({
    cachedResults: 0,
    groups: [{ passed: 6, passRateConfidenceInterval: { confidenceLevel: 0.95 } }],
  });
});

it('bounds Wilson intervals at zero and one and rejects impossible counts', () => {
  expect(getWilsonScoreInterval(0, 3)).toMatchObject({ confidenceLevel: 0.95, lower: 0 });
  expect(getWilsonScoreInterval(3, 3)).toMatchObject({ confidenceLevel: 0.95, upper: 1 });
  expect(getWilsonScoreInterval(0, 0)).toBeUndefined();
  expect(getWilsonScoreInterval(4, 3)).toBeUndefined();
  expect(getWilsonScoreInterval(-1, 3)).toBeUndefined();
});

it('keeps missing fields, literal strings and embedded delimiters distinct', () => {
  const providers = [
    {},
    { id: 'undefined' },
    { id: 'p' },
    { id: 'p', label: 'undefined' },
    { id: 'a\u0000b', label: 'c' },
    { id: 'a', label: 'b\u0000c' },
  ];
  expect(
    calculateRepeatStability(providers.map((provider) => repeat(0, { provider })))?.totalGroups,
  ).toBe(providers.length);
});

it.each([NaN, Infinity, -Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  'rejects invalid Wilson count %s',
  (count) => {
    expect(getWilsonScoreInterval(count, 3)).toBeUndefined();
    expect(getWilsonScoreInterval(1, count)).toBeUndefined();
  },
);

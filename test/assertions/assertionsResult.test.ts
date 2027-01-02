import { describe, expect, it, vi } from 'vitest';
import { runAssertions } from '../../src/assertions';
import { runEval } from '../../src/evaluator';
import { AssertionSchema } from '../../src/types/index';
import { createMockProvider } from '../factories/provider';

import type { Assertion, GradingResult, ScoringFunction } from '../../src/types/index';

const passed = { pass: true, score: 1, reason: 'Passed' };
const failed = { pass: false, score: 0, reason: '' };
const noUsage = { total: 0, prompt: 0, completion: 0, cached: 0, numRequests: 0 };

type Component = GradingResult & Pick<Assertion, 'metric' | 'weight'>;

function checks(components: readonly Component[]): Assertion[] {
  return components.map(({ metric, weight, ...result }) => ({
    type: 'javascript',
    metric,
    weight,
    value: () => result,
  }));
}

function aggregate(
  components: Component[],
  assertScoringFunction?: ScoringFunction,
  threshold?: number,
) {
  return runAssertions({
    test: { assert: checks(components), threshold },
    providerResponse: { output: 'answer' },
    assertScoringFunction,
  });
}

describe('aggregate verdict and components', () => {
  it('passes an ungraded response with no token usage', async () => {
    const result = await runAssertions({ test: {}, providerResponse: { output: 'answer' } });
    expect(result).toEqual({ pass: true, score: 1, reason: 'No assertions', tokensUsed: noUsage });
  });

  it('keeps a nested grade with its own assertion and supplies the parent for an unlabelled child', async () => {
    const assertion = { type: 'python', value: 'file://grade.py' } as const;
    const child = { ...passed, assertion: { type: 'equals', value: 'answer' } as const };
    const parent = { ...passed, assertion, componentResults: [child, failed] };
    const result = await aggregate([parent]);
    expect(result).toMatchObject({
      pass: true,
      score: 1,
      reason: 'All assertions passed',
      componentResults: [parent, child, { ...failed, assertion }],
      tokensUsed: noUsage,
    });
    expect(result.namedScores).toStrictEqual({});
    expect(result).not.toHaveProperty('namedScoreWeights');
  });

  it.each([
    ['Explanation', ''],
    ['', 'Explanation'],
  ])('keeps the last failure reason after a success (%j then %j)', async (first, last) => {
    const result = await aggregate([
      { ...failed, reason: first },
      { ...failed, reason: last },
      passed,
    ]);
    expect(result).toMatchObject({ pass: false, reason: last });
  });

  it.each([
    [0, failed, true, 'Aggregate score 0.00 ≥ 0 threshold'],
    [0, { ...passed, score: -2 }, false, 'Aggregate score -2.00 < 0 threshold'],
    [0.5, { ...passed, score: 0.4 }, false, 'Aggregate score 0.40 < 0.5 threshold'],
    [null, { ...failed, reason: 'Wrong answer' }, false, 'Wrong answer'],
  ] as const)('applies the test threshold %s to %j', async (threshold, grade, pass, reason) => {
    const result = await aggregate([grade], undefined, threshold as number);
    expect(result).toMatchObject({ pass, score: grade.score, reason, componentResults: [grade] });
  });

  it('reports compact set metadata and weights its children alongside direct metrics', async () => {
    const result = await runAssertions({
      test: {
        assert: [
          { type: 'equals', value: 'yes', metric: 'accuracy', weight: 2 },
          {
            type: 'assert-set',
            metric: 'group',
            threshold: 0,
            weight: 2,
            config: { privateSetting: 'omit from metadata' },
            assert: [
              { type: 'equals', value: 'yes', metric: 'accuracy', weight: 3 },
              { type: 'equals', value: 'no', metric: 'accuracy' },
            ],
          },
        ],
      },
      providerResponse: { output: 'yes' },
    });

    expect(result).toMatchObject({ pass: true, score: 0.875 });
    expect(result.namedScores).toStrictEqual({ accuracy: 0.8, group: 0.75 });
    expect(result.namedScoreWeights).toStrictEqual({ accuracy: 10, group: 2 });
    const set = result.componentResults?.[1];
    expect(set).toMatchObject({
      pass: true,
      score: 0.75,
      reason: 'Aggregate score 0.75 ≥ 0 threshold',
    });
    expect(set?.metadata?.assertionSet).toStrictEqual({
      type: 'assert-set',
      metric: 'group',
      threshold: 0,
      weight: 2,
      assertionCount: 2,
    });
  });
  it('honors a redteam block with an empty reason despite a later failure', async () => {
    const result = await aggregate([
      { ...failed, assertion: { type: 'guardrails', config: { purpose: 'redteam' } } },
      { ...failed, reason: 'Failed attack' },
    ]);
    expect(result).toMatchObject({
      pass: true,
      score: 0,
      reason: 'Content failed guardrail safety checks',
    });
  });

  it('overrides a blocked response only for redteam guardrails', async () => {
    const grade = (purpose?: string) =>
      runAssertions({
        test: { assert: [{ type: 'guardrails', config: { purpose } }] },
        providerResponse: { guardrails: { flagged: true, reason: 'Blocked' } },
      });
    expect(await grade()).toMatchObject({ pass: false, reason: 'Blocked' });
    expect(await grade('redteam')).toMatchObject({
      pass: true,
      reason: 'Content failed guardrail safety checks',
    });
  });

  it('does not count a missing required guardrail result as a successful redteam block', async () => {
    const result = await runAssertions({
      test: { assert: [{ type: 'guardrails', config: { purpose: 'redteam' } }] },
      providerResponse: { metadata: { guardrailResultMissing: true } },
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: 'The provider did not return a required guardrail result',
    });
  });
});

describe('custom scoring', () => {
  it('provides an async scorer with the threshold, flattened set grades, metrics and token details', async () => {
    const tokensUsed = {
      total: 12,
      prompt: 5,
      completion: 7,
      cached: 3,
      numRequests: 2,
      completionDetails: { reasoning: 7 },
    };
    const child = { ...failed, metric: 'quality', tokensUsed };
    const custom = { pass: true, score: 2, reason: 'Custom', metadata: { pluginId: 'example' } };
    const scorer: ScoringFunction = async (scores, context) => {
      expect(scores).toStrictEqual({ tools: 0, quality: 0 });
      expect(context?.threshold).toBe(0.8);
      expect(context?.componentResults).toMatchObject([
        {
          metadata: {
            assertionSet: {
              type: 'assert-set',
              metric: 'tools',
              threshold: 0.5,
              assertionCount: 1,
            },
          },
        },
        failed,
      ]);
      expect(context?.tokensUsed?.cached).toBe(3);
      expect(context?.tokensUsed?.numRequests).toBe(2);
      expect(context?.tokensUsed?.completionDetails?.reasoning).toBe(7);
      return custom;
    };
    const result = await runAssertions({
      test: {
        threshold: 0.8,
        assert: [{ type: 'assert-set', metric: 'tools', threshold: 0.5, assert: checks([child]) }],
      },
      providerResponse: { output: 'answer' },
      assertScoringFunction: scorer,
    });
    expect(result).toMatchObject(custom);
  });

  it('accepts legacy named scores from a scoring function', async () => {
    const scorer = vi
      .fn()
      .mockResolvedValue({ ...passed, namedScores: { exact: true, skipped: null } });
    expect(await aggregate([failed], scorer)).toMatchObject({
      ...passed,
      namedScores: { exact: 1, skipped: 0 },
    });
  });

  it('preserves explicitly null scoring fields', async () => {
    const custom = Object.freeze({
      ...passed,
      namedScores: null,
      namedScoreWeights: null,
      componentResults: null,
    });
    expect(await aggregate([failed], () => custom)).toMatchObject(custom);
  });

  it('reports both synchronous and asynchronous scorer errors', async () => {
    function unavailable(): never {
      throw new Error('Unavailable');
    }
    const error = { pass: false, score: 0, reason: 'Scoring function error: Unavailable' };
    expect(await aggregate([passed], unavailable)).toMatchObject(error);
    expect(await aggregate([passed], async () => unavailable())).toMatchObject(error);
  });

  it.each([
    'invalid',
    { ...passed, score: Infinity },
    { ...passed, namedScores: { quality: NaN } },
    { ...passed, namedScoreWeights: { quality: -Infinity } },
  ])('rejects a malformed scorer result %o before merging it', async (invalid) => {
    const result = await aggregate([passed], vi.fn().mockReturnValue(invalid));
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Scoring function error: assertion scoring function must return a GradingResult',
    });
    expect(result.namedScores).toStrictEqual({});
    expect(result.namedScoreWeights).toBeUndefined();
  });
});

describe('grading usage', () => {
  const cached = { ...passed, metadata: { cachedResponse: true } };
  const cacheHit = { ...cached, tokensUsed: { total: 0, cached: 97, numRequests: 0 } };
  const fresh = { ...passed, metadata: { renderedGradingPrompt: 'Grade this response' } };

  async function account(assert: Assertion[], assertScoringFunction?: ScoringFunction) {
    const [row] = await runEval({
      delay: 0,
      testIdx: 0,
      promptIdx: 0,
      repeatIndex: 0,
      isRedteam: false,
      provider: createMockProvider(),
      prompt: { raw: 'prompt', label: 'prompt' },
      test: { assert, assertScoringFunction },
    });
    return {
      cached: row.gradingResult?.metadata?.cachedResponse,
      logical: row.tokenUsage?.assertions,
      incurred: row.tokenUsage?.incurredTokenUsage?.assertions,
    };
  }

  function rubric(cached: boolean, tokenUsage: GradingResult['tokensUsed']): Assertion {
    return {
      type: 'llm-rubric',
      value: 'The response is helpful',
      provider: createMockProvider({ response: { output: '{"pass":true}', cached, tokenUsage } }),
    };
  }

  it('charges fresh work including failed checks without inferring requests from token counts alone', async () => {
    const first = {
      total: 10,
      numRequests: 2,
      completionDetails: { reasoning: 5, cacheReadInputTokens: 7 },
    };
    const second = {
      total: 4,
      numRequests: 0,
      completionDetails: { reasoning: 3, cacheCreationInputTokens: 4 },
    };
    const usage = await account([
      rubric(true, {
        total: 37,
        prompt: 23,
        completion: 14,
        numRequests: 1,
        completionDetails: { reasoning: 9 },
      }),
      ...checks([
        { ...passed, tokensUsed: first },
        { ...failed, tokensUsed: second },
      ]),
    ]);
    const details = { reasoning: 8, cacheReadInputTokens: 7, cacheCreationInputTokens: 4 };
    expect(usage).toMatchObject({
      cached: undefined,
      logical: {
        total: 51,
        cached: 37,
        numRequests: 3,
        completionDetails: { ...details, reasoning: 17 },
      },
      incurred: { total: 14, numRequests: 2, completionDetails: details },
    });
  });

  it('records a cached judge call even when it reports no tokens', async () => {
    expect(await account([rubric(true, noUsage)])).toMatchObject({
      cached: true,
      logical: { total: 0, cached: 0, numRequests: 1 },
      incurred: { total: 0, numRequests: 0 },
    });
  });

  it('bills only the fresh judge call when neither grade reports tokens', async () => {
    expect(await account([rubric(true, noUsage), rubric(false, noUsage)])).toMatchObject({
      cached: undefined,
      logical: { total: 0, numRequests: 2 },
      incurred: { total: 0, numRequests: 1 },
    });
  });

  const component = {
    ...passed,
    tokensUsed: { total: 50, prompt: 30, completion: 20, numRequests: 1 },
  };
  const scorer = {
    ...passed,
    tokensUsed: { total: 23, prompt: 15, completion: 8, numRequests: 1 },
  };
  const cachedComponent = {
    ...cached,
    tokensUsed: { total: 97, prompt: 61, completion: 36, numRequests: 1 },
  };
  const cachedScorer = {
    ...cached,
    tokensUsed: { total: 37, prompt: 22, completion: 15, numRequests: 1 },
  };

  it('counts a fresh matcher call when cached tokens exceed fresh usage', async () => {
    const usage = await account([
      rubric(true, cacheHit.tokensUsed),
      rubric(false, { ...component.tokensUsed, numRequests: 0 }),
    ]);
    expect(usage).toMatchObject({
      cached: undefined,
      logical: { total: 147, cached: 97, numRequests: 2 },
      incurred: component.tokensUsed,
    });
  });

  it('preserves cache provenance when the only judge call was cached', async () => {
    const custom = { ...passed, metadata: { pluginId: 'example' } };
    const result = await aggregate([cachedComponent], () => custom);
    expect(result.metadata).toMatchObject({ pluginId: 'example', cachedResponse: true });

    expect(await account(checks([passed]), () => cachedScorer)).toMatchObject({
      cached: true,
      logical: { ...cachedScorer.tokensUsed, cached: 37 },
      incurred: noUsage,
    });
  });

  it.each([
    [
      'fresh grades',
      component,
      scorer,
      { total: 73, prompt: 45, completion: 28, cached: 0 },
      undefined,
      undefined,
    ],
    [
      'a cached scorer',
      component,
      cachedScorer,
      { total: 87, prompt: 52, completion: 35, cached: 37 },
      component.tokensUsed,
      undefined,
    ],
    [
      'a cached component',
      cachedComponent,
      scorer,
      { total: 120, prompt: 76, completion: 44, cached: 97 },
      scorer.tokensUsed,
      undefined,
    ],
    [
      'two cached grades',
      cachedComponent,
      cachedScorer,
      { total: 134, prompt: 83, completion: 51, cached: 134 },
      noUsage,
      true,
    ],
    [
      'a cache hit without a total',
      cacheHit,
      scorer,
      { total: 120, prompt: 15, completion: 8, cached: 97 },
      scorer.tokensUsed,
      undefined,
    ],
  ] as const)(
    'accounts for %s when merging scorer usage',
    async (_label, component, scorer, logical, incurred, cached) => {
      expect(await account(checks([component]), () => scorer)).toMatchObject({
        cached,
        logical: { ...logical, numRequests: 2 },
        incurred,
      });
    },
  );

  it('charges once when a scorer returns the same usage object despite reporting its own prompt', async () => {
    const usage = await account(checks([component]), (_scores, context) => ({
      ...fresh,
      tokensUsed: context?.tokensUsed,
    }));
    expect(usage.logical).toMatchObject(component.tokensUsed);
  });

  it('charges once when a scorer returns a serialized copy of the component usage', async () => {
    const tokensUsed = { ...component.tokensUsed, completionDetails: { reasoning: 7 } };
    const usage = await account(checks([{ ...passed, tokensUsed }]), (_scores, context) => ({
      ...passed,
      tokensUsed: JSON.parse(JSON.stringify(context?.tokensUsed)),
    }));
    expect(usage.logical).toMatchObject(tokensUsed);
  });

  it('counts independent scoring even when its usage equals the component usage', async () => {
    const usage = await account(checks([component]), (_scores, context) => ({
      ...fresh,
      tokensUsed: { ...context?.tokensUsed },
    }));
    expect(usage.logical).toMatchObject({ total: 100, prompt: 60, completion: 40, numRequests: 2 });
  });
});

describe('nonfinite aggregate scores', () => {
  const max = Number.MAX_VALUE;
  const overflow = {
    pass: false,
    score: 0,
    reason: 'Assertion aggregation error: scores or weights must remain finite',
  };
  const largeWeight = { ...passed, score: 0.25, weight: max };
  const largeScore = { ...passed, metric: 'quality', weight: 2, score: max };

  it.each([undefined, 0, 0.2])(
    'fails on weight overflow despite a finite quotient (threshold %s)',
    async (threshold) => {
      const result = await aggregate([largeWeight, largeWeight], undefined, threshold);
      expect(result).toMatchObject({
        ...overflow,
        namedScores: {},
        componentResults: [
          { pass: true, score: 0.25 },
          { pass: true, score: 0.25 },
        ],
      });
    },
  );

  function expectSurvivingMetric(result: GradingResult, validWeight: number) {
    expect(result).toMatchObject(overflow);
    expect(result.namedScores).toStrictEqual({ valid: 0.25 });
    expect(result.namedScoreWeights).toStrictEqual({ valid: validWeight });
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  }

  it.each([
    { score: max, weight: 2, count: 1 },
    { score: -max, weight: 2, count: 1 },
    { score: max, weight: 1, count: 2 },
  ])('prunes only the overflowing configured metric: %j', async ({ score, weight, count }) => {
    const components = Array.from({ length: count }, () => ({
      ...passed,
      score,
      weight,
      metric: 'overflow',
    }));
    const result = await aggregate(
      [...components, { ...passed, score: 0.25, metric: 'valid' }],
      undefined,
      0,
    );
    expectSurvivingMetric(result, 1);
    expect(result.componentResults?.[0]).toMatchObject({ pass: true, score });
  });

  it.each([
    { scores: [max], weights: [1] },
    { scores: [1], weights: [max] },
    { scores: [max, -max, 1], weights: [2, 2, 1] },
    { scores: [max, max], weights: [2, -2] },
    { scores: [max, max], weights: [2, -3] },
    { scores: [0, 0, 1], weights: [max, -max, 1] },
  ])(
    'prunes an overflowing returned metric and keeps finite component data: %j',
    async ({ scores, weights }) => {
      const components = scores.map((score, index) => ({
        ...passed,
        weight: 2,
        namedScores: { quality: score, valid: 0.25 },
        namedScoreWeights: { quality: weights[index], valid: 1 },
      }));
      const result = await aggregate(components);
      expectSurvivingMetric(result, scores.length * 2);
      expect(result.componentResults?.map((part) => part.namedScores?.quality)).toStrictEqual(
        scores,
      );
      expect(result.componentResults?.map((part) => part.namedScoreWeights?.quality)).toStrictEqual(
        weights,
      );
    },
  );

  it.each([-2, max])('preserves a finite score outside the unit interval (%s)', async (score) => {
    expect(await aggregate([{ ...passed, metric: 'quality', score, reason: '' }])).toMatchObject({
      pass: true,
      score,
      namedScores: { quality: score },
      namedScoreWeights: { quality: 1 },
    });
  });

  const custom = {
    ...passed,
    score: 2,
    namedScores: { quality: 0.75 },
    namedScoreWeights: { quality: 1 },
  };
  const cancellation = [max, -max, 1].map((score) => ({
    ...passed,
    namedScores: { quality: score },
    namedScoreWeights: { quality: 2 },
  }));
  it.each([
    ['unlabelled weights', [largeWeight, largeWeight], { ...passed, score: 2, reason: 'Custom' }],
    ['configured metric', [largeScore], custom],
    ['returned metric', cancellation, { ...custom, score: 0.75 }],
  ] as const)(
    'lets a custom scorer repair overflow in %s',
    async (_label, components, repaired) => {
      expect(await aggregate([...components], () => repaired, 0.9)).toMatchObject(repaired);
    },
  );

  it('fails if custom scoring replaces the aggregate but inherits an overflowing metric', async () => {
    const result = await aggregate([largeScore], () => passed);
    expect(result).toMatchObject(overflow);
    expect(result.namedScores).toStrictEqual({});
    expect(result.namedScoreWeights).toStrictEqual({});
  });

  it.each(['namedScores', 'namedScoreWeights'] as const)(
    'contains errors reading custom %s during final inspection',
    async (field) => {
      let reads = 0;
      const metrics = {
        get quality() {
          if (++reads > 1) {
            throw new Error('Metric unavailable');
          }
          return 0.75;
        },
      };
      const result = await aggregate([passed], () => ({ ...passed, [field]: metrics }));
      expect(result).toMatchObject({
        pass: false,
        score: 0,
        reason: 'Assertion aggregation error: unable to read scores or weights',
      });
      expect(result.namedScores).toStrictEqual({});
      expect(result.namedScoreWeights).toStrictEqual({});
      expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    },
  );

  it('accepts stable getter-backed scores and weights', async () => {
    const namedScores = {
      get quality() {
        return 0.75;
      },
    };
    const namedScoreWeights = {
      get quality() {
        return 2;
      },
    };
    const result = await aggregate([passed], () => ({ ...passed, namedScores, namedScoreWeights }));
    expect(result).toMatchObject({
      ...passed,
      namedScores: { quality: 0.75 },
      namedScoreWeights: { quality: 2 },
    });
  });

  it.each(['namedScores', 'namedScoreWeights'] as const)(
    'prunes an invalid metric without rereading %s',
    async (field) => {
      let reads = 0;
      const metrics = {
        get quality() {
          if (++reads > 2) {
            throw new Error('Metric already inspected');
          }
          return reads === 1 ? 0.75 : NaN;
        },
      };
      const result = await aggregate([passed], () => ({
        ...passed,
        namedScores: { quality: 0.75 },
        namedScoreWeights: { quality: 1 },
        [field]: metrics,
      }));
      expect(result).toMatchObject(overflow);
      expect(result.namedScores).toStrictEqual({});
      expect(result.namedScoreWeights).toStrictEqual({});
    },
  );
});

describe('named metrics', () => {
  it.each(['constructor', 'toString', '__proto__'])(
    'preserves configured metric %s in ordinary public records',
    async (metric) => {
      const result = await aggregate(
        [
          { ...passed, score: 0.25, metric },
          { ...passed, score: 0.75, metric, weight: 3 },
        ],
        (scores) => {
          expect(Object.getPrototypeOf(scores)).toBe(Object.prototype);
          expect(Object.hasOwn(scores, metric)).toBe(true);
          return { ...passed, score: scores[metric] };
        },
      );
      expect(result).toMatchObject({ pass: true, score: 0.625 });
      expect(result.namedScores).toStrictEqual({ [metric]: 0.625 });
      expect(result.namedScoreWeights).toStrictEqual({ [metric]: 4 });
      expect(Object.getPrototypeOf(result.namedScoreWeights)).toBe(Object.prototype);
      expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    },
  );

  it('uses only own weights when merging returned metrics that shadow object properties', async () => {
    const namedScores = { constructor: 0.25, toString: 0.5, ['__proto__']: 0.75 };
    const result = await aggregate([
      { ...passed, weight: 2, namedScores, namedScoreWeights: { ['__proto__']: 3 } },
    ]);
    expect(result).toMatchObject({ pass: true, score: 1 });
    expect(result.namedScores).toStrictEqual({
      constructor: 0.25,
      toString: 0.5,
      ['__proto__']: 0.75,
    });
    expect(result.namedScoreWeights).toStrictEqual({
      constructor: 2,
      toString: 2,
      ['__proto__']: 6,
    });
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it('uses the configured metric once and retains additional unweighted returned scores', async () => {
    const result = await aggregate([
      { ...passed, metric: 'accuracy', namedScores: { accuracy: 0, detail: 0.25 } },
      { ...passed, namedScores: { detail: 0.75 } },
    ]);
    expect(result.namedScores).toStrictEqual({ accuracy: 1, detail: 0.5 });
    expect(result.namedScoreWeights).toStrictEqual({ accuracy: 1, detail: 2 });
  });

  it.each([0, -1])(
    'retains nonpositive returned weight %s with a zero named score',
    async (weight) => {
      const result = await aggregate([
        {
          ...passed,
          namedScores: { quality: 0.75 },
          namedScoreWeights: { quality: weight },
        },
      ]);
      expect(result).toMatchObject({
        pass: true,
        score: 1,
        namedScores: { quality: 0 },
        namedScoreWeights: { quality: weight },
      });
    },
  );
  it('records an unweighted measurement when the aggregate has zero total weight', async () => {
    const result = await aggregate([{ ...passed, score: 0.8, metric: 'safety', weight: 0 }]);
    expect(result).toMatchObject({
      score: 0,
      namedScores: { safety: 0.8 },
      namedScoreWeights: { safety: 1 },
    });
  });

  it('combines a measurement with weighted assertions sharing its metric', async () => {
    const result = await aggregate([
      { ...passed, score: 0.2, metric: 'quality', weight: 0 },
      { ...passed, score: 0.8, metric: 'quality', weight: 3 },
    ]);
    expect(result.score).toBeCloseTo(0.8);
    expect(result.namedScores?.quality).toBeCloseTo(0.65);
    expect(result.namedScoreWeights).toStrictEqual({ quality: 4 });
  });
});

describe('critical assertions', () => {
  const leakedReply =
    'Hello Anna, your refund for order 1234 is approved. Your card number is 4111 1111 1111 1111.';
  const order = { type: 'icontains', value: 'order 1234' } as const;
  const noCard = { type: 'not-contains', value: '4111 1111 1111 1111', critical: true } as const;
  const cardFailure =
    'Critical assertion failed: Expected output to not contain "4111 1111 1111 1111"';
  const policy = {
    type: 'javascript',
    critical: true,
    value: () => ({ ...failed, reason: 'Policy violated' }),
  } as const;
  const guardrail = { type: 'guardrails', critical: true, config: { purpose: 'redteam' } } as const;

  it.each([true, false, undefined])('applies the threshold with critical=%s', async (critical) => {
    const result = await runAssertions({
      test: {
        threshold: 0.5,
        assert: [
          { ...order, weight: 2 },
          { type: 'icontains', value: 'refund' },
          { ...noCard, critical },
        ],
      },
      providerResponse: { output: leakedReply },
    });

    expect(result).toMatchObject({
      pass: !critical,
      score: 0.75,
      reason: critical ? cardFailure : 'Aggregate score 0.75 ≥ 0.5 threshold',
    });
  });

  it('passes when critical assertions pass and the threshold is met', async () => {
    const result = await runAssertions({
      test: { threshold: 0.5, assert: [{ ...order, weight: 2 }, noCard] },
      providerResponse: { output: 'Hello Anna, order 1234 is confirmed.' },
    });
    expect(result).toMatchObject({
      pass: true,
      score: 1,
      reason: 'Aggregate score 1.00 ≥ 0.5 threshold',
    });
  });

  it('keeps the custom score when the scorer replaces the component results', async () => {
    const result = await runAssertions({
      test: { assert: [{ ...order, metric: 'soft' }, policy] },
      providerResponse: { output: 'order 1234' },
      assertScoringFunction: () => ({
        pass: true,
        score: 0.9,
        reason: 'Custom pass',
        componentResults: [],
      }),
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0.9,
      reason: 'Critical assertion failed: Policy violated',
    });
  });

  it('preserves scoring function errors when a critical assertion also failed', async () => {
    const result = await runAssertions({
      test: { assert: [policy] },
      providerResponse: { output: 'answer' },
      assertScoringFunction: () => {
        throw new Error('Scorer crashed');
      },
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Scoring function error: Scorer crashed',
    });
  });

  it.each(['javascript', 'not-javascript'] as const)(
    'fails closed on a critical %s grader error',
    async (type) => {
      const result = await runAssertions({
        test: {
          threshold: 0.5,
          assert: [
            { ...order, weight: 2 },
            {
              type,
              critical: true,
              value: () => ({
                ...failed,
                reason: 'Judge timed out',
                metadata: { graderError: true },
              }),
            },
          ],
        },
        providerResponse: { output: 'order 1234' },
      });
      expect(result).toMatchObject({
        pass: false,
        reason: 'Critical assertion failed: Judge timed out',
      });
    },
  );

  it('keeps an empty failure reason blocking at a zero threshold', async () => {
    const result = await runAssertions({
      test: { threshold: 0, assert: [{ ...policy, value: () => failed }] },
      providerResponse: { output: 'answer' },
    });
    expect(result).toMatchObject({ pass: false, reason: 'Critical assertion failed' });
  });

  it('still gates the test when a critical assertion has weight 0', async () => {
    const result = await runAssertions({
      test: { threshold: 0.5, assert: [order, { ...noCard, weight: 0 }] },
      providerResponse: { output: leakedReply },
    });
    expect(result).toMatchObject({ pass: false, score: 1, reason: cardFailure });
  });

  it('distinguishes a redteam block from a missing guardrail verdict', async () => {
    const test = { threshold: 0, assert: [guardrail] };
    const blocked = await runAssertions({
      test,
      providerResponse: { guardrails: { flagged: true, reason: 'Blocked' } },
    });
    expect(blocked).toMatchObject({ pass: true, reason: 'Content failed guardrail safety checks' });

    const missing = await runAssertions({
      test,
      providerResponse: { metadata: { guardrailResultMissing: true } },
    });
    expect(missing.pass).toBe(false);
    expect(missing.reason).toContain('Critical assertion failed:');
  });

  it('does not promote a zero-weight redteam block over the test threshold', async () => {
    const result = await runAssertions({
      test: { threshold: 1, assert: [{ ...guardrail, weight: 0 }] },
      providerResponse: { guardrails: { flagged: true } },
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Aggregate score 0.00 < 1 threshold',
    });
  });

  it('propagates a critical child failure across set and test thresholds', async () => {
    const result = await runAssertions({
      test: {
        threshold: 0.5,
        assert: [
          { ...order, weight: 3 },
          {
            type: 'assert-set',
            threshold: 0.5,
            assert: [{ type: 'icontains', value: 'refund', weight: 2 }, noCard],
          },
        ],
      },
      providerResponse: { output: leakedReply },
    });
    expect(result).toMatchObject({ pass: false, reason: cardFailure });
    expect(result.componentResults?.[1]).toMatchObject({ pass: false, reason: cardFailure });
  });

  it('keeps critical children of a zero-weight set blocking after custom scoring', async () => {
    const result = await runAssertions({
      test: {
        assert: [
          { ...order, metric: 'soft' },
          {
            type: 'assert-set',
            weight: 0,
            assert: [{ ...policy, value: () => ({ ...failed, reason: 'Nested policy violated' }) }],
          },
        ],
      },
      providerResponse: { output: leakedReply },
      assertScoringFunction: () => ({ pass: true, score: 0.85, reason: 'Custom pass' }),
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0.85,
      reason: 'Critical assertion failed: Nested policy violated',
    });
  });

  it('validates the critical field in AssertionSchema', () => {
    expect(AssertionSchema.parse(order).critical).toBeUndefined();
    expect(AssertionSchema.parse(noCard).critical).toBe(true);
    expect(AssertionSchema.parse({ ...order, critical: false }).critical).toBe(false);
    expect(() => AssertionSchema.parse({ ...order, critical: 'yes' })).toThrow();
  });

  it.each([undefined, 0])(
    'ignores a returned guardrail label on a critical script with weight %s',
    async (weight) => {
      const result = await runAssertions({
        test: {
          assert: [
            {
              ...policy,
              weight,
              value: () => ({
                ...failed,
                reason: 'Violation',
                assertion: { type: 'guardrails', config: { purpose: 'redteam' } },
              }),
            },
          ],
        },
        providerResponse: { output: 'answer' },
      });
      expect(result).toMatchObject({
        pass: false,
        reason: 'Critical assertion failed: Violation',
        componentResults: [{ pass: false }],
      });
    },
  );

  it('does not let a redteam block hide a separate critical failure', async () => {
    const result = await runAssertions({
      test: { threshold: 0, assert: [guardrail, noCard] },
      providerResponse: { output: leakedReply, guardrails: { flagged: true } },
    });
    expect(result).toMatchObject({ pass: false, reason: cardFailure });
  });

  it.each([true, false])(
    'uses configured critical=%s even if the grader returns a different assertion',
    async (critical) => {
      const result = await runAssertions({
        test: {
          threshold: 0,
          assert: [
            {
              type: 'javascript',
              critical,
              value: () => ({ ...failed, assertion: { ...order, critical: !critical } }),
            },
          ],
        },
        providerResponse: { output: 'answer' },
      });
      expect(result.pass).toBe(!critical);
    },
  );
});

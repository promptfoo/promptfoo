import { describe, expect, it } from 'vitest';
import {
  accumulateAssertionTokenUsage,
  accumulateAttackerTokenUsage,
  accumulatedCostFields,
  accumulateGradingRequest,
  accumulateGradingResponseTokenUsage,
  accumulateResponseCost,
  accumulateResponseTokenUsage,
  accumulateTokenUsage,
  createCostAccumulator,
  createEmptyAssertions,
  createEmptyTokenUsage,
  normalizeTokenUsage,
} from '../../src/util/tokenUsageUtils';

import type { TokenUsage } from '../../src/types/shared';

describe('tokenUsageUtils', () => {
  it('initializes empty usage and normalizes absent usage to zero in every counter', () => {
    const empty = {
      total: 0,
      prompt: 0,
      completion: 0,
      cached: 0,
      numRequests: 0,
      completionDetails: {
        reasoning: 0,
        acceptedPrediction: 0,
        rejectedPrediction: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    };
    expect(createEmptyTokenUsage()).toEqual({ ...empty, assertions: empty });
    expect(normalizeTokenUsage(undefined)).toEqual({ ...empty, assertions: empty });
  });

  describe('accumulateTokenUsage', () => {
    it('derives omitted totals for target, attacker, grading, and generation buckets', () => {
      const target = createEmptyTokenUsage();

      accumulateTokenUsage(target, {
        prompt: 60,
        completion: 40,
        numRequests: 2,
        attacker: { prompt: 30, completion: 20, numRequests: 3 },
        assertions: { prompt: 15, completion: 10, numRequests: 1 },
        generation: { prompt: 25, completion: 15, numRequests: 4 },
      });

      expect(target).toMatchObject({
        total: 100,
        attacker: { total: 50 },
        assertions: { total: 25 },
        generation: { total: 40 },
      });
    });

    it('preserves explicit zero totals and does not recharge cached-only usage', () => {
      const target = createEmptyTokenUsage();

      accumulateTokenUsage(target, {
        total: 0,
        prompt: 30,
        completion: 20,
        cached: 50,
        numRequests: 0,
        assertions: { prompt: 10, completion: 5, cached: 15, numRequests: 0 },
        attacker: { total: 0, prompt: 7, completion: 3, cached: 10, numRequests: 0 },
      });

      accumulateTokenUsage(target, { total: 0, prompt: 7, completion: 3, numRequests: 1 });
      expect(target.total).toBe(0);
      expect(target.assertions?.total).toBe(0);
      expect(target.attacker?.total).toBe(0);
    });

    it('derives fresh usage when provider-side prompt caching covers only part of a request', () => {
      const target = createEmptyTokenUsage();

      accumulateTokenUsage(target, { prompt: 30, completion: 20, cached: 15, numRequests: 0 });

      expect(target).toMatchObject({ total: 50, cached: 15, numRequests: 0 });
    });

    it('adds reported requests and counts implicit requests only when requested', () => {
      const target = { numRequests: 2 };
      accumulateTokenUsage(target, undefined, true);
      accumulateTokenUsage(target, { total: 8 });
      accumulateTokenUsage(target, { numRequests: 0 }, true);
      expect(target.numRequests).toBe(2);
      accumulateTokenUsage(target, { numRequests: 3 }, true);
      accumulateTokenUsage(target, { total: 5 }, true);
      expect(target.numRequests).toBe(6);
    });

    it('accumulates target and grader completion details independently when an update is partial', () => {
      const target: TokenUsage = { total: 10 };
      accumulateTokenUsage(target, {
        prompt: 5,
        completion: 7,
        cached: 1,
        completionDetails: { reasoning: 5, acceptedPrediction: 3, rejectedPrediction: 2 },
        assertions: {
          prompt: 2,
          completion: 4,
          cached: 2,
          completionDetails: { reasoning: 7, acceptedPrediction: 4 },
        },
      });
      accumulateTokenUsage(target, {
        completionDetails: { reasoning: 10 },
        assertions: { prompt: 3, completionDetails: { reasoning: 2 } },
      });
      expect(target).toMatchObject({
        total: 22,
        prompt: 5,
        completion: 7,
        cached: 1,
        completionDetails: { reasoning: 15, acceptedPrediction: 3, rejectedPrediction: 2 },
        assertions: {
          total: 9,
          prompt: 5,
          completion: 4,
          cached: 2,
          completionDetails: { reasoning: 9, acceptedPrediction: 4 },
        },
      });
    });
  });

  describe('accumulateResponseTokenUsage', () => {
    it('retains independent work and reasoning when the target response is cached', () => {
      const target = createEmptyTokenUsage();
      const attacker = {
        total: 28,
        prompt: 20,
        completion: 8,
        numRequests: 1,
        completionDetails: { reasoning: 3 },
      };
      const usage = {
        prompt: 60,
        completion: 40,
        numRequests: 1,
        completionDetails: { reasoning: 12 },
        attacker,
      };
      accumulateResponseTokenUsage(target, {
        cached: true,
        tokenUsage: { ...structuredClone(usage), cached: 10 },
      });
      expect(target).toMatchObject({
        ...usage,
        total: 100,
        cached: 100,
        incurredTokenUsage: { total: 0, prompt: 0, completion: 0, numRequests: 0, attacker },
      });
    });

    it('includes provider prompt caching in incurred usage and excludes a replay with no usage', () => {
      const target = createEmptyTokenUsage();
      const fresh = { total: 100, prompt: 60, completion: 40, cached: 45, numRequests: 1 };
      accumulateResponseTokenUsage(target, { tokenUsage: { ...fresh } });
      expect(target.incurredTokenUsage ?? target).toMatchObject(fresh);
      accumulateResponseTokenUsage(target, { cached: true });
      expect(target).toMatchObject({ ...fresh, numRequests: 2, incurredTokenUsage: fresh });
    });

    it('counts tokenless responses, leaving absent or explicitly uncounted steps out of the request total', () => {
      const target = { total: 30, prompt: 20, completion: 10, numRequests: 2 };
      accumulateResponseTokenUsage(target, undefined);
      accumulateResponseTokenUsage(target, {}, { countAsRequest: false });
      accumulateResponseTokenUsage(
        target,
        { tokenUsage: { total: 50, prompt: 30, completion: 20, numRequests: 1 } },
        { countAsRequest: false },
      );
      expect(target).toMatchObject({ total: 80, prompt: 50, completion: 30, numRequests: 2 });
      accumulateResponseTokenUsage(target, {});
      expect(target).toMatchObject({ total: 80, numRequests: 3 });
    });
  });

  describe('accumulateResponseCost', () => {
    it('sums reported costs across responses', () => {
      const costs = createCostAccumulator();

      accumulateResponseCost(costs, { cost: 0.01 });
      accumulateResponseCost(costs, { cost: 0.02 });
      accumulateResponseCost(costs, { cost: 0.03 });

      expect(costs.cost).toBeCloseTo(0.06);
      expect(costs.incurredCost).toBeCloseTo(0.06);
    });

    it('keeps cost undefined when no response reports one', () => {
      const costs = createCostAccumulator();

      accumulateResponseCost(costs, {});
      accumulateResponseCost(costs, undefined);

      expect(costs.cost).toBeUndefined();
      expect(costs.incurredCost).toBeUndefined();
      expect(accumulatedCostFields(costs)).toEqual({});
    });

    it('treats a cached replay as free for incurred cost', () => {
      const costs = createCostAccumulator();

      accumulateResponseCost(costs, { cost: 0.01 });
      accumulateResponseCost(costs, { cached: true, cost: 0.01 });

      expect(costs.cost).toBeCloseTo(0.02);
      expect(costs.incurredCost).toBeCloseTo(0.01);
    });

    it('prefers an explicit incurredCost over the reported cost', () => {
      const costs = createCostAccumulator();

      accumulateResponseCost(costs, { cost: 0.05, incurredCost: 0.02 });

      expect(costs.cost).toBeCloseTo(0.05);
      expect(costs.incurredCost).toBeCloseTo(0.02);
    });

    it('accumulates incurredCost even when cost is not reported', () => {
      const costs = createCostAccumulator();

      accumulateResponseCost(costs, { incurredCost: 0.04 });

      expect(costs.cost).toBeUndefined();
      expect(costs.incurredCost).toBeCloseTo(0.04);
      expect(accumulatedCostFields(costs)).toEqual({ incurredCost: 0.04 });
    });

    it('omits incurredCost from response fields when it matches cost', () => {
      const costs = createCostAccumulator();

      accumulateResponseCost(costs, { cost: 0.01 });
      accumulateResponseCost(costs, { cost: 0.01 });

      const fields = accumulatedCostFields(costs);
      expect(fields.cost).toBeCloseTo(0.02);
      expect(fields.incurredCost).toBeUndefined();
    });

    it('includes incurredCost in response fields when it differs from cost', () => {
      const costs = createCostAccumulator();

      accumulateResponseCost(costs, { cost: 0.01 });
      accumulateResponseCost(costs, { cached: true, cost: 0.01 });

      const fields = accumulatedCostFields(costs);
      expect(fields.cost).toBeCloseTo(0.02);
      expect(fields.incurredCost).toBeCloseTo(0.01);
    });
  });

  describe('accumulateAttackerTokenUsage', () => {
    it('counts separate attack turns and attributes their nested judge to grading', () => {
      const target = createEmptyTokenUsage();
      const assertions = {
        total: 25,
        prompt: 18,
        completion: 7,
        numRequests: 0,
        completionDetails: { reasoning: 4 },
      };
      accumulateResponseTokenUsage(target, {
        tokenUsage: { total: 30, prompt: 20, completion: 10, numRequests: 2 },
      });
      accumulateAttackerTokenUsage(target, {
        tokenUsage: {
          total: 12,
          prompt: 8,
          completion: 4,
          numRequests: 1,
          assertions: structuredClone(assertions),
        },
      });
      accumulateAttackerTokenUsage(target, { tokenUsage: { total: 7, prompt: 5, completion: 2 } });
      expect(target).toMatchObject({
        total: 30,
        numRequests: 2,
        attacker: { total: 19, prompt: 13, completion: 6, numRequests: 2 },
        assertions,
      });
      expect(target.attacker).not.toHaveProperty('assertions');
    });

    it('discards historical incurred attacker and grading usage without losing fresh target work', () => {
      const target = createEmptyTokenUsage();
      const fresh = { total: 21, prompt: 14, completion: 7 };
      accumulateResponseTokenUsage(target, { tokenUsage: { ...fresh } });
      const attacker = { total: 10, prompt: 7, completion: 3, numRequests: 1 };
      const assertions = { total: 5, prompt: 3, completion: 2, numRequests: 1 };
      const tokens = { ...attacker, assertions };
      accumulateAttackerTokenUsage(target, {
        cached: true,
        tokenUsage: structuredClone({ ...tokens, incurredTokenUsage: tokens }),
      });
      const zero = { total: 0, numRequests: 0 };
      expect(target).toMatchObject({
        ...fresh,
        numRequests: 1,
        attacker,
        assertions,
        incurredTokenUsage: { ...fresh, numRequests: 1, attacker: zero, assertions: zero },
      });
    });

    it('keeps distinct amounts from an attacker reporting some incurred work', () => {
      const target = createEmptyTokenUsage();
      const attacker = { total: 10, numRequests: 2 };
      const assertions = { total: 5, numRequests: 2 };
      const incurred = {
        attacker: { total: 6, numRequests: 1 },
        assertions: { total: 2, numRequests: 1 },
      };
      accumulateAttackerTokenUsage(target, {
        tokenUsage: structuredClone({
          ...attacker,
          assertions,
          incurredTokenUsage: { ...incurred.attacker, assertions: incurred.assertions },
        }),
      });
      expect(target).toMatchObject({ attacker, assertions, incurredTokenUsage: incurred });
    });

    it.each([
      [
        'a full prompt cache',
        { tokenUsage: { total: 32, prompt: 32, completion: 0, cached: 32, numRequests: 0 } },
      ],
      [
        'a partial prompt cache',
        { tokenUsage: { total: 32, prompt: 20, completion: 12, cached: 15, numRequests: 1 } },
      ],
      [
        'an explicit fresh marker',
        { cached: false, tokenUsage: { total: 0, cached: 32, numRequests: 0 } },
      ],
    ] as const)('keeps attacker work incurred with %s', (_label, response) => {
      const target = createEmptyTokenUsage();
      const fresh = response.tokenUsage;
      accumulateAttackerTokenUsage(target, structuredClone(response));
      expect(target).toMatchObject({ numRequests: 0, attacker: fresh });
      expect(target).not.toHaveProperty('incurredTokenUsage');

      const split = createEmptyTokenUsage();
      const replay = { total: 32, prompt: 20, completion: 12, numRequests: 1 };
      accumulateAttackerTokenUsage(split, { cached: true, tokenUsage: { ...replay } });
      expect(split).toMatchObject({
        numRequests: 0,
        attacker: replay,
        incurredTokenUsage: { attacker: { total: 0, numRequests: 0 } },
      });
      accumulateAttackerTokenUsage(split, structuredClone(response));
      expect(split.incurredTokenUsage?.attacker).toMatchObject(fresh);
    });
  });

  it('counts one grading task with zero incurred usage when the response reports all tokens cached', () => {
    const target = createEmptyTokenUsage();

    accumulateGradingResponseTokenUsage(target, {
      tokenUsage: { total: 40, cached: 40, numRequests: 0 },
    });

    expect(target).toMatchObject({
      assertions: { total: 40, cached: 40, numRequests: 1 },
      incurredTokenUsage: { assertions: { total: 0, numRequests: 0 } },
    });
  });

  describe('accumulateGradingRequest', () => {
    it('preserves cumulative requests and token totals', () => {
      const assertions = createEmptyAssertions();
      accumulateGradingRequest(assertions, { total: 9, prompt: 5, completion: 4, numRequests: 3 });
      expect(assertions).toMatchObject({ total: 9, prompt: 5, completion: 4, numRequests: 3 });
    });

    it.each([
      ['absent usage', undefined, undefined, 1],
      ['legacy usage', { total: 9 }, undefined, 1],
      ['normalized usage', { total: 9, numRequests: 0 }, undefined, 1],
      ['a fresh empty response', { total: 0, numRequests: 0 }, { fresh: true }, 1],
      ['a cached empty response', { total: 0, numRequests: 0 }, { cached: true }, 0],
      ['a cached response without usage', undefined, { cached: true }, 0],
      ['a deterministic assertion', { total: 0, numRequests: 0 }, { cached: false }, 0],
      [
        'explicit fresh work alongside avoided tokens',
        { total: 50, cached: 97, numRequests: 0 },
        { cached: false },
        1,
      ],
      ['a partial cache hit', { total: 9, cached: 3, numRequests: 0 }, undefined, 1],
      [
        'a full cache hit without a response cache flag',
        { total: 40, cached: 40, numRequests: 0 },
        undefined,
        0,
      ],
    ] as const)('counts requests for %s', (_condition, usage, options, numRequests) => {
      const assertions = createEmptyAssertions();
      accumulateGradingRequest(assertions, usage, options);
      expect(assertions).toMatchObject({ total: 0, cached: 0, ...usage, numRequests });
    });
  });

  it('preserves cumulative assertion requests and reasoning details', () => {
    const assertions = createEmptyAssertions();
    const usage = {
      total: 30,
      prompt: 20,
      completion: 10,
      numRequests: 3,
      completionDetails: { reasoning: 7, cacheCreationInputTokens: 11 },
    };
    accumulateAssertionTokenUsage(assertions, structuredClone(usage));
    expect(assertions).toMatchObject(usage);
  });

  it('normalizes partial usage without flattening attacker, grader or incurred usage into the target', () => {
    const usage = {
      total: 25,
      prompt: 20,
      completion: 5,
      numRequests: 1,
      completionDetails: { reasoning: 10, acceptedPrediction: 5, rejectedPrediction: 2 },
      assertions: { total: 20, prompt: 13, completion: 7 },
      attacker: {
        total: 90,
        prompt: 55,
        completion: 35,
        cached: 7,
        numRequests: 4,
        completionDetails: { reasoning: 12 },
      },
      generation: { total: 6 },
      incurredTokenUsage: { total: 10, assertions: { total: 15 } },
    };
    expect(normalizeTokenUsage(usage)).toEqual({ ...usage, cached: 0 });
    expect(normalizeTokenUsage({ total: 50, completionDetails: { reasoning: 5 } })).toMatchObject({
      total: 50,
      prompt: 0,
      completion: 0,
      cached: 0,
      numRequests: 0,
      completionDetails: { reasoning: 5 },
      assertions: { total: 0 },
    });
  });
});

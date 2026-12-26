import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '../../src/database/index';
import { runDbMigrations } from '../../src/migrate';
import { ResultFailureReason } from '../../src/types/index';
import { calculateFilteredMetrics } from '../../src/util/calculateFilteredMetrics';
import { createEvaluateResult } from '../factories/eval';
import EvalFactory from '../factories/evalFactory';
import { createGradingResult } from '../factories/gradingResult';
import { clearEvalTables } from './evalDb';

import type Eval from '../../src/models/eval';
import type { EvaluateResult, TokenUsage } from '../../src/types/index';

describe('calculateFilteredMetrics', () => {
  let record: Eval;
  beforeAll(() => runDbMigrations());
  beforeEach(async () => {
    await clearEvalTables();
    record = await EvalFactory.createEmpty();
  });

  const add = (row: Partial<EvaluateResult>) => record.addResult(createEvaluateResult(row));
  function metrics(filter = sql`1`, numPrompts = 1) {
    return calculateFilteredMetrics({
      evalId: record.id,
      numPrompts,
      whereSql: sql`eval_id = ${record.id} AND (${filter})`,
    });
  }

  it.each(['constructor', 'toString', '__proto__'])(
    'preserves stored metric %s in filtered summaries',
    async (metric) => {
      for (const testIdx of [0, 1]) {
        await record.addResult(
          createEvaluateResult({
            testIdx,
            namedScores: Object.fromEntries([[metric, 0.75]]),
            gradingResult: {
              pass: true,
              score: 0.75,
              reason: 'fixture',
              namedScoreWeights: Object.fromEntries([[metric, 2]]),
            },
          }),
        );
      }
      const metrics = await calculateFilteredMetrics({
        evalId: record.id,
        numPrompts: 1,
        whereSql: sql`eval_id = ${record.id}`,
      });
      expect(metrics[0].namedScores).toEqual(Object.fromEntries([[metric, 3]]));
      expect(metrics[0].namedScoresCount).toEqual(Object.fromEntries([[metric, 2]]));
      expect(metrics[0].namedScoreWeights).toEqual(Object.fromEntries([[metric, 4]]));
      expect(Object.getPrototypeOf(metrics[0].namedScores)).toBe(Object.prototype);
    },
  );

  it('rejects more than 50,000 matching rows while smaller filtered selections still count', async () => {
    const db = await getDb();
    await db.run(sql`
      WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM rows WHERE n < 50001)
      INSERT INTO eval_results (id, eval_id, prompt_idx, test_idx, test_case, prompt, provider, success, score)
      SELECT 'row-' || n, ${record.id}, 0, n, '{}', '{}', '{}', 1, 1 FROM rows
    `);
    expect(await metrics(sql`test_idx = 50001`)).toMatchObject([{ testPassCount: 1 }]);
    await expect(metrics()).rejects.toThrow('exceeds maximum 50000');
  });

  it('sums matching rows and their individual verdicts by prompt index', async () => {
    const pass = createGradingResult();
    const fail = createGradingResult({ pass: false, score: 0 });
    await add({
      latencyMs: 12,
      gradingResult: { ...pass, componentResults: [pass, pass] },
      response: { tokenUsage: { prompt: 5, completion: 3 } },
    });
    await add({
      testIdx: 1,
      latencyMs: 24,
      score: 0.25,
      success: false,
      failureReason: ResultFailureReason.ASSERT,
      gradingResult: { ...fail, componentResults: [pass, fail] },
      response: { tokenUsage: { prompt: 8, completion: 2 } },
    });
    await add({
      promptIdx: 1,
      latencyMs: 5,
      success: false,
      score: 0,
      failureReason: ResultFailureReason.ERROR,
      gradingResult: null,
      response: { error: 'Timeout' },
    });
    // Older failed rows can have the default failure reason.
    await add({
      promptIdx: 1,
      testIdx: 1,
      success: false,
      score: 0,
      failureReason: ResultFailureReason.NONE,
      gradingResult: null,
      response: { output: 'legacy' },
    });
    await add({ testIdx: 2, gradingResult: { ...pass, componentResults: [pass] } });
    await add({ promptIdx: 2 });

    expect(await metrics(sql`test_idx < 2`, 2)).toMatchObject([
      {
        testPassCount: 1,
        testFailCount: 1,
        testErrorCount: 0,
        score: 1.25,
        assertPassCount: 3,
        assertFailCount: 1,
        totalLatencyMs: 36,
        tokenUsage: { total: 18, prompt: 13, completion: 5, numRequests: 2 },
      },
      {
        testPassCount: 0,
        testFailCount: 1,
        testErrorCount: 1,
        score: 0,
        assertPassCount: 0,
        assertFailCount: 0,
        totalLatencyMs: 5,
        tokenUsage: { total: 0, prompt: 0, completion: 0, cached: 0, numRequests: 0 },
      },
    ]);
  });

  it('combines weighted averages with legacy totals for each selected metric and prompt', async () => {
    await add({
      namedScores: { accuracy: 0.75, relevance: 0.25 },
      gradingResult: createGradingResult({ namedScoreWeights: { accuracy: 4, relevance: 2 } }),
    });
    await add({ testIdx: 1, namedScores: { accuracy: 0.5 } });
    await add({ promptIdx: 1, namedScores: { accuracy: 0.25 } });
    await add({ promptIdx: 2 });
    await add({ testIdx: 2, namedScores: { accuracy: 1 } });

    const [first, second, ungraded] = await metrics(sql`test_idx < 2`, 3);
    expect(first.namedScores).toEqual({ accuracy: 3.5, relevance: 0.5 });
    expect(first.namedScoresCount).toEqual({ accuracy: 2, relevance: 1 });
    expect(first.namedScoreWeights).toEqual({ accuracy: 5, relevance: 2 });
    expect(second.namedScores).toEqual({ accuracy: 0.25 });
    expect(second.namedScoresCount).toEqual({ accuracy: 1 });
    expect(second.namedScoreWeights).toEqual({ accuracy: 1 });
    expect(ungraded.namedScores).toEqual({});
    expect(ungraded.namedScoresCount).toEqual({});
  });

  it('reports query errors instead of counting the selection as empty', async () => {
    await expect(metrics(sql`missing_column = 1`)).rejects.toThrow();
  });

  it('returns empty metrics for each prompt when the filter matches nothing', async () => {
    await add({ latencyMs: 100, cost: 3 });
    const results = await metrics(sql`failure_reason = ${ResultFailureReason.ERROR}`, 2);
    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result).toMatchObject({
        score: 0,
        testPassCount: 0,
        testFailCount: 0,
        testErrorCount: 0,
        assertPassCount: 0,
        assertFailCount: 0,
        totalLatencyMs: 0,
        cost: 0,
        tokenUsage: { total: 0, prompt: 0, completion: 0, cached: 0, numRequests: 0 },
      });
    }
  });

  it('counts cached target responses and honors explicit incurred costs within the selection', async () => {
    await add({ cost: 2, response: { cached: true, tokenUsage: { total: 0 } } });
    await add({
      testIdx: 1,
      cost: 2,
      response: { tokenUsage: { total: 10, cached: 10 } },
      gradingResult: createGradingResult({
        tokensUsed: { total: 5, cached: 5 },
        metadata: { cachedResponse: true },
      }),
    });
    await add({ testIdx: 2, cost: 1, response: { cached: true, incurredCost: 0.5 } });
    await add({ testIdx: 3, cost: 1, response: { incurredCost: 0 } });

    expect(await metrics(sql`test_idx < 2`)).toMatchObject([
      { testPassCount: 2, testCacheHitCount: 1 },
    ]);
    expect(await metrics()).toMatchObject([{ cost: 6, incurredCost: 2.5, testCacheHitCount: 2 }]);
    expect(await metrics(sql`test_idx = 0`)).toMatchObject([
      { cost: 2, incurredCost: 0, testCacheHitCount: 1 },
    ]);
    const [legacy] = await metrics(sql`test_idx = 1`);
    expect(legacy).toMatchObject({ cost: 2, testCacheHitCount: 0 });
    expect(legacy.incurredCost).toBeUndefined();
  });

  describe('token usage aggregation', () => {
    async function filteredUsage({
      tokenUsage,
      gradingUsage,
      gradingCached,
      responseCached,
    }: {
      tokenUsage: TokenUsage;
      gradingUsage: TokenUsage;
      gradingCached?: boolean;
      responseCached?: boolean;
    }) {
      await add({
        testIdx: 0,
        response: { output: 'test output', cached: responseCached, tokenUsage },
        gradingResult: createGradingResult({
          tokensUsed: gradingUsage,
          ...(gradingCached && { metadata: { cachedResponse: true } }),
        }),
      });
      await add({
        testIdx: 1,
        response: {
          tokenUsage: { total: 999, numRequests: 7, attacker: { total: 888, numRequests: 4 } },
        },
      });
      const [result] = await metrics(sql`test_idx = 0`);
      return result.tokenUsage;
    }

    it('aggregates target probes, attacker usage, and both grading sources for filtered rows', async () => {
      const usage = await filteredUsage({
        tokenUsage: {
          prompt: 10,
          completion: 5,
          numRequests: 3,
          attacker: { prompt: 7, completion: 3, numRequests: 2 },
          assertions: { prompt: 4, completion: 1, numRequests: 1 },
        },
        gradingUsage: { prompt: 6, completion: 2, numRequests: 1 },
      });

      expect(usage).toMatchObject({
        total: 15,
        prompt: 10,
        completion: 5,
        numRequests: 3,
        attacker: { total: 10, prompt: 7, completion: 3, numRequests: 2 },
        assertions: { total: 13, prompt: 10, completion: 3, numRequests: 2 },
      });
    });

    it('preserves cached grading footprint without counting it as incurred usage', async () => {
      const usage = await filteredUsage({
        tokenUsage: {
          total: 0,
          prompt: 20,
          completion: 10,
          cached: 30,
          numRequests: 0,
          attacker: { total: 0, prompt: 5, completion: 2, cached: 7, numRequests: 0 },
          assertions: { prompt: 4, completion: 2, cached: 6, numRequests: 0 },
        },
        gradingUsage: { total: 12, prompt: 8, completion: 4, numRequests: 1 },
        gradingCached: true,
      });

      expect(usage).toMatchObject({
        total: 0,
        cached: 30,
        numRequests: 0,
        attacker: { total: 0, cached: 7, numRequests: 0 },
        assertions: { total: 12, prompt: 12, completion: 6, cached: 18, numRequests: 1 },
        incurredTokenUsage: { assertions: { total: 0, numRequests: 0 } },
      });
    });

    it('preserves both logical and incurred buckets for filtered mixed-cache results', async () => {
      const target = { total: 100, prompt: 60, completion: 40, numRequests: 2 };
      const attacker = { total: 40, prompt: 25, completion: 15, numRequests: 2 };
      const incurred = {
        total: 30,
        prompt: 20,
        completion: 10,
        numRequests: 1,
        attacker: { total: 10, prompt: 7, completion: 3, numRequests: 1 },
      };
      const usage = await filteredUsage({
        tokenUsage: {
          ...target,
          cached: 70,
          attacker: { ...attacker, cached: 30 },
          assertions: { total: 18, prompt: 11, completion: 7, cached: 12, numRequests: 2 },
          incurredTokenUsage: {
            ...structuredClone(incurred),
            assertions: { total: 6, prompt: 4, completion: 2, numRequests: 1 },
          },
        },
        gradingUsage: {
          total: 50,
          prompt: 30,
          completion: 20,
          cached: 30,
          numRequests: 2,
          incurredTokenUsage: { total: 20, prompt: 12, completion: 8, numRequests: 1 },
        },
      });
      expect(usage).toMatchObject({
        ...target,
        attacker,
        assertions: { total: 68, prompt: 41, completion: 27, numRequests: 4 },
        incurredTokenUsage: {
          ...incurred,
          assertions: { total: 26, prompt: 16, completion: 10, numRequests: 2 },
        },
      });
    });

    it('retains fresh grading in incurred usage when a filtered target was cached', async () => {
      const usage = await filteredUsage({
        responseCached: true,
        tokenUsage: {
          total: 100,
          prompt: 60,
          completion: 40,
          cached: 100,
          numRequests: 1,
          incurredTokenUsage: { total: 0, numRequests: 0 },
        },
        gradingUsage: { total: 37, prompt: 23, completion: 14, numRequests: 1 },
      });

      expect(usage).toMatchObject({
        total: 100,
        numRequests: 1,
        assertions: { total: 37, numRequests: 1 },
        incurredTokenUsage: {
          total: 0,
          numRequests: 0,
          assertions: { total: 37, prompt: 23, completion: 14, numRequests: 1 },
        },
      });
    });

    it('preserves fresh provider-side cached prompts when request counts are omitted', async () => {
      const usage = await filteredUsage({
        tokenUsage: {
          prompt: 10,
          completion: 0,
          cached: 10,
          attacker: { prompt: 8, completion: 0, cached: 8 },
          assertions: { prompt: 6, completion: 0, cached: 6 },
        },
        gradingUsage: { prompt: 4, completion: 0, cached: 4 },
      });

      expect(usage).toMatchObject({
        total: 10,
        prompt: 10,
        cached: 10,
        numRequests: 1,
        attacker: { total: 8, cached: 8, numRequests: 1 },
        assertions: { total: 10, cached: 10, numRequests: 2 },
      });
    });
  });
});

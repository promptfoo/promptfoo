import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../src/database';
import { updateSignalFile } from '../../src/database/signal';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { createApp } from '../../src/server/server';
import { STRIPPED_TABLE_CELL_PROMPT } from '../../src/util/eval/evalTableUtils';
import invariant from '../../src/util/invariant';
import EvalFactory from '../factories/evalFactory';
import { setupTestServer } from '../util/testServer';

import type { EvaluateResult, GradingResult } from '../../src/types/index';

vi.mock('../../src/database/signal', async () => {
  const actual = await vi.importActual('../../src/database/signal');
  return {
    ...actual,
    updateSignalFile: vi.fn(),
  };
});

describe('eval routes', () => {
  const testEvalIds = new Set<string>();

  const api = setupTestServer(createApp, runDbMigrations);

  afterEach(async () => {
    vi.restoreAllMocks();

    // More robust cleanup with proper error handling
    const cleanupPromises = Array.from(testEvalIds).map(async (evalId) => {
      try {
        const eval_ = await Eval.findById(evalId);
        if (eval_) {
          await eval_.delete();
        }
      } catch (error) {
        // Log the error instead of silently ignoring it
        console.error(`Failed to cleanup eval ${evalId}:`, error);
      }
    });

    // Wait for all cleanups to complete
    await Promise.allSettled(cleanupPromises);
    testEvalIds.clear();
    vi.resetAllMocks();
  });

  function mockTablePayloadRangeError(shouldThrow: (attempt: number) => boolean) {
    const originalStringify = JSON.stringify;
    let tablePayloadAttempts = 0;

    return vi
      .spyOn(JSON, 'stringify')
      .mockImplementation((...args: Parameters<typeof JSON.stringify>) => {
        const value = args[0];
        if (value && typeof value === 'object' && 'table' in value && 'totalCount' in value) {
          tablePayloadAttempts += 1;
          if (shouldThrow(tablePayloadAttempts)) {
            throw new RangeError('Invalid string length');
          }
        }
        return originalStringify.apply(JSON, args);
      });
  }

  async function setResultPromptRaws(eval_: Eval, raws: string[]) {
    const results = await eval_.getResults();
    await Promise.all(
      raws.map(async (raw, index) => {
        const result = results[index];
        invariant(result instanceof EvalResult, 'EvalResult is required');
        result.prompt = { ...result.prompt, raw };
        await result.save();
      }),
    );
  }

  function createManualRatingPayload(
    originalResult: Pick<EvaluateResult, 'gradingResult'>,
    pass: boolean,
  ): GradingResult {
    const score = pass ? 1 : 0;
    const reason = 'Manual result (overrides all other grading results)';
    return {
      ...originalResult.gradingResult,
      pass,
      score,
      reason,
      componentResults: [
        ...(originalResult.gradingResult?.componentResults?.filter(
          (result) => result.assertion?.type !== 'human',
        ) ?? []),
        { pass, score, reason, assertion: { type: 'human' } },
      ],
    };
  }

  describe('POST /', () => {
    it('returns 500 when v4 prompt persistence fails', async () => {
      const createSpy = vi.spyOn(Eval, 'create');
      vi.spyOn(Eval.prototype, 'addPrompts').mockRejectedValueOnce(
        new Error('prompt persistence failed'),
      );

      const res = await api.post('/api/eval').send({
        config: {
          description: 'v4 save test',
          tests: [],
        },
        prompts: [{ raw: 'hello', label: 'hello' }],
        results: [],
      });

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'Failed to write eval to database' });

      const createdEval = await createSpy.mock.results[0]?.value;
      if (createdEval) {
        testEvalIds.add(createdEval.id);
      }
    });
  });

  describe('post("/:evalId/results/:id/rating")', () => {
    it('rejects result ratings when the URL eval does not own the result', async () => {
      const evalA = await EvalFactory.create();
      const evalB = await EvalFactory.create();
      testEvalIds.add(evalA.id);
      testEvalIds.add(evalB.id);

      const resultsB = await evalB.getResults();
      const resultB = resultsB[0];
      invariant(resultB.id, 'Result ID is required');
      const originalResultB = {
        gradingResult: structuredClone(resultB.gradingResult),
        score: resultB.score,
        success: resultB.success,
      };
      const originalEvalAMetrics = structuredClone(evalA.prompts[resultB.promptIdx].metrics);
      const originalEvalBMetrics = structuredClone(evalB.prompts[resultB.promptIdx].metrics);

      const res = await api
        .post(`/api/eval/${evalA.id}/results/${resultB.id}/rating`)
        .send(createManualRatingPayload(resultB, false));

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Result not found');

      const updatedResultB = await EvalResult.findById(resultB.id);
      expect(updatedResultB?.gradingResult).toEqual(originalResultB.gradingResult);
      expect(updatedResultB?.score).toBe(originalResultB.score);
      expect(updatedResultB?.success).toBe(originalResultB.success);

      const updatedEvalA = await Eval.findById(evalA.id);
      const updatedEvalB = await Eval.findById(evalB.id);
      invariant(updatedEvalA, 'Eval A is required');
      invariant(updatedEvalB, 'Eval B is required');
      expect(updatedEvalA.prompts[resultB.promptIdx].metrics).toEqual(originalEvalAMetrics);
      expect(updatedEvalB.prompts[resultB.promptIdx].metrics).toEqual(originalEvalBMetrics);
    });

    it.each([
      { label: 'an object', componentResults: {} },
      { label: 'a string', componentResults: 'invalid' },
      { label: 'a null entry', componentResults: [null] },
      { label: 'an entry without pass', componentResults: [{}] },
      { label: 'an entry with a non-boolean pass', componentResults: [{ pass: 'true' }] },
    ])(
      'rejects componentResults containing $label without persisting changes',
      async ({ componentResults }) => {
        const eval_ = await EvalFactory.create();
        testEvalIds.add(eval_.id);
        const result = (await eval_.getResults())[0];
        invariant(result.id, 'Result ID is required');
        const originalMetrics = eval_.prompts[result.promptIdx].metrics;

        const res = await api.post(`/api/eval/${eval_.id}/results/${result.id}/rating`).send({
          pass: false,
          score: 0,
          componentResults,
        });

        expect(res.status).toBe(400);
        expect(res.body.error).toContain('componentResults');
        const updatedResult = await EvalResult.findById(result.id);
        expect(updatedResult?.gradingResult).toEqual(result.gradingResult);
        expect(updatedResult?.success).toBe(result.success);
        expect(updatedResult?.score).toBe(result.score);
        const updatedEval = await Eval.findById(eval_.id);
        expect(updatedEval?.prompts[result.promptIdx].metrics).toEqual(originalMetrics);
      },
    );

    it('replaces a persisted legacy manual grade containing malformed components', async () => {
      const eval_ = await EvalFactory.create();
      testEvalIds.add(eval_.id);
      const result = (await eval_.getResults())[0];
      invariant(result.id, 'Result ID is required');
      invariant(result.gradingResult, 'Grading result is required');
      const metrics = eval_.prompts[result.promptIdx].metrics;
      invariant(metrics, 'Metrics are required');
      const originalMetrics = structuredClone(metrics);
      const manualGrade = createManualRatingPayload(result, true);
      const human = manualGrade.componentResults?.find(
        (component) => component.assertion?.type === 'human',
      );
      invariant(human, 'Manual assertion is required');
      const legacyGrade = {
        ...manualGrade,
        componentResults: [
          human,
          null,
          { pass: 'true' },
          ...(result.gradingResult.componentResults ?? []),
        ],
      };
      const db = await getDb();
      await db.run(sql`
        UPDATE eval_results
        SET grading_result = ${JSON.stringify(legacyGrade)}
        WHERE id = ${result.id}
      `);
      metrics.assertPassCount += 2;
      await eval_.save();

      for (let attempt = 0; attempt < 2; attempt++) {
        const annotationRes = await api
          .post(`/api/eval/${eval_.id}/results/${result.id}/rating`)
          .send({ pass: true, score: 1, comment: 'Reviewed' });
        expect(annotationRes.status).toBe(200);
        expect(annotationRes.body.gradingResult.componentResults).toEqual([
          human,
          { pass: 'true' },
          ...(result.gradingResult.componentResults ?? []),
        ]);
        const annotatedEval = await Eval.findById(eval_.id);
        expect(annotatedEval?.prompts[result.promptIdx].metrics).toEqual(metrics);
      }

      const payload = createManualRatingPayload(result, false);
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await api
          .post(`/api/eval/${eval_.id}/results/${result.id}/rating`)
          .send(payload);
        expect(res.status).toBe(200);
        const updatedResult = await EvalResult.findById(result.id);
        expect(updatedResult?.gradingResult).toEqual(payload);
        const updatedEval = await Eval.findById(eval_.id);
        expect(updatedEval?.prompts[result.promptIdx].metrics).toEqual({
          ...originalMetrics,
          score: 0,
          testPassCount: 0,
          testFailCount: 2,
          assertPassCount: 1,
          assertFailCount: 2,
        });
      }
    });

    it.each([
      { resultIndex: 0, legacyPass: 'true', pass: false, score: 0, passes: 0, failures: 2 },
      { resultIndex: 1, legacyPass: 0, pass: true, score: 1, passes: 2, failures: 0 },
    ])(
      'reconciles legacy human pass=$legacyPass on replacement and retry',
      async ({ resultIndex, legacyPass, pass, score, passes, failures }) => {
        const eval_ = await EvalFactory.create();
        testEvalIds.add(eval_.id);
        const result = (await eval_.getResults())[resultIndex];
        invariant(result.id, 'Result ID is required');
        const originalMetrics = eval_.prompts[result.promptIdx].metrics;
        const legacyGrade = {
          pass: result.success,
          score: result.score,
          reason: 'Legacy manual rating',
          componentResults: [
            {
              pass: legacyPass,
              score: result.score,
              reason: 'Legacy manual rating',
              assertion: { type: 'human' },
            },
          ],
        };
        const db = await getDb();
        await db.run(sql`
        UPDATE eval_results
        SET grading_result = ${JSON.stringify(legacyGrade)}
        WHERE id = ${result.id}
      `);
        const annotation = await api
          .post(`/api/eval/${eval_.id}/results/${result.id}/rating`)
          .send({
            pass: result.success,
            score: result.score,
            comment: 'Reviewed',
          });
        expect(annotation.status).toBe(200);
        expect(annotation.body.gradingResult.componentResults).toEqual(
          legacyGrade.componentResults,
        );
        const payload = {
          pass,
          score,
          reason: 'Manual correction',
          componentResults: [
            { pass, score, reason: 'Manual correction', assertion: { type: 'human' } },
          ],
        };

        for (let attempt = 0; attempt < 2; attempt++) {
          const res = await api
            .post(`/api/eval/${eval_.id}/results/${result.id}/rating`)
            .send(payload);
          expect(res.status).toBe(200);
          const updatedResult = await EvalResult.findById(result.id);
          expect(updatedResult?.gradingResult).toEqual(payload);
          const updatedEval = await Eval.findById(eval_.id);
          expect(updatedEval?.prompts[result.promptIdx].metrics).toEqual({
            ...originalMetrics,
            score: resultIndex === 0 ? 0 : 2,
            testPassCount: passes,
            testFailCount: failures,
            assertPassCount: passes,
            assertFailCount: failures,
          });
        }
      },
    );

    it('returns the persisted result row so SDK clients see refreshed metrics', async () => {
      const eval_ = await EvalFactory.create();
      testEvalIds.add(eval_.id);
      const results = await eval_.getResults();
      // Pick the failing result so flipping `pass=true` produces a real
      // state transition. With `results[0]` (already passing), every numeric
      // field would be unchanged and the test couldn't distinguish a fresh
      // post-rating row from a pre-rating snapshot.
      const result = results[1];
      invariant(result.id, 'Result ID is required');
      expect(result.gradingResult?.pass).toBe(false);
      expect(result.score).toBe(0);
      expect(result.success).toBe(false);

      const res = await api
        .post(`/api/eval/${eval_.id}/results/${result.id}/rating`)
        .send(createManualRatingPayload(result, true));

      expect(res.status).toBe(200);
      // The body must reflect the *post-rating* state, not just include the
      // row's id — external SDK consumers depend on reading refreshed
      // grading state without a follow-up GET. If the route ever regressed
      // to returning a pre-save snapshot or a generic `{message}` envelope,
      // the strict equality on flipped fields below would catch it.
      expect(res.body.id).toBe(result.id);
      expect(res.body.success).toBe(true);
      expect(res.body.score).toBe(1);
      expect(res.body.gradingResult?.pass).toBe(true);
      expect(res.body.gradingResult?.score).toBe(1);
      expect(res.body.gradingResult?.reason).toContain('Manual result');
    });

    it('rolls back a score edit if saving totals fails and notifies only after a successful retry', async () => {
      const eval_ = await EvalFactory.create();
      testEvalIds.add(eval_.id);
      const result = (await eval_.getResults())[0];
      invariant(result.id, 'Result ID is required');
      const rate = () =>
        api.post(`/api/eval/${eval_.id}/results/${result.id}/rating`).send({
          pass: result.success,
          score: 0.25,
        });
      const db = await getDb();
      vi.mocked(updateSignalFile).mockClear();
      await db.run(sql`CREATE TRIGGER reject_rating BEFORE UPDATE OF prompts ON evals
        BEGIN SELECT RAISE(ABORT, 'blocked'); END`);
      try {
        const res = await rate();
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: 'Failed to submit rating' });
        expect((await EvalResult.findById(result.id))?.score).toBe(result.score);
        expect(updateSignalFile).not.toHaveBeenCalled();
      } finally {
        await db.run(sql`DROP TRIGGER reject_rating`);
      }
      expect((await rate()).status).toBe(200);
      expect(updateSignalFile).toHaveBeenCalledExactlyOnceWith(eval_.id);
      expect((await EvalResult.findById(result.id))?.score).toBe(0.25);
      expect((await Eval.findById(eval_.id))?.prompts[result.promptIdx].metrics?.score).toBe(0.25);
    });

    it('preserves partial legacy metrics on annotation and rejects a delta without a baseline', async () => {
      const eval_ = await EvalFactory.create();
      testEvalIds.add(eval_.id);
      const [result] = await eval_.getResults();
      invariant(result.id, 'Result ID is required');
      const metrics = { testPassCount: 1, assertPassCount: 1, assertFailCount: null };
      const prompts = JSON.stringify(eval_.prompts.map((prompt) => ({ ...prompt, metrics })));
      const db = await getDb();
      await db.run(sql`UPDATE evals SET prompts = ${prompts} WHERE id = ${eval_.id}`);
      const url = `/api/eval/${eval_.id}/results/${result.id}/rating`;

      const annotation = await api.post(url).send({ pass: true, score: 1, comment: 'Reviewed' });
      expect(annotation.status).toBe(200);
      expect(annotation.body.gradingResult.comment).toBe('Reviewed');
      expect(annotation.body.gradingResult.componentResults).toEqual(
        result.gradingResult?.componentResults,
      );
      expect((await Eval.findById(eval_.id))?.prompts[result.promptIdx].metrics).toEqual(metrics);

      vi.mocked(updateSignalFile).mockClear();
      const rating = await api.post(url).send({ pass: true, score: 0.5 });
      expect(rating.status).toBe(400);
      expect(rating.body).toEqual({ error: 'Prompt metrics not found' });
      expect((await EvalResult.findById(result.id))?.gradingResult).toEqual(
        annotation.body.gradingResult,
      );
      expect((await Eval.findById(eval_.id))?.prompts[result.promptIdx].metrics).toEqual(metrics);
      expect(updateSignalFile).not.toHaveBeenCalled();
    });

    it('moves a rated provider error between the pass and error totals', async () => {
      const eval_ = await EvalFactory.create({ numResults: 1, resultTypes: ['error'] });
      testEvalIds.add(eval_.id);
      const [result] = await eval_.getResults();
      const metrics = eval_.prompts[result.promptIdx].metrics;
      invariant(metrics, 'Metrics are required');
      Object.assign(metrics, {
        score: result.score,
        testPassCount: 0,
        testFailCount: 0,
        testErrorCount: 1,
      });
      await eval_.save();
      const url = `/api/eval/${eval_.id}/results/${result.id}/rating`;

      for (const pass of [true, false]) {
        const res = await api.post(url).send({ pass, score: Number(pass) });
        expect(res.status).toBe(200);
        expect(res.body.failureReason).toBe(result.failureReason);
        expect((await Eval.findById(eval_.id))?.prompts[result.promptIdx].metrics).toEqual({
          ...metrics,
          score: Number(pass),
          testPassCount: Number(pass),
          testErrorCount: Number(!pass),
        });
      }
    });

    it('keeps both score deltas when two results for the same prompt are rated concurrently', async () => {
      const eval_ = await EvalFactory.create();
      testEvalIds.add(eval_.id);
      const results = await eval_.getResults();

      const responses = await Promise.all(
        results.map((result, index) =>
          api.post(`/api/eval/${eval_.id}/results/${result.id}/rating`).send({
            pass: result.success,
            score: index === 0 ? 0.25 : 0.5,
          }),
        ),
      );

      expect(responses.map((res) => res.status)).toEqual([200, 200]);
      expect(responses.map((res) => res.body.score)).toEqual([0.25, 0.5]);
      expect((await Eval.findById(eval_.id))?.prompts[0].metrics).toEqual({
        ...eval_.prompts[0].metrics,
        score: 0.75,
      });
    });

    it.each([
      { name: 'verdict', payload: { pass: false, score: 0 }, score: 0, passes: 0, failures: 2 },
      { name: 'score', payload: { pass: true, score: 0.25 }, score: 0.25, passes: 1, failures: 1 },
      {
        name: 'annotation',
        payload: { pass: true, score: 1, comment: '!highlight Note' },
        score: 1,
        passes: 1,
        failures: 1,
      },
    ])(
      'preserves assertions for a partial $name update and retry',
      async ({ payload, score, passes, failures }) => {
        const eval_ = await EvalFactory.create();
        testEvalIds.add(eval_.id);
        const result = (await eval_.getResults())[0];
        invariant(result.id, 'Result ID is required');
        const originalMetrics = eval_.prompts[result.promptIdx].metrics;

        for (let attempt = 0; attempt < 2; attempt++) {
          const res = await api
            .post(`/api/eval/${eval_.id}/results/${result.id}/rating`)
            .send(payload);
          expect(res.status).toBe(200);
          const updatedResult = await EvalResult.findById(result.id);
          expect(updatedResult?.gradingResult?.componentResults).toEqual(
            result.gradingResult?.componentResults,
          );
          expect(updatedResult?.success).toBe(payload.pass);
          expect(updatedResult?.score).toBe(payload.score);
          const updatedEval = await Eval.findById(eval_.id);
          expect(updatedEval?.prompts[result.promptIdx].metrics).toEqual({
            ...originalMetrics,
            score,
            testPassCount: passes,
            testFailCount: failures,
          });
        }
      },
    );

    it('updates an existing human rating on partial verdict and score changes', async () => {
      const eval_ = await EvalFactory.create();
      testEvalIds.add(eval_.id);
      const result = (await eval_.getResults())[0];
      invariant(result.id, 'Result ID is required');
      const originalMetrics = eval_.prompts[result.promptIdx].metrics;
      const manualGrade = createManualRatingPayload(result, false);
      const human = manualGrade.componentResults?.find(
        (component) => component.assertion?.type === 'human',
      );
      invariant(human, 'Manual assertion is required');
      human.reason = 'Reviewer marked this result as failing';
      human.comment = 'Review note';
      const url = `/api/eval/${eval_.id}/results/${result.id}/rating`;
      expect((await api.post(url).send(manualGrade)).status).toBe(200);

      for (const payload of [
        { pass: true, score: 1 },
        { pass: true, score: 1 },
        { pass: true, score: 0.5, reason: 'Adjusted score after review' },
        { pass: false, score: 0 },
        { pass: false, score: 0 },
      ]) {
        const { pass, score } = payload;
        const res = await api.post(url).send(payload);
        expect(res.status).toBe(200);
        const updatedResult = await EvalResult.findById(result.id);
        const components = updatedResult?.gradingResult?.componentResults;
        expect(components).toHaveLength(2);
        expect(components?.[0]).toEqual(result.gradingResult?.componentResults?.[0]);
        expect(components?.[1]).toEqual({
          ...human,
          pass,
          score,
          reason: payload.reason ?? 'Manual result (overrides all other grading results)',
        });
        const tableRes = await api.get(`/api/eval/${eval_.id}/table`);
        const output = tableRes.body.table.body[0].outputs[result.promptIdx];
        expect(output.pass).toBe(pass);
        expect(output.gradingResult.componentResults[1].pass).toBe(pass);
        const updatedEval = await Eval.findById(eval_.id);
        expect(updatedEval?.prompts[result.promptIdx].metrics).toEqual({
          ...originalMetrics,
          score,
          testPassCount: pass ? 1 : 0,
          testFailCount: pass ? 1 : 2,
          assertPassCount: pass ? 2 : 1,
          assertFailCount: pass ? 1 : 2,
        });
      }
    });

    it.each([{ componentResults: [] }, { componentResults: null }])(
      'clears assertions only when components are supplied ($componentResults)',
      async ({ componentResults }) => {
        const eval_ = await EvalFactory.create();
        testEvalIds.add(eval_.id);
        const result = (await eval_.getResults())[0];
        invariant(result.id, 'Result ID is required');
        const originalMetrics = eval_.prompts[result.promptIdx].metrics;

        for (let attempt = 0; attempt < 2; attempt++) {
          const res = await api.post(`/api/eval/${eval_.id}/results/${result.id}/rating`).send({
            pass: true,
            score: 1,
            componentResults,
          });
          expect(res.status).toBe(200);
          const updatedResult = await EvalResult.findById(result.id);
          expect(updatedResult?.gradingResult?.componentResults).toEqual(componentResults);
          const updatedEval = await Eval.findById(eval_.id);
          expect(updatedEval?.prompts[result.promptIdx].metrics).toEqual({
            ...originalMetrics,
            assertPassCount: 0,
          });
        }
      },
    );

    it.each([
      { resultIndex: 0, manualOverride: false },
      { resultIndex: 1, manualOverride: false },
      { resultIndex: 0, manualOverride: true },
      { resultIndex: 1, manualOverride: true },
    ])(
      'keeps metrics unchanged across repeated annotations ($resultIndex, manual=$manualOverride)',
      async ({ resultIndex, manualOverride }) => {
        const eval_ = await EvalFactory.create();
        testEvalIds.add(eval_.id);
        const result = (await eval_.getResults())[resultIndex];
        const url = `/api/eval/${eval_.id}/results/${result.id}/rating`;
        const gradingResult = manualOverride
          ? createManualRatingPayload(result, !result.success)
          : result.gradingResult;
        invariant(gradingResult, 'Grading result is required');

        if (manualOverride) {
          expect((await api.post(url).send(gradingResult)).status).toBe(200);
        }
        const before = await Eval.findById(eval_.id);
        invariant(before, 'Eval is required');
        const expectedMetrics = before.prompts[result.promptIdx].metrics;

        for (const comment of ['Note', '!highlight Note', '!highlight Edited', 'Edited', '', '']) {
          const payload = { ...gradingResult, comment };
          const res = await api.post(url).send(payload);
          expect(res.status).toBe(200);
          expect(res.body.gradingResult).toEqual(payload);
          const updatedEval = await Eval.findById(eval_.id);
          expect(updatedEval?.prompts[result.promptIdx].metrics).toEqual(expectedMetrics);
        }
      },
    );

    it.each([{ componentResults: undefined }, { componentResults: [] }])(
      'handles a grading result without assertion components ($componentResults)',
      async ({ componentResults }) => {
        const eval_ = await EvalFactory.create();
        testEvalIds.add(eval_.id);
        const result = (await eval_.getResults())[0];
        invariant(result instanceof EvalResult, 'EvalResult is required');
        invariant(result.gradingResult, 'Grading result is required');
        result.gradingResult.componentResults = componentResults;
        await result.save();
        const metrics = eval_.prompts[result.promptIdx].metrics;
        invariant(metrics, 'Metrics are required');
        metrics.assertPassCount = 0;
        await eval_.save();
        const url = `/api/eval/${eval_.id}/results/${result.id}/rating`;

        for (const [gradingResult, assertPassCount] of [
          [{ ...result.gradingResult, comment: '!highlight Note' }, 0],
          [{ ...result.gradingResult, componentResults: null, comment: 'Note' }, 0],
          [createManualRatingPayload(result, true), 1],
          [{ ...result.gradingResult, componentResults: [] }, 0],
        ] as const) {
          expect((await api.post(url).send(gradingResult)).status).toBe(200);
          const updatedEval = await Eval.findById(eval_.id);
          expect(updatedEval?.prompts[result.promptIdx].metrics).toEqual({
            ...metrics,
            assertPassCount,
          });
        }
      },
    );

    it.each([0, 1])(
      'accounts for adding, flipping, and clearing manual assertions on result %i',
      async (resultIndex) => {
        const eval_ = await EvalFactory.create();
        testEvalIds.add(eval_.id);
        const result = (await eval_.getResults())[resultIndex];
        const url = `/api/eval/${eval_.id}/results/${result.id}/rating`;
        const originalGradingResult = result.gradingResult;
        invariant(originalGradingResult, 'Grading result is required');
        const originalMetrics = eval_.prompts[result.promptIdx].metrics;
        const passingMetrics = {
          ...originalMetrics,
          score: resultIndex === 0 ? 1 : 2,
          testPassCount: resultIndex === 0 ? 1 : 2,
          testFailCount: resultIndex === 0 ? 1 : 0,
          assertPassCount: 2,
          assertFailCount: 1,
        };
        const failingMetrics = {
          ...originalMetrics,
          score: resultIndex === 0 ? 0 : 1,
          testPassCount: resultIndex === 0 ? 0 : 1,
          testFailCount: resultIndex === 0 ? 2 : 1,
          assertPassCount: 1,
          assertFailCount: 2,
        };

        for (const [gradingResult, expectedMetrics] of [
          [createManualRatingPayload(result, true), passingMetrics],
          [createManualRatingPayload(result, false), failingMetrics],
          [originalGradingResult, originalMetrics],
          [createManualRatingPayload(result, true), passingMetrics],
          [originalGradingResult, originalMetrics],
        ] as const) {
          // Retrying any rating must not count the same assertion twice.
          for (let attempt = 0; attempt < 2; attempt++) {
            const res = await api.post(url).send(gradingResult);
            expect(res.status).toBe(200);
            expect(res.body.success).toBe(gradingResult.pass);
            expect(res.body.score).toBe(gradingResult.score);
            expect(res.body.gradingResult).toEqual(gradingResult);
            const updatedEval = await Eval.findById(eval_.id);
            expect(updatedEval?.prompts[result.promptIdx].metrics).toEqual(expectedMetrics);
          }
        }
      },
    );

    it.each([
      { resultIndex: 0, manualOverride: false },
      { resultIndex: 1, manualOverride: false },
      { resultIndex: 0, manualOverride: true },
      { resultIndex: 1, manualOverride: true },
    ])(
      'updates score totals without changing counts ($resultIndex, manual=$manualOverride)',
      async ({ resultIndex, manualOverride }) => {
        const eval_ = await EvalFactory.create();
        testEvalIds.add(eval_.id);
        const result = (await eval_.getResults())[resultIndex];
        const url = `/api/eval/${eval_.id}/results/${result.id}/rating`;
        const gradingResult = manualOverride
          ? createManualRatingPayload(result, !result.success)
          : result.gradingResult;
        invariant(gradingResult, 'Grading result is required');
        if (manualOverride) {
          expect((await api.post(url).send(gradingResult)).status).toBe(200);
        }
        const before = await Eval.findById(eval_.id);
        const originalMetrics = before?.prompts[result.promptIdx].metrics;
        invariant(originalMetrics, 'Metrics are required');

        for (const score of [0.25, 0.75, 0.75]) {
          const res = await api.post(url).send({ ...gradingResult, score });
          expect(res.status).toBe(200);
          expect(res.body.score).toBe(score);
          const updatedEval = await Eval.findById(eval_.id);
          expect(updatedEval?.prompts[result.promptIdx].metrics).toEqual({
            ...originalMetrics,
            score: originalMetrics.score - gradingResult.score + score,
          });
        }
      },
    );

    it('Passing test and the user marked it as passing (no change)', async () => {
      const eval_ = await EvalFactory.create();
      testEvalIds.add(eval_.id);

      const results = await eval_.getResults();
      const result = results[0];
      expect(eval_.prompts[result.promptIdx].metrics?.assertPassCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.assertFailCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.testPassCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.testFailCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.score).toBe(1);

      expect(result.gradingResult?.pass).toBe(true);
      expect(result.gradingResult?.score).toBe(1);
      const ratingPayload = createManualRatingPayload(result, true);

      const res = await api
        .post(`/api/eval/${eval_.id}/results/${result.id}/rating`)
        .send(ratingPayload);

      expect(res.status).toBe(200);
      invariant(result.id, 'Result ID is required');
      const updatedResult = await EvalResult.findById(result.id);
      expect(updatedResult?.gradingResult?.pass).toBe(true);
      expect(updatedResult?.gradingResult?.score).toBe(1);
      expect(updatedResult?.gradingResult?.componentResults).toHaveLength(2);
      expect(updatedResult?.gradingResult?.reason).toBe(
        'Manual result (overrides all other grading results)',
      );

      const updatedEval = await Eval.findById(eval_.id);
      invariant(updatedEval, 'Eval is required');
      expect(updatedEval.prompts[result.promptIdx].metrics?.score).toBe(1);
      expect(updatedEval.prompts[result.promptIdx].metrics?.assertPassCount).toBe(2);
      expect(updatedEval.prompts[result.promptIdx].metrics?.assertFailCount).toBe(1);
      expect(updatedEval.prompts[result.promptIdx].metrics?.testPassCount).toBe(1);
      expect(updatedEval.prompts[result.promptIdx].metrics?.testFailCount).toBe(1);
    });

    it('Passing test and the user changed it to failing', async () => {
      const eval_ = await EvalFactory.create();
      testEvalIds.add(eval_.id);

      const results = await eval_.getResults();
      const result = results[0];
      expect(eval_.prompts[result.promptIdx].metrics?.assertPassCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.assertFailCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.testPassCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.testFailCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.score).toBe(1);

      expect(result.gradingResult?.pass).toBe(true);
      expect(result.gradingResult?.score).toBe(1);
      const ratingPayload = createManualRatingPayload(result, false);
      const res = await api
        .post(`/api/eval/${eval_.id}/results/${result.id}/rating`)
        .send(ratingPayload);

      expect(res.status).toBe(200);
      invariant(result.id, 'Result ID is required');
      const updatedResult = await EvalResult.findById(result.id);
      expect(updatedResult?.gradingResult?.pass).toBe(false);
      expect(updatedResult?.gradingResult?.score).toBe(0);
      expect(updatedResult?.gradingResult?.componentResults).toHaveLength(2);
      expect(updatedResult?.gradingResult?.reason).toBe(
        'Manual result (overrides all other grading results)',
      );
      const updatedEval = await Eval.findById(eval_.id);
      invariant(updatedEval, 'Eval is required');
      expect(updatedEval.prompts[result.promptIdx].metrics?.assertPassCount).toBe(1);
      expect(updatedEval.prompts[result.promptIdx].metrics?.assertFailCount).toBe(2);
      expect(updatedEval.prompts[result.promptIdx].metrics?.score).toBe(0);
      expect(updatedEval.prompts[result.promptIdx].metrics?.testPassCount).toBe(0);
      expect(updatedEval.prompts[result.promptIdx].metrics?.testFailCount).toBe(2);
    });

    it('Failing test and the user changed it to passing', async () => {
      const eval_ = await EvalFactory.create();
      testEvalIds.add(eval_.id);

      const results = await eval_.getResults();
      const result = results[1];
      expect(eval_.prompts[result.promptIdx].metrics?.assertPassCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.assertFailCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.testPassCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.testFailCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.score).toBe(1);

      expect(result.gradingResult?.pass).toBe(false);
      expect(result.gradingResult?.score).toBe(0);

      const ratingPayload = createManualRatingPayload(result, true);

      const res = await api
        .post(`/api/eval/${eval_.id}/results/${result.id}/rating`)
        .send(ratingPayload);

      expect(res.status).toBe(200);

      invariant(result.id, 'Result ID is required');

      const updatedResult = await EvalResult.findById(result.id);
      expect(updatedResult?.gradingResult?.pass).toBe(true);
      expect(updatedResult?.gradingResult?.score).toBe(1);
      expect(updatedResult?.gradingResult?.componentResults).toHaveLength(2);
      expect(updatedResult?.gradingResult?.reason).toBe(
        'Manual result (overrides all other grading results)',
      );

      const updatedEval = await Eval.findById(eval_.id);
      invariant(updatedEval, 'Eval is required');
      expect(updatedEval.prompts[result.promptIdx].metrics?.score).toBe(2);
      expect(updatedEval.prompts[result.promptIdx].metrics?.assertPassCount).toBe(2);
      expect(updatedEval.prompts[result.promptIdx].metrics?.assertFailCount).toBe(1);
      expect(updatedEval.prompts[result.promptIdx].metrics?.testPassCount).toBe(2);
      expect(updatedEval.prompts[result.promptIdx].metrics?.testFailCount).toBe(0);
    });

    it('Failing test and the user marked it as failing (no change)', async () => {
      const eval_ = await EvalFactory.create();
      testEvalIds.add(eval_.id);

      const results = await eval_.getResults();
      const result = results[1];
      expect(eval_.prompts[result.promptIdx].metrics?.assertPassCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.assertFailCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.testPassCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.testFailCount).toBe(1);
      expect(eval_.prompts[result.promptIdx].metrics?.score).toBe(1);

      expect(result.gradingResult?.pass).toBe(false);
      expect(result.gradingResult?.score).toBe(0);
      const ratingPayload = createManualRatingPayload(result, false);
      const res = await api
        .post(`/api/eval/${eval_.id}/results/${result.id}/rating`)
        .send(ratingPayload);

      expect(res.status).toBe(200);
      invariant(result.id, 'Result ID is required');
      const updatedResult = await EvalResult.findById(result.id);
      expect(updatedResult?.gradingResult?.pass).toBe(false);
      expect(updatedResult?.gradingResult?.score).toBe(0);
      expect(updatedResult?.gradingResult?.componentResults).toHaveLength(2);
      expect(updatedResult?.gradingResult?.reason).toBe(
        'Manual result (overrides all other grading results)',
      );
      const updatedEval = await Eval.findById(eval_.id);
      invariant(updatedEval, 'Eval is required');
      expect(updatedEval.prompts[result.promptIdx].metrics?.assertPassCount).toBe(1);
      expect(updatedEval.prompts[result.promptIdx].metrics?.assertFailCount).toBe(2);
      expect(updatedEval.prompts[result.promptIdx].metrics?.score).toBe(1);
      expect(updatedEval.prompts[result.promptIdx].metrics?.testPassCount).toBe(1);
      expect(updatedEval.prompts[result.promptIdx].metrics?.testFailCount).toBe(1);
    });
  });

  describe('GET /:id/table - large payload handling', () => {
    it('preserves config tests returned from the table endpoint when saved back', async () => {
      const eval_ = await EvalFactory.create();
      testEvalIds.add(eval_.id);
      const originalTable = await eval_.getTable();

      const res = await api.get(`/api/eval/${eval_.id}/table`);

      expect(res.status).toBe(200);
      expect(res.body.config.tests).toHaveLength(2);

      const patchRes = await api
        .patch(`/api/eval/${eval_.id}`)
        .send({ config: { ...res.body.config, description: 'renamed eval', otherField: 'value' } });

      expect(patchRes.status).toBe(200);
      expect(patchRes.body).toEqual({ message: 'Eval updated successfully' });

      const updatedEval = await Eval.findById(eval_.id);
      invariant(updatedEval, 'Eval is required');
      expect(updatedEval.config.tests).toHaveLength(2);
      expect(updatedEval.config).toMatchObject({
        description: 'renamed eval',
        otherField: 'value',
      });
      expect(await updatedEval.getTable()).toEqual(originalTable);
    });

    it('preserves Azure Blob SAS tokens when a redacted table config is saved back', async () => {
      const sasUri =
        'az://{{ account }}/container/{{ suite }}.yaml?sp=r&sig=azure-secret&sv={{ version }}';
      const eval_ = await EvalFactory.create();
      testEvalIds.add(eval_.id);
      eval_.config.tests = sasUri;
      await eval_.save();

      const res = await api.get(`/api/eval/${eval_.id}/table`);

      expect(res.status).toBe(200);
      expect(res.body.config.tests).toBe(
        'az://{{ account }}/container/{{ suite }}.yaml?sp=r&sig=%5BREDACTED%5D&sv={{ version }}',
      );

      const patchRes = await api
        .patch(`/api/eval/${eval_.id}`)
        .send({ config: { ...res.body.config, description: 'renamed eval' } });

      expect(patchRes.status).toBe(200);

      const updatedEval = await Eval.findById(eval_.id);
      invariant(updatedEval, 'Eval is required');
      expect(updatedEval.config.tests).toBe(sasUri);
      expect(updatedEval.config.description).toBe('renamed eval');
    });

    it('returns table data with only the largest per-cell prompt stripped when possible', async () => {
      const eval_ = await EvalFactory.create({ numResults: 3 });
      testEvalIds.add(eval_.id);
      await setResultPromptRaws(eval_, ['small prompt', 'x'.repeat(100), 'x'.repeat(50)]);

      mockTablePayloadRangeError((attempt) => attempt === 1);

      const res = await api.get(`/api/eval/${eval_.id}/table`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('table');
      expect(res.body.table.body.length).toBeGreaterThan(0);
      expect(res.body.config.tests).toHaveLength(2);

      const prompts: Array<string | undefined> = res.body.table.body.flatMap(
        (row: { outputs: Array<{ prompt?: string }> }) =>
          row.outputs.map((output) => output?.prompt),
      );
      expect(prompts.filter((prompt) => prompt === STRIPPED_TABLE_CELL_PROMPT)).toHaveLength(1);
      expect(prompts).toContain('small prompt');
      expect(prompts).toContain('x'.repeat(50));
    });

    it('strips per-cell prompts largest first until the response serializes', async () => {
      const eval_ = await EvalFactory.create({ numResults: 3 });
      testEvalIds.add(eval_.id);
      await setResultPromptRaws(eval_, ['small prompt', 'x'.repeat(100), 'x'.repeat(50)]);

      mockTablePayloadRangeError((attempt) => attempt <= 2);

      const res = await api.get(`/api/eval/${eval_.id}/table`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('table');
      expect(res.body.config.tests).toHaveLength(2);

      const prompts: Array<string | undefined> = res.body.table.body.flatMap(
        (row: { outputs: Array<{ prompt?: string }> }) =>
          row.outputs.map((output) => output?.prompt),
      );
      expect(prompts.filter((prompt) => prompt === STRIPPED_TABLE_CELL_PROMPT)).toHaveLength(2);
      expect(prompts).toContain('small prompt');
    });

    it('returns 413 when the table response is still too large after stripping prompts', async () => {
      const eval_ = await EvalFactory.create();
      testEvalIds.add(eval_.id);

      mockTablePayloadRangeError(() => true);

      const res = await api.get(`/api/eval/${eval_.id}/table`);

      expect(res.status).toBe(413);
      expect(res.body).toEqual({
        error: 'Eval too large to display. Try reducing the page size.',
      });
    });
  });

  describe('GET /:id/metadata-keys', () => {
    it('should return metadata keys for valid eval', async () => {
      const eval_ = await EvalFactory.create();
      testEvalIds.add(eval_.id);

      // Add eval results with metadata using direct database insert
      const { getDb } = await import('../../src/database');
      const db = await getDb();
      await db.run(
        `INSERT INTO eval_results (
          id, eval_id, prompt_idx, test_idx, test_case, prompt, provider,
          success, score, metadata
        ) VALUES
        ('result1', '${eval_.id}', 0, 0, '{}', '{}', '{}', 1, 1.0, '{"key1": "value1", "key2": "value2"}'),
        ('result2', '${eval_.id}', 0, 1, '{}', '{}', '{}', 1, 1.0, '{"key2": "value3", "key3": "value4"}')`,
      );

      const res = await api.get(`/api/eval/${eval_.id}/metadata-keys`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('keys');
      expect(res.body.keys).toEqual(expect.arrayContaining(['key1', 'key2', 'key3']));
    });

    it('should return 404 for non-existent eval', async () => {
      const res = await api.get('/api/eval/non-existent-id/metadata-keys');

      expect(res.status).toBe(404);
      expect(res.body).toHaveProperty('error', 'Eval not found');
    });

    it('should return empty keys array for eval with no metadata', async () => {
      const eval_ = await EvalFactory.create();
      testEvalIds.add(eval_.id);

      const res = await api.get(`/api/eval/${eval_.id}/metadata-keys`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('keys');
      expect(res.body.keys).toEqual([]);
    });
  });
});

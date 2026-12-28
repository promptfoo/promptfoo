import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getDb, getDbSignalPath } from '../../src/database';
import * as signalFiles from '../../src/database/signal';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { createApp } from '../../src/server/server';
import {
  type EvaluateResult,
  type GradingResult,
  ResultFailureReason,
} from '../../src/types/index';
import { setConfigDirectoryPath } from '../../src/util/config/manage';
import { clearStandaloneEvalCache } from '../../src/util/database';
import { STRIPPED_TABLE_CELL_PROMPT } from '../../src/util/eval/evalTableUtils';
import invariant from '../../src/util/invariant';
import { oldStyleEval } from '../factories/data/eval/database_records';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createEvaluateSummaryV2,
} from '../factories/eval';
import EvalFactory from '../factories/evalFactory';
import { clearEvalTables } from '../util/evalDb';
import { setupTestServer } from '../util/testServer';
import { createTempDir, removeTempDir } from '../util/utils';

function isolateSignalFile() {
  const dir = createTempDir();
  setConfigDirectoryPath(dir);
  onTestFinished(() => {
    setConfigDirectoryPath(undefined);
    removeTempDir(dir);
  });
}

const api = setupTestServer(createApp, runDbMigrations);
const endpoint = (record: Eval) => '/api/eval/' + record.id;

async function rejectWrites(table: 'evals' | 'eval_results', condition = '1') {
  const db = await getDb();
  for (const event of ['INSERT', 'UPDATE']) {
    await db.run(
      `CREATE TRIGGER reject_${event} BEFORE ${event} ON ${table} WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'write failed'); END`,
    );
    onTestFinished(async () => {
      await db.run(`DROP TRIGGER reject_${event}`);
    });
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  await clearEvalTables(clearStandaloneEvalCache);
});

it('accepts a v3 share and preserves its stored responses and table', async () => {
  const { results, config } = oldStyleEval();
  const response = await api.post('/api/eval').send({ data: { results, config } }).expect(200);
  const stored = await Eval.findById(response.body.id);
  const summary = await stored!.toEvaluateSummary();
  expect(summary.results.map((row) => row.response?.output)).toEqual([
    'Bonjour le monde.',
    'Salut tout le monde !',
  ]);
  expect(await stored!.getResults()).toEqual(results.results);
  expect(summary.version).toBe(2);
  expect(summary.stats).toEqual(results.stats);
  expect((await stored!.getTable()).body[0].outputs[1].text).toBe('Salut tout le monde !');
});

it('retains cached history and the signal through failed v3 and v4 shares and refreshes both on retry', async () => {
  isolateSignalFile();
  const db = await getDb();
  function share(label: string) {
    const results = createEvaluateSummaryV2();
    results.table.head.prompts = [createCompletedPrompt(`body ${label}`, { label })];
    const config = { tags: { suite: label }, tests: [{ description: label }] };
    return api.post('/api/eval').send({ data: { results, config } });
  }
  async function history() {
    const { body } = await api.get('/api/history').expect(200);
    return body.data as Array<{ evalId: string; promptId: string; uuid: string }>;
  }
  const tables = [
    'evals',
    'prompts',
    'tags',
    'datasets',
    'evals_to_prompts',
    'evals_to_tags',
    'evals_to_datasets',
  ];
  const snapshot = () => Promise.all(tables.map((name) => db.all('SELECT * FROM ' + name)));
  const signal = () => readFileSync(getDbSignalPath(), 'utf8');

  const { body: first } = await share('abc').expect(200);
  const cached = await history();
  const published = signal();
  const stored = await snapshot();
  expect(cached).toMatchObject([
    {
      evalId: first.id,
      uuid: expect.any(String),
      promptId: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    },
  ]);

  await db.run(
    "CREATE TRIGGER fail_tags BEFORE INSERT ON evals_to_tags BEGIN SELECT RAISE(ABORT, 'failed'); END",
  );
  try {
    await share('xyz').expect(500);
    expect(await snapshot()).toEqual(stored);
    await api
      .post('/api/eval')
      .send({
        config: { tags: { suite: 'v4' }, tests: [{ description: 'v4' }] },
        prompts: [createCompletedPrompt('another prompt')],
        results: [],
      })
      .expect(500);
    expect(await snapshot()).toEqual(stored);
    expect(signal()).toBe(published);
    // Rebuilding history assigns a fresh UUID to each displayed row.
    expect(await history()).toEqual(cached);
  } finally {
    await db.run('DROP TRIGGER fail_tags');
  }

  const { body: second } = await share('xyz').expect(200);
  expect(signalFiles.readSignalEvalId()).toBe(second.id);
  expect((await history()).map((row) => row.evalId).sort()).toEqual([first.id, second.id].sort());
});

it('keeps v4 trace links and answers across the initial save and two appended chunks', async () => {
  const initial = {
    testIdx: 0,
    traceId: 'trace-0',
    evaluationId: 'execution-0',
    response: { output: 'first answer' },
    metadata: { source: 'initial' },
  };
  const appended = {
    testIdx: 1,
    traceId: 'trace-1',
    provider: { id: 'echo', label: 'appended provider' },
    evaluationId: 'execution-1',
    response: { output: 'second answer' },
    metadata: { source: 'append' },
  };
  const final = { testIdx: 2, response: { output: 'last answer' } };
  const response = await api
    .post('/api/eval')
    .send({
      createdAt: 0,
      config: {},
      prompts: [{ raw: 'template', label: 'chat' }],
      results: [createEvaluateResult(initial)],
    })
    .expect(200);
  const { id } = response.body;
  for (const row of [appended, final]) {
    await api
      .post('/api/eval/' + id + '/results')
      .send([{ ...createEvaluateResult(row), id: 'chunk-' + row.testIdx }])
      .expect(204);
  }
  const stored = await Eval.findById(id);
  const summary = await stored!.toEvaluateSummary();
  expect(stored!.prompts).toMatchObject([{ raw: 'template', label: 'chat' }]);
  expect(JSON.stringify(summary)).not.toContain('__promptfoo');
  expect(summary.timestamp).toBe('1970-01-01T00:00:00.000Z');
  expect(summary.results.sort((a, b) => a.testIdx - b.testIdx)).toMatchObject([
    initial,
    appended,
    final,
  ]);
});

it('returns a JSON error and redacts provider credentials when the initial prompt write fails', async () => {
  const secret = 'sk-test-12345678901234567890';
  const error = vi.spyOn(logger, 'error');
  const config = (apiKey: string) => ({ providers: [{ id: 'openai:gpt-4o', config: { apiKey } }] });
  await rejectWrites('evals', 'json_array_length(NEW.prompts) > 0');
  const response = await api
    .post('/api/eval')
    .send({
      config: config(secret),
      prompts: [{ raw: 'hello', label: 'hello' }],
      results: [],
    })
    .expect(500);
  expect(response.body).toEqual({ error: 'Failed to write eval to database' });
  expect(error.mock.calls).toContainEqual([
    'Failed to write eval to database',
    expect.objectContaining({ body: expect.objectContaining({ config: config('[REDACTED]') }) }),
  ]);
  expect(JSON.stringify(error.mock.calls)).not.toContain(secret);
});

describe('manual ratings', () => {
  const rating = (record: Eval, row: EvalResult) =>
    endpoint(record) + '/results/' + row.id + '/rating';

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

  it('rejects an empty rating before looking up the result', async () => {
    await api.post('/api/eval/eval-1/results/result-1/rating').send({}).expect(400);
  });

  it('accepts unchanged historical components on a full annotation round-trip', async () => {
    const record = await EvalFactory.create();
    const [row] = await EvalResult.findManyByEvalId(record.id);
    const grade = {
      ...row.gradingResult,
      pass: true,
      score: 1,
      componentResults: [{ pass: 'true', score: 1, reason: 'Legacy' }],
    };
    const db = await getDb();
    await db.run(
      sql`UPDATE eval_results SET grading_result = ${JSON.stringify(grade)} WHERE id = ${row.id}`,
    );
    const request = { ...grade, comment: 'Reviewed' };
    const response = await api.post(rating(record, row)).send(request).expect(200);
    expect(response.body.gradingResult).toEqual(request);
    expect((await Eval.findById(record.id))?.prompts).toEqual(record.prompts);
    await api
      .post(rating(record, row))
      .send({
        ...request,
        componentResults: [{ pass: 'false', reason: 'Changed' }],
      })
      .expect(400);
    await api
      .post(rating(record, row))
      .send({ ...request, score: 0.5 })
      .expect(400);
    await api
      .post(rating(record, row))
      .send({ ...request, pass: false })
      .expect(400);
    expect((await EvalResult.findById(row.id))?.gradingResult).toEqual(request);
    expect((await Eval.findById(record.id))?.prompts).toEqual(record.prompts);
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

      const [result] = await eval_.getResults();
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

    const [result] = await eval_.getResults();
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
      const res = await api.post(`/api/eval/${eval_.id}/results/${result.id}/rating`).send(payload);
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
      const annotation = await api.post(`/api/eval/${eval_.id}/results/${result.id}/rating`).send({
        pass: result.success,
        score: result.score,
        comment: 'Reviewed',
      });
      expect(annotation.status).toBe(200);
      expect(annotation.body.gradingResult.componentResults).toEqual(legacyGrade.componentResults);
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

    const [result] = await eval_.getResults();
    invariant(result.id, 'Result ID is required');
    const rate = () =>
      api.post(`/api/eval/${eval_.id}/results/${result.id}/rating`).send({
        pass: result.success,
        score: 0.25,
      });
    const db = await getDb();
    isolateSignalFile();
    const updateSignalFile = vi.spyOn(signalFiles, 'updateSignalFile');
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

    isolateSignalFile();
    const updateSignalFile = vi.spyOn(signalFiles, 'updateSignalFile');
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
    const eval_ = await EvalFactory.createEmpty();
    await eval_.addResult(
      createEvaluateResult({
        success: false,
        score: 0,
        failureReason: ResultFailureReason.ERROR,
        error: 'Provider unavailable',
      }),
    );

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
      expect((await eval_.getFilteredMetrics({}))[result.promptIdx].testErrorCount).toBe(
        Number(!pass),
      );
      expect((await eval_.getTablePage({ filterMode: 'errors' })).filteredCount).toBe(
        Number(!pass),
      );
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

      const [result] = await eval_.getResults();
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

    const [result] = await eval_.getResults();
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

      const [result] = await eval_.getResults();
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

      const [result] = await eval_.getResults();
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

  it('rejects a rating for a row owned by another eval before updating either record', async () => {
    const first = await EvalFactory.create();
    const second = await EvalFactory.create();
    const [row] = await EvalResult.findManyByEvalId(second.id);
    const response = await api.post(rating(first, row)).send({ pass: false, score: 0 }).expect(404);
    expect(response.body.error).toBe('Result not found');
    expect(await EvalResult.findById(row.id)).toMatchObject({
      gradingResult: row.gradingResult,
      success: true,
      score: 1,
    });
    for (const record of [first, second]) {
      expect((await Eval.findById(record.id))?.prompts).toEqual(record.prompts);
    }
  });

  it('reports a storage error when the ownership lookup fails', async () => {
    const record = await EvalFactory.create();
    const [row] = await EvalResult.findManyByEvalId(record.id);
    const db = await getDb();
    await db.run('ALTER TABLE eval_results RENAME TO unavailable_results');
    try {
      const response = await api
        .post(rating(record, row))
        .send({ pass: true, score: 1 })
        .expect(500);
      expect(response.body).toEqual({ error: 'Failed to submit rating' });
    } finally {
      await db.run('ALTER TABLE unavailable_results RENAME TO eval_results');
    }
  });

  it('preserves metrics and withholds the refresh notification when the row write fails', async () => {
    const record = await EvalFactory.create();
    const [row] = await EvalResult.findManyByEvalId(record.id);
    await rejectWrites('eval_results');
    isolateSignalFile();
    const response = await api
      .post(rating(record, row))
      .send({ pass: false, score: 0 })
      .expect(500);
    expect(response.body).toEqual({ error: 'Failed to submit rating' });
    expect(existsSync(getDbSignalPath())).toBe(false);
    expect((await Eval.findById(record.id))?.prompts).toEqual(record.prompts);
  });

  it.each([
    { initial: true, pass: true, score: 1, tests: 1, assertions: 2, total: 1 },
    { initial: true, pass: false, score: 0.25, tests: 0, assertions: 1, total: 0.25 },
    { initial: false, pass: true, score: 0.75, tests: 2, assertions: 2, total: 1.75 },
    { initial: false, pass: false, score: 0, tests: 1, assertions: 1, total: 1 },
  ])(
    'returns and persists a rating from $initial to $pass at score $score',
    async ({ initial, pass, score, tests, assertions, total }) => {
      const record = await EvalFactory.create();
      const row = (await EvalResult.findManyByEvalId(record.id)).find(
        (result) => result.success === initial,
      )!;
      const human = { pass, score, reason: 'Reviewed', assertion: { type: 'human' } };
      const gradingResult = {
        ...row.gradingResult,
        pass,
        score,
        reason: 'Reviewed',
        componentResults: [...row.gradingResult!.componentResults!, human],
      };
      const expected = { id: row.id, gradingResult, score, success: pass };
      isolateSignalFile();
      const response = await api.post(rating(record, row)).send(gradingResult).expect(200);
      expect(response.body).toMatchObject(expected);
      expect(await EvalResult.findById(row.id)).toMatchObject(expected);
      expect((await Eval.findById(record.id))?.prompts[row.promptIdx].metrics).toMatchObject({
        testPassCount: tests,
        testFailCount: 2 - tests,
        assertPassCount: assertions,
        assertFailCount: 3 - assertions,
        score: total,
      });
      expect(signalFiles.readSignalEvalId()).toBe(record.id);
    },
  );

  it('counts one human assertion when a reviewer resubmits and changes the verdict', async () => {
    const record = await EvalFactory.create();
    const [row] = await EvalResult.findManyByEvalId(record.id);
    for (const pass of [false, false, true, false]) {
      const verdict = { pass, score: Number(pass), reason: 'Revised' };
      const gradingResult = {
        ...verdict,
        componentResults: [
          ...row.gradingResult!.componentResults!,
          { ...verdict, assertion: { type: 'human' } },
        ],
      };
      await api.post(rating(record, row)).send(gradingResult).expect(200);
      expect(await EvalResult.findById(row.id)).toMatchObject({
        gradingResult,
        score: verdict.score,
      });
      expect((await Eval.findById(record.id))?.prompts[row.promptIdx].metrics).toMatchObject(
        pass
          ? { assertPassCount: 2, assertFailCount: 1, testPassCount: 1, testFailCount: 1, score: 1 }
          : {
              assertPassCount: 1,
              assertFailCount: 2,
              testPassCount: 0,
              testFailCount: 2,
              score: 0,
            },
      );
    }
  });
});

describe('saving table edits', () => {
  const source =
    'az://{{ account }}/container/{{ suite }}.yaml?sp=r&sig=azure-secret&sv={{ version }}';
  it.each(['inline tests', 'an Azure SAS URL'])('preserves %s on a rename', async (form) => {
    const record = await EvalFactory.create();
    if (form === 'an Azure SAS URL') {
      record.config.tests = source;
      await record.save();
    }
    const url = endpoint(record);
    const originalTable = await record.getTable();
    const { body } = await api.get(url + '/table').expect(200);
    if (form === 'an Azure SAS URL') {
      expect(body.config.tests).toBe(source.replace('azure-secret', '%5BREDACTED%5D'));
    } else {
      expect(body.config.tests).toEqual(record.config.tests);
    }
    const edit = { description: 'renamed', otherField: 'value' };
    const response = await api
      .patch(url)
      .send({ config: { ...body.config, ...edit } })
      .expect(200);
    expect(response.body).toEqual({ message: 'Eval updated successfully' });
    const saved = await Eval.findById(record.id);
    expect(saved?.config).toMatchObject({
      ...edit,
      tests: record.config.tests,
    });
    expect(await saved?.getTable()).toEqual(originalTable);
  });
});

describe('oversized tables', () => {
  const small = 'small',
    medium = 'medium prompt. '.repeat(20),
    large = 'longer prompt. '.repeat(40);
  const short = 'short '.repeat(10);
  const stripped = STRIPPED_TABLE_CELL_PROMPT;
  async function limitTableBy(deficit: number) {
    const record = await EvalFactory.createEmpty();
    const first = record.prompts[0];
    await record.addPrompts([first, { ...first, label: 'second' }]);
    for (const [testIdx, row] of [
      [small, large],
      [medium, short],
    ].entries()) {
      for (const [promptIdx, raw] of row.entries()) {
        await record.addResult(
          createEvaluateResult({ testIdx, promptIdx, prompt: { raw, label: 'template' } }),
        );
      }
    }
    const path = endpoint(record) + '/table';
    const baseline = await api.get(path).expect(200);
    const limit = Buffer.byteLength(baseline.text) - deficit;
    const stringify = JSON.stringify;
    vi.spyOn(JSON, 'stringify').mockImplementation((...args: Parameters<typeof JSON.stringify>) => {
      const json = stringify(...args);
      if (args[0]?.table && Buffer.byteLength(json) > limit) {
        throw new RangeError('Invalid string length');
      }
      return json;
    });
    return path;
  }

  it.each([
    { deficit: 500, expected: [small, stripped, medium, short] },
    { deficit: 800, expected: [small, stripped, stripped, short] },
    { deficit: 940, expected: [small, stripped, stripped, stripped] },
  ])(
    'drops only the largest prompts required to save $deficit bytes',
    async ({ deficit, expected }) => {
      const path = await limitTableBy(deficit);
      const { body } = await api.get(path).expect(200);
      expect(body.config.tests).toHaveLength(2);
      expect(
        body.table.body.flatMap((row: { outputs: { prompt: string }[] }) =>
          row.outputs.map((cell) => cell.prompt),
        ),
      ).toEqual(expected);
    },
  );

  it('returns actionable 413 when stripping all prompts is insufficient', async () => {
    const path = await limitTableBy(1000);
    const { body } = await api.get(path).expect(413);
    expect(body.error).toMatch(/try reducing the page size/i);
  });
});

it('limits metadata keys and values to the selected evaluations and excludes internal linkage', async () => {
  const target = await EvalFactory.create();
  const comparison = await EvalFactory.create();
  const unrelated = await EvalFactory.create();
  const url = endpoint(target) + '/metadata-keys';
  expect((await api.get(url).expect(200)).body.keys).toEqual([]);
  const [one, two] = await EvalResult.findManyByEvalId(target.id);
  one.metadata = { shared: 1, first: 1 };
  one.traceId = 'trace-id';
  two.metadata = { shared: 2, second: 1 };
  const [other] = await EvalResult.findManyByEvalId(comparison.id);
  other.metadata = { comparison: 1 };
  const [outside] = await EvalResult.findManyByEvalId(unrelated.id);
  outside.metadata = { shared: 3, unrelated: 1 };
  for (const row of [one, two, other, outside]) {
    await row.save();
  }
  expect((await api.get(url).expect(200)).body.keys).toEqual(['first', 'second', 'shared']);
  const response = await api.get(url).query({ comparisonEvalIds: comparison.id }).expect(200);
  expect(response.body.keys).toEqual(['comparison', 'first', 'second', 'shared']);
  const values = endpoint(target) + '/metadata-values';
  await api
    .get(values)
    .query({ key: 'shared' })
    .expect(200, { values: ['1', '2'] });
  await api.get(values).query({ key: '__promptfoo' }).expect(200, { values: [] });
  one.metadata = { '__promptfoo.traceLinkage': 'internal' };
  await one.save();
  await api.get(values).query({ key: '__promptfoo.traceLinkage' }).expect(200, { values: [] });
  const missing = await api.get(url).query({ comparisonEvalIds: 'absent' }).expect(400);
  expect(missing.body.error).toContain('absent');
});

it('distinguishes a missing primary eval from an empty metadata list', async () => {
  const response = await api.get('/api/eval/missing/metadata-keys').expect(404);
  expect(response.body.error).toBe('Eval not found');
});

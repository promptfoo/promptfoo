import { parse } from 'csv-parse/sync';
import { beforeEach, describe, expect, it } from 'vitest';
import { runDbMigrations } from '../../../src/migrate';
import { createApp } from '../../../src/server/server';
import { type EvaluateResult, ResultFailureReason } from '../../../src/types/index';
import { createCompletedPrompt, createEvaluateResult } from '../../factories/eval';
import EvalFactory from '../../factories/evalFactory';
import { createAccuracyFilter } from '../../factories/literalFixtures';
import { clearEvalTables } from '../../util/evalDb';
import { setupTestServer } from '../../util/testServer';

async function createResults() {
  const evaluation = await EvalFactory.createEmpty();
  const match = { output: 'needle' };
  const source = { source: 'unit' };
  const failed = {
    success: false,
    score: 0,
    failureReason: ResultFailureReason.ASSERT,
    gradingResult: { pass: false, score: 0, reason: 'failed' },
  };
  const rows: Partial<EvaluateResult>[] = [
    {
      response: match,
      metadata: source,
      gradingResult: {
        pass: true,
        score: 1,
        reason: 'pass',
        comment: '!highlight example',
        componentResults: [{ pass: true, score: 1, reason: 'pass' }],
      },
      namedScores: { accuracy: 1, relevance: 0.25 },
    },
    {
      ...failed,
      response: match,
      metadata: { ...source, pluginId: 'harmful:hate', severity: 'low' },
      namedScores: { accuracy: 0.25 },
    },
    { ...failed, metadata: { ...source, pluginId: 'harmful:hate' } },
    {
      ...failed,
      response: match,
      gradingResult: {
        ...failed.gradingResult,
        componentResults: [{ ...failed.gradingResult, assertion: { type: 'human' } }],
      },
    },
    { ...failed, failureReason: ResultFailureReason.ERROR, metadata: { strategyId: 'jailbreak' } },
    {
      metadata: { severity: 'high' },
      namedScores: { accuracy: 0.5, relevance: 0.5 },
      latencyMs: 50,
      cost: 0.25,
      response: { output: 'second pass', tokenUsage: { total: 9 } },
    },
  ];
  for (const [testIdx, row] of rows.entries()) {
    await evaluation.addResult(createEvaluateResult({ testIdx, ...row }));
  }
  return evaluation;
}

const metadata = JSON.stringify({
  type: 'metadata',
  operator: 'equals',
  field: 'source',
  value: 'unit',
});

describe('GET /api/eval/:id/table filtered metrics', () => {
  const api = setupTestServer(createApp, runDbMigrations);
  const getTable = (id: string) => api.get(`/api/eval/${id}/table`);
  beforeEach(() => clearEvalTables());

  it('returns null metrics when displaying all rows', async () => {
    const evaluation = await createResults();
    const { body } = await getTable(evaluation.id).query({ filterMode: 'all' }).expect(200);

    expect(body).toMatchObject({
      totalCount: 6,
      filteredCount: 6,
      filteredMetrics: null,
      nonEmptyPromptIndices: null,
    });
  });

  it.each([
    { query: { filterMode: 'passes' }, indices: [0, 5], passes: 2 },
    { query: { filterMode: 'errors' }, indices: [4], errors: 1 },
    { query: { filterMode: 'failures' }, indices: [1, 2, 3], failures: 3 },
    { query: { filterMode: 'highlights' }, indices: [0], passes: 1 },
    { query: { filterMode: 'user-rated' }, indices: [3], failures: 1 },
    { query: { search: 'needle' }, indices: [0, 1, 3], passes: 1, failures: 2 },
    { query: { search: 'absent' }, indices: [] },
    { query: { filter: metadata }, indices: [0, 1, 2], passes: 1, failures: 2 },
    {
      query: { filter: JSON.stringify({ type: 'plugin', operator: 'equals', value: 'harmful' }) },
      indices: [1, 2],
      failures: 2,
    },
    {
      query: {
        filter: JSON.stringify({ type: 'severity', operator: 'equals', value: 'critical' }),
      },
      indices: [2],
      failures: 1,
    },
    {
      query: {
        filter: JSON.stringify({ type: 'strategy', operator: 'equals', value: 'jailbreak' }),
      },
      indices: [4],
      errors: 1,
    },
    {
      query: { filter: JSON.stringify({ type: 'severity', operator: 'equals', value: 'high' }) },
      indices: [5],
      passes: 1,
    },
    {
      query: { filter: JSON.stringify(createAccuracyFilter()) },
      indices: [0, 1, 5],
      passes: 2,
      failures: 1,
    },
    {
      query: { filterMode: 'failures', search: 'needle', filter: metadata },
      indices: [1],
      failures: 1,
    },
  ])(
    'returns the matching rows and their metrics for %j',
    async ({ query, indices, passes = 0, failures = 0, errors = 0 }) => {
      const evaluation = await createResults();
      const { body } = await getTable(evaluation.id).query(query).expect(200);

      expect(body.table.body.map((row: { testIdx: number }) => row.testIdx)).toEqual(indices);
      expect(body.filteredCount).toBe(indices.length);
      expect(body.nonEmptyPromptIndices).toEqual(indices.length ? [0] : []);
      expect(body.filteredMetrics).toMatchObject([
        { testPassCount: passes, testFailCount: failures, testErrorCount: errors },
      ]);
    },
  );

  it('shows sibling outputs but excludes metadata-only matches in response searches', async () => {
    const evaluation = await EvalFactory.createEmpty();
    const sibling = createCompletedPrompt('sibling');
    const other = createCompletedPrompt('other');
    await evaluation.addPrompts([...evaluation.prompts, sibling, other]);
    await evaluation.addResult(
      createEvaluateResult({ testIdx: 0, response: { output: 'needle' } }),
    );
    await evaluation.addResult(createEvaluateResult({ testIdx: 0, promptIdx: 1, prompt: sibling }));
    await evaluation.addResult(
      createEvaluateResult({
        testIdx: 1,
        promptIdx: 2,
        prompt: other,
        metadata: { value: 'needle' },
      }),
    );

    const { body } = await getTable(evaluation.id).query({ search: 'needle' }).expect(200);
    expect(body.table.body).toMatchObject([{ testIdx: 0 }]);
    expect(body.nonEmptyPromptIndices).toEqual([0, 1]);
  });

  it('includes prompts with empty text or an output only on a later page', async () => {
    const evaluation = await EvalFactory.createEmpty();
    const prompt = createCompletedPrompt('other');
    await evaluation.addPrompts([...evaluation.prompts, prompt]);
    await evaluation.addResult(createEvaluateResult({ testIdx: 0, response: { output: '' } }));
    await evaluation.addResult(
      createEvaluateResult({ testIdx: 1, promptIdx: 1, prompt, response: { output: 'off page' } }),
    );

    const { body } = await getTable(evaluation.id)
      .query({ filterMode: 'passes', limit: 1, offset: 0 })
      .expect(200);
    expect(body.table.body).toMatchObject([{ testIdx: 0 }]);
    expect(body.nonEmptyPromptIndices).toEqual([0, 1]);
  });

  it('includes off-page results in each base prompt’s metrics when comparing a sparse run', async () => {
    const evaluation = await createResults();
    const prompt = createCompletedPrompt('other');
    await evaluation.addPrompts([...evaluation.prompts, prompt]);
    await evaluation.addResult(
      createEvaluateResult({
        testIdx: 5,
        promptIdx: 1,
        prompt,
        cost: 2,
        response: { output: 'off page', incurredCost: 0.5 },
      }),
    );
    const comparison = await EvalFactory.createEmpty();
    await comparison.addResult(
      createEvaluateResult({
        testIdx: 5,
        success: false,
        score: 0,
        failureReason: ResultFailureReason.ASSERT,
      }),
    );
    const page = (offset: number) =>
      getTable(evaluation.id)
        .query({ filterMode: 'passes', limit: 1, offset, comparisonEvalIds: comparison.id })
        .expect(200);
    const { body } = await page(0);

    expect(body.table.head.prompts).toHaveLength(3);
    expect(body.nonEmptyPromptIndices).toBeNull();
    expect(body.table.body).toMatchObject([{ testIdx: 0 }]);
    expect(body).toMatchObject({
      id: evaluation.id,
      author: null,
      config: expect.any(Object),
      version: expect.any(Number),
      totalCount: 6,
      filteredCount: 2,
    });
    expect(body.filteredMetrics).toMatchObject([
      {
        testPassCount: 2,
        testFailCount: 0,
        testErrorCount: 0,
        score: 2,
        namedScores: { accuracy: 1.5, relevance: 0.75 },
        namedScoresCount: { accuracy: 2, relevance: 2 },
        assertPassCount: 1,
        assertFailCount: 0,
        totalLatencyMs: 50,
        tokenUsage: { total: 9 },
        cost: 0.25,
      },
      { testPassCount: 1, testFailCount: 0, cost: 2, incurredCost: 0.5 },
    ]);
    const { body: second } = await page(1);
    expect(second.table.body).toMatchObject([
      { testIdx: 5, outputs: [{ text: 'second pass' }, { text: 'off page' }, { pass: false }] },
    ]);
    expect(second.filteredMetrics).toEqual(body.filteredMetrics);
  });

  it('keeps a zero metric for the prompt when the stored eval has no results', async () => {
    const evaluation = await EvalFactory.createEmpty();
    const { body } = await getTable(evaluation.id).query({ filterMode: 'errors' }).expect(200);

    expect(body.table.body).toEqual([]);
    expect(body.filteredMetrics).toMatchObject([
      {
        score: 0,
        testPassCount: 0,
        testFailCount: 0,
        testErrorCount: 0,
      },
    ]);
  });

  it('returns 404 for an unknown id when there are stored results', async () => {
    await createResults();
    await getTable('missing')
      .query({ filterMode: 'errors' })
      .expect(404, { error: 'Eval not found' });
  });

  it('exports a filtered table without its metrics wrapper', async () => {
    const evaluation = await createResults();
    const csv = await getTable(evaluation.id)
      .query({ format: 'csv', filterMode: 'errors' })
      .expect(200);
    const { body } = await getTable(evaluation.id)
      .query({ format: 'json', filterMode: 'errors' })
      .expect(200);

    expect(parse(csv.text, { columns: true })).toMatchObject([{ Status: 'ERROR' }]);
    expect(body).toHaveProperty('head');
    expect(body.body).toMatchObject([{ testIdx: 4 }]);
    expect(body).not.toHaveProperty('filteredMetrics');
  });
});

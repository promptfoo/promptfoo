import { beforeEach, describe, expect, it } from 'vitest';
import { runDbMigrations } from '../../../src/migrate';
import { createApp } from '../../../src/server/server';
import { ResultFailureReason } from '../../../src/types/index';
import { createEvaluateResult } from '../../factories/eval';
import EvalFactory from '../../factories/evalFactory';
import { clearEvalTables } from '../../util/evalDb';
import { setupTestServer } from '../../util/testServer';

async function createGroupedEval() {
  const evaluation = await EvalFactory.createEmpty();
  const categories = ['travel', 'cars', undefined, 'cars', 'travel'];
  for (const [testIdx, category] of categories.entries()) {
    const failed = testIdx === 3;
    await evaluation.addResult(
      createEvaluateResult({
        testIdx,
        metadata: category ? { category } : {},
        success: !failed,
        score: failed ? 0 : 1,
        failureReason: failed ? ResultFailureReason.ASSERT : ResultFailureReason.NONE,
      }),
    );
  }
  return evaluation;
}

describe('GET /api/eval/:id/table groupBy', () => {
  const api = setupTestServer(createApp, runDbMigrations);
  const getTable = (id: string) => api.get(`/api/eval/${id}/table`);
  beforeEach(() => clearEvalTables());

  it('omits grouping when groupBy is absent or empty', async () => {
    const evaluation = await createGroupedEval();
    const [absent, empty] = await Promise.all([
      getTable(evaluation.id).expect(200),
      getTable(evaluation.id).query({ groupBy: '' }).expect(200),
    ]);

    expect(absent.body).not.toHaveProperty('grouping');
    expect(absent.body.table.body.map((row: { testIdx: number }) => row.testIdx)).toEqual([
      0, 1, 2, 3, 4,
    ]);
    expect(empty.body).toEqual(absent.body);
  });

  it('returns rows ordered by group with group summaries', async () => {
    const evaluation = await createGroupedEval();
    const { body } = await getTable(evaluation.id)
      .query({ groupBy: 'category', limit: 2, offset: 1 })
      .expect(200);

    expect(body.table.body.map((row: { testIdx: number }) => row.testIdx)).toEqual([3, 0]);
    expect(body.filteredCount).toBe(5);
    expect(body.grouping).toEqual({
      key: 'category',
      rowGroups: ['cars', 'travel'],
      groups: [
        { value: 'cars', testCount: 2, prompts: [{ pass: 1, fail: 1, error: 0 }] },
        { value: 'travel', testCount: 2, prompts: [{ pass: 2, fail: 0, error: 0 }] },
      ],
    });

    const last = await getTable(evaluation.id)
      .query({ groupBy: 'category', limit: 2, offset: 4 })
      .expect(200);
    expect(last.body.grouping.groups).toEqual([
      { value: null, testCount: 1, prompts: [{ pass: 1, fail: 0, error: 0 }] },
    ]);
  });

  it('preserves grouped row order in a full JSON download', async () => {
    const evaluation = await createGroupedEval();
    const { body } = await getTable(evaluation.id)
      .query({ groupBy: 'category', format: 'json', limit: 1 })
      .expect(200);
    expect(body.body.map((row: { testIdx: number }) => row.testIdx)).toEqual([1, 3, 0, 4, 2]);
    expect(body).not.toHaveProperty('grouping');
  });

  it('keeps internal trace metadata out of group summaries even for a direct request', async () => {
    const evaluation = await EvalFactory.createEmpty();
    await evaluation.addResult(createEvaluateResult({ traceId: 'internal-trace' }));
    const { body } = await getTable(evaluation.id).query({ groupBy: '__promptfoo' }).expect(200);
    expect(body.table.body).toHaveLength(1);
    expect(body).not.toHaveProperty('grouping');
  });

  it('rejects an oversized groupBy key', async () => {
    const evaluation = await createGroupedEval();
    const { body } = await getTable(evaluation.id)
      .query({ groupBy: 'k'.repeat(257) })
      .expect(400);
    expect(body).toHaveProperty('error');
  });

  it('rejects repeated groupBy parameters', async () => {
    const evaluation = await createGroupedEval();
    await getTable(evaluation.id).query('groupBy=a&groupBy=b').expect(400);
  });
});

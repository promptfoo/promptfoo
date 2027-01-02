import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { getDb } from '../../src/database/index';
import { runDbMigrations } from '../../src/migrate';
import EvalResult from '../../src/models/evalResult';
import { createEvaluateResult } from '../factories/eval';
import EvalFactory from '../factories/evalFactory';

import type { EvalResultsFilterMode, EvaluateResult } from '../../src/types/index';

describe('table search and filtered metrics', () => {
  beforeAll(async () => {
    await runDbMigrations();
    // Legacy/imported databases may contain invalid JSON and lack expression indexes.
    // This test file uses its own temporary database, removed by vitest.setup.ts.
    const db = await getDb();
    await db.run(sql`DROP INDEX eval_result_grading_result_reason_idx`);
    await db.run(sql`DROP INDEX eval_result_grading_result_comment_idx`);
    await db.run(sql`DROP INDEX eval_result_test_case_vars_idx`);
    await db.run(sql`DROP INDEX eval_result_test_case_metadata_idx`);
    await db.run(sql`DROP INDEX eval_result_named_scores_idx`);
    await db.run(sql`DROP INDEX eval_result_metadata_idx`);
    await db.run(sql`DROP INDEX eval_result_metadata_plugin_id_idx`);
    await db.run(sql`DROP INDEX eval_result_metadata_strategy_id_idx`);
  });

  const fieldCases: [string, Partial<EvaluateResult>][] = [
    ['response', { response: { output: 'needle' } }],
    ['grading reason', { gradingResult: { pass: true, score: 1, reason: 'needle' } }],
    [
      'grading comment',
      { gradingResult: { pass: true, score: 1, reason: 'ok', comment: 'needle' } },
    ],
    ['named score', { namedScores: { needle: 1, marker: 1 } }],
    ['result metadata', { metadata: { note: 'needle' } }],
    ['variables', { testCase: { vars: { input: 'needle' } } }],
    ['test metadata', { testCase: { vars: { input: 'plain' }, metadata: { note: 'needle' } } }],
  ];

  async function create(patches: Partial<EvaluateResult>[]) {
    const eval_ = await EvalFactory.createEmpty();
    for (const [index, patch] of patches.entries()) {
      await eval_.addResult(
        createEvaluateResult({
          testIdx: index,
          promptIdx: 0,
          testCase: { vars: { input: 'plain' } },
          vars: { input: 'plain' },
          response: { output: 'plain' },
          metadata: {},
          namedScores: { marker: 1 },
          ...patch,
        }),
      );
    }
    return eval_;
  }

  it('normalizes a missing prompt body and invalid media without discarding valid output', async () => {
    const eval_ = await create([{ metadata: { note: 'needle' } }]);
    const db = await getDb();
    await db.run(sql`UPDATE eval_results SET prompt = '{}', prompt_id = NULL,
      response = '{"output":"visible","images":{}}'
      WHERE eval_id = ${eval_.id}`);
    const page = await eval_.getTablePage({ searchQuery: 'needle' });
    expect(page.body[0].outputs[0].text).toBe('visible');
  });

  it('retains deeply nested output and excludes unreadable response-only matches', async () => {
    const eval_ = await create([{ metadata: { note: 'needle' } }, {}]);
    const db = await getDb();
    const output = '['.repeat(1010) + '0' + ']'.repeat(1010);
    await db.run(sql`UPDATE eval_results SET response =
      CASE test_idx WHEN 0 THEN ${'{"output":' + output + '}'} ELSE '{needle' END
      WHERE eval_id = ${eval_.id}`);
    const page = await eval_.getTablePage({ searchQuery: 'needle' });
    expect(page.filteredCount).toBe(1);
    expect(page.body[0].outputs[0].text).toBe(output);
  });

  it('finds response-only text beyond the SQLite JSON nesting limit', async () => {
    // More than one batch of readable matches, plus a truncated row and a regular match.
    const record = await create(
      Array.from({ length: 19 }, () => ({ response: { output: 'deep-result' } })),
    );
    const nested = '['.repeat(1010) + '0' + ']'.repeat(1010);
    const readable =
      '{"output":"deep-result","cached":true,"incurredCost":0,"tokenUsage":{"total":42},"extra":' +
      nested +
      '}';
    const db = await getDb();
    await db.run(sql`UPDATE eval_results SET response =
      CASE WHEN test_idx < 17 THEN ${readable} ELSE ${readable.slice(0, -1)} END
      WHERE eval_id = ${record.id} AND test_idx < 18`);

    const search = { searchQuery: 'deep-result' };
    const page = await record.getTablePage({ ...search, limit: 1 });
    expect(page.filteredCount).toBe(18);
    expect(page.body[0].testIdx).toBe(0);
    expect(page.body[0].outputs[0].text).toBe('deep-result');
    const next = await record.getTablePage({ ...search, offset: 16 });
    expect(next.body.map((row) => row.testIdx)).toEqual([16, 18]);
    expect((await record.getFilteredMetrics(search))[0]).toMatchObject({
      testPassCount: 18,
      testCacheHitCount: 17,
    });
  });

  it.each(fieldCases)(
    'searches %s consistently with and without a structured filter',
    async (_name, patch) => {
      const eval_ = await create([patch, {}]);
      const searchQuery = 'needle';
      const page = await eval_.getTablePage({ searchQuery });
      const filtered = await eval_.getTablePage({
        searchQuery,
        filters: [JSON.stringify({ type: 'metric', field: 'marker', operator: 'gte', value: 0 })],
      });
      const metrics = await eval_.getFilteredMetrics({ searchQuery });
      expect(page.filteredCount).toBe(1);
      expect(page.body.map((row) => row.testIdx)).toEqual([0]);
      expect(filtered.body.map((row) => row.testIdx)).toEqual([0]);
      expect(filtered.filteredCount).toBe(page.filteredCount);
      expect(
        metrics.reduce((n, m) => n + m.testPassCount + m.testFailCount + m.testErrorCount, 0),
      ).toBe(1);
      expect(page.totalCount).toBe(2);
    },
  );

  it.each([
    ['named_scores', sql`named_scores`],
    ['metadata', sql`metadata`],
  ])(
    'does not search non-object %s artifacts discarded during hydration',
    async (_name, column) => {
      for (const artifact of ['"needle"', '["needle"]']) {
        const eval_ = await create([{}, { response: { output: 'needle' } }]);
        const db = await getDb();
        await db.run(sql`UPDATE eval_results SET ${column} = ${artifact}
        WHERE eval_id = ${eval_.id}`);

        const page = await eval_.getTablePage({ searchQuery: 'needle' });
        expect(page.body.map((row) => row.testIdx)).toEqual([1]);
        expect(page.filteredCount).toBe(1);
        const metrics = await eval_.getFilteredMetrics({ searchQuery: 'needle' });
        expect(metrics[0].testPassCount).toBe(1);
        if (_name === 'named_scores') {
          expect(metrics[0].namedScores).toEqual({});
        }
        const stored = await db.all<{ artifact: string }>(
          sql`SELECT ${column} AS artifact FROM eval_results WHERE eval_id = ${eval_.id}`,
        );
        expect(stored.map((row) => row.artifact)).toEqual([artifact, artifact]);
      }
    },
  );

  it.each([
    ['grading_result', sql`grading_result`],
    ['named_scores', sql`named_scores`],
    ['metadata', sql`metadata`],
    ['test_case', sql`test_case`],
  ])('ignores malformed %s in unrelated persisted rows', async (_name, column) => {
    const eval_ = await create([
      { response: { output: 'needle' } },
      {},
      { metadata: { note: 'needle' } },
    ]);
    const db = await getDb();
    await db.run(sql`UPDATE eval_results SET ${column} = ${'{invalid JSON'}
      WHERE eval_id = ${eval_.id} AND test_idx = 1`);

    const page = await eval_.getTablePage({ searchQuery: 'needle', offset: 1, limit: 1 });
    expect(page.body.map((row) => row.testIdx)).toEqual([2]);
    expect(page.filteredCount).toBe(2);
    expect(page.totalCount).toBe(3);
    for (const filterMode of ['user-rated', 'highlights'] as const) {
      expect((await eval_.getTablePage({ filterMode, searchQuery: 'needle' })).filteredCount).toBe(
        0,
      );
    }
    const metrics = await eval_.getFilteredMetrics({ searchQuery: 'needle' });
    expect(
      metrics.reduce((n, m) => n + m.testPassCount + m.testFailCount + m.testErrorCount, 0),
    ).toBe(2);
    expect((await eval_.getTablePage({ searchQuery: 'no match' })).filteredCount).toBe(0);
  });

  it.each([
    ['grading_result', sql`grading_result`],
    ['named_scores', sql`named_scores`],
    ['metadata', sql`metadata`],
    ['test_case', sql`test_case`],
    ['response', sql`response`],
    ['prompt', sql`prompt`],
    ['provider', sql`provider`],
  ])('loads matches with malformed %s in another artifact', async (_name, column) => {
    const eval_ = await create([
      { metadata: { note: 'needle' }, testCase: { vars: { input: 'needle' } } },
      {},
    ]);
    const db = await getDb();
    await db.run(sql`UPDATE eval_results SET ${column} = ${'{invalid JSON'}
      WHERE eval_id = ${eval_.id} AND test_idx = 0`);

    const page = await eval_.getTablePage({ searchQuery: 'needle' });
    expect(page.body.map((row) => row.testIdx)).toEqual([0]);
    expect(page.filteredCount).toBe(1);
    expect(page.totalCount).toBe(2);
    const metrics = await eval_.getFilteredMetrics({ searchQuery: 'needle' });
    expect(
      metrics.reduce((n, m) => n + m.testPassCount + m.testFailCount + m.testErrorCount, 0),
    ).toBe(1);
  });

  it.each([
    ['test_case', sql`test_case`],
    ['prompt', sql`prompt`],
    ['provider', sql`provider`],
  ])('loads required %s artifacts with valid JSON but invalid shapes', async (_name, column) => {
    for (const artifact of ['null', '[]', '"legacy"', '42', 'true']) {
      const eval_ = await create([{ metadata: { note: 'shape-needle' } }]);
      const db = await getDb();
      await db.run(sql`UPDATE eval_results SET ${column} = ${artifact}
        WHERE eval_id = ${eval_.id} AND test_idx = 0`);
      const page = await eval_.getTablePage({ searchQuery: 'shape-needle' });
      expect(page.body.map((row) => row.testIdx)).toEqual([0]);
      expect(page.filteredCount).toBe(1);
      const [hydrated] = await EvalResult.findManyByEvalIdAndTestIndices(eval_.id, [0]);
      if (_name === 'test_case') {
        expect(hydrated.testCase).toEqual({});
      }
      if (_name === 'prompt') {
        expect(hydrated.prompt).toEqual({ raw: '', label: '' });
      }
      if (_name === 'provider') {
        expect(hydrated.provider).toEqual({ id: '' });
      }
      const stored = await db.get<{ artifact: string }>(
        sql`SELECT ${column} AS artifact FROM eval_results WHERE eval_id = ${eval_.id}`,
      );
      expect(stored?.artifact).toBe(artifact);
    }
  });

  it.each([
    'all',
    'passes',
    'failures',
    'errors',
    'highlights',
    'user-rated',
  ] as EvalResultsFilterMode[])(
    'preserves %s mode with metadata-only matches',
    async (filterMode) => {
      const eval_ = await create([
        {
          metadata: { note: 'needle' },
          gradingResult: {
            pass: true,
            score: 1,
            reason: 'ok',
            comment: '!highlight',
            componentResults: [
              { pass: true, score: 1, reason: 'human', assertion: { type: 'human' } },
            ],
          },
        },
        { metadata: { note: 'needle' }, success: false, score: 0, failureReason: 1 },
        { metadata: { note: 'needle' }, success: false, score: 0, failureReason: 2 },
        {},
      ]);
      const expected =
        filterMode === 'all'
          ? [0, 1, 2]
          : filterMode === 'failures'
            ? [1]
            : filterMode === 'errors'
              ? [2]
              : [0];
      const page = await eval_.getTablePage({ filterMode, searchQuery: 'needle' });
      expect(page.body.map((row) => row.testIdx)).toEqual(expected);
      expect(page.filteredCount).toBe(expected.length);
      const metrics = await eval_.getFilteredMetrics({ filterMode, searchQuery: 'needle' });
      expect(
        metrics.reduce((n, m) => n + m.testPassCount + m.testFailCount + m.testErrorCount, 0),
      ).toBe(expected.length);
    },
  );

  it('preserves SQL pagination, blank searches, and explicit test indices', async () => {
    const eval_ = await create([
      { metadata: { note: 'needle' } },
      {},
      { metadata: { note: 'needle' } },
      { metadata: { note: 'needle' } },
    ]);
    const page = await eval_.getTablePage({ searchQuery: 'needle', limit: 1, offset: 1 });
    expect(page.body.map((row) => row.testIdx)).toEqual([2]);
    expect(page.filteredCount).toBe(3);
    expect(page.totalCount).toBe(4);
    expect((await eval_.getTablePage({ searchQuery: '   ' })).filteredCount).toBe(4);
    expect(
      (await eval_.getTablePage({ searchQuery: 'needle', testIndices: [1] })).body.map(
        (row) => row.testIdx,
      ),
    ).toEqual([1]);
  });

  it.each(["' OR 1=1 --", '%', '_'])(
    'treats %s as literal text scoped to this eval',
    async (query) => {
      const eval_ = await create([{ metadata: { note: query } }, {}]);
      await create([{ metadata: { note: query } }]);
      const page = await eval_.getTablePage({ searchQuery: query });
      expect(page.filteredCount).toBe(1);
      expect(page.body.map((row) => row.testIdx)).toEqual([0]);
      expect((await eval_.getTablePage({ searchQuery: 'no match' })).filteredCount).toBe(0);
    },
  );

  it.each([
    { searchQuery: 'hidden-needle', expected: [] },
    { searchQuery: 'remote', expected: [1] },
    { searchQuery: 'public-marker', expected: [0] },
  ])(
    'excludes reserved metadata while searching $searchQuery',
    async ({ searchQuery, expected }) => {
      const eval_ = await create([
        {
          metadata: { __promptfoo: { trace: { id: 'hidden-needle' } } },
          testCase: {
            metadata: {
              // Remote dataset loading adds this reserved marker before persistence.
              __promptfoo: { remote: true, marker: 'hidden-needle' },
              note: 'public-marker',
            },
          },
        },
        { testCase: { metadata: { note: 'remote' } } },
      ]);
      const page = await eval_.getTablePage({ searchQuery });
      expect(page.body.map((row) => row.testIdx)).toEqual(expected);
      expect(page.filteredCount).toBe(expected.length);
      expect(
        (await eval_.getFilteredMetrics({ searchQuery })).reduce(
          (n, m) => n + m.testPassCount + m.testFailCount + m.testErrorCount,
          0,
        ),
      ).toBe(expected.length);
    },
  );
});

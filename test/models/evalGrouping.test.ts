import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../src/database/index';
import { evalResultsTable } from '../../src/database/tables';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { queryGroupedTestIndices, queryGroupSummaries } from '../../src/models/evalGrouping';
import { ResultFailureReason } from '../../src/types/index';

type Outcome = 'pass' | 'fail' | 'error';

interface StoredTest {
  metadata: Record<string, unknown>;
  outcomes: [Outcome, Outcome];
  output?: string;
}

const prompts = [
  { raw: 'prompt a', label: 'prompt a', provider: 'echo' },
  { raw: 'prompt b', label: 'prompt b', provider: 'echo' },
];

const weirdKey = 'odd "key".with\\chars';

// Index in this array is the test index.
const tests: StoredTest[] = [
  { metadata: { category: 'b' }, outcomes: ['pass', 'fail'] }, // 0
  { metadata: { category: 'a' }, outcomes: ['pass', 'pass'] }, // 1
  { metadata: {}, outcomes: ['fail', 'fail'] }, // 2: missing -> ungrouped
  { metadata: { category: '' }, outcomes: ['pass', 'error'] }, // 3: empty -> ungrouped
  { metadata: { category: 'a' }, outcomes: ['fail', 'pass'], output: 'needle' }, // 4
  { metadata: { category: 'Food & "Drink"' }, outcomes: ['pass', 'pass'] }, // 5
  { metadata: { category: true }, outcomes: ['error', 'pass'] }, // 6
  { metadata: { category: 3 }, outcomes: ['pass', 'pass'], output: 'needle' }, // 7
  { metadata: { category: 'b', [weirdKey]: 'x' }, outcomes: ['fail', 'fail'] }, // 8
  { metadata: { category: null }, outcomes: ['pass', 'pass'] }, // 9: null -> ungrouped
];

async function store(rows: StoredTest[]) {
  const record = await Eval.create({}, prompts, { completedPrompts: prompts });
  const db = await getDb();
  await db.insert(evalResultsTable).values(
    rows.flatMap(({ metadata, outcomes, output = 'output' }, testIdx) =>
      outcomes.map((outcome, promptIdx) => ({
        id: `${record.id}-${testIdx}-${promptIdx}`,
        evalId: record.id,
        testIdx,
        promptIdx,
        testCase: { metadata },
        prompt: prompts[promptIdx],
        provider: { id: 'echo' },
        success: outcome === 'pass',
        score: outcome === 'pass' ? 1 : 0,
        failureReason:
          outcome === 'pass'
            ? ResultFailureReason.NONE
            : outcome === 'error'
              ? ResultFailureReason.ERROR
              : ResultFailureReason.ASSERT,
        response: { output },
        metadata: metadata as Record<string, string>,
      })),
    ),
  );
  return record;
}

// Expected order: values ascending (SQLite text order), ungrouped last, then testIdx.
const groupedOrder = [7, 5, 1, 4, 0, 8, 6, 2, 3, 9];
const rowGroupsInOrder = ['3', 'Food & "Drink"', 'a', 'a', 'b', 'b', 'true', null, null, null];

// Combine with a metadata filter that matches every row to exercise the complex-filter path.
const matchAllFilter = JSON.stringify({
  type: 'metadata',
  field: 'category',
  operator: 'exists',
  value: '',
  logicOperator: 'or',
});
const matchMissingFilter = JSON.stringify({
  type: 'metadata',
  field: 'category',
  operator: 'not_contains',
  value: 'zzz',
  logicOperator: 'or',
});

let record: Eval;
beforeAll(async () => {
  await runDbMigrations();
  // Another eval with the same metadata must not leak into the summary.
  await store([{ metadata: { category: 'a' }, outcomes: ['pass', 'pass'] }]);
  // Load like the table route does, so prompts come from the stored eval.
  record = (await Eval.findById((await store(tests)).id))!;
});

describe('Eval.getTablePage groupBy', () => {
  it('leaves the ungrouped result unchanged and without a grouping field', async () => {
    const page = await record.getTablePage({});
    expect(page.body.map((row) => row.testIdx)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(page).not.toHaveProperty('grouping');
    expect(Object.keys(page).sort()).toEqual(['body', 'filteredCount', 'head', 'id', 'totalCount']);
  });

  it('orders rows by group value with ungrouped tests last', async () => {
    const page = await record.getTablePage({ groupBy: 'category' });
    expect(page.body.map((row) => row.testIdx)).toEqual(groupedOrder);
    expect(page.filteredCount).toBe(10);
    expect(page.totalCount).toBe(10);
    expect(page.grouping?.key).toBe('category');
    expect(page.grouping?.rowGroups).toEqual(rowGroupsInOrder);
  });

  it('summarises every group with per-prompt pass, fail and error counts', async () => {
    const page = await record.getTablePage({ groupBy: 'category' });
    expect(page.grouping?.groups).toEqual([
      { value: '3', testCount: 1, prompts: [p(1, 0, 0), p(1, 0, 0)] },
      { value: 'Food & "Drink"', testCount: 1, prompts: [p(1, 0, 0), p(1, 0, 0)] },
      { value: 'a', testCount: 2, prompts: [p(1, 1, 0), p(2, 0, 0)] },
      { value: 'b', testCount: 2, prompts: [p(1, 1, 0), p(0, 2, 0)] },
      { value: 'true', testCount: 1, prompts: [p(0, 0, 1), p(1, 0, 0)] },
      { value: null, testCount: 3, prompts: [p(2, 1, 0), p(1, 1, 1)] },
    ]);
  });

  it('keeps groups contiguous when a page boundary splits a group', async () => {
    const first = await record.getTablePage({ groupBy: 'category', offset: 0, limit: 3 });
    const second = await record.getTablePage({ groupBy: 'category', offset: 3, limit: 3 });
    const last = await record.getTablePage({ groupBy: 'category', offset: 9, limit: 3 });

    expect(first.body.map((row) => row.testIdx)).toEqual([7, 5, 1]);
    expect(first.grouping?.rowGroups).toEqual(['3', 'Food & "Drink"', 'a']);
    expect(second.body.map((row) => row.testIdx)).toEqual([4, 0, 8]);
    expect(second.grouping?.rowGroups).toEqual(['a', 'b', 'b']);
    expect(last.body.map((row) => row.testIdx)).toEqual([9]);
    expect(last.grouping?.rowGroups).toEqual([null]);
    // A split group still has totals for the whole filtered set.
    expect(first.grouping?.groups.map((group) => group.value)).toEqual([
      '3',
      'Food & "Drink"',
      'a',
    ]);
    expect(first.grouping?.groups[2]).toEqual(second.grouping?.groups[0]);
    expect(second.grouping?.groups).toEqual([
      { value: 'a', testCount: 2, prompts: [p(1, 1, 0), p(2, 0, 0)] },
      { value: 'b', testCount: 2, prompts: [p(1, 1, 0), p(0, 2, 0)] },
    ]);
    expect(last.grouping?.groups).toEqual([
      { value: null, testCount: 3, prompts: [p(2, 1, 0), p(1, 1, 1)] },
    ]);
    const pastEnd = await record.getTablePage({ groupBy: 'category', offset: 10, limit: 3 });
    expect(pastEnd.filteredCount).toBe(10);
    expect(pastEnd.grouping?.groups).toEqual([]);
  });

  it('can order an export by group without building summaries for the entire evaluation', async () => {
    const page = await record.getTablePage({ groupBy: 'category', includeGroupSummaries: false });
    expect(page.body.map((row) => row.testIdx)).toEqual(groupedOrder);
    expect(page.grouping).toBeUndefined();
  });

  it.each(['x\0y', 'x\ud800', 'x\udfff', 'x😀'])(
    'keeps unusual group label %# distinct from its prefix',
    async (label) => {
      const saved = await store([
        { metadata: { category: 'x' }, outcomes: ['pass', 'pass'] },
        { metadata: { category: label }, outcomes: ['fail', 'pass'] },
      ]);
      const page = await saved.getTablePage({ groupBy: 'category', offset: 1, limit: 1 });
      expect(page.grouping?.rowGroups).toEqual([label]);
      expect(page.grouping?.groups).toEqual([
        { value: label, testCount: 1, prompts: [p(0, 1, 0), p(1, 0, 0)] },
      ]);
    },
  );

  it('infers missing prompt headers consistently across pages of a sparse import', async () => {
    const saved = await store(
      Array.from({ length: 66 }, (_, i) => ({
        metadata: { category: i < 65 ? 'a' : 'b' },
        outcomes: ['pass', 'fail'],
      })),
    );
    // Only the first two prompt headers were saved. Column 256 is on the last page.
    const db = await getDb();
    await db.run(sql`UPDATE eval_results SET prompt_idx = prompt_idx +
      CASE WHEN test_idx = 65 THEN 256 ELSE 2 * test_idx END WHERE eval_id = ${saved.id}`);
    const record = (await Eval.findById(saved.id))!;
    expect(record.prompts).toHaveLength(2);
    const last = await record.getTablePage({ groupBy: 'category', offset: 65, limit: 1 });
    expect(last.grouping?.groups[0].prompts[256]).toEqual(p(1, 0, 0));
  });

  it('composes with filter modes', async () => {
    const page = await record.getTablePage({ groupBy: 'category', filterMode: 'failures' });
    expect(page.body.map((row) => row.testIdx)).toEqual([4, 0, 8, 2]);
    expect(page.filteredCount).toBe(4);
    expect(page.grouping?.rowGroups).toEqual(['a', 'b', 'b', null]);
    // Only failing results are counted, as with the filtered prompt metrics.
    expect(page.grouping?.groups).toEqual([
      { value: 'a', testCount: 1, prompts: [p(0, 1, 0), p(0, 0, 0)] },
      { value: 'b', testCount: 2, prompts: [p(0, 1, 0), p(0, 2, 0)] },
      { value: null, testCount: 1, prompts: [p(0, 1, 0), p(0, 1, 0)] },
    ]);
  });

  it('composes with search on the optimized path', async () => {
    const page = await record.getTablePage({ groupBy: 'category', searchQuery: 'needle' });
    expect(page.body.map((row) => row.testIdx)).toEqual([7, 4]);
    expect(page.filteredCount).toBe(2);
    expect(page.grouping?.groups.map((group) => [group.value, group.testCount])).toEqual([
      ['3', 1],
      ['a', 1],
    ]);
  });

  it('selects the same rows as the ungrouped page on the complex-filter path', async () => {
    const filters = [matchAllFilter, matchMissingFilter];
    const [grouped, ungrouped] = await Promise.all([
      record.getTablePage({ groupBy: 'category', filters, limit: 100 }),
      record.getTablePage({ filters, limit: 100 }),
    ]);
    expect(grouped.filteredCount).toBe(ungrouped.filteredCount);
    expect([...grouped.body.map((row) => row.testIdx)].sort((a, b) => a - b)).toEqual(
      ungrouped.body.map((row) => row.testIdx),
    );
    expect(grouped.body.map((row) => row.testIdx)).toEqual(groupedOrder);
  });

  it('applies metadata filters before grouping', async () => {
    const onlyB = JSON.stringify({
      type: 'metadata',
      field: 'category',
      operator: 'equals',
      value: 'b',
      logicOperator: 'and',
    });
    const page = await record.getTablePage({ groupBy: 'category', filters: [onlyB] });
    expect(page.body.map((row) => row.testIdx)).toEqual([0, 8]);
    expect(page.grouping?.groups).toEqual([
      { value: 'b', testCount: 2, prompts: [p(1, 1, 0), p(0, 2, 0)] },
    ]);
  });

  it('groups by keys containing quotes, dots and backslashes', async () => {
    const page = await record.getTablePage({ groupBy: weirdKey });
    expect(page.body.map((row) => row.testIdx)).toEqual([8, 0, 1, 2, 3, 4, 5, 6, 7, 9]);
    expect(page.grouping?.groups.map((group) => [group.value, group.testCount])).toEqual([
      ['x', 1],
      [null, 9],
    ]);
  });

  it('treats a key that is SQL text as a plain key', async () => {
    const page = await record.getTablePage({ groupBy: `category') FROM eval_results; --` });
    expect(page.filteredCount).toBe(10);
    expect(page.grouping?.groups).toEqual([
      { value: null, testCount: 10, prompts: [p(6, 3, 1), p(6, 3, 1)] },
    ]);
    expect((await record.getTablePage({})).body).toHaveLength(10);
  });

  it('returns an empty page and no groups when nothing matches', async () => {
    const page = await record.getTablePage({ groupBy: 'category', searchQuery: 'absent' });
    expect(page.body).toEqual([]);
    expect(page.filteredCount).toBe(0);
    expect(page.grouping).toEqual({ key: 'category', groups: [], rowGroups: [] });
  });
});

describe('malformed metadata', () => {
  it('treats a row with invalid metadata JSON as ungrouped', async () => {
    const legacy = await store([
      { metadata: { category: 'a' }, outcomes: ['pass', 'pass'] },
      { metadata: { category: 'b' }, outcomes: ['pass', 'fail'] },
    ]);
    const db = await getDb();
    // The json_extract(metadata, ...) expression indexes reject malformed JSON on write, so
    // such a row can only exist in a database without them. Drop them to build that state.
    const metadataIndexes = await db.all<{ name: string; sql: string }>(
      sql`SELECT name, sql FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'eval_results' AND sql LIKE '%json_extract(metadata%'`,
    );
    expect(metadataIndexes.length).toBeGreaterThan(0);

    try {
      for (const metadataIndex of metadataIndexes) {
        await db.run(sql.raw(`DROP INDEX \`${metadataIndex.name}\``));
      }
      await db.run(
        sql`UPDATE eval_results SET metadata = '{"category": "b"' WHERE eval_id = ${legacy.id} AND test_idx = 1`,
      );
      const opts = { whereSql: sql`eval_id = ${legacy.id}`, groupBy: 'category' };

      await expect(queryGroupedTestIndices({ ...opts, offset: 0, limit: 10 })).resolves.toEqual({
        testIndices: [0, 1],
        rowGroups: ['a', null],
        filteredCount: 2,
      });
      await expect(
        queryGroupSummaries({ ...opts, numPrompts: 2, rowGroups: ['a', null] }),
      ).resolves.toEqual([
        { value: 'a', testCount: 1, prompts: [p(1, 0, 0), p(1, 0, 0)] },
        { value: null, testCount: 1, prompts: [p(1, 0, 0), p(0, 1, 0)] },
      ]);
    } finally {
      await db.run(sql`DELETE FROM eval_results WHERE eval_id = ${legacy.id}`);
      for (const metadataIndex of metadataIndexes) {
        await db.run(sql.raw(metadataIndex.sql));
      }
    }
  });
});

describe('queryGroupSummaries', () => {
  it('counts a provider error that was manually rated as a pass once, as a pass', async () => {
    const rated = await store([{ metadata: { category: 'a' }, outcomes: ['pass', 'error'] }]);
    const db = await getDb();
    // The rating route sets success but leaves failure_reason as ERROR.
    await db.run(
      sql`UPDATE eval_results SET success = 1 WHERE eval_id = ${rated.id} AND prompt_idx = 1`,
    );

    const groups = await queryGroupSummaries({
      whereSql: sql`eval_id = ${rated.id}`,
      groupBy: 'category',
      rowGroups: ['a'],
      numPrompts: 2,
    });
    expect(groups).toEqual([{ value: 'a', testCount: 1, prompts: [p(1, 0, 0), p(1, 0, 0)] }]);
  });

  it('does not drop a filtered result at prompt index one when no completed prompts are saved', async () => {
    const saved = await store([{ metadata: { category: 'real' }, outcomes: ['pass', 'fail'] }]);
    await saved.addPrompts([]);
    const db = await getDb();
    await db.run(sql`DELETE FROM eval_results WHERE eval_id = ${saved.id} AND prompt_idx = 0`);
    const record = (await Eval.findById(saved.id))!;
    const page = await record.getTablePage({ groupBy: 'category', filterMode: 'failures' });
    expect(page.filteredCount).toBe(1);
    expect(page.grouping?.groups).toEqual([
      { value: 'real', testCount: 1, prompts: [p(0, 0, 0), p(0, 1, 0)] },
    ]);
  });

  it('does not mutate a prototype through a non-numeric imported prompt index', async () => {
    const saved = await store([
      { metadata: { category: 'real' }, outcomes: ['pass', 'pass'] },
      { metadata: { category: 'real' }, outcomes: ['pass', 'fail'] },
    ]);
    const db = await getDb();
    await db.run(
      sql`UPDATE eval_results SET prompt_idx = '__proto__' WHERE eval_id = ${saved.id} AND test_idx = 1 AND prompt_idx = 1`,
    );
    const record = (await Eval.findById(saved.id))!;
    const page = await record.getTablePage({ groupBy: 'category', limit: 1 });
    expect(page.body.map((row) => row.testIdx)).toEqual([0]);
    expect(Array.prototype).not.toHaveProperty('fail');
    expect(page.grouping?.groups).toEqual([
      { value: 'real', testCount: 2, prompts: [p(2, 0, 0), p(1, 0, 0)] },
    ]);
  });

  it('keeps sparse prompt columns without allocating by an out-of-range imported index', async () => {
    const sparse = await store([
      { metadata: { category: 'a' }, outcomes: ['pass', 'pass'] },
      { metadata: { category: 'a' }, outcomes: ['fail', 'pass'] },
    ]);
    const db = await getDb();
    await db.run(
      sql`UPDATE eval_results SET prompt_idx = 4294967296
        WHERE eval_id = ${sparse.id} AND test_idx = 1 AND prompt_idx = 0`,
    );
    const page = await sparse.getTablePage({ groupBy: 'category', limit: 1 });
    expect(page.body.map((row) => row.testIdx)).toEqual([0]);
    expect(page.grouping?.groups).toEqual([
      { value: 'a', testCount: 2, prompts: [p(1, 0, 0), p(2, 0, 0)] },
    ]);
  });

  it('sizes prompts from more group/prompt rows than fit in a spread call', async () => {
    // Above V8's argument limit, where `Math.max(...rows)` throws a RangeError.
    const rowCount = 200_000;
    const group = Buffer.from('"a"');
    const promptRows = Array.from({ length: rowCount }, (_, promptIdx) => ({
      group_json: group,
      prompt_idx: promptIdx,
      pass_count: 1,
      fail_count: 0,
      error_count: 0,
    }));
    const db = await getDb();
    const all = vi
      .spyOn(db, 'all')
      .mockResolvedValueOnce([{ group_json: group, test_count: 1 }])
      .mockResolvedValueOnce(promptRows);

    try {
      const groups = await queryGroupSummaries({
        whereSql: sql`1 = 1`,
        groupBy: 'k',
        rowGroups: ['a'],
        numPrompts: 2,
      });
      expect(groups).toHaveLength(1);
      expect(groups[0].prompts).toHaveLength(rowCount);
      expect(groups[0].prompts[rowCount - 1]).toEqual(p(1, 0, 0));
    } finally {
      all.mockRestore();
    }
  });
});

function p(pass: number, fail: number, error: number) {
  return { pass, fail, error };
}

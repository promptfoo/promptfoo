import { type SQL, sql } from 'drizzle-orm';
import { getDb } from '../database/index';

// ResultFailureReason.ERROR's persisted value. Kept structurally typed, like the group summary
// below, so this module does not add a node-to-legacy-contracts dependency.
const ERROR_FAILURE_REASON = 2;

/** Structurally matches `EvalTableGroup` in `src/types/index.ts`. */
interface GroupSummary {
  value: string | null;
  testCount: number;
  prompts: { pass: number; fail: number; error: number }[];
}

interface GroupedTestRow {
  test_idx: number;
  group_value: string | null;
}

interface GroupCountRow {
  group_value: string | null;
  test_count: number;
}

interface GroupPromptRow {
  group_value: string | null;
  prompt_idx: number;
  pass_count: number;
  fail_count: number;
  error_count: number;
}

interface GroupQueryOptions {
  /** Parameterized WHERE fragment from the eval filter builders. */
  whereSql: SQL<unknown>;
  /** Top-level metadata key. Bound as a parameter, never spliced into SQL. */
  groupBy: string;
}

/**
 * Text value of the metadata key for a result row. Booleans become 'true'/'false'
 * (SQLite would otherwise return 1/0); missing, null and empty values become NULL,
 * which the table shows as "Ungrouped". Uses json_each() so keys containing quotes,
 * dots or backslashes match exactly. json_each() throws on malformed JSON, so metadata
 * that is not valid JSON is treated as absent instead of failing the whole query.
 */
function groupValueSql(groupBy: string): SQL<unknown> {
  return sql`(
    SELECT CASE metadata_entry.type
      WHEN 'true' THEN 'true'
      WHEN 'false' THEN 'false'
      ELSE NULLIF(CAST(metadata_entry.value AS TEXT), '')
    END
    FROM json_each(
      CASE WHEN json_valid(eval_results.metadata) THEN eval_results.metadata END
    ) AS metadata_entry
    WHERE metadata_entry.key = ${groupBy}
  )`;
}

/**
 * Filtered rows with their group value, and one group value per test. A test takes
 * the smallest non-empty value among its rows, so all prompts of a test share a group.
 */
function groupedTestsCte({ whereSql, groupBy }: GroupQueryOptions): SQL<unknown> {
  return sql`WITH filtered AS (
      SELECT test_idx, prompt_idx, success, failure_reason, ${groupValueSql(groupBy)} AS group_value
      FROM eval_results
      WHERE ${whereSql}
    ),
    tests AS (
      SELECT test_idx, MIN(group_value) AS group_value
      FROM filtered
      GROUP BY test_idx
    )`;
}

/**
 * One page of test indices ordered by group (values ascending, ungrouped last), then
 * by test index. Ordering happens before LIMIT/OFFSET so a group's rows stay together
 * across pages.
 */
export async function queryGroupedTestIndices(
  opts: GroupQueryOptions & { offset: number; limit: number },
): Promise<{ testIndices: number[]; rowGroups: (string | null)[]; filteredCount: number }> {
  const db = await getDb();
  const cte = groupedTestsCte(opts);

  const countRow = await db.get<{ count: number }>(sql`${cte} SELECT COUNT(*) AS count FROM tests`);
  const rows = await db.all<GroupedTestRow>(sql`${cte}
    SELECT test_idx, group_value
    FROM tests
    ORDER BY group_value IS NULL, group_value, test_idx
    LIMIT ${opts.limit}
    OFFSET ${opts.offset}`);

  return {
    testIndices: rows.map((row) => row.test_idx),
    rowGroups: rows.map((row) => row.group_value ?? null),
    filteredCount: Number(countRow?.count ?? 0),
  };
}

/**
 * Per-group test counts and per-prompt pass/fail/error result counts for the whole
 * filtered set, in the same order as {@link queryGroupedTestIndices}. Each result is
 * counted once: a provider error that was manually rated as a pass keeps its ERROR
 * failure reason but counts as a pass.
 */
export async function queryGroupSummaries(
  opts: GroupQueryOptions & { numPrompts: number },
): Promise<GroupSummary[]> {
  const db = await getDb();
  const cte = groupedTestsCte(opts);

  const countRows = await db.all<GroupCountRow>(sql`${cte}
    SELECT group_value, COUNT(*) AS test_count
    FROM tests
    GROUP BY group_value
    ORDER BY group_value IS NULL, group_value`);
  const promptRows = await db.all<GroupPromptRow>(sql`${cte}
    SELECT
      tests.group_value AS group_value,
      filtered.prompt_idx AS prompt_idx,
      SUM(CASE WHEN filtered.success = 1 THEN 1 ELSE 0 END) AS pass_count,
      SUM(CASE WHEN filtered.success = 0 AND filtered.failure_reason IS NOT ${ERROR_FAILURE_REASON} THEN 1 ELSE 0 END) AS fail_count,
      SUM(CASE WHEN filtered.success = 0 AND filtered.failure_reason = ${ERROR_FAILURE_REASON} THEN 1 ELSE 0 END) AS error_count
    FROM filtered
    JOIN tests ON tests.test_idx = filtered.test_idx
    GROUP BY tests.group_value, filtered.prompt_idx`);

  // Older evals may lack prompt records; size by the results so no counts are dropped.
  // Reduce instead of spreading into Math.max: the row count is unbounded.
  const promptCount = promptRows.reduce(
    (max, row) => Math.max(max, row.prompt_idx + 1),
    opts.numPrompts,
  );
  const groups = countRows.map(
    (row): GroupSummary => ({
      value: row.group_value ?? null,
      testCount: Number(row.test_count),
      prompts: Array.from({ length: promptCount }, () => ({ pass: 0, fail: 0, error: 0 })),
    }),
  );
  const groupsByValue = new Map(groups.map((group) => [group.value, group]));
  for (const row of promptRows) {
    const prompt = groupsByValue.get(row.group_value ?? null)?.prompts[row.prompt_idx];
    if (prompt) {
      prompt.pass = Number(row.pass_count);
      prompt.fail = Number(row.fail_count);
      prompt.error = Number(row.error_count);
    }
  }
  return groups;
}

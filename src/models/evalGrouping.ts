import { isUtf8 } from 'node:buffer';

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
  group_json: ArrayBuffer;
}

interface GroupCountRow {
  group_json: ArrayBuffer;
  test_count: number;
}

interface GroupPromptRow {
  group_json: ArrayBuffer;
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
 * Read quoted group labels as bytes. The driver truncates NULs in text and can
 * abort on a lone surrogate that SQLite unpacked from a JSON escape. Restore
 * those three-byte sequences to JSON escapes before decoding the other bytes.
 */
function groupLabel(bytes: ArrayBuffer): string | null {
  const raw = Buffer.from(bytes);
  if (isUtf8(raw)) {
    return JSON.parse(raw.toString('utf8'));
  }

  const escaped = raw
    .toString('latin1')
    .replace(/\xed([\xa0-\xbf])([\x80-\xbf])/g, (_, a: string, b: string) => {
      const code = 0xd000 | ((a.charCodeAt(0) & 63) << 6) | (b.charCodeAt(0) & 63);
      return `\\u${code.toString(16)}`;
    });
  return JSON.parse(Buffer.from(escaped, 'latin1').toString('utf8'));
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

  const countRow = await db.get<{ count: number }>(
    sql`SELECT COUNT(DISTINCT test_idx) AS count FROM eval_results WHERE ${opts.whereSql}`,
  );
  const rows = await db.all<GroupedTestRow>(sql`${cte}
    SELECT test_idx, CAST(json_quote(group_value) AS BLOB) AS group_json
    FROM tests
    ORDER BY group_value IS NULL, group_value, test_idx
    LIMIT ${opts.limit}
    OFFSET ${opts.offset}`);

  return {
    testIndices: rows.map((row) => row.test_idx),
    rowGroups: rows.map((row) => groupLabel(row.group_json)),
    filteredCount: Number(countRow?.count ?? 0),
  };
}

/**
 * Count the whole filtered set for each group appearing on this page. Each result is
 * counted once: a provider error that was manually rated as a pass keeps its ERROR
 * failure reason but counts as a pass.
 */
export async function queryGroupSummaries(
  opts: GroupQueryOptions & { rowGroups: (string | null)[]; numPrompts: number; evalId?: string },
): Promise<GroupSummary[]> {
  if (!opts.rowGroups.length) {
    return [];
  }

  const db = await getDb();
  const cte = groupedTestsCte(opts);
  // Limit the group × prompt matrix to this page. Quoting also makes NULL comparable.
  const visible = JSON.stringify([...new Set(opts.rowGroups)]);
  const onPage = sql`json_quote(tests.group_value) IN (SELECT json_quote(value) FROM json_each(${visible}))`;

  const countRows = await db.all<GroupCountRow>(sql`${cte}
    SELECT CAST(json_quote(group_value) AS BLOB) AS group_json, COUNT(*) AS test_count
    FROM tests
    WHERE ${onPage}
    GROUP BY group_value
    ORDER BY group_value IS NULL, group_value`);
  const promptRows = await db.all<GroupPromptRow>(sql`${cte}
    SELECT
      CAST(json_quote(tests.group_value) AS BLOB) AS group_json,
      filtered.prompt_idx AS prompt_idx,
      SUM(CASE WHEN filtered.success = 1 THEN 1 ELSE 0 END) AS pass_count,
      SUM(CASE WHEN filtered.success = 0 AND filtered.failure_reason IS NOT ${ERROR_FAILURE_REASON} THEN 1 ELSE 0 END) AS fail_count,
      SUM(CASE WHEN filtered.success = 0 AND filtered.failure_reason = ${ERROR_FAILURE_REASON} THEN 1 ELSE 0 END) AS error_count
    FROM filtered
    JOIN tests ON tests.test_idx = filtered.test_idx
    WHERE ${onPage}
    GROUP BY tests.group_value, filtered.prompt_idx`);

  // A page can contain a late column missing from the saved prompt headers.
  // Bound inferred columns by the distinct indices in the whole eval, never
  // by a single imported index, which could be arbitrarily large.
  const indices = new Set(promptRows.map((row) => row.prompt_idx));
  if (opts.evalId && promptRows.some((row) => row.prompt_idx >= opts.numPrompts)) {
    const all = await db.all<{ prompt_idx: number }>(
      sql`SELECT DISTINCT prompt_idx FROM eval_results
          WHERE eval_id = ${opts.evalId} AND typeof(prompt_idx) = 'integer' AND prompt_idx >= 0`,
    );
    for (const row of all) {
      indices.add(row.prompt_idx);
    }
  }
  let promptCount = opts.numPrompts;
  // Allow sparse legacy columns, including a result saved only at index one.
  const inferredLimit = Math.max(256, indices.size * 2);
  for (const index of indices) {
    if (Number.isSafeInteger(index) && index >= 0 && index < inferredLimit) {
      promptCount = Math.max(promptCount, index + 1);
    }
  }
  const groups = new Map<string | null, GroupSummary>();
  for (const row of countRows) {
    const value = groupLabel(row.group_json);
    groups.set(value, {
      value,
      testCount: Number(row.test_count),
      prompts: Array.from({ length: promptCount }, () => ({ pass: 0, fail: 0, error: 0 })),
    });
  }
  for (const row of promptRows) {
    if (
      !Number.isSafeInteger(row.prompt_idx) ||
      row.prompt_idx < 0 ||
      row.prompt_idx >= promptCount
    ) {
      continue;
    }
    const prompt = groups.get(groupLabel(row.group_json))?.prompts[row.prompt_idx];
    if (prompt) {
      prompt.pass = Number(row.pass_count);
      prompt.fail = Number(row.fail_count);
      prompt.error = Number(row.error_count);
    }
  }
  return [...groups.values()];
}

import { inArray, type SQL, sql } from 'drizzle-orm';
import { HUMAN_ASSERTION_TYPE } from '../constants';
import { getDb } from '../database/index';
import { evalResultsTable } from '../database/tables';
import logger from '../logger';

import type { EvalResultsFilterMode } from '../types/index';

const SQLITE_MAX_LIKE_PATTERN_BYTES = 50_000;

export function matchResultSearch(
  field: SQL,
  query: string,
  format: 'text' | 'json' | 'response',
): SQL {
  const contains = (value: SQL) => sql`instr(lower(${value}), lower(${query})) > 0`;
  if (format === 'text') {
    return contains(field);
  }

  // Only search the serialized field directly when JSON leaves the text unchanged.
  if (JSON.stringify(query) === `"${query}"`) {
    // JSON already excluded backslashes. Escape only the two LIKE wildcards.
    const pattern = `%${query.replace(/[%_]/g, '\\$&')}%`;
    return Buffer.byteLength(pattern) <= SQLITE_MAX_LIKE_PATTERN_BYTES
      ? sql`${field} LIKE ${pattern} ESCAPE '\\'`
      : contains(field);
  }

  // The table renders object and array outputs, variables, and metadata as compact JSON.
  // Their children still supply decoded values for searches such as a file path.
  const cell = format === 'response' ? sql`key = 'output'` : sql`key IS NOT NULL`;
  const value = sql`CASE WHEN path = '$' AND ${cell} THEN value ELSE atom END`;
  const decoded = sql`EXISTS (
    SELECT 1 FROM json_tree(CASE WHEN json_valid(${field}) THEN ${field} ELSE json_quote(${field}) END)
    WHERE ${contains(value)} OR ${contains(sql`key`)}
  )`;
  // Quotes can also be part of a rendered container without any backslashes.
  if (query.includes('"')) {
    return decoded;
  }
  const hasEscape = query.includes('\0')
    ? sql`(instr(${field}, '\\u0000') OR instr(${field}, char(0)))`
    : sql`instr(${field}, '\\')`;
  return sql`(${hasEscape} AND ${decoded})`;
}

/** Result from COUNT queries using db.all() - count is always a number in result array */
interface CountResult {
  count: number;
}

/** Result from queries selecting test_idx column */
interface TestIndexRow {
  test_idx: number;
}

interface CountCacheEntry {
  count: number;
  timestamp: number;
}

// An invalidation or a newer read replaces the token before the older result can be cached.
const countCache = new Map<string, CountCacheEntry | symbol>();
const CACHE_TTL = 5 * 60 * 1000;
const COUNT_BATCH_SIZE = 999; // Stay within SQLite's conservative parameter limit.

async function queryCounts(
  db: Awaited<ReturnType<typeof getDb>>,
  ids: string[],
  kind: 'distinct' | 'total',
): Promise<Map<string, number>> {
  const count = kind === 'distinct' ? sql<number>`COUNT(DISTINCT test_idx)` : sql<number>`COUNT(*)`;
  if (ids.length === 1) {
    // Keep the ungrouped query for individual reads, including empty evaluations.
    const [row] = await db
      .select({ count })
      .from(evalResultsTable)
      .where(sql`eval_id = ${ids[0]}`)
      .all();
    return new Map([[ids[0], Number(row?.count ?? 0)]]);
  }

  const rows = await db
    .select({ evalId: evalResultsTable.evalId, count })
    .from(evalResultsTable)
    .where(inArray(evalResultsTable.evalId, ids))
    .groupBy(evalResultsTable.evalId)
    .all();
  return new Map(rows.map((row) => [row.evalId, Number(row.count)]));
}

async function getResultCounts(evalIds: readonly string[], kind: 'distinct' | 'total') {
  const counts = new Map<string, number>();
  const missing: string[] = [];
  const token = Symbol();
  const now = Date.now();
  for (const id of new Set(evalIds)) {
    const key = `${kind}:${id}`;
    const cached = countCache.get(key);
    if (typeof cached === 'object' && now - cached.timestamp < CACHE_TTL) {
      counts.set(id, cached.count);
    } else {
      missing.push(id);
      countCache.set(key, token);
    }
  }
  if (missing.length === 0) {
    return counts;
  }

  try {
    const db = await getDb();
    for (let offset = 0; offset < missing.length; offset += COUNT_BATCH_SIZE) {
      const ids = missing.slice(offset, offset + COUNT_BATCH_SIZE);
      const rows = await queryCounts(db, ids, kind);
      const timestamp = Date.now();
      for (const id of ids) {
        const count = rows.get(id) ?? 0;
        counts.set(id, count);
        const key = `${kind}:${id}`;
        if (countCache.get(key) === token) {
          countCache.set(key, { count, timestamp });
        }
      }
    }
    return counts;
  } finally {
    // Failed queries must not remove a concurrent reader's cache entry.
    for (const id of missing) {
      const key = `${kind}:${id}`;
      if (countCache.get(key) === token) {
        countCache.delete(key);
      }
    }
  }
}

/** Fetch distinct test counts in bounded batches, querying only cache misses. */
export function getCachedResultsCounts(evalIds: readonly string[]): Promise<Map<string, number>> {
  return getResultCounts(evalIds, 'distinct');
}

/**
 * Get the count of distinct test indices for an eval.
 * This represents the number of unique test cases (rows in the UI table).
 *
 * Use getTotalResultRowCount() if you need the total number of result rows
 * (which may be higher when there are multiple prompts/providers per test case).
 */
export async function getCachedResultsCount(evalId: string): Promise<number> {
  return (await getResultCounts([evalId], 'distinct')).get(evalId) ?? 0;
}

/**
 * Get the total count of all result rows for an eval.
 * This counts every result row in the database, including multiple results
 * per test case (e.g., when using multiple prompts or providers).
 *
 * Use this for progress tracking when iterating over all results (e.g., sharing).
 */
export async function getTotalResultRowCount(evalId: string): Promise<number> {
  return (await getResultCounts([evalId], 'total')).get(evalId) ?? 0;
}

export function clearCountCache(evalId?: string) {
  if (evalId) {
    countCache.delete(`distinct:${evalId}`);
    countCache.delete(`total:${evalId}`);
  } else {
    countCache.clear();
  }
}

// Optimized query for test indices without heavy JSON search
export async function queryTestIndicesOptimized(
  evalId: string,
  opts: {
    offset?: number;
    limit?: number;
    filterMode?: EvalResultsFilterMode;
    searchQuery?: string;
    filters?: string[];
  },
): Promise<{ testIndices: number[]; filteredCount: number }> {
  const db = await getDb();
  const offset = opts.offset ?? 0;
  const limit = opts.limit ?? 50;
  const mode: EvalResultsFilterMode = opts.filterMode ?? 'all';

  // Build base query with efficient filtering
  let baseQuery = sql`eval_id = ${evalId}`;

  // Add mode filter (these can use indexes)
  if (mode === 'errors') {
    baseQuery = sql`${baseQuery} AND failure_reason = ${2}`; // ResultFailureReason.ERROR
  } else if (mode === 'failures') {
    baseQuery = sql`${baseQuery} AND success = 0 AND failure_reason != ${2}`;
  } else if (mode === 'passes') {
    baseQuery = sql`${baseQuery} AND success = 1`;
  } else if (mode === 'highlights') {
    baseQuery = sql`${baseQuery} AND json_extract(grading_result, '$.comment') LIKE '!highlight%'`;
  } else if (mode === 'user-rated') {
    // Check if componentResults array contains an entry with assertion.type = 'human'
    baseQuery = sql`${baseQuery} AND EXISTS (
      SELECT 1
      FROM json_each(grading_result, '$.componentResults')
      WHERE json_extract(value, '$.assertion.type') = ${HUMAN_ASSERTION_TYPE}
    )`;
  }

  // For search queries, only search in response field if no filters
  // This is a compromise - we search less fields but query is faster
  let searchCondition = sql`1=1`;
  if (opts.searchQuery && opts.searchQuery.trim() !== '' && !opts.filters?.length) {
    searchCondition = matchResultSearch(sql`response`, opts.searchQuery, 'response');
  }

  const whereClause = sql`${baseQuery} AND ${searchCondition}`;

  // Get filtered count using the composite index
  const countStart = Date.now();
  const countQuery = sql`
    SELECT COUNT(DISTINCT test_idx) as count 
    FROM ${evalResultsTable} 
    WHERE ${whereClause}
  `;

  const countResult = await db.all<CountResult>(countQuery);
  const filteredCount = Number(countResult[0]?.count ?? 0);
  logger.debug(`Optimized count query took ${Date.now() - countStart}ms`);

  // Get test indices
  const idxStart = Date.now();
  const idxQuery = sql`
    SELECT DISTINCT test_idx 
    FROM ${evalResultsTable} 
    WHERE ${whereClause}
    ORDER BY test_idx 
    LIMIT ${limit} 
    OFFSET ${offset}
  `;

  const rows = await db.all<TestIndexRow>(idxQuery);
  const testIndices = rows.map((row) => row.test_idx);
  logger.debug(`Optimized index query took ${Date.now() - idxStart}ms`);

  return { testIndices, filteredCount };
}

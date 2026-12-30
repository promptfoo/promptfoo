import { inArray, sql } from 'drizzle-orm';
import { HUMAN_ASSERTION_TYPE } from '../constants';
import { getDb } from '../database/index';
import { evalResultsTable, savedReportResultPredicate } from '../database/tables';
import logger from '../logger';

import type { EvalResultsFilterMode } from '../types/index';

/** Result from COUNT queries using db.all() - count is always a number in result array */
interface CountResult {
  count: number;
}

/** Result from queries selecting test_idx column */
interface TestIndexRow {
  test_idx: number;
}

interface CountCacheEntry {
  summary?: ResultsSummary;
  count: number;
  timestamp: number;
}

interface ResultsSummary {
  count: number;
  savedReportPromptIndices: number[];
  onlySavedReportPromptIndices: number[];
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

/** Full-eval column provenance uses a partial index, independently of the count-only path. */
export async function getCachedResultsSummary(evalId: string): Promise<ResultsSummary> {
  const count = await getCachedResultsCount(evalId);
  // Attach the report breakdown to this read. Invalidation, expiry or a
  // newer read discards both together, including late work from this call.
  const cached = countCache.get(`distinct:${evalId}`);
  if (typeof cached === 'object' && cached.summary) {
    return cached.summary;
  }

  const db = await getDb();
  // Matching the index predicate lets SQLite read only indexed prompt positions, without
  // loading or parsing metadata from ordinary results (which can contain large histories).
  const rows = await db
    .selectDistinct({ promptIdx: evalResultsTable.promptIdx, count: sql<number>`COUNT(*)` })
    .from(evalResultsTable)
    .where(sql`${evalResultsTable.evalId} = ${evalId} AND ${savedReportResultPredicate}`)
    .groupBy(evalResultsTable.promptIdx)
    .all();
  const indices = rows
    .map((row) => row.promptIdx)
    .filter((index) => Number.isInteger(index) && index >= 0);
  // Count rows through the eval/prompt index; ordinary metadata need not be parsed.
  const totals = rows.length
    ? await db
        .select({ promptIdx: evalResultsTable.promptIdx, count: sql<number>`COUNT(*)` })
        .from(evalResultsTable)
        .where(sql`${evalResultsTable.evalId} = ${evalId}`)
        .groupBy(evalResultsTable.promptIdx)
        .all()
    : [];
  const totalsByPrompt = new Map(totals.map((row) => [row.promptIdx, Number(row.count)]));
  const onlyIndices = rows
    .filter((row) => totalsByPrompt.get(row.promptIdx) === Number(row.count))
    .map((row) => row.promptIdx);
  const summary = {
    count,
    savedReportPromptIndices: indices,
    onlySavedReportPromptIndices: onlyIndices,
  };
  if (typeof cached === 'object' && cached.count === count) {
    cached.summary = summary;
  }
  return summary;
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
    // Only search in response field for better performance
    searchCondition = sql`response LIKE ${`%${opts.searchQuery}%`}`;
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

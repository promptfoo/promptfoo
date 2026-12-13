import { type SQL, sql } from 'drizzle-orm';
import { HUMAN_ASSERTION_TYPE } from '../constants';
import { getDb } from '../database/index';
import { evalResultsTable } from '../database/tables';
import logger from '../logger';
import { escapeLikePattern } from '../util/sqlLike';

import type { EvalResultsFilterMode } from '../types/index';

const SQLITE_MAX_LIKE_PATTERN_BYTES = 50_000;

export function matchResultSearch(
  field: SQL,
  query: string,
  format: 'text' | 'json' | 'response' | 'vars',
): SQL {
  const contains = (value: SQL) => sql`instr(lower(${value}), lower(${query})) > 0`;
  if (format === 'text') {
    return contains(field);
  }

  const hasNul = query.includes('\0');
  if (!hasNul && !query.includes('\\')) {
    const pattern = `%${escapeLikePattern(query)}%`;
    return Buffer.byteLength(pattern) <= SQLITE_MAX_LIKE_PATTERN_BYTES
      ? sql`${field} LIKE ${pattern} ESCAPE '\\'`
      : contains(field);
  }

  // The table renders object and array outputs, variables, and metadata as compact JSON.
  // Their children still supply decoded values for searches such as a file path.
  const cell = format === 'response' ? sql`key = 'output'` : sql`key IS NOT NULL`;
  const value = sql`CASE WHEN path = '$' AND ${cell} THEN value ELSE atom END`;
  const hasEscape = hasNul
    ? sql`(instr(${field}, '\\u0000') OR instr(${field}, char(0)))`
    : sql`instr(${field}, '\\')`;
  return sql`(${hasEscape} AND EXISTS (
    SELECT 1 FROM json_tree(CASE WHEN json_valid(${field}) THEN ${field} ELSE json_quote(${field}) END)
    WHERE ${contains(value)} OR ${contains(sql`key`)}
  ))`;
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

// Simple in-memory cache for counts with 5-minute TTL
const countCache = new Map<string, CountCacheEntry>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
// Removing an entry detaches all pending reads for that eval from the cache.
const activeCountQueries = new Map<string, { pending: number }>();

async function getResultCount(evalId: string, distinct: boolean): Promise<number> {
  const cacheKey = `${distinct ? 'distinct' : 'total'}:${evalId}`;
  const cached = countCache.get(cacheKey);

  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    logger.debug(
      `Using cached ${distinct ? 'distinct count' : 'total row count'} for eval ${evalId}: ${cached.count}`,
    );
    return cached.count;
  }

  const query = activeCountQueries.get(evalId) ?? { pending: 0 };
  query.pending++;
  activeCountQueries.set(evalId, query);
  try {
    const db = await getDb();
    const start = Date.now();

    // Count distinct test indices (unique test cases) - this is what the UI shows as "results"
    // Count all result rows - use this when iterating over all results
    const result = await db
      .select({ count: distinct ? sql<number>`COUNT(DISTINCT test_idx)` : sql<number>`COUNT(*)` })
      .from(evalResultsTable)
      .where(sql`eval_id = ${evalId}`)
      .all();

    const count = Number(result[0]?.count ?? 0);
    const duration = Date.now() - start;

    logger.debug(
      `${distinct ? 'Distinct count' : 'Total row count'} query for eval ${evalId}: ${count} in ${duration}ms`,
    );

    if (activeCountQueries.get(evalId) === query) {
      countCache.set(cacheKey, { count, timestamp: Date.now() });
    }

    return count;
  } finally {
    if (--query.pending === 0 && activeCountQueries.get(evalId) === query) {
      activeCountQueries.delete(evalId);
    }
  }
}

/**
 * Get the count of distinct test indices for an eval.
 * This represents the number of unique test cases (rows in the UI table).
 *
 * Use getTotalResultRowCount() if you need the total number of result rows
 * (which may be higher when there are multiple prompts/providers per test case).
 */
export function getCachedResultsCount(evalId: string): Promise<number> {
  return getResultCount(evalId, true);
}

/**
 * Get the total count of all result rows for an eval.
 * This counts every result row in the database, including multiple results
 * per test case (e.g., when using multiple prompts or providers).
 *
 * Use this for progress tracking when iterating over all results (e.g., sharing).
 */
export function getTotalResultRowCount(evalId: string): Promise<number> {
  return getResultCount(evalId, false);
}

export function clearCountCache(evalId?: string) {
  if (evalId) {
    activeCountQueries.delete(evalId);
    countCache.delete(`distinct:${evalId}`);
    countCache.delete(`total:${evalId}`);
  } else {
    activeCountQueries.clear();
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

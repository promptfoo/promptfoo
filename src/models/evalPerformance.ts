import { sql } from 'drizzle-orm';
import { getDb } from '../database/index';
import { evalResultsTable } from '../database/tables';
import logger from '../logger';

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

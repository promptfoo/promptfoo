import { inArray, sql } from 'drizzle-orm';
import { getDb } from '../database/index';
import { evalResultsTable } from '../database/tables';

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

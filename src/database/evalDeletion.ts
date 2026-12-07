import { inArray, sql } from 'drizzle-orm';
import {
  evalResultsTable,
  evalsTable,
  evalsToDatasetsTable,
  evalsToPromptsTable,
  evalsToTagsTable,
  spansTable,
  tracesTable,
} from './tables';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';

import type { getDb } from './index';

type EvalDeletionDb = Pick<Awaited<ReturnType<typeof getDb>>, 'delete'>;

/** Delete dependent records in foreign-key order within the caller's transaction. */
export async function deleteEvalRecords(
  tx: EvalDeletionDb,
  target: { ids: readonly string[] } | 'all',
) {
  // Bind the entire selection once per statement, even beyond SQLite's variable limit.
  const ids =
    target === 'all'
      ? undefined
      : sql`(SELECT value FROM json_each(${JSON.stringify(target.ids)}))`;
  const selected = (column: SQLiteColumn) => ids && inArray(column, ids);
  const traces = selected(tracesTable.evaluationId);
  const spans =
    traces &&
    sql`${spansTable.traceId} IN (
      SELECT ${tracesTable.traceId} FROM ${tracesTable} WHERE ${traces}
    )`;

  await tx.delete(spansTable).where(spans).run();
  await tx.delete(tracesTable).where(traces).run();
  await tx.delete(evalsToPromptsTable).where(selected(evalsToPromptsTable.evalId)).run();
  await tx.delete(evalsToDatasetsTable).where(selected(evalsToDatasetsTable.evalId)).run();
  await tx.delete(evalsToTagsTable).where(selected(evalsToTagsTable.evalId)).run();
  await tx.delete(evalResultsTable).where(selected(evalResultsTable.evalId)).run();
  return tx.delete(evalsTable).where(selected(evalsTable.id)).run();
}

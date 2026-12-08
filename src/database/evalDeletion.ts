import { inArray, sql } from 'drizzle-orm';
import { selectEvalIds } from './selectEvalIds';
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
export async function deleteEvalRecords(tx: EvalDeletionDb, target: readonly string[] | 'all') {
  const ids = target === 'all' ? undefined : selectEvalIds(target);
  const selected = (column: SQLiteColumn) => ids && inArray(column, ids);
  const traces = selected(tracesTable.evaluationId);
  const spans =
    traces &&
    sql`${spansTable.traceId} IN (
      SELECT ${tracesTable.traceId} FROM ${tracesTable} WHERE ${traces}
    )`;

  await tx.delete(spansTable).where(spans).run();
  await tx.delete(tracesTable).where(traces).run();
  const children = [evalsToPromptsTable, evalsToDatasetsTable, evalsToTagsTable, evalResultsTable];
  for (const table of children) {
    await tx.delete(table).where(selected(table.evalId)).run();
  }
  return tx.delete(evalsTable).where(selected(evalsTable.id)).run();
}

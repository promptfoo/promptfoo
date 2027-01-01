import { getDb } from '../../src/database';
import { spansTable, tracesTable } from '../../src/database/tables';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';

export async function createTraceEvaluation() {
  await runDbMigrations();
  return (await Eval.create({}, [])).id;
}

export async function clearTraces() {
  const db = await getDb();
  await db.delete(spansTable).run();
  await db.delete(tracesTable).run();
}

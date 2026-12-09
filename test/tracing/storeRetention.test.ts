import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '../../src/database/index';
import { spansTable, tracesTable } from '../../src/database/tables';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { TraceStore } from '../../src/tracing/store';

const DAY_MS = 24 * 60 * 60 * 1000;

function sqliteTimestampFromMs(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 19).replace('T', ' ');
}

describe('TraceStore retention cleanup', () => {
  const store = new TraceStore();
  let evaluationId: string;
  beforeAll(async () => {
    await runDbMigrations();
    evaluationId = (await Eval.create({}, [])).id;
  });

  beforeEach(async () => {
    const db = await getDb();
    await db.delete(spansTable).run();
    await db.delete(tracesTable).run();
  });

  async function insertTrace(traceId: string, createdAt: number | string) {
    await store.createTrace({ traceId, evaluationId, testCaseId: traceId });
    await store.addSpans(traceId, [
      { spanId: traceId + '-span', name: traceId + '-operation', startTime: 1 },
    ]);
    const db = await getDb();
    await db.run(sql`UPDATE traces SET created_at = ${createdAt} WHERE trace_id = ${traceId}`);
  }

  it('prunes spans and traces for both numeric and SQLite timestamp rows', async () => {
    const now = Date.now();

    await insertTrace('numeric-old', now - 60 * DAY_MS);
    await insertTrace('numeric-new', now - DAY_MS);
    await insertTrace('legacy-old', sqliteTimestampFromMs(now - 60 * DAY_MS));
    await insertTrace('legacy-new', sqliteTimestampFromMs(now - DAY_MS));

    await store.deleteOldTraces(30);
    const db = await getDb();
    for (const table of [tracesTable, spansTable]) {
      const rows = await db.select({ traceId: table.traceId }).from(table).orderBy(table.traceId);
      expect(rows).toEqual([{ traceId: 'legacy-new' }, { traceId: 'numeric-new' }]);
    }
  });

  it('rolls back span deletion when deleting the parent trace fails', async () => {
    await insertTrace('blocked', Date.now() - 60 * DAY_MS);
    const db = await getDb();
    await db.run(
      sql`CREATE TRIGGER reject_prune BEFORE DELETE ON traces BEGIN SELECT RAISE(ABORT, 'reject prune'); END`,
    );
    try {
      await expect(store.deleteOldTraces(30)).rejects.toThrow();
      expect((await store.getTrace('blocked'))?.spans).toMatchObject([
        { spanId: 'blocked-span', name: 'blocked-operation' },
      ]);
    } finally {
      await db.run(sql`DROP TRIGGER reject_prune`);
    }
  });
});

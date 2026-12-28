import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../src/database/index';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import {
  clearCountCache,
  getCachedResultsCount,
  getCachedResultsCounts,
  getCachedResultsSummary,
  getTotalResultRowCount,
} from '../../src/models/evalPerformance';
import EvalResult from '../../src/models/evalResult';
import { createEvaluateResult } from '../factories/eval';
import { createDeferred } from '../util/utils';

const row = (testIdx: number, promptIdx: number) => createEvaluateResult({ testIdx, promptIdx });
async function counts(id: string) {
  return { cases: await getCachedResultsCount(id), rows: await getTotalResultRowCount(id) };
}

beforeAll(async () => {
  await runDbMigrations();
});

it('refreshes distinct-case and row counts after single and bulk result writes (#9348)', async () => {
  const record = await Eval.create({}, []);
  const other = await Eval.create({}, []);
  await other.addResult(row(2, 0));
  expect(await counts(record.id)).toEqual({ cases: 0, rows: 0 });
  await EvalResult.createFromEvaluateResult(record.id, row(2, 0));
  expect(await counts(record.id)).toEqual({ cases: 1, rows: 1 });
  await EvalResult.createManyFromEvaluateResult([row(2, 1), row(7, 0), row(7, 1)], record.id);
  expect(await counts(record.id)).toEqual({ cases: 2, rows: 4 });
  expect(await counts(other.id)).toEqual({ cases: 1, rows: 1 });
  await record.addResult(row(9, 0));
  expect(await counts(record.id)).toEqual({ cases: 3, rows: 5 });
  await record.delete();
  expect(await counts(record.id)).toEqual({ cases: 0, rows: 0 });
  expect(await counts(other.id)).toEqual({ cases: 1, rows: 1 });
});

afterEach(() => {
  vi.restoreAllMocks();
  clearCountCache();
});

async function createRun(providers: number, tests: number) {
  const record = await Eval.create({}, []);
  for (let promptIdx = 0; promptIdx < providers; promptIdx++) {
    for (let testIdx = 0; testIdx < tests; testIdx++) {
      await record.addResult(row(testIdx, promptIdx));
    }
  }
  return record;
}

describe('getCachedResultsCounts', () => {
  it('batches cold misses, deduplicates IDs, and reuses zero and nonzero counts', async () => {
    const first = await createRun(2, 2);
    const second = await createRun(1, 3);
    const unrelated = await createRun(1, 1);
    const missingIds = Array.from({ length: 998 }, (_, i) => `missing-eval-${i}`);
    const ids = [first.id, ...missingIds, second.id];
    const db = await getDb();
    const execute = vi.spyOn(db.$client, 'execute');
    const asQuery = (query: string | { sql: string; args?: unknown }) =>
      typeof query === 'string' ? { sql: query, args: undefined } : query;
    const countQueries = () =>
      execute.mock.calls
        .map(([query]) => asQuery(query))
        .filter((query) => query.sql.includes('COUNT(DISTINCT test_idx)'));

    const counts = await getCachedResultsCounts([...ids, first.id]);
    expect(counts.size).toBe(1000);
    expect(counts.get(first.id)).toBe(2);
    expect(counts.get(second.id)).toBe(3);
    expect(counts.has(unrelated.id)).toBe(false);
    for (const id of missingIds) {
      expect(counts.get(id)).toBe(0);
    }
    expect(countQueries()).toHaveLength(2);
    expect(countQueries().map((query) => query.args)).toEqual([ids.slice(0, 999), ids.slice(999)]);

    execute.mockClear();
    expect(await getCachedResultsCounts(ids)).toEqual(counts);
    expect(await getCachedResultsCount(first.id)).toBe(2);
    expect(await getCachedResultsCount(missingIds[0])).toBe(0);
    expect(countQueries()).toHaveLength(0);

    clearCountCache(second.id);
    expect(await getCachedResultsCounts(ids)).toEqual(counts);
    expect(countQueries()).toHaveLength(1);
    expect(countQueries().map((query) => query.args)).toEqual([[second.id]]);
  });

  it('does not query the database for an empty ID list', async () => {
    const db = await getDb();
    const execute = vi.spyOn(db.$client, 'execute');
    expect(await getCachedResultsCounts([])).toEqual(new Map());
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(['scoped', 'global'])(
    'does not cache an older snapshot after %s invalidation while a read is pending',
    async (scope) => {
      const active = await createRun(1, 1);
      const unrelated = await createRun(1, 1);
      await getCachedResultsCount(unrelated.id);
      const db = await getDb();
      const execute = db.$client.execute.bind(db.$client);
      const started = createDeferred<void>();
      const released = createDeferred<void>();
      let paused = false;
      const isCountQuery = (query: string | { sql: string }) =>
        (typeof query === 'string' ? query : query.sql).includes('COUNT(DISTINCT test_idx)');
      const spy = vi.spyOn(db.$client, 'execute').mockImplementation(async (query, args) => {
        const result = await execute(query, args);
        if (!paused && isCountQuery(query)) {
          paused = true;
          started.resolve();
          await released.promise;
        }
        return result;
      });
      const pending = getCachedResultsCounts([active.id, unrelated.id]);
      try {
        await started.promise;
        await active.addResult(createEvaluateResult({ testIdx: 1 }));
        clearCountCache(scope === 'scoped' ? active.id : undefined);
        released.resolve();
        expect((await pending).get(active.id)).toBe(1);

        spy.mockClear();
        const fresh = await getCachedResultsCounts([active.id, unrelated.id]);
        expect(fresh.get(active.id)).toBe(2);
        expect(fresh.get(unrelated.id)).toBe(1);
        const expectedIds = scope === 'scoped' ? [active.id] : [active.id, unrelated.id];
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith(expect.objectContaining({ args: expectedIds }));
      } finally {
        released.resolve();
        await pending;
      }
    },
  );

  it.each(['older-first', 'newer-first', 'older-error'])(
    'preserves the newer pending read and cache fill (%s)',
    async (order) => {
      const evaluation = await createRun(1, 1);
      const db = await getDb();
      const execute = db.$client.execute.bind(db.$client);
      const started = [createDeferred<void>(), createDeferred<void>()];
      const released = [createDeferred<void>(), createDeferred<void>()];
      let reads = 0;
      const isCountQuery = (query: string | { sql: string }) =>
        (typeof query === 'string' ? query : query.sql).includes('COUNT(DISTINCT test_idx)');
      const spy = vi.spyOn(db.$client, 'execute').mockImplementation(async (query, args) => {
        const result = await execute(query, args);
        if (isCountQuery(query) && reads < 2) {
          const index = reads++;
          started[index].resolve();
          await released[index].promise;
          if (order === 'older-error' && index === 0) {
            throw new Error('Synthetic count response failure');
          }
        }
        return result;
      });
      const older = getCachedResultsCount(evaluation.id).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      let newer: Promise<number> | undefined;
      try {
        await started[0].promise;
        await evaluation.addResult(createEvaluateResult({ testIdx: 1 }));
        newer = getCachedResultsCount(evaluation.id);
        await started[1].promise;
        if (order === 'newer-first') {
          released[1].resolve();
          expect(await newer).toBe(2);
        }
        released[0].resolve();
        expect(await older).toEqual(
          order === 'older-error' ? { error: expect.any(Error) } : { value: 1 },
        );
        released[1].resolve();
        expect(await newer).toBe(2);

        spy.mockClear();
        expect(await getCachedResultsCount(evaluation.id)).toBe(2);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        released.forEach((gate) => gate.resolve());
        await Promise.allSettled([older, newer]);
      }
    },
  );

  it('refreshes expired entries together using the existing five-minute TTL', async () => {
    const first = await createRun(1, 1);
    const second = await createRun(1, 2);
    const ids = [first.id, second.id];
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const counts = await getCachedResultsCounts(ids);
    const db = await getDb();
    const execute = vi.spyOn(db.$client, 'execute');

    clock.mockReturnValue(now + 5 * 60 * 1000 - 1);
    expect(await getCachedResultsCounts(ids)).toEqual(counts);
    expect(execute).not.toHaveBeenCalled();

    clock.mockReturnValue(now + 5 * 60 * 1000);
    expect(await getCachedResultsCounts(ids)).toEqual(counts);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

it('invalidates saved report provenance for imported, mixed and updated results', async () => {
  const record = await Eval.create({}, []);
  const summary = () => getCachedResultsSummary(record.id);
  expect((await summary()).savedReportPromptIndices).toEqual([]);
  const result = await EvalResult.createFromEvaluateResult(record.id, {
    ...row(1, 0),
    metadata: { codexSecurity: { version: 1, source: { kind: 'saved-report' } } },
  });
  expect(await summary()).toEqual({
    count: 1,
    savedReportPromptIndices: [0],
    onlySavedReportPromptIndices: [0],
  });
  await record.addResult(row(2, 0));
  expect(await summary()).toEqual({
    count: 2,
    savedReportPromptIndices: [0],
    onlySavedReportPromptIndices: [],
  });
  result.metadata = { codexSecurity: { version: 2, source: { kind: 'saved-report' } } };
  await result.save();
  expect((await summary()).savedReportPromptIndices).toEqual([]);
});

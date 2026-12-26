import { existsSync, rmSync } from 'node:fs';

import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { getDb, getDbSignalPath } from '../../src/database';
import { readSignalFile } from '../../src/database/signal';
import { runDbMigrations } from '../../src/migrate';
import Eval, { EvalQueries } from '../../src/models/eval';
import { getCachedResultsCount, getTotalResultRowCount } from '../../src/models/evalPerformance';
import { getTraceStore } from '../../src/tracing/store';
import { setConfigDirectoryPath } from '../../src/util/config/manage';
import {
  deleteAllEvals,
  deleteEval,
  deleteEvals,
  getStandaloneEvals,
} from '../../src/util/database';
import { createCompletedPrompt, createEvaluateResult } from '../factories/eval';
import { createTempDir, removeTempDir } from './utils';

let dir: string;
const store = getTraceStore();
const prompt = createCompletedPrompt('hello');
const evalTraces = Object.entries({ first: 'trace-a', second: 'trace-b', third: 'trace-c' });
const ids = evalTraces.map(([id]) => id);
async function seed(id: string, traceId: string, variable = 'name') {
  const record = await Eval.create({ tags: { suite: 'books' }, tests: [{}] }, [prompt], {
    id,
    completedPrompts: [prompt],
  });
  await record.addResult(createEvaluateResult({ testCase: { vars: { [variable]: 'value' } } }));
  await store.createTrace({ evaluationId: id, traceId, testCaseId: 'case' });
  await store.addSpans(traceId, [
    { spanId: 'one', name: 'lookup', startTime: 1 },
    { spanId: 'two', name: 'read', startTime: 2 },
  ]);
}
async function expectRemaining(expected: readonly string[]) {
  const history = await getStandaloneEvals({ tag: { key: 'suite', value: 'books' } });
  expect(history.map((r) => r.evalId).sort()).toEqual(expected);
  for (const row of history) {
    expect(row).toMatchObject({ promptId: expect.any(String), datasetId: expect.any(String) });
  }
  for (const [id, traceId] of evalTraces) {
    const exists = expected.includes(id);
    expect(Boolean(await Eval.findById(id))).toBe(exists);
    expect(await getCachedResultsCount(id)).toBe(exists ? 1 : 0);
    expect(await getTotalResultRowCount(id)).toBe(exists ? 1 : 0);
    expect(Boolean(await store.getTrace(traceId))).toBe(exists);
    expect(await store.getSpans(traceId)).toHaveLength(exists ? 2 : 0);
  }
}

beforeAll(() => runDbMigrations());
beforeEach(async () => {
  dir = createTempDir();
  setConfigDirectoryPath(dir);
  await deleteAllEvals();
  for (const [id, traceId] of evalTraces) {
    await seed(id, traceId);
  }
  await expectRemaining(ids);
  rmSync(getDbSignalPath());
});
afterEach(() => {
  setConfigDirectoryPath(undefined);
  removeTempDir(dir);
});

it.each([
  ['loaded', async () => (await Eval.findById('first'))!.delete(), ['first'], ['second', 'third']],
  ['single', () => deleteEval('first'), ['first'], ['second', 'third']],
  ['selected', () => deleteEvals(['first', 'third']), ['first', 'third'], ['second']],
  ['all', deleteAllEvals, undefined, []],
] as const)(
  'removes %s evaluations, refreshes history and publishes the deletion',
  async (_, apply, deleted, remaining) => {
    await apply();
    expect(readSignalFile()).toEqual({ type: 'delete', deletedEvalIds: deleted });
    const query = vi.spyOn(await getDb(), 'select');
    try {
      for (const id of remaining) {
        expect(await getCachedResultsCount(id)).toBe(1);
        expect(await getTotalResultRowCount(id)).toBe(1);
      }
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
    await expectRemaining(remaining);
  },
);

it('deletes a loaded run for replacement without signaling its intermediate absence', async () => {
  await (await Eval.findById('first'))!.delete({ notify: false });
  expect(await Eval.findById('first')).toBeUndefined();
  expect(existsSync(getDbSignalPath())).toBe(false);
});

it('keeps all records and sends no signal for empty or missing selections', async () => {
  await deleteEvals([]);
  await expect(deleteEval('missing')).rejects.toThrow('Eval with ID missing not found');
  expect(existsSync(getDbSignalPath())).toBe(false);
  await expectRemaining(ids);
});

it('rolls back trace and result deletion if the evaluation cannot be removed', async () => {
  const db = await getDb();
  await db.run(
    "CREATE TRIGGER block_delete BEFORE DELETE ON evals BEGIN SELECT RAISE(ABORT,'blocked'); END",
  );
  try {
    await expect(deleteEvals(['first', 'third'])).rejects.toThrow();
    expect(existsSync(getDbSignalPath())).toBe(false);
    expect(await db.all('SELECT eval_id FROM eval_results ORDER BY eval_id')).toEqual(
      ids.map((id) => ({ eval_id: id })),
    );
    await expectRemaining(ids);
  } finally {
    await db.run('DROP TRIGGER block_delete');
  }
});

it('reads and deletes both ends of a selection exceeding SQLite’s parameter limit', async () => {
  const last = 'last\'s "run"\ud800';
  await seed(last, last, 'city');
  expect(await store.getSpans(last)).toHaveLength(2);
  const selected = ['first', ...Array.from({ length: 32_766 }, (_, i) => String(i)), last];
  expect(await EvalQueries.getVarsFromEvals(selected.map((id) => ({ id })))).toEqual({
    first: ['name'],
    'last\'s "run"\ufffd': ['city'],
  });

  await deleteEvals(selected);
  expect((await Eval.getMany()).map((row) => row.id).sort()).toEqual(['second', 'third']);
  expect(await store.getSpans(last)).toEqual([]);
  await expectRemaining(['second', 'third']);
});

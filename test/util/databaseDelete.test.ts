import { existsSync, rmSync } from 'node:fs';

import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { getDb, getDbSignalPath } from '../../src/database';
import { readSignalFile } from '../../src/database/signal';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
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
async function seed(id: string, traceId: string) {
  const record = await Eval.create({ tags: { suite: 'books' }, tests: [{}] }, [prompt], {
    id,
    completedPrompts: [prompt],
  });
  await record.addResult(createEvaluateResult());
  await store.createTrace({ evaluationId: id, traceId, testCaseId: 'case' });
  await store.addSpans(traceId, [
    { spanId: 'one', name: 'lookup', startTime: 1 },
    { spanId: 'two', name: 'read', startTime: 2 },
  ]);
}
async function expectRemaining(expected: string[]) {
  const rows = (await getStandaloneEvals()).map((r) => r.evalId).sort();
  expect(rows).toEqual(expected);
  for (const [id, traceId] of evalTraces) {
    const exists = expected.includes(id);
    expect(Boolean(await Eval.findById(id))).toBe(exists);
    expect(await getCachedResultsCount(id)).toBe(exists ? 1 : 0);
    expect(await getTotalResultRowCount(id)).toBe(exists ? 1 : 0);
    expect(Boolean(await store.getTrace(traceId))).toBe(exists);
    expect(await store.getSpans(traceId)).toHaveLength(exists ? 2 : 0);
  }
}

beforeAll(async () => {
  await runDbMigrations();
});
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
  {
    mode: 'loaded',
    apply: async () => (await Eval.findById('first'))!.delete(),
    deleted: ['first'],
    remaining: ['second', 'third'],
  },
  {
    mode: 'single',
    apply: () => deleteEval('first'),
    deleted: ['first'],
    remaining: ['second', 'third'],
  },
  {
    mode: 'selected',
    apply: () => deleteEvals(['first', 'third']),
    deleted: ['first', 'third'],
    remaining: ['second'],
  },
  { mode: 'all', apply: () => deleteAllEvals(), deleted: undefined, remaining: [] },
])(
  'removes $mode evaluations, results and traces, refreshes history and publishes the deletion',
  async ({ apply, deleted, remaining }) => {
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

it('keeps all records and sends no signal for an empty selection', async () => {
  await deleteEvals([]);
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

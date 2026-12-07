import { afterEach, beforeAll, expect, it } from 'vitest';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { getTraceStore } from '../../src/tracing/store';
import { deleteAllEvals, deleteEvals } from '../../src/util/database';

beforeAll(async () => {
  await runDbMigrations();
});

afterEach(async () => {
  await deleteAllEvals();
});

it('removes only selected evaluations and their traces beyond SQLite’s variable limit', async () => {
  const store = getTraceStore();
  const last = 'last\'s "run"\ud800';
  for (const id of ['first', 'keep', last]) {
    await Eval.create({}, [], { id });
    await store.createTrace({ traceId: id, evaluationId: id, testCaseId: 'case' });
    await store.addSpans(id, [{ spanId: id, name: 'call', startTime: 1 }]);
  }
  const ids = ['first', ...Array.from({ length: 32_766 }, (_, i) => String(i)), last];
  await deleteEvals(ids);

  expect((await Eval.getMany()).map((e) => e.id)).toEqual(['keep']);
  expect(await store.getSpans('first')).toHaveLength(0);
  expect(await store.getSpans('keep')).toHaveLength(1);
  expect(await store.getSpans(last)).toHaveLength(0);
});

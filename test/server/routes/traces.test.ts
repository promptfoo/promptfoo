import { afterEach, expect, it, vi } from 'vitest';
import { getDb } from '../../../src/database';
import { evalsTable } from '../../../src/database/tables';
import { runDbMigrations } from '../../../src/migrate';
import { createApp } from '../../../src/server/server';
import { getTraceStore } from '../../../src/tracing/store';
import { setupTestServer } from '../../util/testServer';

const api = setupTestServer(createApp, runDbMigrations);
const root = '/api/traces/';
afterEach(() => vi.restoreAllMocks());

it('lists only the selected evaluation’s traces and fetches the requested trace with its spans', async () => {
  const store = getTraceStore();
  const db = await getDb();
  await db
    .insert(evalsTable)
    .values(['target', 'other'].map((id) => ({ id, config: {}, results: {} })));
  const chosen = { traceId: 'chosen', evaluationId: 'target', testCaseId: 'test-2' };
  const sibling = { ...chosen, traceId: 'sibling', testCaseId: 'test-1' };
  const span = { spanId: 'request', name: 'api-call', startTime: 1000, endTime: 1100 };
  await store.createTrace({ ...chosen, traceId: 'unrelated', evaluationId: 'other' });
  await store.createTrace(sibling);
  await store.createTrace(chosen);
  await store.addSpans(chosen.traceId, [span]);
  const list = await api.get(root + 'evaluation/target').expect(200);
  expect(list.body.traces).toHaveLength(2);
  expect(list.body.traces).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ...sibling, spans: [] }),
      expect.objectContaining({ ...chosen, spans: [expect.objectContaining(span)] }),
    ]),
  );
  const detail = await api.get(root + 'chosen').expect(200);
  expect(detail.body.trace).toMatchObject({ ...chosen, spans: [span] });
  await api.get(root + 'evaluation/unknown').expect(200, { traces: [] });
  await api.get(root + 'unknown').expect(404, { error: 'Trace not found' });
});

it('reports lookup failures without exposing database details', async () => {
  const error = new Error('private database details');
  vi.spyOn(getTraceStore(), 'getTracesByEvaluation').mockRejectedValue(error);
  vi.spyOn(getTraceStore(), 'getTrace').mockRejectedValue(error);
  await api.get(root + 'evaluation/target').expect(500, { error: 'Failed to fetch traces' });
  await api.get(root + 'chosen').expect(500, { error: 'Failed to fetch trace' });
});

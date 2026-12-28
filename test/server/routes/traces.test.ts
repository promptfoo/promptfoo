import { afterEach, expect, it, vi } from 'vitest';
import { getDb } from '../../../src/database';
import { evalsTable } from '../../../src/database/tables';
import { runDbMigrations } from '../../../src/migrate';
import Eval from '../../../src/models/eval';
import { createApp } from '../../../src/server/server';
import { getTraceStore } from '../../../src/tracing/store';
import { createEvaluateResult } from '../../factories/eval';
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

it.each([false, true])(
  'hides a private row in trace detail and list requests (stored flag: %s)',
  async (flag) => {
    const record = await Eval.create({}, []);
    const traceId = record.id + '-private';
    const store = getTraceStore();
    await record.addResult(
      createEvaluateResult({
        testIdx: 0,
        promptIdx: 0,
        traceId,
        testCase: { assert: [{ type: 'promptfoo:redteam:coding-agent:trace-redaction' }] },
      }),
    );
    await store.createTrace({
      traceId,
      evaluationId: record.id,
      testCaseId: '0-0',
      metadata: { privateForensicEvidence: flag },
    });
    await api.get(root + traceId).expect(404, { error: 'Trace not found' });
    await api.get(root + 'evaluation/' + record.id).expect(200, { traces: [] });
  },
);
it('serves only public standalone traces when no eval record exists', async () => {
  const trace = { evaluationId: 'missing', testCaseId: '0-0', traceId: 'public', spans: [] };
  const privateTrace = {
    ...trace,
    traceId: 'private',
    metadata: { privateForensicEvidence: true },
  };
  const store = getTraceStore();
  vi.spyOn(store, 'getTracesByEvaluation').mockResolvedValue([trace, privateTrace]);
  vi.spyOn(store, 'getTrace').mockResolvedValueOnce(trace).mockResolvedValueOnce(privateTrace);
  await api.get(root + 'evaluation/missing').expect(200, { traces: [trace] });
  await api.get(root + 'public').expect(200, { trace });
  await api.get(root + 'private').expect(404, { error: 'Trace not found' });
});

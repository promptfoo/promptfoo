import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { getDb } from '../../src/database';
import { spansTable } from '../../src/database/tables';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { TraceStore } from '../../src/tracing/store';

describe('TraceStore', () => {
  beforeAll(async () => {
    await runDbMigrations();
  });
  const store = new TraceStore();

  it('scopes traces by evaluation and spans by trace, preserving their fields', async () => {
    const evaluation = await Eval.create({}, []);
    const other = await Eval.create({}, []);
    const first = {
      evaluationId: evaluation.id,
      traceId: 'order',
      testCaseId: 'case-a',
      metadata: { source: 'test' },
    };
    const second = { evaluationId: evaluation.id, traceId: 'retry', testCaseId: 'case-b' };
    const foreign = { evaluationId: other.id, traceId: 'foreign', testCaseId: 'case-a' };
    const root = { spanId: 'root', name: 'request', startTime: 100 };
    const child = {
      spanId: 'child',
      parentSpanId: 'root',
      name: 'lookup',
      startTime: 105,
      endTime: 140,
      attributes: { num: 3 },
      statusCode: 2,
      statusMessage: 'unknown order',
    };
    const retry = { spanId: 'root', name: 'retry', startTime: 160 };
    await store.createTrace(first);
    await store.createTrace(second);
    await store.createTrace(foreign);
    await store.createTrace({ ...foreign, traceId: 'order' });
    await store.addSpans('order', [root, child]);
    await store.addSpans('retry', [retry]);
    await store.addSpans('foreign', [{ ...root, name: 'other request' }]);

    const db = await getDb();
    expect(await db.select().from(spansTable).where(eq(spansTable.spanId, 'child'))).toMatchObject([
      { traceId: 'order', ...child },
    ]);
    const expectedFirst = { ...first, spans: [root, child] };
    const expectedSecond = { ...second, spans: [retry] };
    const traces = await store.getTracesByEvaluation(evaluation.id);
    expect(traces).toHaveLength(2);
    expect(traces.find((t) => t.traceId === 'order')).toEqual(expectedFirst);
    expect(traces.find((t) => t.traceId === 'retry')).toEqual(expectedSecond);
    expect(await store.getTrace('retry')).toEqual(expectedSecond);
    expect(await store.getTrace('order')).toEqual(expectedFirst);
    expect(await store.getTrace('absent')).toBeNull();
    expect(await store.getTracesByEvaluation('absent')).toEqual([]);
    expect(await store.getTraceMetadata('order')).toEqual({ source: 'test' });
    expect(await store.getTraceMetadata('retry')).toEqual({});
    expect(await store.getTraceMetadata('absent')).toBeUndefined();
  });

  it('redacts credentials by default and supports raw reads for both query paths', async () => {
    const evaluation = await Eval.create({}, []);
    const traceId = 'redaction';
    const metrics = {
      'gen_ai.request.max_tokens': 4096,
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.output_tokens': 50,
    };
    const raw = {
      ...metrics,
      authorization: 'sample',
      headers: {
        'x-api-key': 'sample',
        Cookie: 'abc',
        set_cookie: 'xyz',
        accept: 'application/json',
      },
      nested: { api_key: 'sample', api_token: 'abc' },
    };
    const redacted = {
      ...metrics,
      authorization: '<redacted>',
      headers: {
        'x-api-key': '<redacted>',
        Cookie: '<redacted>',
        set_cookie: '<redacted>',
        accept: 'application/json',
      },
      nested: { api_key: '<redacted>', api_token: '<redacted>' },
    };
    await store.createTrace({ evaluationId: evaluation.id, traceId, testCaseId: 'case' });
    await store.addSpans(traceId, [
      { spanId: 'span', name: 'request', startTime: 0, attributes: raw },
    ]);
    const options = { sanitizeAttributes: false };
    expect((await store.getTrace(traceId))?.spans[0].attributes).toEqual(redacted);
    expect((await store.getTracesByEvaluation(evaluation.id))[0].spans[0].attributes).toEqual(
      redacted,
    );
    expect((await store.getTrace(traceId, options))?.spans[0].attributes).toEqual(raw);
    expect(
      (await store.getTracesByEvaluation(evaluation.id, options))[0].spans[0].attributes,
    ).toEqual(raw);
  });

  it('skips spans whose trace is absent', async () => {
    const result = await store.addSpans('orphan', [{ spanId: 's', name: 'request', startTime: 0 }]);
    expect(result).toEqual({ stored: false, reason: 'Trace orphan not found' });
    expect(await store.getSpans('orphan')).toEqual([]);
  });

  it('reports failed writes of a trace or span', async () => {
    const evaluation = await Eval.create({}, []);
    const trace = { evaluationId: evaluation.id, traceId: 'bad-write', testCaseId: 'case' };
    // Supply null deliberately to trigger the required-column constraints.
    await expect(store.createTrace({ ...trace, testCaseId: null! })).rejects.toThrow();
    expect(await store.getTrace(trace.traceId)).toBeNull();
    await store.createTrace(trace);
    await expect(
      store.addSpans(trace.traceId, [{ spanId: 'bad', name: null!, startTime: 0 }]),
    ).rejects.toThrow();
    expect(await store.getSpans(trace.traceId)).toEqual([]);
  });
});

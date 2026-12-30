import { eq, inArray, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getDb } from '../../src/database';
import { spansTable, tracesTable } from '../../src/database/tables';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { TraceStore } from '../../src/tracing/store';

describe('TraceStore', () => {
  beforeAll(async () => {
    await runDbMigrations();
  });
  const store = new TraceStore();

  it.each([true, false])(
    'stores safe event attributes in memory or SQLite (memory: %s)',
    async (memory) => {
      const evaluation = await Eval.create({}, []);
      if (memory) {
        const release = store.beginInMemoryEvaluation(evaluation);
        onTestFinished(() => release());
      }
      const traceId = memory ? 'memory-events' : 'db-events';
      await store.createTrace({ evaluationId: evaluation.id, traceId, testCaseId: 'case' });
      const url = 'https://reader:fixture@example.org/path';
      await store.addSpans(traceId, [
        {
          spanId: 'span',
          name: 'operation',
          startTime: 1,
          events: [
            {
              name: 'tool error',
              timestamp: 2250,
              attributes: {
                authorization: 'fixture-private',
                safe: 'ok',
                values: [NaN, Infinity, -Infinity],
              },
            },
            { name: url, timestamp: 2300, attributes: { 'url.full': url } },
          ],
        },
      ]);
      const raw = (await store.getSpans(traceId, { sanitizeAttributes: false }))[0].events!;
      expect(raw[0].attributes).toEqual({
        authorization: 'fixture-private',
        safe: 'ok',
        values: ['NaN', 'Infinity', '-Infinity'],
      });
      expect(raw[1].name).toBe(raw[1].attributes?.['url.full']);
      expect(raw[1].name).not.toContain('fixture');
      expect((await store.getTrace(traceId))?.spans[0].events?.[0]).toMatchObject({
        name: 'tool error',
        timestamp: 2250,
        attributes: { authorization: '<redacted>', safe: 'ok' },
      });
    },
  );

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
    const empty = { ...first, traceId: 'empty' };
    await store.createTrace(empty);
    await store.createTrace(first);
    await store.createTrace(second);
    await store.createTrace(foreign);
    await store.createTrace({ ...foreign, traceId: 'order' });
    const nested = { spanId: 'query', parentSpanId: 'child', name: 'sql', startTime: 110 };
    const sibling = { spanId: 'reply', parentSpanId: 'root', name: 'notify', startTime: 145 };
    await store.addSpans('order', [root, child, nested, sibling]);
    await store.addSpans('retry', [retry]);
    await store.addSpans('foreign', [{ ...root, name: 'other request' }]);

    const db = await getDb();
    expect(await db.select().from(spansTable).where(eq(spansTable.spanId, 'child'))).toMatchObject([
      { traceId: 'order', ...child },
    ]);
    const expectedFirst = { ...first, spans: [root, child, nested, sibling] };
    // The depth limit must leave room for the later sibling in the span budget.
    const visible = await store.getSpans('order', { maxDepth: 2, maxSpans: 3 });
    expect(visible.map((s) => s.spanId)).toEqual(['root', 'child', 'reply']);
    const expectedSecond = { ...second, spans: [retry] };
    const select = vi.spyOn(db, 'select');
    onTestFinished(() => select.mockRestore());
    const traces = await store.getTracesByEvaluation(evaluation.id);
    expect(select.mock.calls.length).toBeLessThanOrEqual(2);
    expect(traces).toHaveLength(3);
    expect(traces).toContainEqual({ ...empty, spans: [] });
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
    const logs = vi.spyOn(logger, 'debug');
    onTestFinished(() => logs.mockRestore());
    await store.addSpans(traceId, [
      { spanId: 'span', name: 'private-span-name', startTime: 0, attributes: raw },
    ]);
    expect(JSON.stringify(logs.mock.calls)).not.toContain('private-span-name');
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

  it('scrubs URL credentials before storage and on reads of older traces', async () => {
    const evaluation = await Eval.create({}, []);
    const traceId = 'url-redaction';
    const attributes = { 'url.full': 'https://example.org/?token=secret&region=us' };
    const safe = { 'url.full': 'https://example.org/?token=%5BREDACTED%5D&region=us' };
    await store.createTrace({ evaluationId: evaluation.id, traceId, testCaseId: 'case' });
    await store.addSpans(traceId, [{ spanId: 'url', name: 'GET', startTime: 1, attributes }]);
    const db = await getDb();
    const match = eq(spansTable.traceId, traceId);
    expect(await db.select().from(spansTable).where(match)).toMatchObject([{ attributes: safe }]);

    await db.update(spansTable).set({ attributes }).where(match);
    expect((await store.getTrace(traceId))?.spans[0].attributes).toEqual(safe);
    expect((await store.getTracesByEvaluation(evaluation.id))[0].spans[0].attributes).toEqual(safe);
  });

  it('skips spans whose trace is absent', async () => {
    const result = await store.addSpans('orphan', [{ spanId: 's', name: 'request', startTime: 0 }]);
    expect(result).toEqual({ stored: false, reason: 'Trace orphan not found' });
    expect(await store.getSpans('orphan')).toEqual([]);
  });

  it('routes spans to the active in-memory eval and releases all lookups by ID afterwards', async () => {
    const owner = new Eval({});
    const neighbor = new Eval({});
    const trace = {
      evaluationId: owner.id,
      traceId: 'transient',
      testCaseId: 'case',
      metadata: { vars: { input: 'hello' } },
    };
    const release = store.beginInMemoryEvaluation(owner);
    try {
      await store.createTrace(trace);
      await store.createTrace({ ...trace, metadata: {} });
      const root = { spanId: 'root', name: 'root', startTime: 1, attributes: {} };
      const child = {
        spanId: 'child',
        name: 'http',
        parentSpanId: 'root',
        startTime: 2,
        attributes: { authorization: 'private', 'url.query': 'token=private' },
      };
      await store.addSpans(trace.traceId, [child, root, child]);
      expect(await store.getTraceMetadata(trace.traceId)).toEqual(trace.metadata);
      expect(await store.getSpans(trace.traceId, { maxDepth: 1 })).toEqual([root]);
      expect(await store.getSpans(trace.traceId, { sanitizeAttributes: false })).toEqual([
        root,
        { ...child, attributes: { authorization: 'private', 'url.query': 'token=%5BREDACTED%5D' } },
      ]);
      expect(await store.getTrace(trace.traceId)).toMatchObject({ metadata: trace.metadata });
      expect(await store.getTracesByEvaluation(neighbor)).toEqual([]);
    } finally {
      release();
    }
    expect(await store.getTrace(trace.traceId)).toBeNull();
    expect(await store.getSpans(trace.traceId)).toEqual([]);
    expect(await store.getTracesByEvaluation(owner.id)).toEqual([]);
    const saved = await store.getTracesByEvaluation(owner);
    expect(saved[0].spans).toHaveLength(2);
    expect(JSON.stringify(saved)).not.toContain('private');
  });

  it('keeps SQL parameters out of trace write errors and logs', async () => {
    const errors = vi.spyOn(logger, 'error');
    onTestFinished(() => errors.mockRestore());
    const secret = 'private-bound-parameter';
    await expect(
      store.createTrace({
        traceId: 'unlinked',
        evaluationId: 'missing',
        testCaseId: 'case',
        metadata: { vars: { secret } },
      }),
    ).rejects.toThrow(/^Failed to create trace$/);
    expect(JSON.stringify(errors.mock.calls)).not.toContain(secret);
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

  it('rolls back a failed prune and retains traces and spans at or after the cutoff on retry', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2025-01-31T00:00:00Z') });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { id: evaluationId } = await Eval.create({}, []);
    const db = await getDb();
    const cutoff = Date.parse('2025-01-01T00:00:00Z');
    const timestamps = {
      'legacy-old': '2024-12-31 23:59:59',
      'legacy-edge': '2025-01-01 00:00:00',
      'legacy-new': '2025-01-01 00:00:01',
      'numeric-old': cutoff - 1,
      'numeric-edge': cutoff,
      'numeric-new': cutoff + 1,
    };
    const span = { spanId: 'retention', name: 'lookup', startTime: 1 };
    for (const [traceId, createdAt] of Object.entries(timestamps)) {
      await store.createTrace({ traceId, evaluationId, testCaseId: traceId });
      await store.addSpans(traceId, [span]);
      await db.run(sql`UPDATE traces SET created_at = ${createdAt} WHERE trace_id = ${traceId}`);
    }

    await db.run(
      sql`CREATE TRIGGER reject_prune BEFORE DELETE ON traces BEGIN SELECT RAISE(ABORT, 'reject prune'); END`,
    );
    try {
      await expect(store.deleteOldTraces(30)).rejects.toThrow();
      expect((await store.getTrace('numeric-old'))?.spans).toEqual([span]);
    } finally {
      await db.run(sql`DROP TRIGGER reject_prune`);
    }

    await store.deleteOldTraces(30);
    const survivors = ['legacy-edge', 'legacy-new', 'numeric-edge', 'numeric-new'];
    for (const table of [tracesTable, spansTable]) {
      const rows = await db
        .select({ id: table.traceId })
        .from(table)
        .where(inArray(table.traceId, Object.keys(timestamps)))
        .orderBy(table.traceId);
      expect(rows.map(({ id }) => id)).toEqual(survivors);
    }
  });
});

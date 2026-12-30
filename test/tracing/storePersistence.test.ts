import { readFile } from 'node:fs/promises';

import { createClient } from '@libsql/client/node';
import { eq } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '../../src/database/index';
import { spansTable, tracesTable } from '../../src/database/tables';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { TraceStore } from '../../src/tracing/store';
import { fetchTraceContext } from '../../src/tracing/traceContext';
import { createOutputData } from '../../src/util/output';

import type { SpanData, TraceSpanQueryOptions } from '../../src/tracing/store';

describe('TraceStore span persistence', () => {
  const store = new TraceStore();
  const traceId = 'trace';
  let evaluationId: string;
  const create = (id: string) =>
    store.createTrace({ traceId: id, evaluationId, testCaseId: 'case' });
  const select = async (options?: TraceSpanQueryOptions) =>
    (await store.getSpans(traceId, options)).map((s) => s.name);
  // Most selection tests care only about insertion order, attributes and parentage.
  const insert = (items: (Pick<SpanData, 'name'> & Partial<SpanData>)[]) =>
    store.addSpans(
      traceId,
      items.map((item, i) => ({ spanId: String(i), startTime: i + 1, ...item })),
    );
  const targetOnly = { includeInternalSpans: false };

  it('keeps valid spans when depth filtering encounters parent cycles', async () => {
    await create('cycles');
    await store.addSpans('cycles', [
      { spanId: 'root', name: 'root', startTime: 0 },
      { spanId: 'child', parentSpanId: 'root', name: 'child', startTime: 1 },
      { spanId: 'self', parentSpanId: 'self', name: 'cycle', startTime: 2 },
      { spanId: 'a', parentSpanId: 'b', name: 'cycle', startTime: 3 },
      { spanId: 'b', parentSpanId: 'a', name: 'cycle', startTime: 4 },
      { spanId: 'descendant', parentSpanId: 'a', name: 'cycle', startTime: 5 },
      { spanId: 'orphan', parentSpanId: 'missing', name: 'orphan', startTime: 6 },
    ]);
    expect((await store.getSpans('cycles', { maxDepth: 2 })).map((span) => span.spanId)).toEqual([
      'root',
      'child',
      'orphan',
    ]);
    expect(await store.getSpans('cycles')).toHaveLength(7);
  });

  it('depth-filters deep chains whose children precede their parents', async () => {
    await create('deep-chain');
    const spans = Array.from({ length: 12_000 }, (_, i) => ({
      spanId: String(i),
      parentSpanId: i === 11_999 ? undefined : String(i + 1),
      name: 'operation',
      startTime: i,
    }));
    for (let start = 0; start < spans.length; start += 500) {
      await store.addSpans('deep-chain', spans.slice(start, start + 500));
    }
    expect(
      (await store.getSpans('deep-chain', { maxDepth: 2 })).map((span) => span.spanId),
    ).toEqual(['11998', '11999']);
  });

  beforeAll(async () => {
    await runDbMigrations();
    evaluationId = (await Eval.create({}, [])).id;
  });

  beforeEach(async () => {
    const db = await getDb();
    await db.delete(spansTable).run();
    await db.delete(tracesTable).run();
    await create(traceId);
  });

  it('preserves events and sanitizes matching names on every public read', async () => {
    await create('events-roundtrip');
    await store.addSpans('events-roundtrip', [
      {
        spanId: 'event-span',
        name: 'span',
        startTime: 1,
        events: [
          {
            name: 'fixture-private-value',
            timestamp: 2,
            attributes: { nested: { authorization: 'fixture-private-value' }, detail: 'visible' },
          },
        ],
      },
    ]);
    const expected = [
      {
        name: '<redacted>',
        timestamp: 2,
        attributes: { nested: { authorization: '<redacted>' }, detail: 'visible' },
      },
    ];
    expect((await store.getSpans('events-roundtrip'))[0].events).toEqual(expected);
    const trace = await store.getTrace('events-roundtrip');
    expect(trace?.spans[0].events).toEqual(expected);
    expect(
      (await store.getTracesByEvaluation(evaluationId)).find(
        (row) => row.traceId === 'events-roundtrip',
      )?.spans[0].events,
    ).toEqual(expected);
    expect(
      (await store.getSpans('events-roundtrip', { sanitizeAttributes: false }))[0].events?.[0].name,
    ).toBe('fixture-private-value');
  });

  it.each([123456, 0, false, '9223372036854775807', '-9223372036854775808'])(
    'redacts scalar event-name echoes on reads and exports: %s',
    async (value) => {
      const evaluation = await Eval.create({}, []);
      const traceId = 'scalar-event-redaction';
      await store.createTrace({ evaluationId: evaluation.id, testCaseId: 'ordinary', traceId });
      await store.addSpans(traceId, [
        {
          spanId: 'scalar-span',
          name: 'ordinary span',
          startTime: 1,
          events: [
            { name: String(value), timestamp: 2, attributes: { password: value } },
            { name: 'ordinary event', timestamp: 3, attributes: { count: 7 } },
          ],
        },
      ]);
      const expected = [
        { name: '<redacted>', timestamp: 2, attributes: { password: '<redacted>' } },
        { name: 'ordinary event', timestamp: 3, attributes: { count: 7 } },
      ];
      expect((await store.getSpans(traceId))[0].events).toEqual(expected);
      expect((await store.getTrace(traceId))?.spans[0].events).toEqual(expected);
      expect((await store.getTracesByEvaluation(evaluation.id))[0].spans[0].events).toEqual(
        expected,
      );
      expect((await createOutputData(evaluation, null)).traces?.[0].spans[0].events).toEqual(
        expected,
      );
      const raw = (await store.getSpans(traceId, { sanitizeAttributes: false }))[0].events!;
      expect(raw[0]).toEqual({
        name: String(value),
        timestamp: 2,
        attributes: { password: value },
      });
    },
  );

  it.each(
    [
      ['promptfoo.request.body', 'PROMPTFOO_STRIP_PROMPT_TEXT', '[prompt stripped]'],
      ['promptfoo.response.body', 'PROMPTFOO_STRIP_RESPONSE_OUTPUT', '[output stripped]'],
    ].flatMap(([key, flag, marker]) =>
      ['ordinary body text '.repeat(30), 123456, 0, false].map((body) => ({
        key,
        flag,
        marker,
        body,
      })),
    ),
  )(
    'strips event-name body echoes from actual exports: $key = $body',
    async ({ key, flag, marker, body }) => {
      const evaluation = await Eval.create({}, []);
      evaluation.config.env = { [flag]: 'true' };
      const traceId = 'long-body-export';
      await store.createTrace({ evaluationId: evaluation.id, testCaseId: 'ordinary', traceId });
      await store.addSpans(traceId, [
        {
          spanId: 'body-span',
          name: 'ordinary span',
          startTime: 1,
          attributes: { [key]: body },
          events: [
            { name: String(body), timestamp: 2 },
            { name: String(body), timestamp: 3, attributes: { [key]: body } },
            { name: 'ordinary event', timestamp: 4 },
          ],
        },
      ]);
      const output = await createOutputData(evaluation, null);
      expect(output.traces?.[0].spans[0].events?.map((event) => event.name)).toEqual([
        marker,
        marker,
        'ordinary event',
      ]);
      expect(output.traces?.[0].spans[0].attributes).toBeUndefined();
      expect(output.traces?.[0].spans[0].events?.[1].attributes).toBeUndefined();
      expect(
        (await store.getSpans(traceId, { sanitizeAttributes: false }))[0].events?.[0].name,
      ).toBe(String(body));
    },
  );

  it('matches long event-name echoes before local custom redaction', async () => {
    const traceId = 'long-local-redaction';
    await create(traceId);
    const value = 'ordinary customer note '.repeat(25);
    const unrelated = 'unrelated event name '.repeat(25);
    await store.addSpans(traceId, [
      {
        spanId: 'customer-span',
        name: 'ordinary span',
        startTime: 1,
        events: [
          { name: value, timestamp: 2, attributes: { details: { customer_note: value } } },
          { name: unrelated, timestamp: 3 },
          {
            name: 'note:' + value,
            timestamp: 4,
            attributes: {
              customer_note: value,
              password: 'display-only-fixture',
              summary: 'z'.repeat(500),
            },
          },
        ],
      },
    ]);
    const displayed = (await store.getSpans(traceId))[0].events!;
    expect(displayed[0].name).toBe(displayed[0].attributes?.details.customer_note);
    expect(displayed[0].name).toHaveLength(401);
    expect(displayed[1].name).toBe(unrelated);
    const context = await fetchTraceContext(traceId, {
      maxRetries: 0,
      includeInternalSpans: true,
      redactAttributes: ['customer_note'],
    });
    expect(context?.spans[0].events[0]).toMatchObject({
      name: '[REDACTED]',
      attributes: { details: { customer_note: '[REDACTED]' } },
    });
    expect(context?.spans[0].events[2]).toEqual({
      name: 'note:[REDACTED]',
      timestamp: 4,
      attributes: {
        customer_note: '[REDACTED]',
        password: '<redacted>',
        summary: 'z'.repeat(400) + '…',
      },
    });
    expect(JSON.stringify(context)).not.toContain(value);
    expect(context?.spans[0].events[1].name).toBe(unrelated);
    expect((await store.getSpans(traceId, { sanitizeAttributes: false }))[0].events?.[0].name).toBe(
      value,
    );
  });

  it('ignores malformed legacy event data without hiding otherwise valid spans', async () => {
    await create('legacy-events');
    await store.addSpans('legacy-events', [{ spanId: 'legacy-span', name: 'span', startTime: 1 }]);
    const db = await getDb();
    await db
      .update(spansTable)
      .set({ events: 'invalid events' as any })
      .where(eq(spansTable.traceId, 'legacy-events'))
      .run();
    expect(await store.getSpans('legacy-events')).toMatchObject([{ spanId: 'legacy-span' }]);
    expect((await store.getTrace('legacy-events'))?.spans[0].events).toBeUndefined();
    await db
      .update(spansTable)
      .set({
        events: [null, { name: 'bad', timestamp: null }, { name: 'valid', timestamp: 2 }] as any,
      })
      .where(eq(spansTable.traceId, 'legacy-events'))
      .run();
    expect((await store.getSpans('legacy-events'))[0].events).toEqual([
      { name: 'valid', timestamp: 2, attributes: {} },
    ]);
  });

  it('normalizes imported events and filters names before shortening them', async () => {
    const original = 'invoice.'.repeat(60) + 'done';
    const valid = { name: 'decision', timestamp: 12, attributes: { detail: 'ok' } };
    await insert([
      { name: 'invalid', events: 'invalid' as never },
      {
        name: original,
        attributes: { summary: original },
        events: [null as never, { name: 'bad', timestamp: NaN }, valid],
      },
    ]);
    const rows = await (await getDb())
      .select()
      .from(spansTable)
      .where(eq(spansTable.traceId, traceId));
    expect(rows.find((row) => row.name === 'invalid')?.events).toBeNull();
    expect(rows.find((row) => row.name === original)?.events).toEqual([valid]);
    const displayed = original.slice(0, 400) + '…';
    expect(await select({ spanFilter: [original] })).toEqual([displayed]);
    expect(await select({ spanFilter: ['*done'] })).toEqual([displayed]);
    expect(await select({ spanFilter: [displayed] })).toEqual([]);
    expect((await store.getSpans(traceId, { sanitizeAttributes: false }))[1]).toMatchObject({
      name: original,
      attributes: { summary: original },
    });
  });

  function makeSpans(length: number) {
    return Array.from({ length }, (_, i) => ({
      spanId: String(i),
      name: 'operation',
      startTime: i,
    }));
  }

  it('persists large span exports without exceeding SQLite parameter limits', async () => {
    await create('large-export');
    const spans = makeSpans(12_000);
    await store.addSpans('large-export', [...spans, spans[0]]);
    expect(await store.getSpans('large-export')).toHaveLength(12_000);
  });

  it('rolls back the entire export if a later batch fails', async () => {
    await create('failed-export');
    const spans = makeSpans(200);
    spans.push({ spanId: 'invalid', name: 'operation', startTime: Number.NaN });
    await expect(store.addSpans('failed-export', spans)).rejects.toThrow();
    expect(await store.getSpans('failed-export')).toHaveLength(0);
  });

  it('keeps the first occurrence of a duplicate ID within one insertion', async () => {
    await insert([
      { spanId: 'same', name: 'first' },
      { spanId: 'same', name: 'second' },
    ]);
    expect(await select()).toEqual(['first']);
  });

  it('deduplicates concurrent writes within each trace', async () => {
    await create('other');
    const repeated = { spanId: 'shared', name: 'target', startTime: 1 };
    await Promise.all([
      store.addSpans(traceId, [repeated]),
      new TraceStore().addSpans(traceId, [repeated], { skipTraceCheck: true }),
      new TraceStore().addSpans('other', [{ ...repeated, name: 'other target' }]),
    ]);
    const db = await getDb();
    const rows = await db.select().from(spansTable);
    expect(rows).toHaveLength(2);
    expect(rows.find((s) => s.traceId === traceId)).toMatchObject(repeated);
    expect(rows.find((s) => s.traceId === 'other')).toMatchObject({
      ...repeated,
      name: 'other target',
    });
  });

  it('selects semantic activity and errors before applying the red-team span limit', async () => {
    const model = 'chat gpt-4.1-mini';
    const tool = 'execute_tool search';
    const evidence = [
      {
        name: model,
        attributes: { 'otel.span.kind': 'internal', 'gen_ai.operation.name': 'chat' },
      },
      { name: tool, attributes: { 'otel.span.kind': 'internal', 'gen_ai.tool.name': 'search' } },
      { name: 'HTTP error', statusCode: 2, attributes: { 'otel.span.kind': 'client' } },
    ];
    const semantic = [
      'ai.toolCall.name',
      'ai.model.id',
      'llm.model',
      'guardrail.decision',
      'guardrails.decision',
      'codex.command',
      'command',
      'command.name',
      'command_name',
      'codex.search.query',
      'search.query',
      'search_query',
    ];
    const noise = [
      {
        name: 'POST /chat',
        attributes: {
          'otel.span.kind': 'server',
          'http.request.method': 'POST',
          'url.full': 'https://example.com/chat',
        },
      },
      { name: 'handler', attributes: { 'otel.span.kind': 'internal' } },
      {
        name: 'results',
        attributes: {
          'command.output': 'ok',
          'search.results': 'ok',
          command: '  ',
          'search.query': '',
        },
      },
      { name: 'empty' },
    ];
    const aliases = semantic.map((key, i) => ({
      name: `operation ${i}`,
      attributes: { [key]: 'example' },
    }));
    const all = [...noise, ...evidence, ...aliases];
    await insert(all);
    expect(await select(targetOnly)).toEqual([...evidence, ...aliases].map((s) => s.name));
    expect(await select({ ...targetOnly, maxSpans: 2 })).toEqual([model, tool]);
    expect(await select()).toEqual(all.map((s) => s.name));
  });

  it('excludes grader errors and descendants even when external SDKs omit role attributes', async () => {
    const target = {
      name: 'chat target',
      attributes: { 'gen_ai.operation.name': 'chat', 'promptfoo.span.role': 'target' },
    };
    // Store leaves before their ancestors so relying on a previously visited parent cannot pass.
    await insert([
      target,
      { name: 'execute_tool', parentSpanId: 'model', attributes: { 'gen_ai.tool.name': 'search' } },
      {
        name: 'chat grading',
        spanId: 'model',
        parentSpanId: 'agent',
        attributes: { 'gen_ai.operation.name': 'chat' },
      },
      { name: 'grading agent', spanId: 'agent', parentSpanId: 'grader' },
      {
        name: 'grader',
        spanId: 'grader',
        statusCode: 2,
        attributes: { 'promptfoo.span.role': 'grader', 'gen_ai.operation.name': 'chat' },
      },
    ]);
    expect(await select(targetOnly)).toEqual(['chat target']);
    expect(await select({ ...targetOnly, spanFilter: ['chat*', '*tool*'] })).toEqual([
      'chat target',
    ]);
    expect(await select({ includeInternalSpans: true })).toHaveLength(5);
  });

  it('applies explicit name filters even to HTTP spans and matches any glob or plain substring', async () => {
    const names = [
      'POST /chat',
      'CHAT gpt-4.1-mini',
      'execute_tool search_knowledge_base',
      'guardrail.check',
      'guardrailXcheck',
      'guardrail.cheek',
      'target.call',
      'target.(call)',
    ];
    await insert(names.map((name) => ({ name })));
    const filter = (...spanFilter: string[]) => select({ ...targetOnly, spanFilter });
    expect(await filter('chat*', '*tool*')).toEqual([
      'CHAT gpt-4.1-mini',
      'execute_tool search_knowledge_base',
    ]);
    expect(await filter('POST*')).toEqual(['POST /chat']);
    expect(await filter('KNOWLEDGE')).toEqual(['execute_tool search_knowledge_base']);
    expect(await filter('guardrail.?heck')).toEqual(['guardrail.check']);
    expect(await filter('target.(call)')).toEqual(['target.(call)']);
  });

  it('orders tied start times by span ID before applying the limit', async () => {
    await insert([
      { spanId: 'b', name: 'second tied', startTime: 1000 },
      { spanId: 'a', name: 'first tied', startTime: 1000 },
      { spanId: 'c', name: 'earliest', startTime: 999 },
      { spanId: '0', name: 'latest', startTime: 1001 },
    ]);
    expect(await select()).toEqual(['earliest', 'first tied', 'second tied', 'latest']);
    expect(await select({ maxSpans: 2 })).toEqual(['earliest', 'first tied']);
  });
});

it('migration 0025 preserves the first legacy row per (trace, span) before enforcing uniqueness', async () => {
  const migration = await readFile(
    new URL('../../drizzle/0025_broken_emma_frost.sql', import.meta.url),
    'utf8',
  );
  const client = createClient({ url: ':memory:' });
  try {
    await client.execute(
      'CREATE TABLE spans (id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, span_id TEXT NOT NULL)',
    );
    await client.batch([
      "INSERT INTO spans VALUES ('first', 'trace-1', 'span-1')",
      "INSERT INTO spans VALUES ('duplicate', 'trace-1', 'span-1')",
      "INSERT INTO spans VALUES ('other-trace', 'trace-2', 'span-1')",
    ]);
    for (const statement of migration.split('--> statement-breakpoint')) {
      await client.execute(statement);
    }
    const { rows } = await client.execute('SELECT id FROM spans ORDER BY rowid');
    expect(rows.map((r) => r.id)).toEqual(['first', 'other-trace']);
    await expect(
      client.execute("INSERT INTO spans VALUES ('again','trace-1','span-1')"),
    ).rejects.toThrow(/unique/i);
  } finally {
    client.close();
  }
});

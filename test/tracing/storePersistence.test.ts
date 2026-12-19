import { readFile } from 'node:fs/promises';

import { createClient } from '@libsql/client/node';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '../../src/database/index';
import { spansTable, tracesTable } from '../../src/database/tables';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { TraceStore } from '../../src/tracing/store';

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

  it('applies the same grader filter to active in-memory traces without changing ordinary reads', async () => {
    const release = store.beginInMemoryEvaluation({ id: 'memory-eval' });
    try {
      const id = 'memory-trace';
      await store.createTrace({ traceId: id, evaluationId: 'memory-eval', testCaseId: 'case' });
      await store.addSpans(id, [
        { spanId: 'nested', parentSpanId: 'grader', name: 'helper', startTime: 3 },
        {
          spanId: 'grader',
          name: 'judge',
          startTime: 2,
          attributes: { 'promptfoo.span.role': 'grader' },
        },
        { spanId: 'target', name: 'answer', startTime: 1 },
      ]);
      const target = await store.getTrace(id, { excludeGraders: true });
      expect(target?.spans.map((span) => span.spanId)).toEqual(['target']);
      expect((await store.getTrace(id))?.spans).toHaveLength(3);
    } finally {
      release();
    }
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
    const targetTrace = await store.getTrace(traceId, { excludeGraders: true });
    expect(targetTrace?.spans.map((span) => span.name)).toEqual(['chat target']);
    expect((await store.getTrace(traceId))?.spans).toHaveLength(5);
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

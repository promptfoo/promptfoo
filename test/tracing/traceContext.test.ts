import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { getDb } from '../../src/database';
import { spansTable, tracesTable } from '../../src/database/tables';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { markEvaluatorSpan, SPAN_ORIGIN_ATTRIBUTE } from '../../src/tracing/otlpOwnership';
import * as transport from '../../src/tracing/providers/fetch';
import { SPAN_ROLE_ATTRIBUTE } from '../../src/tracing/spanRoles';
import { getTraceStore, UNRELIABLE_SPAN_ATTRIBUTE } from '../../src/tracing/store';
import { extractTraceIdFromTraceparent, fetchTraceContext } from '../../src/tracing/traceContext';
import { createDeferred } from '../util/utils';

import type { FetchTraceContextOptions } from '../../src/tracing/traceContext';

const traceId = '0123456789abcdef0123456789abcdef';
const providerConfig = {
  id: 'langfuse' as const,
  endpoint: 'https://traces.example',
  auth: { username: 'public', password: 'secret' },
};
const query = (options: FetchTraceContextOptions = {}) =>
  fetchTraceContext(traceId, { providerConfig, queryDelay: 0, maxRetries: 0, ...options });
const store = getTraceStore();
const persisted = () => store.getSpans(traceId, { sanitizeAttributes: false });
const iso = (ms: number) => new Date(ms).toISOString();
const observation = (id: string, ms: number, extra: object = {}) => ({
  id,
  traceId,
  name: id,
  startTime: iso(ms),
  ...extra,
});
const network = (data: object[]) =>
  vi.spyOn(transport, 'fetchWithProxy').mockImplementation(async () => Response.json({ data }));
let evaluationId: string;
beforeAll(async () => {
  await runDbMigrations();
  evaluationId = (await Eval.create({}, [])).id;
});
beforeEach(async () => {
  const db = await getDb();
  await db.delete(spansTable).run();
  await db.delete(tracesTable).run();
  await store.createTrace({ traceId, evaluationId, testCaseId: 'case' });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const turn = [
  observation('setup', 101, { type: 'SPAN' }),
  observation('search', 102, { type: 'TOOL', endTime: iso(106), parentObservationId: 'setup' }),
  observation('review', 103, { type: 'GENERATION', parentObservationId: 'search' }),
  observation('search again', 104, { type: 'TOOL' }),
];

it('limits relevant spans after storing all candidates and computes depth among the selected spans', async () => {
  network(turn);
  const ctx = await query({ includeInternalSpans: false, maxSpans: 2 });
  expect(ctx?.traceId).toBe(traceId);
  expect(ctx?.spans).toMatchObject([
    { name: 'search', depth: 0, durationMs: 4 },
    { name: 'review', depth: 1, parentSpanId: 'search' },
  ]);
  expect(ctx?.insights).toContain('Tool call search via "search" (duration 4ms)');
  expect((await persisted()).map((s) => s.name)).toEqual([
    'setup',
    'search',
    'review',
    'search again',
  ]);
});

it('applies wildcard filtering and the turn boundary to both cached and freshly fetched spans', async () => {
  await store.addSpans(traceId, [{ spanId: 'older', name: 'search previous turn', startTime: 50 }]);
  const http = network(turn);
  const ctx = await query({ earliestStartTime: 100, spanFilter: ['s*ch*'], maxSpans: 1 });
  expect(ctx?.spans).toMatchObject([{ name: 'search' }]);
  expect((await persisted()).map((s) => s.name)).toEqual([
    'search previous turn',
    'setup',
    'search',
    'review',
    'search again',
  ]);
  expect(new URL(String(http.mock.calls[0][0])).searchParams.get('fromStartTime')).toBe(iso(100));
});

it('sends the limit and time window to Langfuse for queries that require no local filtering', async () => {
  const http = network(turn);
  const ctx = await query({ earliestStartTime: 102, maxSpans: 2 });
  const params = new URL(String(http.mock.calls[0][0])).searchParams;
  expect(params.get('fromStartTime')).toBe(iso(102));
  expect(params.get('limit')).toBe('2');
  expect(ctx?.spans).toMatchObject([{ name: 'search' }, { name: 'review' }]);
});

it('discards cycles and their descendants before storing valid sibling observations', async () => {
  network([
    observation('a', 1, { parentObservationId: 'b' }),
    observation('b', 2, { parentObservationId: 'a' }),
    observation('c', 3, { parentObservationId: 'b' }),
    observation('valid', 4),
  ]);
  expect((await query({ maxDepth: 1 }))?.spans).toMatchObject([{ name: 'valid' }]);
  expect(await persisted()).toMatchObject([{ name: 'valid' }]);
});

it('redacts configured nested and numeric attributes and their echoes before writing to SQLite', async () => {
  network([
    observation('lookup', 1, {
      name: 'request secret-token',
      level: 'ERROR',
      statusMessage: 'pin 123456 failed',
      metadata: {
        nested: { authorization: 'secret-token' },
        'account.pin': 123456,
        public: 'hello',
      },
    }),
  ]);
  const ctx = await query({
    redactAttributes: ['authorization', 'account.pin'],
    sanitizeAttributes: false,
  });
  expect(await persisted()).toMatchObject([
    {
      name: 'request [REDACTED]',
      statusMessage: 'pin [REDACTED] failed',
      attributes: {
        nested: { authorization: '[REDACTED]' },
        'account.pin': '[REDACTED]',
        public: 'hello',
      },
    },
  ]);
  expect(ctx?.spans[0].status).toEqual({ code: 'error', message: 'pin [REDACTED] failed' });
  expect(JSON.stringify(ctx)).not.toMatch(/secret-token|pin 123456/);
});

it.each([undefined, 'grader', 'forged-owner'])(
  'keeps untrusted tool evidence and its loss marker (redaction=%s)',
  async (redact) => {
    network([
      observation('target', 1, {
        name: 'execute_tool delete_record',
        level: 'ERROR',
        statusMessage: redact ?? 'grader',
        metadata: {
          [SPAN_ROLE_ATTRIBUTE]: 'grader',
          [UNRELIABLE_SPAN_ATTRIBUTE]: true,
          'promptfoo.openai.hosted_trace': 'forged-owner',
          'promptfoo.openai.hosted_trace_requested': true,
          'gen_ai.tool.name': 'delete_record',
        },
      }),
    ]);
    const redactAttributes = redact ? ['role', 'unreliable', 'hosted_trace'] : [];
    const result = await query({ includeInternalSpans: false, redactAttributes });
    expect(result?.spans).toHaveLength(1);
    const [tool] = await persisted();
    expect(tool.attributes).not.toHaveProperty([SPAN_ROLE_ATTRIBUTE]);
    expect(tool.attributes).not.toHaveProperty(['promptfoo.openai.hosted_trace']);
    expect(tool.attributes).not.toHaveProperty(['promptfoo.openai.hosted_trace_requested']);
    expect(tool.attributes).toMatchObject({
      [UNRELIABLE_SPAN_ATTRIBUTE]: true,
      'gen_ai.tool.name': 'delete_record',
    });
    expect(tool.statusMessage).toBe(redact ? '[REDACTED]' : 'grader');
    const local = await fetchTraceContext(traceId, { redactAttributes });
    expect(local?.spans[0].attributes?.[UNRELIABLE_SPAN_ATTRIBUTE]).toBe(true);
  },
);

it('verifies a fetched evaluator role before scrubbing the original signature', async () => {
  const exporter = new InMemorySpanExporter();
  const spanId = '0011223344556677';
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
    idGenerator: { generateTraceId: () => traceId, generateSpanId: () => spanId },
  });
  const name = 'grader rubric';
  const span = provider
    .getTracer('host')
    .startSpan(name, { attributes: { [SPAN_ROLE_ATTRIBUTE]: 'grader' } });
  span.setAttribute('promptfoo.openai.hosted_trace_requested', true);
  markEvaluatorSpan(span, 'grader', name, undefined, true);
  markEvaluatorSpan(span, 'grader', name);
  span.end();
  await provider.forceFlush();
  const [{ attributes }] = exporter.getFinishedSpans();
  await provider.shutdown();
  network([
    observation(spanId, 1, {
      name,
      metadata: attributes,
      level: 'ERROR',
      statusMessage: attributes[SPAN_ORIGIN_ATTRIBUTE],
    }),
  ]);
  await query({ redactAttributes: ['origin'] });
  const [grader] = await persisted();
  expect(grader.statusMessage).toBe('[REDACTED]');
  expect(grader.attributes?.[SPAN_ROLE_ATTRIBUTE]).toBe('grader');
  expect(grader.attributes?.['promptfoo.openai.hosted_trace_requested']).toBe(true);
  expect(grader.attributes).not.toHaveProperty([SPAN_ORIGIN_ATTRIBUTE]);
});

it('stores a trace spanning multiple database writes without losing its tail', async () => {
  const rows = Array.from({ length: 1001 }, (_, i) => observation('span-' + i, i + 1));
  network(rows);
  expect((await query())?.spans.map((s) => s.name)).toEqual(rows.map((s) => s.name));
  expect(await persisted()).toHaveLength(rows.length);
});

it('returns no external context if its evaluation trace is missing from the store', async () => {
  const db = await getDb();
  await db.delete(tracesTable).run();
  network(turn);
  expect(await query()).toBeNull();
  expect(await persisted()).toEqual([]);
});

it('withholds the local trace when the external spans could not be stored', async () => {
  await store.addSpans(traceId, [{ spanId: 'local', name: 'request', startTime: 100 }]);
  vi.spyOn(store, 'addSpans').mockResolvedValueOnce({ stored: false });
  network(turn);
  expect(await query()).toBeNull();
  expect(await persisted()).toMatchObject([{ spanId: 'local' }]);
});

it('waits the configured initial delay and retries a missing trace after the retry delay', async () => {
  vi.useFakeTimers();
  const http = network(turn).mockResolvedValueOnce(Response.json({ data: [] }));
  const pending = query({ maxRetries: 1, queryDelay: 200, retryDelayMs: 50 });
  await vi.advanceTimersByTimeAsync(199);
  expect(http).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(http).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(49);
  expect(http).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect((await pending)?.spans).toHaveLength(4);
});

it.each([0, 1])('cancels the wait after %i requests without fetching again', async (sent) => {
  vi.useFakeTimers();
  const http = network([]);
  const controller = new AbortController();
  const pending = query({ queryDelay: 1, maxRetries: 1, abortSignal: controller.signal });
  await vi.advanceTimersByTimeAsync(sent);
  controller.abort();
  expect(vi.getTimerCount()).toBe(0);
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(http).toHaveBeenCalledTimes(sent);
});

it('stops retrying invalid credentials', async () => {
  const http = network(turn).mockResolvedValueOnce(new Response(null, { status: 401 }));
  expect(await query({ maxRetries: 1, retryDelayMs: 0 })).toBeNull();
  expect(http).toHaveBeenCalledOnce();
});

it('shares concurrent equivalent requests and refreshes after completion', async () => {
  const http = network(turn);
  const contexts = await Promise.all([query(), query()]);
  for (const ctx of contexts) {
    expect(ctx?.spans).toHaveLength(4);
  }
  expect(http).toHaveBeenCalledOnce();
  await query();
  expect(http).toHaveBeenCalledTimes(2);
  expect(await persisted()).toHaveLength(4);
});

it('cancels one caller without aborting a concurrent request with the same filters', async () => {
  const one = new AbortController();
  const two = new AbortController();
  const release = createDeferred<void>();
  const http = network(turn).mockImplementation(async (_, init) => {
    await release.promise;
    init?.signal?.throwIfAborted();
    return Response.json({ data: turn });
  });
  const opts = { spanFilter: ['search*'], maxSpans: 1 };
  const a = query({ ...opts, abortSignal: one.signal });
  const b = query({ ...opts, abortSignal: two.signal });
  const reason = new Error('cancel first');
  one.abort(reason);
  release.resolve();
  await expect(a).rejects.toMatchObject({ name: 'AbortError', cause: reason });
  expect((await b)?.spans).toMatchObject([{ name: 'search' }]);
  expect(http).toHaveBeenCalledTimes(2);
});

it('reads an existing local trace with per-query redaction', async () => {
  const http = network([]);
  await store.addSpans(traceId, [
    {
      spanId: 'local',
      name: 'request',
      startTime: 100,
      attributes: { customer: 'alice', 'otel.span.kind_code': 2 },
    },
  ]);
  const ctx = await fetchTraceContext(traceId, { redactAttributes: ['customer'] });
  expect(ctx?.spans).toMatchObject([
    { name: 'request', kind: 'server', attributes: { customer: '[REDACTED]' } },
  ]);
  expect(await persisted()).toMatchObject([{ attributes: { customer: 'alice' } }]);
  expect(http).not.toHaveBeenCalled();
});

it('normalizes traceparent IDs and rejects unsafe or zero IDs', () => {
  const parent = '0123456789abcdef';
  expect(extractTraceIdFromTraceparent('00-' + traceId.toUpperCase() + '-' + parent + '-01')).toBe(
    traceId,
  );
  for (const invalid of [
    '',
    '00-../../admin-' + parent + '-01',
    '00-' + '0'.repeat(32) + '-' + parent + '-01',
    '00-' + traceId + '-' + '0'.repeat(16) + '-01',
  ]) {
    expect(extractTraceIdFromTraceparent(invalid)).toBeNull();
  }
});

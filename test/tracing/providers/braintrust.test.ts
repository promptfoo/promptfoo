import { afterEach, expect, it, vi } from 'vitest';
import { extractTrajectorySteps } from '../../../src/assertions/trajectoryUtils';
import { createTraceProvider } from '../../../src/tracing/providers';
import { isRelevantSpan } from '../../../src/tracing/spanFilter';
import { createTrace } from '../../factories/trace';

const traceId = '0123456789abcdef0123456789abcdef';
const projectId = '12345678-1234-4123-8123-123456789abc';
const config = {
  id: 'braintrust' as const,
  endpoint: 'https://api.braintrust.dev/proxy/',
  projectId,
  auth: { token: 'reader' },
};
const rows = [
  {
    id: 'event',
    span_id: 'root',
    root_span_id: 'root',
    metadata: { 'service.name': 'bookstore', trace_id: traceId },
    metrics: { start: 1704067200, end: 1704067201, tokens: 42 },
    span_attributes: { name: 'request', type: 'task' },
    input: { prompt: 'hello' },
    output: { text: 'world' },
  },
  {
    span_id: 'child',
    span_parents: ['root'],
    metrics: { start: 1704067200.1, end: 1704067200.5 },
    span_attributes: { name: 'lookup', type: 'tool' },
    error: 'unavailable',
  },
  {
    span_id: 'nested',
    span_parents: ['root', 'child', 'nested'],
    created: '2024-01-01T00:00:00.200Z',
    input: { title: 'orders' },
    span_attributes: { name: 'search', type: 'tool' },
  },
];
const network = (data: object) =>
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(data));
afterEach(() => vi.restoreAllMocks());

it('requires a valid project ID and bearer token', () => {
  expect(() => createTraceProvider({ ...config, projectId: 'not a UUID' })).toThrow('projectId');
  expect(() => createTraceProvider({ ...config, auth: {} })).toThrow('auth token');
});

it('queries complete project traces by propagated ID, protecting BTQL headers under a reverse proxy', async () => {
  const http = network({ rows: [] });
  const reader = createTraceProvider({
    ...config,
    headers: {
      authorization: 'other',
      aCcEpT: 'text/plain',
      'content-TYPE': 'text/plain',
      'X-Tenant': 'west',
    },
  });
  expect(await reader.fetchTrace(traceId.toUpperCase(), { maxSpans: 13 })).toBeNull();
  const [url, init] = http.mock.calls[0];
  expect(url).toBe('https://api.braintrust.dev/proxy/btql');
  expect(init?.method).toBe('POST');
  expect(Object.fromEntries(new Headers(init?.headers))).toMatchObject({
    accept: 'application/json',
    'content-type': 'application/json',
    authorization: 'Bearer reader',
    'x-tenant': 'west',
  });
  const body = JSON.parse(String(init?.body));
  expect(body.fmt).toBe('json');
  expect(body.query).toContain("project_logs('" + projectId + "', shape => 'traces')");
  for (const field of [
    'metadata.trace_id',
    'metadata.promptfoo_trace_id',
    'metadata."promptfoo.trace_id"',
    'root_span_id',
  ]) {
    expect(body.query).toContain(field + " = '" + traceId + "'");
  }
  expect(body.query).toContain('created >= now() - INTERVAL 1 DAY');
  expect(body.query).toMatch(/LIMIT 13\b/);
});

it('normalizes trace timing, immediate parents, errors and tool arguments across nested BTQL rows', async () => {
  network({ rows });
  const result = await createTraceProvider(config).fetchTrace(traceId);
  expect(result?.spans).toMatchObject([
    {
      spanId: 'root',
      name: 'request',
      startTime: 1704067200000,
      endTime: 1704067201000,
      statusCode: 1,
      attributes: {
        'service.name': 'bookstore',
        'braintrust.span.type': 'task',
        'braintrust.metrics': { start: 1704067200, end: 1704067201, tokens: 42 },
        'braintrust.input': { prompt: 'hello' },
        'braintrust.output': { text: 'world' },
      },
    },
    {
      spanId: 'child',
      parentSpanId: 'root',
      name: 'lookup',
      statusCode: 2,
      statusMessage: 'unavailable',
    },
    {
      spanId: 'nested',
      parentSpanId: 'child',
      startTime: 1704067200200,
      attributes: {
        'braintrust.input': { title: 'orders' },
        'gen_ai.tool.name': 'search',
        'tool.name': 'search',
        'tool.arguments': '{"title":"orders"}',
      },
    },
  ]);
  const tool = result!.spans[2];
  expect(isRelevantSpan(tool)).toBe(true);
  expect(extractTrajectorySteps(createTrace([tool]))).toMatchObject([
    { type: 'tool', name: 'search', args: { title: 'orders' } },
  ]);
  expect(result!.spans[1].attributes).not.toHaveProperty('tool.arguments');
});

it('filters early and malformed spans from a data-shaped response before limiting the result', async () => {
  network({
    data: [
      rows[0],
      { ...rows[0], metrics: { start: '2024-01-01T00:00:00.0499999Z' } },
      { ...rows[0], metrics: { start: 1704067200.0499997 } },
      rows[1],
      {},
      { ...rows[2], input: '{"book":3}' },
      { ...rows[2], span_id: 'later' },
    ],
  });
  const result = await createTraceProvider(config).fetchTrace(traceId, {
    earliestStartTime: 1704067200050,
    maxSpans: 2,
  });
  expect(result?.spans).toMatchObject([
    { spanId: 'child' },
    { spanId: 'nested', attributes: { 'tool.arguments': '{"book":3}' } },
  ]);
});

it('includes equal starts in different units at a fractional millisecond cutoff', async () => {
  network({
    rows: [
      { span_id: 'early', metrics: { start: '2024-01-01T00:00:00.050122Z' } },
      { span_id: 'iso', metrics: { start: '2024-01-01T00:00:00.050123Z' } },
      { span_id: 'seconds', metrics: { start: 1704067200.050123 } },
      { span_id: 'ms', metrics: { start: 1704067200050.123 } },
    ],
  });

  const result = await createTraceProvider(config).fetchTrace(traceId, {
    earliestStartTime: 1704067200050.123,
  });

  expect(result?.spans.map((span) => span.spanId)).toEqual(['iso', 'seconds', 'ms']);
});

it('rejects an invalid BTQL payload', async () => {
  network({ result: 'invalid' });
  await expect(createTraceProvider(config).fetchTrace(traceId)).rejects.toThrow(
    'invalid query response',
  );
});

it.each([
  null,
  'not a span',
  42,
  [],
  { ...rows[0], span_id: 12 },
  { ...rows[0], span_id: 0 },
  { ...rows[0], span_id: '   ' },
  { ...rows[0], span_parents: 'root' },
  { ...rows[0], span_parents: [12] },
  { ...rows[0], metrics: { start: 1704067200, end: 'invalid' } },
  { ...rows[0], metrics: { start: 1704067200, end: 1704067199 } },
  { ...rows[0], metrics: { start: 1704067200.0004, end: 1704067200.0001 } },
  { ...rows[0], metrics: { start: 1704067200.0000038, end: '2024-01-01T00:00:00.0000031Z' } },
  { ...rows[0], metrics: { start: 1704067200, end: 1e20 } },
  { ...rows[0], created: '2024-01-01T00:00:00.0009Z', metrics: { end: 1704067200.0001 } },
])('preserves valid siblings of a malformed row: %j', async (malformed) => {
  network({ rows: [malformed, ...rows] });

  const result = await createTraceProvider(config).fetchTrace(traceId);

  expect(result?.spans.map((span) => span.spanId)).toEqual(['root', 'child', 'nested']);
  expect(result?.spans[1].parentSpanId).toBe('root');
});

it.each([
  [1704067200.0004, 1704067200.0004],
  [1704067200.0004, '2024-01-01T00:00:00.0009Z'],
  [1704067200.000003, 1704067200000.003],
  [1704067200000.0029, 1704067200.0000029],
  [1704067200.0000038, '2024-01-01T00:00:00.0000039Z'],
  ['2024-01-01T00:00:00.0000055Z', 1704067200.0000055],
  [1704067200.000003, '2024-01-01T00:00:00.000003Z'],
  [1704067200.000003, '2024-01-01 00:00:00.000003Z'],
])('keeps equal or later end times before rounding (%s to %s)', async (start, end) => {
  network({ rows: [{ ...rows[0], metrics: { start, end } }] });

  const result = await createTraceProvider(config).fetchTrace(traceId);

  expect(result?.spans).toMatchObject([{ spanId: 'root', startTime: 1704067200000 }]);
});

it('preserves tool ordering and durations for fractional ISO creation times', async () => {
  network({
    rows: [
      { ...rows[1], created: '2024-01-01T00:00:00.000600Z', metrics: { end: 1704067200.005 } },
      { ...rows[2], created: '2024-01-01T00:00:00.001200Z', metrics: { end: 1704067200.003 } },
    ],
  });

  const result = await createTraceProvider(config).fetchTrace(traceId);

  expect(result?.spans).toMatchObject([
    { startTime: 1704067200000, endTime: 1704067200005 },
    { startTime: 1704067200001, endTime: 1704067200003 },
  ]);
  expect(extractTrajectorySteps(createTrace(result!.spans)).map((step) => step.name)).toEqual([
    'lookup',
    'search',
  ]);
});

it('keeps the error status and valid siblings without coercing structured errors', async () => {
  network({ rows: [{ ...rows[0], error: { toString: null } }, rows[1]] });

  const result = await createTraceProvider(config).fetchTrace(traceId);

  expect(result?.spans).toMatchObject([
    { spanId: 'root', statusCode: 2 },
    { spanId: 'child', parentSpanId: 'root', statusMessage: 'unavailable' },
  ]);
  expect(result?.spans[0]).not.toHaveProperty('statusMessage');
});

it('returns no trace when every row is malformed', async () => {
  network({ rows: [null, { span_id: 12 }] });

  await expect(createTraceProvider(config).fetchTrace(traceId)).resolves.toBeNull();
});

it('keeps the event ID fallback and a sub-millisecond mixed-unit duration', async () => {
  network({
    rows: [
      {
        id: 'event',
        span_id: '',
        metrics: { start: 1704067200.0006, end: '2024-01-01T00:00:00.000700Z' },
      },
    ],
  });
  const result = await createTraceProvider(config).fetchTrace(traceId);
  expect(result?.spans).toMatchObject([
    { spanId: 'event', startTime: 1704067200001, endTime: 1704067200001 },
  ]);
});

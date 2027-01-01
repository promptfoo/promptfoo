import { afterEach, expect, it, vi } from 'vitest';
import { extractTrajectorySteps } from '../../../src/assertions/trajectoryUtils';
import { createTraceProvider } from '../../../src/tracing/providers';
import { isRelevantSpan } from '../../../src/tracing/spanFilter';
import { createTrace } from '../../factories/trace';

const traceId = '0123456789abcdef0123456789abcdef';
const projectId = '12345678-1234-4123-8123-123456789abc';
const endpoint = 'https://api.braintrust.dev/proxy/';
const config = { id: 'braintrust' as const, endpoint, projectId, auth: { token: 'reader' } };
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
  const headers = {
    authorization: 'other',
    aCcEpT: 'text/plain',
    'content-TYPE': 'text/plain',
    'X-Tenant': 'west',
  };
  const reader = createTraceProvider({ ...config, headers });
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
  [
    'metadata.trace_id',
    'metadata.promptfoo_trace_id',
    'metadata."promptfoo.trace_id"',
    'root_span_id',
  ].forEach((field) => expect(body.query).toContain(field + " = '" + traceId + "'"));
  expect(body.query).toContain('created >= now() - INTERVAL 1 DAY');
  expect(body.query).toMatch(/LIMIT 13\b/);
});

it('normalizes trace timing, immediate parents, errors and tool arguments across nested BTQL rows', async () => {
  network({ rows });
  const result = await createTraceProvider(config).fetchTrace(traceId);
  const spanInfo = { spanId: 'root', name: 'request', startTime: 1704067200000 };
  expect(result?.spans).toMatchObject([
    {
      ...spanInfo,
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
  const actual = extractTrajectorySteps(createTrace([tool]));
  expect(actual).toMatchObject([{ type: 'tool', name: 'search', args: { title: 'orders' } }]);
  expect(result!.spans[1].attributes).not.toHaveProperty('tool.arguments');
});

it('filters early and malformed spans from a data-shaped response before limiting the result', async () => {
  const input = '{"book":3}';
  const data = [rows[0], rows[1], {}, { ...rows[2], input }, { ...rows[2], span_id: 'later' }];
  network({ data });
  const options = { earliestStartTime: 1704067200050, maxSpans: 2 };
  const result = await createTraceProvider(config).fetchTrace(traceId, options);
  const attributes = { 'tool.arguments': '{"book":3}' };
  expect(result?.spans).toMatchObject([{ spanId: 'child' }, { spanId: 'nested', attributes }]);
});

it('rejects an invalid BTQL payload', async () => {
  network({ result: 'invalid' });
  const pending = createTraceProvider(config).fetchTrace(traceId);
  await expect(pending).rejects.toThrow('invalid query response');
});

import { afterEach, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import { createTraceProvider } from '../../../src/tracing/providers';

const traceId = '0123456789abcdef0123456789abcdef';
const endpoint = 'https://trace.example/proxy/';
const config = { id: 'tempo' as const, endpoint };
const root = {
  traceId,
  spanId: '0123456789abcdef',
  name: 'target.call',
  kind: 3,
  startTimeUnixNano: '1704067200000000000',
  endTimeUnixNano: '1704067201000000000',
  status: { code: 'STATUS_CODE_OK' },
  attributes: [
    { key: 'gen_ai.usage.total_tokens', value: { intValue: '42' } },
    {
      key: 'nested',
      value: { kvlistValue: { values: [{ key: 'enabled', value: { boolValue: true } }] } },
    },
  ],
};
const child = {
  traceId,
  spanId: 'ESNFZ4mrze8=',
  parentSpanId: 'ASNFZ4mrze8=',
  name: 'setup',
  kind: 'SPAN_KIND_INTERNAL',
  startTimeUnixNano: '1704067200100000000',
};
const batch = {
  resource: { attributes: [{ key: 'service.name', value: { stringValue: 'target-service' } }] },
  scopeSpans: [{ scope: { name: 'instrumentation' }, spans: [root, child] }],
};
const network = (data: object) =>
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(data));
afterEach(() => vi.restoreAllMocks());

it('requests the tenant trace using bearer credentials and normalizes OTLP values and mixed span encodings', async () => {
  const http = network({ batches: [batch] });
  const result = await createTraceProvider({
    ...config,
    auth: { token: 'reader' },
    headers: { authorization: 'other', aCcEpT: 'text/plain', 'X-Scope-OrgID': 'west' },
  }).fetchTrace(traceId);
  const [url, opts] = http.mock.calls[0];
  expect(url).toBe(endpoint + 'api/traces/' + traceId);
  expect(opts?.method).toBe('GET');
  const headers = new Headers(opts?.headers);
  expect(headers.get('Authorization')).toBe('Bearer reader');
  expect(headers.get('X-Scope-OrgID')).toBe('west');
  expect(headers.get('Accept')).toBe('application/json');
  expect(result?.spans).toMatchObject([
    {
      spanId: '0123456789abcdef',
      name: 'target.call',
      startTime: 1704067200000,
      endTime: 1704067201000,
      statusCode: 1,
      attributes: {
        'service.name': 'target-service',
        'otel.scope.name': 'instrumentation',
        'otel.span.kind': 'client',
        'otel.span.kind_code': 3,
        'gen_ai.usage.total_tokens': 42,
        nested: { enabled: true },
      },
    },
    {
      spanId: '1123456789abcdef',
      parentSpanId: '0123456789abcdef',
      name: 'setup',
      attributes: { 'otel.span.kind': 'internal' },
    },
  ]);
});

it('uses basic authentication and rejects a response without trace batches', async () => {
  const http = network({ unexpected: [] });
  const reader = createTraceProvider({ ...config, auth: { username: 'user', password: 'pass' } });
  await expect(reader.fetchTrace(traceId)).rejects.toThrow('invalid trace response');
  expect(new Headers(http.mock.calls[0][1]?.headers).get('authorization')).toBe(
    'Basic dXNlcjpwYXNz',
  );
});

it('skips malformed batches, scopes, identifiers and unrelated traces while preserving valid siblings', async () => {
  const invalid = [
    { ...root, name: 'invalid', spanId: '!!!' },
    { ...root, traceId: 'f'.repeat(32), spanId: '2'.repeat(16) },
    { ...child, spanId: '3'.repeat(16), parentSpanId: '!!!' },
  ];
  const warn = vi.spyOn(logger, 'warn');
  network({
    batches: [
      null,
      { scopeSpans: {} },
      { ...batch, scopeSpans: [null, { spans: {} }, { spans: invalid }, ...batch.scopeSpans] },
      batch,
    ],
  });
  const result = await createTraceProvider(config).fetchTrace(traceId);
  expect(result?.spans).toMatchObject([
    { name: 'target.call', attributes: { 'service.name': 'target-service' } },
    { name: 'setup' },
  ]);
  expect(result?.incomplete).toBe(true);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('7 malformed spans'));
});

it.each([true, false])(
  'applies the capture limit to unique spans (extra ID: %s)',
  async (extra) => {
    const spans = Array.from({ length: 10_001 }, (_, i) => ({
      traceId,
      name: 'call',
      startTimeUnixNano: '1000000',
      spanId: (i + 1).toString(16).padStart(16, '0'),
    }));
    if (!extra) {
      spans[10_000] = spans[0];
    }
    network({ batches: [{ scopeSpans: [{ spans }] }] });
    const result = await createTraceProvider(config).fetchTrace(traceId);
    expect(result?.incomplete).toBe(extra);
    expect(result?.spans).toHaveLength(10_000);
  },
);

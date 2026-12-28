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
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('7 malformed spans'));
});

const read = () => createTraceProvider(config).fetchTrace(traceId);
const withSpans = (...spans: object[]) => ({ scopeSpans: [{ spans }] });

it.each([1, '1', -1, 0.5, '0.01', '1e-400', '+0', '00', '0x0', '0.', '', 'invalid', {}, false])(
  'rejects invalid or nonzero dropped telemetry (%j)',
  async (count) => {
    network({ batches: [batch, withSpans({ ...root, droppedEventsCount: count })] });
    await expect(read()).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('dropped telemetry'),
    });
  },
);

it.each([undefined, null, 0, '0', '0.0', '0e0', '-0', '0.00e-12', ' -0.0E+12\r\n'])(
  'accepts omitted, null and exact zeros (%j)',
  async (count) => {
    const owner = { droppedAttributesCount: count };
    const span = {
      ...root,
      ...owner,
      droppedEventsCount: count,
      droppedLinksCount: count,
      events: [owner],
      links: [owner],
    };
    network({ batches: [{ resource: owner, scopeSpans: [{ scope: owner, spans: [span] }] }] });
    expect((await read())?.spans).toHaveLength(1);
  },
);

const dropped = { droppedAttributesCount: 1 };
const malformed = { ...root, traceId: 'invalid' };
it.each([
  { resource: dropped },
  { resource: dropped, scopeSpans: [] },
  { resource: dropped, ...withSpans(root) },
  { resource: dropped, ...withSpans(malformed) },
  ...[undefined, [], [root], [malformed]].map((spans) => ({
    scopeSpans: [{ scope: dropped, spans }],
  })),
  ...[dropped, { droppedLinksCount: 1 }, { events: [dropped] }, { links: [dropped] }].map(
    (fields) => withSpans({ ...child, ...fields }),
  ),
  withSpans({ ...malformed, ...dropped }),
])(
  'rejects lost telemetry even on duplicate spans or unidentified children (%#)',
  async (extra) => {
    network({ batches: [batch, extra] });
    await expect(read()).rejects.toThrow('dropped telemetry');
  },
);

it.each(['events', 'links'])('rejects malformed %s', async (field) => {
  for (const invalid of [{}, [null], [42], [[]]]) {
    network({ batches: [batch, withSpans({ ...root, [field]: invalid })] });
    await expect(read()).rejects.toThrow('must be arrays');
  }
});

it('ignores dropped counters belonging only to another trace', async () => {
  const other = { ...root, traceId: 'f'.repeat(32), ...dropped };
  const scope = { scope: dropped, spans: [other] };
  network({
    batches: [
      { resource: dropped, scopeSpans: [scope] },
      { scopeSpans: [scope, { spans: [other, root] }] },
    ],
  });
  expect((await read())?.spans).toHaveLength(1);
});

it('rejects a nonzero JSON number even when it rounds to zero', async () => {
  network({}).mockResolvedValueOnce(
    new Response('{"batches":[{"resource":{"droppedAttributesCount":1e-400}}]}'),
  );
  await expect(read()).rejects.toThrow('dropped telemetry');
});

it.each(['private-fragment', 'null', '{}', '{"batches":{}}'])(
  'does not leak an invalid response (%#)',
  async (body) => {
    network({}).mockResolvedValueOnce(new Response(body));
    await expect(read()).rejects.toThrow(/^Tempo returned an invalid trace response$/);
  },
);

it('counts unique identifiers even for malformed spans', async () => {
  const spans = Array.from({ length: 10_000 }, (_, i) => ({
    traceId,
    spanId: (i + 1).toString(16).padStart(16, '0'),
    name: 'test',
    startTimeUnixNano: root.startTimeUnixNano,
  }));
  const data = { batches: [{ scopeSpans: [{ spans }] }] };
  spans.push(spans[0]);
  const http = network(data);
  expect((await read())?.spans).toHaveLength(10_000);
  spans.push({ ...root, name: '' });
  http.mockResolvedValueOnce(Response.json(data));
  await expect(read()).rejects.toThrow('maximum span count');
});

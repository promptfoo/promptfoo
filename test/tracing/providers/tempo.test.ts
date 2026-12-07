import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/util/fetch/index', () => ({ fetchWithProxy: vi.fn() }));
vi.mock('../../../src/logger', () => ({
  default: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import logger from '../../../src/logger';
import { TempoProvider } from '../../../src/tracing/providers/tempo';
import { IncompleteTraceError, TraceProviderError } from '../../../src/tracing/providers/types';
import { fetchWithProxy } from '../../../src/util/fetch/index';

const mockedFetch = vi.mocked(fetchWithProxy);
const TRACE_ID = '0123456789abcdef0123456789abcdef';

afterEach(() => {
  vi.resetAllMocks();
});

function response(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    headers: { 'content-type': 'application/json' },
    status,
  });
}

const traceResponse = {
  batches: [
    {
      resource: {
        attributes: [{ key: 'service.name', value: { stringValue: 'target-service' } }],
      },
      scopeSpans: [
        {
          scope: { name: 'instrumentation' },
          spans: [
            {
              traceId: TRACE_ID,
              spanId: '0123456789abcdef',
              name: 'target.call',
              kind: 3,
              startTimeUnixNano: '1704067200000000000',
              endTimeUnixNano: '1704067201000000000',
              attributes: [
                { key: 'gen_ai.usage.total_tokens', value: { intValue: '42' } },
                {
                  key: 'nested',
                  value: {
                    kvlistValue: {
                      values: [{ key: 'enabled', value: { boolValue: true } }],
                    },
                  },
                },
              ],
              status: { code: 'STATUS_CODE_OK' },
            },
            {
              traceId: TRACE_ID,
              spanId: '1123456789abcdef',
              parentSpanId: '0123456789abcdef',
              name: 'internal.setup',
              kind: 'SPAN_KIND_INTERNAL',
              startTimeUnixNano: '1704067200100000000',
            },
          ],
        },
      ],
    },
  ],
};

describe('TempoProvider', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockedFetch.mockImplementation(async () => response(traceResponse));
  });

  it.each([
    { id: 'tempo' },
    { id: 'tempo', endpoint: 'not-a-url' },
    { id: 'tempo', endpoint: 'file:///tmp/traces' },
    { id: 'tempo', endpoint: 'https://user:secret@example.com' },
    { id: 'tempo', endpoint: 'https://example.com/tempo?token=secret' },
    { id: 'tempo', endpoint: 'https://example.com/tempo#section' },
    { id: 'tempo', endpoint: 'https://example.com', timeout: -1 },
  ] as const)('rejects invalid endpoint configuration: %o', (config) => {
    expect(() => new TempoProvider(config)).toThrow();
  });

  it.each(['resource', 'scope', 'span', 'events', 'links', 'event', 'link'])(
    'rejects incomplete or invalid %s counters without returning partial spans',
    async (location) => {
      const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200' });
      for (const count of [
        1,
        '1',
        -1,
        0.5,
        '0.01',
        '1e-4',
        '+0',
        '00',
        '0x0',
        '0.',
        '',
        'unknown',
        {},
        false,
      ]) {
        const data = structuredClone(traceResponse);
        const batch = data.batches[0];
        const scope = batch.scopeSpans[0];
        const span = scope.spans[1];
        const record =
          location === 'resource' ? batch.resource : location === 'scope' ? scope.scope : span;
        if (location === 'event' || location === 'link') {
          Object.assign(span, {
            [location === 'event' ? 'events' : 'links']: [{ droppedAttributesCount: count }],
          });
        } else {
          Object.assign(record, {
            [location === 'events'
              ? 'droppedEventsCount'
              : location === 'links'
                ? 'droppedLinksCount'
                : 'droppedAttributesCount']: count,
          });
        }
        mockedFetch.mockResolvedValueOnce(response(data));
        await expect(provider.fetchTrace(TRACE_ID)).rejects.toMatchObject({
          name: 'TraceProviderError',
          retryable: false,
          message: 'Tempo returned incomplete trace data: dropped telemetry',
        });
      }
    },
  );

  it.each([
    { resource: { droppedAttributesCount: 1 }, scopeSpans: [] },
    { resource: { droppedAttributesCount: 'invalid' } },
    { scopeSpans: [{ scope: { droppedAttributesCount: 1 }, spans: [] }] },
    { scopeSpans: [{ scope: { droppedAttributesCount: 'invalid' } }] },
  ])('checks dropped counters before iterating owner children: %j', async (batch) => {
    mockedFetch.mockResolvedValueOnce(response({ batches: [...traceResponse.batches, batch] }));
    const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200' });
    await expect(provider.fetchTrace(TRACE_ID)).rejects.toMatchObject({
      name: 'TraceProviderError',
      retryable: false,
      message: 'Tempo returned incomplete trace data: dropped telemetry',
    });
  });

  it.each(['events', 'links'])('rejects non-array %s collections', async (field) => {
    const data = structuredClone(traceResponse);
    Object.assign(data.batches[0].scopeSpans[0].spans[0], { [field]: {} });
    mockedFetch.mockResolvedValueOnce(response(data));
    const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200' });
    await expect(provider.fetchTrace(TRACE_ID)).rejects.toThrow('must be arrays');
  });

  it.each([undefined, null, 0, '0', '0.0', '0e0', '-0', '0.00e-12', ' -0.0E+12\r\n'])(
    'accepts omitted, null, and zero dropped counters: %s',
    async (count) => {
      const data = structuredClone(traceResponse);
      const batch = data.batches[0];
      const scope = batch.scopeSpans[0];
      Object.assign(batch.resource, { droppedAttributesCount: count });
      Object.assign(scope.scope, { droppedAttributesCount: count });
      Object.assign(scope.spans[0], {
        droppedAttributesCount: count,
        droppedEventsCount: count,
        droppedLinksCount: count,
        events: [{ droppedAttributesCount: count }],
        links: [{ droppedAttributesCount: count }],
      });
      mockedFetch.mockResolvedValueOnce(response(data));
      const result = await new TempoProvider({
        id: 'tempo',
        endpoint: 'http://tempo:3200',
      }).fetchTrace(TRACE_ID);
      expect(result?.spans.map(({ spanId }) => spanId)).toEqual([
        '0123456789abcdef',
        '1123456789abcdef',
      ]);
    },
  );

  it('accepts the unique span limit and equivalent repeats, but rejects larger snapshots', async () => {
    const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200' });
    const spans = Array.from({ length: 10_000 }, (_, index) => ({
      traceId: TRACE_ID,
      spanId: (index + 1).toString(16).padStart(16, '0'),
      name: 'fixture',
      startTimeUnixNano: '1704067200000000000',
    }));
    const data = { batches: [{ scopeSpans: [{ spans }] }] };
    mockedFetch.mockResolvedValueOnce(response(data));
    expect((await provider.fetchTrace(TRACE_ID))?.spans).toHaveLength(10_000);
    spans.push({ ...spans[0] });
    mockedFetch.mockResolvedValueOnce(response(data));
    expect((await provider.fetchTrace(TRACE_ID))?.spans).toHaveLength(10_000);
    spans.push({ ...spans[0], name: '', spanId: 'ffffffffffffffff' });
    mockedFetch.mockResolvedValueOnce(response(data));
    await expect(provider.fetchTrace(TRACE_ID)).rejects.toMatchObject({
      name: 'TraceProviderError',
      retryable: false,
      message: 'Tempo trace exceeds the maximum span count',
    });
  });

  it('rejects nonzero numeric counters that round to zero in JSON', async () => {
    const data = structuredClone(traceResponse);
    Object.assign(data.batches[0].resource, { droppedAttributesCount: 'underflow' });
    mockedFetch.mockResolvedValueOnce(
      new Response(JSON.stringify(data).replace('"underflow"', '1e-400')),
    );
    const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200' });
    await expect(provider.fetchTrace(TRACE_ID)).rejects.toThrow('dropped telemetry');
  });

  it('ignores dropped telemetry that belongs entirely to another trace', async () => {
    const [batch] = structuredClone(traceResponse.batches);
    const [scope] = batch.scopeSpans;
    const unrelated = { ...scope.spans[0], traceId: 'f'.repeat(32), droppedEventsCount: 1 };
    const foreignScope = { scope: { droppedAttributesCount: 1 }, spans: [unrelated] };
    scope.spans.push(unrelated);
    mockedFetch.mockResolvedValueOnce(
      response({
        batches: [
          { resource: { droppedAttributesCount: 1 }, scopeSpans: [foreignScope] },
          { ...batch, scopeSpans: [foreignScope, scope] },
        ],
      }),
    );
    const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200' });
    expect((await provider.fetchTrace(TRACE_ID))?.spans).toHaveLength(2);
  });

  it.each(['resource', 'scope', 'span'])(
    'rejects dropped %s telemetry when the child trace ID is malformed',
    async (location) => {
      const span = {
        ...traceResponse.batches[0].scopeSpans[0].spans[0],
        traceId: 'invalid',
        droppedEventsCount: location === 'span' ? 1 : 0,
      };
      const ambiguousBatch = {
        resource: { droppedAttributesCount: location === 'resource' ? 1 : 0 },
        scopeSpans: [
          { scope: { droppedAttributesCount: location === 'scope' ? 1 : 0 }, spans: [span] },
        ],
      };
      mockedFetch.mockResolvedValueOnce(
        response({ batches: [...traceResponse.batches, ambiguousBatch] }),
      );
      const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200' });
      await expect(provider.fetchTrace(TRACE_ID)).rejects.toThrow('dropped telemetry');
    },
  );

  it('fetches and normalizes OpenTelemetry trace spans', async () => {
    const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200/' });

    const result = await provider.fetchTrace(TRACE_ID);

    expect(result?.spans).toHaveLength(2);
    expect(result?.spans[0]).toMatchObject({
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
    });
    expect(result?.spans[1]).toMatchObject({
      spanId: '1123456789abcdef',
      parentSpanId: '0123456789abcdef',
      attributes: { 'otel.span.kind': 'internal' },
    });
    expect(mockedFetch).toHaveBeenCalledWith(
      `http://tempo:3200/api/traces/${TRACE_ID}`,
      expect.objectContaining({
        disableTransientRetries: true,
        redirect: 'error',
        method: 'GET',
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('accepts canonical base64 span identifiers', async () => {
    const encodedResponse = structuredClone(traceResponse);
    for (const span of encodedResponse.batches[0].scopeSpans[0].spans) {
      span.spanId = Buffer.from(span.spanId, 'hex').toString('base64');
      if (span.parentSpanId) {
        span.parentSpanId = Buffer.from(span.parentSpanId, 'hex').toString('base64');
      }
    }
    mockedFetch.mockResolvedValueOnce(response(encodedResponse));
    const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200' });

    const result = await provider.fetchTrace(TRACE_ID);

    expect(result?.spans.map((span) => span.spanId)).toEqual([
      '0123456789abcdef',
      '1123456789abcdef',
    ]);
  });

  it.each(['../../admin', 'abc123', '00000000000000000000000000000000'])(
    'rejects invalid trace identifiers before requesting Tempo: %s',
    async (traceId) => {
      const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200' });
      await expect(provider.fetchTrace(traceId)).rejects.toBeInstanceOf(TraceProviderError);
      expect(mockedFetch).not.toHaveBeenCalled();
    },
  );

  it('drops malformed or unrelated spans while preserving valid siblings', async () => {
    const mixedResponse = structuredClone(traceResponse);
    const spans = mixedResponse.batches[0].scopeSpans[0].spans;
    spans.unshift(
      { ...spans[0], spanId: '!!!', name: 'malformed.span' },
      { ...spans[0], spanId: '2123456789abcdef', traceId: 'f'.repeat(32) },
      {
        ...spans[1],
        spanId: '3123456789abcdef',
        parentSpanId: '!!!',
      } as (typeof spans)[number],
    );
    mockedFetch.mockResolvedValueOnce(response(mixedResponse));
    const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200' });

    const result = await provider.fetchTrace(TRACE_ID);

    expect(result?.spans.map((span) => span.name)).toEqual(['target.call', 'internal.setup']);
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith('[TempoProvider] Skipped 3 malformed spans');
  });

  it('skips malformed batches and scopes while preserving valid siblings', async () => {
    const validBatch = structuredClone(traceResponse.batches[0]);
    mockedFetch.mockResolvedValueOnce(
      response({
        batches: [
          null,
          { scopeSpans: {} },
          {
            ...validBatch,
            scopeSpans: [null, { spans: {} }, ...validBatch.scopeSpans],
          },
        ],
      }),
    );
    const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200' });

    const result = await provider.fetchTrace(TRACE_ID);

    expect(result?.spans.map((span) => span.name)).toEqual(['target.call', 'internal.setup']);
    expect(result?.spans[0].attributes?.['service.name']).toBe('target-service');
    expect(logger.warn).toHaveBeenCalledWith('[TempoProvider] Skipped 4 malformed spans');
  });

  it('forwards bearer authentication, tenant headers, and cancellation', async () => {
    const controller = new AbortController();
    const provider = new TempoProvider({
      id: 'tempo',
      endpoint: 'http://tempo:3200',
      auth: { token: 'secret-token' },
      headers: { 'X-Scope-OrgID': 'tenant-a' },
      timeout: 250,
    });

    await provider.fetchTrace(TRACE_ID, { abortSignal: controller.signal });

    expect(mockedFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer secret-token',
          'X-Scope-OrgID': 'tenant-a',
        }),
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('supports basic authentication', async () => {
    const provider = new TempoProvider({
      id: 'tempo',
      endpoint: 'http://tempo:3200',
      auth: { username: 'user', password: 'pass' },
    });

    await provider.fetchTrace(TRACE_ID);

    expect(mockedFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Basic dXNlcjpwYXNz' }),
      }),
    );
  });

  it('classifies missing, permanent, and retryable HTTP responses', async () => {
    const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200' });
    mockedFetch.mockResolvedValueOnce(response({}, 404));
    expect(await provider.fetchTrace(TRACE_ID)).toBeNull();

    mockedFetch.mockResolvedValueOnce(response({}, 401));
    await expect(provider.fetchTrace(TRACE_ID)).rejects.toMatchObject({
      statusCode: 401,
      retryable: false,
    });

    mockedFetch.mockResolvedValueOnce(response({}, 503));
    await expect(provider.fetchTrace(TRACE_ID)).rejects.toMatchObject({
      statusCode: 503,
      retryable: true,
    });
  });

  it.each(['private-fragment', 'null', '{}', '{"batches":{}}'])(
    'fails closed on malformed snapshots without exposing their contents',
    async (body) => {
      const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200' });
      mockedFetch.mockResolvedValueOnce(new Response(body));
      const result = provider.fetchTrace(TRACE_ID);
      await expect(result).rejects.toThrow(IncompleteTraceError);
      await expect(result).rejects.toThrow(/^Tempo returned an invalid trace response$/);
    },
  );

  it('rejects oversized trace responses', async () => {
    const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200' });
    mockedFetch.mockResolvedValueOnce(
      new Response('{}', { headers: { 'content-length': '10485761' } }),
    );
    await expect(provider.fetchTrace(TRACE_ID)).rejects.toThrow('maximum response size');
  });

  it('cancels oversized streamed responses before buffering their contents', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(10 * 1024 * 1024 + 1));
      },
      cancel,
    });
    const streamedResponse = new Response(body, { headers: { 'content-length': '1' } });
    mockedFetch.mockResolvedValueOnce(streamedResponse);
    const provider = new TempoProvider({ id: 'tempo', endpoint: 'http://tempo:3200' });

    await expect(provider.fetchTrace(TRACE_ID)).rejects.toThrow('maximum response size');
    expect(cancel).toHaveBeenCalledOnce();
    expect(streamedResponse.body?.locked).toBe(false);
  });
});

import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../src/database';
import { spansTable, tracesTable } from '../../src/database/tables';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { OTLPReceiver, startOTLPReceiver, stopOTLPReceiver } from '../../src/tracing/otlpReceiver';
import { getTraceStore } from '../../src/tracing/store';
import { createDeferred } from '../util/utils';
import { encodeOTLPRequest } from './otlpRequestFixture';
import { holdPort, reservePort } from './receiverPort';

const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const parent = '00f067aa0ba902b7';
const child = '1133557799aabbcc';
const nanos = '1700000000000000000';
const json = 'application/json';
const protobuf = 'application/x-protobuf';
const base64 = (hex: string) => Buffer.from(hex, 'hex').toString('base64');
const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
const span = { traceId, spanId: parent, name: 'request', startTimeUnixNano: nanos };

function traces(spans: object[]) {
  return {
    resourceSpans: [
      {
        resource: { attributes: [attr('service.name', 'cart'), attr('service.version', '2')] },
        scopeSpans: [{ scope: { name: 'tracer', version: '1' }, spans }],
      },
    ],
  };
}

let receiver: OTLPReceiver;
let evaluationId: string;
const store = getTraceStore();
const createTrace = (id = traceId, metadata?: Record<string, unknown>) =>
  store.createTrace({ evaluationId, testCaseId: 'case', traceId: id, metadata });
const link = (id = evaluationId) => [attr('evaluation.id', id), attr('test.case.id', 'case')];
// Read the raw fields so read-time sanitization cannot conceal an ingest-time leak.
const stored = (id = traceId) => store.getSpans(id, { sanitizeAttributes: false });
const postTraces = (data: string | object, type = json) =>
  request(receiver.getApp()).post('/v1/traces').set('Content-Type', type).send(data);

beforeAll(async () => {
  await runDbMigrations();
  evaluationId = (await Eval.create({}, [])).id;
});
beforeEach(async () => {
  const db = await getDb();
  await db.delete(spansTable).run();
  await db.delete(tracesTable).run();
  receiver = new OTLPReceiver();
});
afterEach(() => vi.restoreAllMocks());

it('reports health and available ingestion formats', async () => {
  const app = request(receiver.getApp());
  await app.get('/health').expect(200, { status: 'ok' });
  await app.get('/v1/traces').expect(200, {
    service: 'promptfoo-otlp-receiver',
    version: '1.0.0',
    supported_formats: ['json', 'protobuf'],
  });
});

// Captured from @opentelemetry/otlp-transformer 0.300.0 ProtobufTraceSerializer
// with SDK 3 spans. Independent of the .proto files loaded by our encoder and decoder.
const wire = Buffer.from(
  'CsICCjIKFgoMc2VydmljZS5uYW1lEgYKBGNhcnQKFgoPc2VydmljZS52ZXJzaW9uEgMKATIQABKLAgoJ' +
    'CgR3aXJlEgExErQBChAAESIzRFVmd4iZqrvM3e7/EgiId2ZVRDMiESIIESIzRFVmd4gqBmxvb2t1cDAD' +
    'OciUNXcAAAAAQSxf0LIAAAAASg4KBXF1ZXJ5EgUKA3RlYUoLCgVjb3VudBICGARKEgoFcHJpY2USCSEA' +
    'AAAAAAAKQEoLCgV2YWxpZBICEAFKFAoEdGFncxIMKgoKAwoBYQoDCgFiUABgAHAAehASDG91dCBvZiBz' +
    'dG9jaxgChQEBAQAAEkcKEAARIjNEVWZ3iJmqu8zd7v8SCBEiM0RVZneIKgVvcmRlcjABOWTKmjsAAAAA' +
    'QZApa+4AAAAAUABgAHAAegIYAIUBAQEAAA==',
  'base64',
);

it('persists the linked spans in an independent SDK protobuf export', async () => {
  const trace = '00112233445566778899aabbccddeeff';
  await createTrace(trace);
  await postTraces(wire, protobuf).expect(200);
  expect(await stored(trace)).toMatchObject([
    {
      spanId: '1122334455667788',
      parentSpanId: undefined,
      name: 'order',
      startTime: 1000.0001,
      endTime: 4000.0004,
    },
    {
      spanId: '8877665544332211',
      parentSpanId: '1122334455667788',
      name: 'lookup',
      startTime: 2000.0002,
      endTime: 3000.0003,
      statusCode: 2,
      statusMessage: 'out of stock',
      attributes: {
        'service.name': 'cart',
        'service.version': '2',
        'otel.scope.name': 'wire',
        'otel.scope.version': '1',
        'otel.span.kind_code': 3,
        query: 'tea',
        count: 4,
        price: 3.25,
        valid: true,
        tags: ['a', 'b'],
      },
    },
  ]);
});

describe('span events', () => {
  async function send(events: unknown, type = json, start = nanos, end = '1700000000000750000') {
    const batch = traces([
      {
        ...span,
        attributes: link(),
        traceId: base64(traceId),
        spanId: base64(parent),
        startTimeUnixNano: start,
        endTimeUnixNano: end,
        events,
      },
    ]);
    await postTraces(type === protobuf ? encodeOTLPRequest(batch) : batch, type).expect(200);
    return (await stored())[0];
  }

  it.each(
    [
      {},
      [null],
      [{ name: 'event', timeUnixNano: 'invalid' }],
      [{ name: 'event', timeUnixNano: '1e-1' }],
      [{ name: 'event', attributes: {} }],
      [{ name: 'event', attributes: [null] }],
    ].map((events) => ({ events })),
  )('rejects malformed event data: $events', async ({ events }) => {
    await createTrace();
    await postTraces(traces([{ ...span, events }])).expect(400);
    expect(await stored()).toEqual([]);
  });

  it.each([json, protobuf])(
    'retains event timing, binary values and optional fields in %s',
    async (type) => {
      const bytes = Buffer.from('ordinary event bytes').toString('base64');
      const result = await send(
        [
          {
            name: 'guardrail decision',
            timeUnixNano: '1700000000500000000',
            attributes: [attr('guardrails.decision', 'blocked')],
          },
          { name: 'precise', timeUnixNano: '1700000000000350000' },
          { name: 'fallback' },
          { name: 'bytes', attributes: [{ key: 'detail', value: { bytesValue: bytes } }] },
          { name: 'unset', timeUnixNano: null, attributes: null },
          {
            name: 'optional values',
            attributes: [
              { key: 'omitted' },
              { key: 'null', value: null },
              { key: 'empty', value: {} },
              { key: 'ready', value: { boolValue: false } },
              { key: 'count', value: { intValue: '0' } },
              {
                key: 'nonfinite',
                value: { doubleValue: type === protobuf ? Infinity : 'Infinity' },
              },
            ],
          },
        ],
        type,
        '1700000000000250000',
      );
      expect(result.startTime).toBe(1700000000000.25);
      expect(result.endTime).toBe(1700000000000.75);
      expect(result.events).toEqual([
        {
          name: 'guardrail decision',
          timestamp: 1700000000500,
          attributes: { 'guardrails.decision': 'blocked' },
        },
        { name: 'precise', timestamp: 1700000000000.35, attributes: {} },
        { name: 'fallback', timestamp: result.startTime, attributes: {} },
        { name: 'bytes', timestamp: result.startTime, attributes: { detail: bytes } },
        { name: 'unset', timestamp: result.startTime, attributes: {} },
        {
          name: 'optional values',
          timestamp: result.startTime,
          attributes: { empty: null, ready: false, count: 0, nonfinite: 'Infinity' },
        },
      ]);
    },
  );

  it.each([
    ['1.70000000000025e18', '1.70000000000075e18'],
    ['17000000000002500000e-1', '17000000000007500000e-1'],
  ])('accepts integer exponent-form timestamps: %s', async (start, end) => {
    const result = await send(
      [
        { name: 'exponent', timeUnixNano: start },
        { name: 'zero', timeUnixNano: '0e+10' },
      ],
      json,
      start,
      end,
    );
    expect(result).toMatchObject({
      startTime: 1700000000000.25,
      endTime: 1700000000000.75,
      events: [
        { name: 'exponent', timestamp: 1700000000000.25 },
        { name: 'zero', timestamp: 1700000000000.25 },
      ],
    });
  });

  it.each([json, protobuf])(
    'applies configured redaction to nested values and scalar echoes in %s',
    async (type) => {
      receiver.setRedactAttributes(['private_marker']);
      const values = [
        { intValue: '123456' },
        { intValue: '0' },
        { doubleValue: 1.5 },
        { boolValue: false },
      ];
      const result = await send(
        [
          ...values.map((value) => ({
            name: String(Object.values(value)[0]),
            attributes: [{ key: 'private_marker', value }],
          })),
          {
            name: 'fixture-private-value',
            attributes: [
              {
                key: 'arguments',
                value: {
                  kvlistValue: { values: [attr('private_marker', 'fixture-private-value')] },
                },
              },
            ],
          },
          { name: 'ordinary event', attributes: [{ key: 'count', value: { intValue: '7' } }] },
        ],
        type,
      );
      expect(result.events).toEqual([
        ...values.map(() => ({
          name: '[REDACTED]',
          timestamp: 1700000000000,
          attributes: { private_marker: '[REDACTED]' },
        })),
        {
          name: '[REDACTED]',
          timestamp: 1700000000000,
          attributes: { arguments: { private_marker: '[REDACTED]' } },
        },
        { name: 'ordinary event', timestamp: 1700000000000, attributes: { count: 7 } },
      ]);
    },
  );

  it.each([
    [json, false],
    [protobuf, false],
    [json, true],
    [protobuf, true],
  ] as const)('retains exact int64 values in %s before redaction: %s', async (type, redact) => {
    if (redact) {
      receiver.setRedactAttributes(['private_marker']);
    }
    const values = ['9223372036854775807', '-9223372036854775808'];
    const result = await send(
      values.map((value) => ({
        name: value,
        attributes: [
          { key: 'private_marker', value: { intValue: value } },
          { key: 'count', value: { intValue: '42' } },
        ],
      })),
      type,
    );
    expect(result.events).toEqual(
      values.map((value) => ({
        name: redact ? '[REDACTED]' : value,
        timestamp: 1700000000000,
        attributes: { private_marker: redact ? '[REDACTED]' : value, count: 42 },
      })),
    );
  });
});

describe('trace ingestion', () => {
  it.each(['application/json; charset=utf-8', protobuf])(
    'links and stores a batch sent as %s',
    async (type) => {
      const other = 'abcdef0123456789abcdef0123456789';
      await createTrace(other);
      const batch = traces([
        {
          ...span,
          traceId: base64(traceId),
          spanId: base64(parent),
          attributes: link(),
          status: { code: 0, message: 'pending' },
        },
        { ...span, traceId: base64(other), spanId: base64(parent), name: 'unrelated' },
        {
          traceId: base64(traceId),
          spanId: base64(child),
          parentSpanId: base64(parent),
          name: 'lookup',
          kind: 3,
          startTimeUnixNano: '1700000001000000000',
          endTimeUnixNano: '1700000002000000000',
          attributes: [
            attr('method', 'POST'),
            { key: 'count', value: { intValue: '42' } },
            { key: 'price', value: { doubleValue: 3.25 } },
            { key: 'valid', value: { boolValue: false } },
            {
              key: 'payload',
              value: { arrayValue: { values: [{ stringValue: 'a' }, { bytesValue: 'AP8=' }, {}] } },
            },
            { key: 'map', value: { kvlistValue: { values: [attr('ref', 'sale')] } } },
          ],
          status: { code: 1, message: 'ok' },
        },
      ]);
      const data = type === protobuf ? encodeOTLPRequest(batch) : batch;
      await postTraces(data, type).expect(200, { partialSuccess: {} });
      expect(await store.getTrace(traceId)).toMatchObject({ evaluationId, testCaseId: 'case' });
      expect(await stored()).toMatchObject([
        {
          spanId: parent,
          name: 'request',
          parentSpanId: undefined,
          statusCode: 0,
          statusMessage: 'pending',
        },
        {
          spanId: child,
          parentSpanId: parent,
          name: 'lookup',
          startTime: 1700000001000,
          endTime: 1700000002000,
          statusCode: 1,
          statusMessage: 'ok',
          attributes: {
            'service.name': 'cart',
            'service.version': '2',
            'otel.scope.name': 'tracer',
            'otel.scope.version': '1',
            'otel.span.kind': 'client',
            'otel.span.kind_code': 3,
            method: 'POST',
            count: 42,
            price: 3.25,
            valid: false,
            payload: ['a', 'AP8=', null],
            map: { ref: 'sale' },
          },
        },
      ]);
      expect(await stored(other)).toMatchObject([{ spanId: parent, name: 'unrelated' }]);
    },
  );

  it('drops unlinked spans and stores the same request after trace creation (#9132)', async () => {
    const create = vi.spyOn(store, 'createTrace');
    const data = traces([span]);
    await postTraces(data).expect(200);
    expect(create).not.toHaveBeenCalled();
    expect(await store.getTrace(traceId)).toBeNull();
    expect(await stored()).toEqual([]);

    await createTrace();
    await postTraces(data).expect(200);
    expect(await stored()).toMatchObject([{ spanId: parent, name: 'request' }]);
  });

  it('rejects unsupported formats before parsing or persisting', async () => {
    const batch = traces([
      { ...span, traceId: base64(traceId), spanId: base64(parent), attributes: link() },
    ]);
    const error = { error: 'Unsupported content type' };
    const create = vi.spyOn(store, 'createTrace');
    const write = vi.spyOn(store, 'addSpans');
    await postTraces('text', 'text/plain').expect(415, error);
    receiver = new OTLPReceiver({ acceptFormats: ['protobuf'] });
    await postTraces(batch).expect(415, error);
    await postTraces('{ invalid json').expect(415, error);
    receiver = new OTLPReceiver({ acceptFormats: ['json'] });
    await postTraces(encodeOTLPRequest(batch), protobuf).expect(415, error);
    expect(create).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON and overflowing protobuf lengths without writing', async () => {
    const create = vi.spyOn(store, 'createTrace');
    const write = vi.spyOn(store, 'addSpans');
    await postTraces('{ invalid json').expect(400);
    // resourceSpans length 2^32 used to wrap to zero (#11908).
    const overflow = Buffer.from([0x0a, 0x80, 0x80, 0x80, 0x80, 0x10]);
    const response = await postTraces(overflow, protobuf).expect(400);
    expect(response.body.error).toMatch(/invalid protobuf/i);
    expect(create).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('returns a generic error when storing spans fails', async () => {
    await createTrace();
    vi.spyOn(store, 'addSpans').mockRejectedValueOnce(new Error('internal database detail'));
    await postTraces(traces([span])).expect(500, { error: 'Internal server error' });
  });
});

describe('redaction before storage', () => {
  it.each([json, protobuf])('omits protected data from %s request diagnostics', async (type) => {
    await createTrace(traceId, { otlpHttpRedactAttributes: ['private'] });
    const debug = vi.spyOn(logger, 'debug');
    const name = 'fixture-echo';
    const attributes = [attr('private.body', 'fixture-body'), attr('private.name', name)];
    const batch = traces([
      { ...span, traceId: base64(traceId), spanId: base64(parent), name, attributes },
    ]);
    await postTraces(type === protobuf ? encodeOTLPRequest(batch) : batch, type).expect(200);
    expect(await stored()).toMatchObject([{ name: '[REDACTED]' }]);
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(/fixture-(body|echo)/);
  });

  it('applies case-insensitive patterns recursively and scrubs echoed values', async () => {
    receiver = new OTLPReceiver({
      redactAttributes: ['password', 'authorization', 'tool.arguments', 'secret'],
    });
    const nested = {
      kvlistValue: { values: [attr('user.password', 'nested-pw'), attr('safe', 'visible')] },
    };
    const attributes = [
      ...link(),
      attr('AUTHORIZATION', 'bearer value'),
      attr('http.password', 'pw'),
      attr('tool.arguments', 'sensitive'),
      attr('tool.result', 'ok'),
      { key: 'request.context', value: nested },
      { key: 'history', value: { arrayValue: { values: [nested] } } },
      { key: 'secret.config', value: nested },
      { key: 'secret.list', value: { arrayValue: { values: [{ stringValue: 'visible' }] } } },
    ];
    await postTraces(
      traces([{ ...span, attributes, name: 'bearer value', status: { code: 2, message: 'pw' } }]),
    ).expect(200);
    const redacted = '[REDACTED]';
    const safe = { 'user.password': redacted, safe: 'visible' };
    expect(await stored()).toMatchObject([
      {
        name: redacted,
        statusMessage: redacted,
        attributes: {
          AUTHORIZATION: redacted,
          'http.password': redacted,
          'tool.arguments': redacted,
          'tool.result': 'ok',
          'request.context': safe,
          history: [safe],
          'secret.config': redacted,
          'secret.list': redacted,
        },
      },
    ]);
  });

  it('honors a stored policy, including its absence, over receiver and registered policies', async () => {
    receiver = new OTLPReceiver({ redactAttributes: ['authorization'] });
    receiver.registerTracePolicy({ evaluationId, redactAttributes: ['authorization'] });
    const other = 'a'.repeat(32);
    await createTrace(traceId, { otlpHttpRedactAttributes: ['password'] });
    await createTrace(other);
    const attributes = [...link(), attr('AUTHORIZATION', 'visible'), attr('http.password', 'pw')];
    await postTraces(
      traces([
        { ...span, attributes },
        { ...span, traceId: other, attributes },
      ]),
    ).expect(200);
    expect(await stored()).toMatchObject([
      { attributes: { AUTHORIZATION: 'visible', 'http.password': '[REDACTED]' } },
    ]);
    expect(await stored(other)).toMatchObject([
      { attributes: { AUTHORIZATION: 'visible', 'http.password': 'pw' } },
    ]);
  });

  it('restores startup defaults for new traces after deregistering an empty policy', async () => {
    receiver = new OTLPReceiver({
      redactAttributes: ['authorization'],
      commandToolNames: ['bash', 'shell'],
    });
    receiver.registerTracePolicy({ evaluationId });
    const attributes = [...link(), attr('AUTHORIZATION', 'value')];
    await postTraces(traces([{ ...span, attributes }])).expect(200);
    expect(await store.getTraceMetadata(traceId)).toEqual({});
    expect(await stored()).toMatchObject([{ attributes: { AUTHORIZATION: 'value' } }]);

    receiver.deregisterTracePolicy(evaluationId);
    const other = 'b'.repeat(32);
    await postTraces(traces([{ ...span, traceId: other, attributes }])).expect(200);
    expect(await store.getTraceMetadata(other)).toEqual({
      commandToolNames: ['bash', 'shell'],
      otlpHttpRedactAttributes: ['authorization'],
    });
    expect(await stored(other)).toMatchObject([{ attributes: { AUTHORIZATION: '[REDACTED]' } }]);
  });

  it('applies the registered policy to a span whose trace appears during ingestion', async () => {
    receiver = new OTLPReceiver({ redactAttributes: ['default'] });
    receiver.registerTracePolicy({ evaluationId, redactAttributes: ['private'] });
    // Simulate the evaluator inserting its trace between receiver metadata lookup and span insertion.
    const read = store.getTraceMetadata.bind(store);
    vi.spyOn(store, 'getTraceMetadata').mockImplementationOnce(async (id) => {
      const result = await read(id);
      await createTrace(id);
      return result;
    });
    const attributes = [
      attr('evaluation.id', evaluationId),
      attr('private', 'hidden'),
      attr('default', 'visible'),
    ];
    await postTraces(traces([{ ...span, attributes }])).expect(200);
    expect(await stored()).toMatchObject([
      { attributes: { private: '[REDACTED]', default: 'visible' } },
    ]);
  });
});

const host = '127.0.0.1';
const endpoint = (port: number) => request('http://' + host + ':' + port);

describe('singleton startup recovery', () => {
  afterEach(() => stopOTLPReceiver());

  it('shares and reports the assigned port while independent receivers bind distinct ports', async () => {
    const other = new OTLPReceiver({ acceptFormats: ['json'] });
    try {
      const [port, sharedPort, otherPort] = await Promise.all([
        startOTLPReceiver(0, host, ['json']),
        startOTLPReceiver(4319, host, ['protobuf']),
        other.listen(0, host),
      ]);
      expect(port).toBeGreaterThan(0);
      expect(otherPort).toBeGreaterThan(0);
      expect(port).not.toBe(otherPort);
      expect(sharedPort).toBe(port);
      expect(await startOTLPReceiver(4320, host, ['protobuf'])).toBe(port);
      const status = await endpoint(port).get('/debug/status').expect(200);
      expect(status.body.port).toBe(port);
    } finally {
      await other.stop();
    }
  });

  it('starts after an idle stop and shares the first endpoint and formats with a concurrent caller', async () => {
    const blocked = await holdPort();
    const port = await reservePort();
    const app = endpoint(port);
    try {
      const stop = stopOTLPReceiver();
      const starts = Promise.allSettled([
        startOTLPReceiver(port, host, ['json']),
        startOTLPReceiver(blocked.port, host, ['protobuf']),
      ]);
      await stop;
      await vi.waitFor(() => app.get('/health').expect(200));
      expect(await starts).toMatchObject([{ status: 'fulfilled' }, { status: 'fulfilled' }]);
    } finally {
      await blocked.release();
    }
    const info = await app.get('/v1/traces').expect(200);
    expect(info.body.supported_formats).toEqual(['json']);
    await app.post('/v1/traces').send({ resourceSpans: [] }).expect(200);
    await app.post('/v1/traces').set('Content-Type', protobuf).send(Buffer.alloc(0)).expect(415);
  });

  it.each([
    { operations: ['stop', 'start'], running: true },
    { operations: ['start', 'stop'], running: false },
    { operations: ['start', 'stop', 'start'], running: true },
    { operations: ['stop', 'start', 'stop', 'start', 'stop'], running: false },
  ])('waits for shutdown and applies $operations in order', async ({ operations, running }) => {
    const port = await reservePort();
    await startOTLPReceiver(port, host, ['json']);
    const next = await reservePort();
    const gate = createDeferred<void>();
    const stop = OTLPReceiver.prototype.stop;
    vi.spyOn(OTLPReceiver.prototype, 'stop').mockImplementationOnce(async function (
      this: OTLPReceiver,
    ) {
      await gate.promise;
      await stop.call(this);
    });
    let completed = false;
    const first = stopOTLPReceiver();
    const pending = operations.map((operation) => {
      const action =
        operation === 'stop' ? stopOTLPReceiver() : startOTLPReceiver(next, host, ['protobuf']);
      return action.then(() => {
        completed = true;
      });
    });
    const all = Promise.allSettled([first, ...pending]);
    try {
      await endpoint(port).get('/health').expect(200);
      expect(completed).toBe(false);
    } finally {
      gate.resolve();
      await all;
    }
    for (const result of await all) {
      expect(result.status).toBe('fulfilled');
    }
    await reservePort(port);
    if (running) {
      const app = endpoint(next);
      const info = await app.get('/v1/traces').expect(200);
      expect(info.body.supported_formats).toEqual(['protobuf']);
      await app.post('/v1/traces').set('Content-Type', protobuf).send(Buffer.alloc(0)).expect(200);
    } else {
      await reservePort(next);
    }
  });

  it('rejects concurrent starts on bind failure, then reuses the released port with new formats', async () => {
    const blocked = await holdPort();
    const { port } = blocked;
    try {
      const results = await Promise.allSettled([
        startOTLPReceiver(port, host, ['json']),
        startOTLPReceiver(0, host, ['protobuf']),
      ]);
      for (const result of results) {
        expect(result).toMatchObject({ status: 'rejected', reason: { code: 'EADDRINUSE' } });
      }
    } finally {
      await blocked.release();
    }
    await startOTLPReceiver(port, host, ['protobuf']);
    const info = await endpoint(port).get('/v1/traces').expect(200);
    expect(info.body.supported_formats).toEqual(['protobuf']);
    await stopOTLPReceiver();
    await reservePort(port);
  });

  it('preserves startup fallback policy while registering later evaluation policies', async () => {
    const first = evaluationId;
    const second = (await Eval.create({}, [])).id;
    const unregistered = (await Eval.create({}, [])).id;
    const fallback = { commandToolNames: ['bash'], redactAttributes: ['authorization'] };
    const later = { commandToolNames: ['shell'], redactAttributes: ['cookie'] };
    const port = await reservePort();
    await startOTLPReceiver(port, host, ['json'], {
      ...fallback,
      tracePolicy: {
        evaluationId: first,
        commandToolNames: ['terminal'],
        redactAttributes: ['password'],
      },
    });
    await startOTLPReceiver(port, host, ['json'], {
      ...later,
      tracePolicy: { evaluationId: second, ...later },
    });
    const cases = [
      { id: first, trace: '1'.repeat(32), tool: 'terminal', key: 'password' },
      { id: second, trace: '2'.repeat(32), tool: 'shell', key: 'cookie' },
      { id: unregistered, trace: '3'.repeat(32), tool: 'bash', key: 'authorization' },
    ];
    const values = {
      authorization: 'auth value',
      cookie: 'cookie value',
      password: 'password value',
    };
    const common = Object.entries(values).map(([key, value]) => attr(key, value));
    await endpoint(port)
      .post('/v1/traces')
      .send(
        traces(
          cases.map(({ id, trace }) => ({
            ...span,
            traceId: trace,
            attributes: [...link(id), ...common],
          })),
        ),
      )
      .expect(200);
    for (const { id, trace, tool, key } of cases) {
      expect(await store.getTrace(trace)).toMatchObject({
        evaluationId: id,
        testCaseId: 'case',
        metadata: { commandToolNames: [tool], otlpHttpRedactAttributes: [key] },
      });
      expect(await stored(trace)).toMatchObject([
        { attributes: { ...values, [key]: '[REDACTED]' } },
      ]);
    }
  });
});

describe('log ingestion', () => {
  const claude = 'com.anthropic.claude_code';
  const log = { timeUnixNano: nanos, traceId, spanId: parent };
  const event = (name: string) => ({ ...log, attributes: [attr('event.name', name)] });
  const resource = (
    records: object[],
    attributes = [attr('service.name', 'claude-agent-sdk')],
    scope = claude,
  ) => ({
    resource: { attributes },
    scopeLogs: [{ scope: { name: scope, version: '1' }, logRecords: records }],
  });
  const postBatch = (...resourceLogs: ReturnType<typeof resource>[]) =>
    request(receiver.getApp()).post('/v1/logs').send({ resourceLogs });
  const postLogs = (...args: Parameters<typeof resource>) => postBatch(resource(...args));

  it('links distinct Claude Code events to their inline parent and preserves timing and severity', async () => {
    await createTrace();
    const other = 'b'.repeat(32);
    await createTrace(other);
    await postLogs(
      [
        {
          ...log,
          severityNumber: 16,
          severityText: 'WARN',
          body: { stringValue: 'Tool execution complete' },
          attributes: [
            attr('event.name', 'claude_code.tool.execution'),
            attr('claude_code.event.name', 'ignored'),
            attr('tool_name', 'Bash'),
            { key: 'duration_ms', value: { intValue: '342' } },
          ],
        },
        {
          traceId,
          spanId: parent,
          observedTimeUnixNano: '1700000000100000000',
          severityNumber: 17,
          severityText: 'ERROR',
          body: { stringValue: 'request failed' },
          attributes: [attr('claude_code.event.name', 'claude_code.llm_request')],
        },
      ],
      [
        attr('service.name', 'claude-agent-sdk'),
        attr('promptfoo.trace_id', other),
        attr('promptfoo.parent_span_id', child),
      ],
    ).expect(200);
    const spans = await stored();
    expect(spans).toMatchObject([
      {
        name: 'claude_code.tool.execution',
        parentSpanId: parent,
        startTime: 1700000000000,
        endTime: 1700000000001,
        statusCode: 1,
        statusMessage: undefined,
        attributes: {
          tool_name: 'Bash',
          duration_ms: 342,
          'otel.log.body': 'Tool execution complete',
          'service.name': 'claude-agent-sdk',
          'otel.scope.name': claude,
        },
      },
      {
        name: 'claude_code.llm_request',
        parentSpanId: parent,
        startTime: 1700000000100,
        endTime: 1700000000101,
        statusCode: 1,
        statusMessage: 'ERROR',
        attributes: { 'otel.log.severity_number': 17, 'otel.log.severity_text': 'ERROR' },
      },
    ]);
    for (const item of spans) {
      expect(item.spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(item.spanId).not.toBe(parent);
    }
    expect(await stored(other)).toEqual([]);
  });

  it('links missing and zero log IDs to their own resource and stores unparented events as roots', async () => {
    const other = 'b'.repeat(32);
    const roots = 'c'.repeat(32);
    await createTrace();
    await createTrace(other);
    await createTrace(roots);
    const record = (traceId?: string, spanId?: string) => ({
      ...event('tool_result'),
      traceId,
      spanId,
    });
    const linked = (id: string, span: string) => [
      attr('promptfoo.trace_id', id),
      attr('promptfoo.parent_span_id', span),
    ];
    const zero = [
      record('0'.repeat(32), '0'.repeat(16)),
      record(Buffer.alloc(16).toString('base64'), 'AAAAAAAAAAA='),
    ];
    await postBatch(
      resource([record()], linked(traceId, parent)),
      resource([record('', ''), ...zero], linked(other, child), 'codex_otel'),
      resource(zero.map((log) => ({ ...log, traceId: roots }))),
    ).expect(200);
    expect(await stored()).toMatchObject([{ name: 'tool_result', parentSpanId: parent }]);
    const target = { name: 'tool_result', parentSpanId: child };
    expect(await stored(other)).toMatchObject([target, target, target]);
    expect(await stored(roots)).toMatchObject([
      { parentSpanId: undefined },
      { parentSpanId: undefined },
    ]);
  });

  it('accepts empty batches and writes only the valid event after malformed and internal logs', async () => {
    await createTrace();
    const write = vi.spyOn(store, 'addSpans');
    await postBatch().expect(200);
    await postLogs([
      { ...event('missing'), traceId: undefined },
      { ...event('invalid'), traceId: 'not-a-real-trace-id' },
      { ...log, attributes: [{ key: 'broken' }] },
      event('claude_code.tracing'),
      event('claude_code.tool.execution'),
    ]).expect(200);
    expect(write.mock.calls.map(([id]) => id)).toEqual([traceId]);
    expect(await stored()).toMatchObject([{ name: 'claude_code.tool.execution' }]);
  });

  it('limits fallback names and stored bodies and redacts both under the receiving trace policy', async () => {
    const hidden = 'b'.repeat(32);
    await createTrace();
    await createTrace(hidden, { otlpHttpRedactAttributes: ['otel.log.body'] });
    const short = 'x'.repeat(128);
    const long = 'y'.repeat(129);
    const limit = 'z'.repeat(8192);
    await postLogs([
      ...[short, long, limit, limit + 'z'].map((stringValue, i) => ({
        ...log,
        timeUnixNano: String((i + 1) * 1_000_000),
        body: { stringValue },
      })),
      { ...log, traceId: hidden, body: { stringValue: 'private message' } },
    ]).expect(200);
    expect(await stored()).toMatchObject([
      { name: short, attributes: { 'otel.log.body': short } },
      { name: 'otel.log', attributes: { 'otel.log.body': long } },
      { name: 'otel.log', attributes: { 'otel.log.body': limit } },
      { name: 'otel.log', attributes: { 'otel.log.body': 'z'.repeat(8177) + '... [truncated]' } },
    ]);
    expect(await stored(hidden)).toMatchObject([
      { name: '[REDACTED]', attributes: { 'otel.log.body': '[REDACTED]' } },
    ]);
  });

  it('rejects protobuf logs', async () => {
    await request(receiver.getApp())
      .post('/v1/logs')
      .set('Content-Type', protobuf)
      .send(Buffer.from([0]))
      .expect(415);
  });
});

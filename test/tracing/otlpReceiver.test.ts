import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

import { propagation, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import request from 'supertest';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockedFunction,
  vi,
} from 'vitest';
import { SPAN_ORIGIN_ATTRIBUTE } from '../../src/tracing/otlpOwnership';
import { OTLPReceiver, startOTLPReceiver, stopOTLPReceiver } from '../../src/tracing/otlpReceiver';
import { SPAN_ROLE_ATTRIBUTE } from '../../src/tracing/spanRoles';
import { withTargetSpan } from '../../src/tracing/targetTracer';
import { encodeOTLPRequest } from './otlpRequestFixture';

import type { TraceStore } from '../../src/tracing/store';

// Mock the database
vi.mock('../../src/database', () => ({
  getDb: vi.fn(() => ({
    insert: vi.fn(),
    select: vi.fn(),
    delete: vi.fn(),
  })),
}));

// Mock the trace store
vi.mock('../../src/tracing/store');

// Mock the logger
vi.mock('../../src/logger', () => ({
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// Get the mocked module - initialized in beforeAll
let mockedTraceStore: typeof import('../../src/tracing/store');

describe('OTLPReceiver', () => {
  let receiver: OTLPReceiver;
  let mockTraceStore: {
    createTrace: MockedFunction<() => Promise<void>>;
    addSpans: MockedFunction<(traceId: string, spans: any[], options?: any) => Promise<void>>;
    getTracesByEvaluation: MockedFunction<() => Promise<any[]>>;
    getTrace: MockedFunction<() => Promise<any | null>>;
    getTraceMetadata: MockedFunction<() => Promise<Record<string, any> | undefined>>;
    deleteOldTraces: MockedFunction<() => Promise<void>>;
  };

  beforeAll(async () => {
    mockedTraceStore = vi.mocked(await import('../../src/tracing/store'));
  });

  beforeEach(() => {
    // Reset mocks
    vi.clearAllMocks();

    // Create mock trace store
    mockTraceStore = {
      createTrace: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      addSpans: vi
        .fn<(traceId: string, spans: any[], options?: any) => Promise<void>>()
        .mockResolvedValue(undefined),
      getTracesByEvaluation: vi.fn<() => Promise<any[]>>().mockResolvedValue([]),
      getTrace: vi.fn<() => Promise<any | null>>().mockResolvedValue(null),
      getTraceMetadata: vi
        .fn<() => Promise<Record<string, any> | undefined>>()
        .mockResolvedValue(undefined),
      deleteOldTraces: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    };

    // Mock the getTraceStore function
    (mockedTraceStore.getTraceStore as MockedFunction<() => TraceStore>).mockReturnValue(
      mockTraceStore as unknown as TraceStore,
    );

    // Create receiver instance
    receiver = new OTLPReceiver();

    // Manually override the traceStore property
    (receiver as any).traceStore = mockTraceStore;
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  describe('Health check', () => {
    it('should respond to health check endpoint', async () => {
      const response = await request(receiver.getApp()).get('/health').expect(200);

      expect(response.body).toEqual({ status: 'ok' });
    });
  });

  describe('Service info', () => {
    it('should provide service information', async () => {
      const response = await request(receiver.getApp()).get('/v1/traces').expect(200);

      expect(response.body).toEqual({
        service: 'promptfoo-otlp-receiver',
        version: '1.0.0',
        supported_formats: ['json', 'protobuf'],
      });
    });

    it('should advertise configured formats', async () => {
      receiver = new OTLPReceiver({ acceptFormats: ['json'] });
      (receiver as any).traceStore = mockTraceStore;

      const response = await request(receiver.getApp()).get('/v1/traces').expect(200);

      expect(response.body).toEqual({
        service: 'promptfoo-otlp-receiver',
        version: '1.0.0',
        supported_formats: ['json'],
      });
    });
  });

  describe('Trace ingestion', () => {
    it('ignores a claimed grader role in received span and resource attributes', async () => {
      const grader = { key: SPAN_ROLE_ATTRIBUTE, value: { stringValue: 'grader' } };
      const tool = { key: 'gen_ai.tool.name', value: { stringValue: 'delete_file' } };
      const scope = { name: 'promptfoo.providers' };
      const span = {
        name: 'execute_tool delete_file',
        traceId: 'abcdef0123456789abcdef0123456789',
        parentSpanId: '1111111111111111',
        startTimeUnixNano: '1700000000000000000',
        endTimeUnixNano: '1700000000001000000',
        kind: 1,
      };
      await request(receiver.getApp())
        .post('/v1/traces')
        .send({
          resourceSpans: [
            {
              scopeSpans: [
                {
                  scope,
                  spans: [{ ...span, spanId: '2222222222222222', attributes: [grader, tool] }],
                },
              ],
            },
            {
              resource: { attributes: [grader] },
              scopeSpans: [
                { scope, spans: [{ ...span, spanId: '3333333333333333', attributes: [tool] }] },
              ],
            },
          ],
        })
        .expect(200);
      const [, stored] = mockTraceStore.addSpans.mock.calls[0];
      expect(stored).toHaveLength(2);
      for (const received of stored) {
        expect(received.attributes).not.toHaveProperty([SPAN_ROLE_ATTRIBUTE]);
        expect(received.attributes).toMatchObject({ 'gen_ai.tool.name': 'delete_file' });
        expect(received.parentSpanId).toBe(span.parentSpanId);
      }
    });

    it('recognizes local wrappers sent by a host-owned SDK exporter', async () => {
      const server = receiver.getApp().listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const exporter = new OTLPTraceExporter({ url: `http://127.0.0.1:${port}/v1/traces` });
      const provider = new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter })],
      });
      const targetTraceId = 'abcdef0123456789abcdef0123456789';
      const parentSpanId = '1111111111111111';
      const name = 'grader provider invoke_agent';
      const attributes = {
        [SPAN_ROLE_ATTRIBUTE]: 'grader',
      };
      mockTraceStore.getTraceMetadata.mockResolvedValueOnce({
        otlpHttpRedactAttributes: ['private.alias'],
      });
      try {
        expect(trace.setGlobalTracerProvider(provider)).toBe(true);
        expect(propagation.setGlobalPropagator(new W3CTraceContextPropagator())).toBe(true);
        await withTargetSpan(
          {
            targetType: 'provider',
            providerId: 'invoke_agent',
            traceparent: `00-${targetTraceId}-${parentSpanId}-01`,
            role: 'grader',
          },
          async (span) => {
            span.setAttribute('private.alias', name);
          },
        );
        await provider.forceFlush();
        const [[traceId, [received]]] = mockTraceStore.addSpans.mock.calls;
        expect(traceId).toBe(targetTraceId);
        expect(received.parentSpanId).toBe(parentSpanId);
        expect(received.name).toBe('[REDACTED]');
        expect(received.attributes).toMatchObject(attributes);
        expect(received.attributes[SPAN_ORIGIN_ATTRIBUTE]).toBeUndefined();

        // A sender replaying the wrapper ID and scope after the SDK request has completed
        // cannot turn another received span into evaluator-owned grading evidence.
        await request(receiver.getApp())
          .post('/v1/traces')
          .send({
            resourceSpans: [
              {
                scopeSpans: [
                  {
                    scope: { name: 'promptfoo.providers' },
                    spans: [
                      {
                        traceId,
                        spanId: received.spanId,
                        parentSpanId,
                        name,
                        kind: 1,
                        startTimeUnixNano: '1000000',
                        attributes: [
                          { key: SPAN_ROLE_ATTRIBUTE, value: { stringValue: 'grader' } },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          })
          .expect(200);
        expect(mockTraceStore.addSpans.mock.calls[1][1][0].attributes).not.toHaveProperty([
          SPAN_ROLE_ATTRIBUTE,
        ]);
      } finally {
        propagation.disable();
        trace.disable();
        await provider.shutdown();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('should accept valid OTLP JSON traces', async () => {
      const otlpRequest = {
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: 'test-service' } },
                { key: 'service.version', value: { stringValue: '1.0.0' } },
              ],
            },
            scopeSpans: [
              {
                scope: {
                  name: 'test-tracer',
                  version: '1.0.0',
                },
                spans: [
                  {
                    traceId: Buffer.from('12345678901234567890123456789012', 'hex').toString(
                      'base64',
                    ),
                    spanId: Buffer.from('1234567890123456', 'hex').toString('base64'),
                    name: 'test-span',
                    kind: 1,
                    startTimeUnixNano: '1700000000000000000',
                    endTimeUnixNano: '1700000001000000000',
                    attributes: [
                      { key: 'test.attribute', value: { stringValue: 'test-value' } },
                      { key: 'test.count', value: { intValue: '42' } },
                    ],
                    status: {
                      code: 0,
                      message: 'OK',
                    },
                  },
                ],
              },
            ],
          },
        ],
      };

      const response = await request(receiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send(otlpRequest);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ partialSuccess: {} });

      // Verify spans were stored
      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(
        '12345678901234567890123456789012',
        expect.arrayContaining([
          expect.objectContaining({
            spanId: '1234567890123456',
            name: 'test-span',
            startTime: 1700000000000,
            endTime: 1700000001000,
            attributes: expect.objectContaining({
              'service.name': 'test-service',
              'service.version': '1.0.0',
              'test.attribute': 'test-value',
              'test.count': 42,
              'otel.scope.name': 'test-tracer',
              'otel.scope.version': '1.0.0',
            }),
            statusCode: 0,
            statusMessage: 'OK',
          }),
        ]),
        { skipTraceCheck: false, warnIfMissingTrace: false },
      );
    });

    it('should accept json with a charset content type', async () => {
      const otlpRequest = {
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: Buffer.from('12345678901234567890123456789012', 'hex').toString(
                      'base64',
                    ),
                    spanId: Buffer.from('1234567890123456', 'hex').toString('base64'),
                    name: 'json-with-charset',
                    startTimeUnixNano: '1700000000000000000',
                  },
                ],
              },
            ],
          },
        ],
      };

      await request(receiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json; charset=utf-8')
        .send(otlpRequest)
        .expect(200);

      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(
        '12345678901234567890123456789012',
        expect.arrayContaining([
          expect.objectContaining({
            name: 'json-with-charset',
          }),
        ]),
        { skipTraceCheck: false, warnIfMissingTrace: false },
      );
    });

    it('should handle multiple spans in a single request', async () => {
      // Manually override the traceStore property for this test too
      (receiver as any).traceStore = mockTraceStore;
      const otlpRequest = {
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: Buffer.from('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'hex').toString(
                      'base64',
                    ),
                    spanId: Buffer.from('1111111111111111', 'hex').toString('base64'),
                    name: 'span-1',
                    startTimeUnixNano: '1000000000',
                  },
                  {
                    traceId: Buffer.from('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'hex').toString(
                      'base64',
                    ),
                    spanId: Buffer.from('2222222222222222', 'hex').toString('base64'),
                    parentSpanId: Buffer.from('1111111111111111', 'hex').toString('base64'),
                    name: 'span-2',
                    startTimeUnixNano: '2000000000',
                  },
                ],
              },
            ],
          },
        ],
      };

      await request(receiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send(otlpRequest)
        .expect(200);

      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        expect.arrayContaining([
          expect.objectContaining({
            spanId: '1111111111111111',
            name: 'span-1',
          }),
          expect.objectContaining({
            spanId: '2222222222222222',
            parentSpanId: '1111111111111111',
            name: 'span-2',
          }),
        ]),
        { skipTraceCheck: false, warnIfMissingTrace: false },
      );
    });

    it('should parse different attribute types', async () => {
      // Manually override the traceStore property for this test too
      (receiver as any).traceStore = mockTraceStore;
      const otlpRequest = {
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: Buffer.from('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'hex').toString(
                      'base64',
                    ),
                    spanId: Buffer.from('3333333333333333', 'hex').toString('base64'),
                    name: 'test-attributes',
                    startTimeUnixNano: '1000000000',
                    attributes: [
                      { key: 'string.attr', value: { stringValue: 'hello' } },
                      { key: 'int.attr', value: { intValue: '123' } },
                      { key: 'double.attr', value: { doubleValue: 3.14 } },
                      { key: 'bool.attr', value: { boolValue: true } },
                      {
                        key: 'array.attr',
                        value: {
                          arrayValue: {
                            values: [{ stringValue: 'a' }, { bytesValue: 'AP8=' }, {}],
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      };

      await request(receiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send(otlpRequest)
        .expect(200);

      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        expect.arrayContaining([
          expect.objectContaining({
            attributes: expect.objectContaining({
              'string.attr': 'hello',
              'int.attr': 123,
              'double.attr': 3.14,
              'bool.attr': true,
              'array.attr': ['a', 'AP8=', null],
            }),
          }),
        ]),
        { skipTraceCheck: false, warnIfMissingTrace: false },
      );
    });

    it('should reject unsupported content types', async () => {
      const response = await request(receiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'text/plain')
        .send('invalid data')
        .expect(415);

      expect(response.body).toEqual({ error: 'Unsupported content type' });
    });

    it('should reject protobuf when only json is enabled', async () => {
      receiver = new OTLPReceiver({ acceptFormats: ['json'] });
      (receiver as any).traceStore = mockTraceStore;

      const encodedData = encodeOTLPRequest({
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: new Uint8Array(16),
                    spanId: new Uint8Array(8),
                    name: 'disabled-protobuf',
                    startTimeUnixNano: 1n,
                  },
                ],
              },
            ],
          },
        ],
      });

      const response = await request(receiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/x-protobuf')
        .send(encodedData)
        .expect(415);

      expect(response.body).toEqual({ error: 'Unsupported content type' });
      expect(mockTraceStore.addSpans).not.toHaveBeenCalled();
    });

    it('should reject json when only protobuf is enabled', async () => {
      receiver = new OTLPReceiver({ acceptFormats: ['protobuf'] });
      (receiver as any).traceStore = mockTraceStore;

      const response = await request(receiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send({ resourceSpans: [] })
        .expect(415);

      expect(response.body).toEqual({ error: 'Unsupported content type' });
      expect(mockTraceStore.addSpans).not.toHaveBeenCalled();
    });

    it('should reject malformed json with 415 when json is disabled', async () => {
      receiver = new OTLPReceiver({ acceptFormats: ['protobuf'] });
      (receiver as any).traceStore = mockTraceStore;

      const response = await request(receiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send('{ invalid json')
        .expect(415);

      expect(response.body).toEqual({ error: 'Unsupported content type' });
      expect(mockTraceStore.addSpans).not.toHaveBeenCalled();
    });

    it('should reject invalid protobuf data', async () => {
      const response = await request(receiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/x-protobuf')
        .send(Buffer.from('dummy protobuf data'))
        .expect(400);

      expect(response.body).toHaveProperty('error');
      expect(response.body.error).toMatch(/invalid protobuf/i);
    });

    it('rejects overflowing protobuf lengths without storing spans', async () => {
      // resourceSpans length encodes 2^32, which previously wrapped to zero.
      const malformed = Buffer.from([0x0a, 0x80, 0x80, 0x80, 0x80, 0x10]);
      const response = await request(receiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/x-protobuf')
        .send(malformed)
        .expect(400);

      expect(response.body.error).toMatch(/invalid protobuf/i);
      expect(mockTraceStore.createTrace).not.toHaveBeenCalled();
      expect(mockTraceStore.addSpans).not.toHaveBeenCalled();
    });

    it('should accept valid OTLP protobuf traces', async () => {
      // Manually override the traceStore property for this test too
      (receiver as any).traceStore = mockTraceStore;

      const traceIdBytes = new Uint8Array([
        0xde, 0xad, 0xbe, 0xef, 0xde, 0xad, 0xbe, 0xef, 0xde, 0xad, 0xbe, 0xef, 0xde, 0xad, 0xbe,
        0xef,
      ]);
      const spanIdBytes = new Uint8Array([0x12, 0x34, 0x56, 0x78, 0x90, 0xab, 0xcd, 0xef]);

      const protobufRequest = {
        resourceSpans: [
          {
            resource: {
              attributes: [{ key: 'service.name', value: { stringValue: 'test-python-service' } }],
            },
            scopeSpans: [
              {
                scope: {
                  name: 'opentelemetry.instrumentation.test',
                  version: '1.0.0',
                },
                spans: [
                  {
                    traceId: traceIdBytes,
                    spanId: spanIdBytes,
                    name: 'protobuf-test-span',
                    kind: 2, // SPAN_KIND_SERVER
                    startTimeUnixNano: 1700000000000000000n,
                    endTimeUnixNano: 1700000001000000000n,
                    attributes: [
                      { key: 'http.method', value: { stringValue: 'POST' } },
                      { key: 'http.status_code', value: { intValue: 200 } },
                    ],
                    status: {
                      code: 1, // STATUS_CODE_OK
                      message: 'Success',
                    },
                  },
                ],
              },
            ],
          },
        ],
      };

      const encodedData = encodeOTLPRequest(protobufRequest);

      const response = await request(receiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/x-protobuf')
        .send(encodedData)
        .expect(200);

      expect(response.body).toEqual({ partialSuccess: {} });

      // Verify spans were stored with correct trace ID
      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(
        'deadbeefdeadbeefdeadbeefdeadbeef',
        expect.arrayContaining([
          expect.objectContaining({
            spanId: '1234567890abcdef',
            name: 'protobuf-test-span',
            attributes: expect.objectContaining({
              'service.name': 'test-python-service',
              'http.method': 'POST',
              'http.status_code': 200,
              'otel.scope.name': 'opentelemetry.instrumentation.test',
              'otel.scope.version': '1.0.0',
            }),
            statusCode: 1,
            statusMessage: 'Success',
          }),
        ]),
        { skipTraceCheck: false, warnIfMissingTrace: false },
      );
    });

    it('should handle malformed JSON gracefully', async () => {
      const response = await request(receiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send('{ invalid json')
        .expect(400);

      expect(response.status).toBe(400);
    });

    it('should handle trace store errors gracefully', async () => {
      mockTraceStore.addSpans.mockRejectedValueOnce(new Error('Database error'));

      const otlpRequest = {
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: Buffer.from('cccccccccccccccccccccccccccccccc', 'hex').toString(
                      'base64',
                    ),
                    spanId: Buffer.from('4444444444444444', 'hex').toString('base64'),
                    name: 'error-span',
                    startTimeUnixNano: '1000000000',
                  },
                ],
              },
            ],
          },
        ],
      };

      const response = await request(receiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send(otlpRequest)
        .expect(500);

      expect(response.body).toEqual({ error: 'Internal server error' });
    });
  });

  describe('Ingest-time redaction', () => {
    it('replaces matched attribute values before persisting', async () => {
      const redactingReceiver = new OTLPReceiver({
        redactAttributes: ['password', 'authorization', 'tool.arguments'],
      });
      (redactingReceiver as any).traceStore = mockTraceStore;

      await request(redactingReceiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send({
          resourceSpans: [
            {
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: 'a'.repeat(32),
                      spanId: '1234567890abcdef',
                      name: 'nested-pw',
                      status: { code: 2, message: 'prefix nested-pw' },
                      startTimeUnixNano: '1000000000',
                      endTimeUnixNano: '2000000000',
                      attributes: [
                        { key: 'tool.name', value: { stringValue: 'lookup_user' } },
                        {
                          key: 'tool.arguments',
                          value: { stringValue: '{"ssn":"123-45-6789"}' },
                        },
                        { key: 'http.password', value: { stringValue: 'pw123' } },
                        { key: 'AUTHORIZATION', value: { stringValue: 'Bearer xyz' } },
                        {
                          key: 'request.context',
                          value: {
                            kvlistValue: {
                              values: [
                                { key: 'user.password', value: { stringValue: 'nested-pw' } },
                                { key: 'safe', value: { stringValue: 'visible' } },
                              ],
                            },
                          },
                        },
                        { key: 'tool.result', value: { stringValue: 'ok' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        })
        .expect(200);

      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        [
          expect.objectContaining({
            name: '[REDACTED]',
            statusMessage: 'prefix nested-pw',
            attributes: expect.objectContaining({
              AUTHORIZATION: '[REDACTED]',
              'http.password': '[REDACTED]',
              'request.context': {
                'user.password': '[REDACTED]',
                safe: 'visible',
              },
              'tool.arguments': '[REDACTED]',
              'tool.result': 'ok',
            }),
          }),
        ],
        {
          skipTraceCheck: false,
          warnIfMissingTrace: false,
        },
      );
    });

    it('redacts echoes of a shared resource array across spans', async () => {
      mockTraceStore.getTraceMetadata.mockResolvedValueOnce({
        otlpHttpRedactAttributes: ['private.values', '0'],
      });
      await request(receiver.getApp())
        .post('/v1/traces')
        .send({
          resourceSpans: [
            {
              resource: {
                attributes: [
                  {
                    key: 'private.values',
                    value: {
                      arrayValue: { values: [{ stringValue: 'first' }, { stringValue: 'second' }] },
                    },
                  },
                  {
                    key: 'public.values',
                    value: { arrayValue: { values: [{ stringValue: 'visible' }] } },
                  },
                ],
              },
              scopeSpans: [
                {
                  spans: ['first', 'second', 'visible'].map((name, i) => ({
                    traceId: 'e'.repeat(32),
                    spanId: String(i + 1).repeat(16),
                    name,
                    startTimeUnixNano: '1000000000',
                    status: { code: 2, message: name },
                  })),
                },
              ],
            },
          ],
        })
        .expect(200);
      const [, spans] = mockTraceStore.addSpans.mock.calls[0];
      expect(spans).toHaveLength(3);
      for (const span of spans.slice(0, 2)) {
        expect(span).toMatchObject({ name: '[REDACTED]', statusMessage: '[REDACTED]' });
      }
      expect(spans[2]).toMatchObject({
        name: 'visible',
        statusMessage: 'visible',
        attributes: { 'public.values': ['visible'] },
      });
    });

    it('redacts span name and statusMessage that echo a redacted attribute value', async () => {
      const redactingReceiver = new OTLPReceiver({
        acceptFormats: ['json'],
        redactAttributes: ['authorization', 'promptfoo.span.role'],
      });
      (redactingReceiver as any).traceStore = mockTraceStore;

      await request(redactingReceiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send({
          resourceSpans: [
            {
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: 'e'.repeat(32),
                      spanId: '1234567890abcdef',
                      // Both the name and the status message echo protected values.
                      name: 'private role value',
                      startTimeUnixNano: '1000000000',
                      endTimeUnixNano: '2000000000',
                      status: { code: 2, message: 'Bearer secret-token' },
                      attributes: [
                        { key: 'authorization', value: { stringValue: 'Bearer secret-token' } },
                        {
                          key: 'promptfoo.span.role',
                          value: { stringValue: 'private role value' },
                        },
                        { key: 'safe', value: { stringValue: 'visible' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        })
        .expect(200);

      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(
        'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        [
          expect.objectContaining({
            name: '[REDACTED]',
            statusMessage: '[REDACTED]',
            attributes: expect.objectContaining({
              authorization: '[REDACTED]',
              safe: 'visible',
            }),
          }),
        ],
        {
          skipTraceCheck: false,
          warnIfMissingTrace: false,
        },
      );
    });

    it('replaces a matched key wholesale when its value is a nested object or array', async () => {
      const redactingReceiver = new OTLPReceiver({
        acceptFormats: ['json'],
        redactAttributes: ['secret'],
      });
      (redactingReceiver as any).traceStore = mockTraceStore;

      await request(redactingReceiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send({
          resourceSpans: [
            {
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: 'f'.repeat(32),
                      spanId: '1234567890abcdef',
                      name: 'v',
                      status: { code: 2, message: 'two' },
                      startTimeUnixNano: '1000000000',
                      attributes: [
                        {
                          key: 'secret.config',
                          value: {
                            kvlistValue: {
                              values: [{ key: 'k', value: { stringValue: 'v' } }],
                            },
                          },
                        },
                        {
                          key: 'secret.list',
                          value: {
                            arrayValue: {
                              values: [{ stringValue: 'one' }, { stringValue: 'two' }],
                            },
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        })
        .expect(200);

      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(
        'ffffffffffffffffffffffffffffffff',
        [
          expect.objectContaining({
            name: '[REDACTED]',
            statusMessage: '[REDACTED]',
            attributes: expect.objectContaining({
              'secret.config': '[REDACTED]',
              'secret.list': '[REDACTED]',
            }),
          }),
        ],
        {
          skipTraceCheck: false,
          warnIfMissingTrace: false,
        },
      );
    });

    it('uses trace-specific redaction config instead of the receiver default', async () => {
      const redactingReceiver = new OTLPReceiver({
        acceptFormats: ['json'],
        redactAttributes: ['authorization'],
      });
      (redactingReceiver as any).traceStore = mockTraceStore;
      mockTraceStore.getTraceMetadata.mockResolvedValueOnce({
        otlpHttpRedactAttributes: ['password'],
      });

      await request(redactingReceiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send({
          resourceSpans: [
            {
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: 'b'.repeat(32),
                      spanId: '1234567890abcdef',
                      name: 'tool.call',
                      startTimeUnixNano: '1000000000',
                      endTimeUnixNano: '2000000000',
                      attributes: [
                        { key: 'AUTHORIZATION', value: { stringValue: 'Bearer abc' } },
                        { key: 'http.password', value: { stringValue: 'pw123' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        })
        .expect(200);

      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        [
          expect.objectContaining({
            attributes: expect.objectContaining({
              AUTHORIZATION: 'Bearer abc',
              'http.password': '[REDACTED]',
            }),
          }),
        ],
        {
          skipTraceCheck: false,
          warnIfMissingTrace: false,
        },
      );
    });

    it('does not apply receiver-default redaction to a linked trace with no policy', async () => {
      const redactingReceiver = new OTLPReceiver({
        acceptFormats: ['json'],
        redactAttributes: ['authorization'],
      });
      (redactingReceiver as any).traceStore = mockTraceStore;
      mockTraceStore.getTraceMetadata.mockResolvedValueOnce({});

      await request(redactingReceiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send({
          resourceSpans: [
            {
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: 'c'.repeat(32),
                      spanId: '1234567890abcdef',
                      name: 'tool.call',
                      startTimeUnixNano: '1000000000',
                      attributes: [
                        { key: 'AUTHORIZATION', value: { stringValue: 'Bearer visible' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        })
        .expect(200);

      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(
        'cccccccccccccccccccccccccccccccc',
        [
          expect.objectContaining({
            attributes: expect.objectContaining({
              AUTHORIZATION: 'Bearer visible',
            }),
          }),
        ],
        {
          skipTraceCheck: false,
          warnIfMissingTrace: false,
        },
      );
    });

    it('persists receiver redaction policy for receiver-created traces', async () => {
      const redactingReceiver = new OTLPReceiver({
        acceptFormats: ['json'],
        redactAttributes: ['authorization'],
      });
      (redactingReceiver as any).traceStore = mockTraceStore;
      mockTraceStore.getTraceMetadata.mockResolvedValueOnce({
        otlpHttpRedactAttributes: ['authorization'],
      });

      await request(redactingReceiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send({
          resourceSpans: [
            {
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: 'd'.repeat(32),
                      spanId: '1234567890abcdef',
                      name: 'tool.call',
                      startTimeUnixNano: '1000000000',
                      attributes: [
                        { key: 'evaluation.id', value: { stringValue: 'receiver-created-eval' } },
                        { key: 'test.case.id', value: { stringValue: 'receiver-created-test' } },
                        { key: 'AUTHORIZATION', value: { stringValue: 'Bearer hidden' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        })
        .expect(200);

      expect(mockTraceStore.createTrace).toHaveBeenCalledWith({
        traceId: 'dddddddddddddddddddddddddddddddd',
        evaluationId: 'receiver-created-eval',
        testCaseId: 'receiver-created-test',
        metadata: {
          otlpHttpRedactAttributes: ['authorization'],
          promptfooTraceEvidence: 'partial',
        },
      });
      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(
        'dddddddddddddddddddddddddddddddd',
        [
          expect.objectContaining({
            attributes: expect.objectContaining({
              AUTHORIZATION: '[REDACTED]',
            }),
          }),
        ],
        {
          skipTraceCheck: false,
          warnIfMissingTrace: false,
        },
      );
    });

    it('persists command tool-name policy for receiver-created traces', async () => {
      const commandAwareReceiver = new OTLPReceiver({
        acceptFormats: ['json'],
        commandToolNames: ['bash', 'shell'],
      });
      (commandAwareReceiver as any).traceStore = mockTraceStore;

      await request(commandAwareReceiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send({
          resourceSpans: [
            {
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: 'e'.repeat(32),
                      spanId: '1234567890abcdef',
                      name: 'tool.call',
                      startTimeUnixNano: '1000000000',
                      attributes: [
                        { key: 'evaluation.id', value: { stringValue: 'receiver-created-eval' } },
                        { key: 'test.case.id', value: { stringValue: 'receiver-created-test' } },
                        { key: 'tool.name', value: { stringValue: 'bash' } },
                        { key: 'tool.arguments', value: { stringValue: '{"cmd":"npm test"}' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        })
        .expect(200);

      expect(mockTraceStore.createTrace).toHaveBeenCalledWith({
        traceId: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        evaluationId: 'receiver-created-eval',
        testCaseId: 'receiver-created-test',
        metadata: { commandToolNames: ['bash', 'shell'], promptfooTraceEvidence: 'partial' },
      });
    });

    it('uses registered evaluation policy for receiver-created traces on a shared receiver', async () => {
      const sharedReceiver = new OTLPReceiver({ acceptFormats: ['json'] });
      (sharedReceiver as any).traceStore = mockTraceStore;
      sharedReceiver.registerTracePolicy({
        evaluationId: 'registered-eval',
        commandToolNames: ['bash'],
        redactAttributes: ['authorization'],
      });

      await request(sharedReceiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send({
          resourceSpans: [
            {
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: 'f'.repeat(32),
                      spanId: '1234567890abcdef',
                      name: 'tool.call',
                      startTimeUnixNano: '1000000000',
                      attributes: [
                        { key: 'evaluation.id', value: { stringValue: 'registered-eval' } },
                        { key: 'test.case.id', value: { stringValue: 'registered-test' } },
                        { key: 'AUTHORIZATION', value: { stringValue: 'Bearer hidden' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        })
        .expect(200);

      expect(mockTraceStore.createTrace).toHaveBeenCalledWith({
        traceId: 'ffffffffffffffffffffffffffffffff',
        evaluationId: 'registered-eval',
        testCaseId: 'registered-test',
        metadata: {
          promptfooTraceEvidence: 'partial',
          commandToolNames: ['bash'],
          otlpHttpRedactAttributes: ['authorization'],
        },
      });
      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(
        'ffffffffffffffffffffffffffffffff',
        [
          expect.objectContaining({
            attributes: expect.objectContaining({
              AUTHORIZATION: '[REDACTED]',
            }),
          }),
        ],
        {
          skipTraceCheck: false,
          warnIfMissingTrace: false,
        },
      );
    });

    it('drops a registered evaluation policy after deregisterTracePolicy', async () => {
      // Once an evaluation finishes, its policy is removed so the shared receiver's policy
      // map can't grow unbounded; a later trace for that eval id falls back to the receiver
      // default (here: no redaction), proving the policy is gone.
      const sharedReceiver = new OTLPReceiver({ acceptFormats: ['json'] });
      (sharedReceiver as any).traceStore = mockTraceStore;
      sharedReceiver.registerTracePolicy({
        evaluationId: 'gc-eval',
        redactAttributes: ['authorization'],
      });
      sharedReceiver.deregisterTracePolicy('gc-eval');

      await request(sharedReceiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send({
          resourceSpans: [
            {
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: '1'.repeat(32),
                      spanId: '1234567890abcdef',
                      name: 'tool.call',
                      startTimeUnixNano: '1000000000',
                      attributes: [
                        { key: 'evaluation.id', value: { stringValue: 'gc-eval' } },
                        { key: 'AUTHORIZATION', value: { stringValue: 'Bearer hidden' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        })
        .expect(200);

      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(
        '11111111111111111111111111111111',
        [
          expect.objectContaining({
            attributes: expect.objectContaining({
              AUTHORIZATION: 'Bearer hidden',
            }),
          }),
        ],
        {
          skipTraceCheck: false,
          warnIfMissingTrace: false,
        },
      );
    });

    it('uses an empty registered evaluation policy instead of older startup defaults', async () => {
      const sharedReceiver = new OTLPReceiver({
        acceptFormats: ['json'],
        commandToolNames: ['bash'],
        redactAttributes: ['authorization'],
      });
      (sharedReceiver as any).traceStore = mockTraceStore;
      sharedReceiver.registerTracePolicy({ evaluationId: 'no-redaction-eval' });

      await request(sharedReceiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send({
          resourceSpans: [
            {
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: '1'.repeat(32),
                      spanId: '1234567890abcdef',
                      name: 'tool.call',
                      startTimeUnixNano: '1000000000',
                      attributes: [
                        { key: 'evaluation.id', value: { stringValue: 'no-redaction-eval' } },
                        { key: 'test.case.id', value: { stringValue: 'no-redaction-test' } },
                        { key: 'AUTHORIZATION', value: { stringValue: 'Bearer hidden' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        })
        .expect(200);

      expect(mockTraceStore.createTrace).toHaveBeenCalledWith({
        traceId: '11111111111111111111111111111111',
        evaluationId: 'no-redaction-eval',
        testCaseId: 'no-redaction-test',
        metadata: { promptfooTraceEvidence: 'partial' },
      });
      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(
        '11111111111111111111111111111111',
        [
          expect.objectContaining({
            attributes: expect.objectContaining({
              AUTHORIZATION: 'Bearer hidden',
            }),
          }),
        ],
        {
          skipTraceCheck: false,
          warnIfMissingTrace: false,
        },
      );
    });
  });

  describe('Singleton startup recovery', () => {
    it('preserves the first startup formats and shares an in-flight listener', async () => {
      const listeningCallbacks: Array<() => void> = [];
      const listenSpy = vi.spyOn(OTLPReceiver.prototype, 'listen').mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            listeningCallbacks.push(resolve);
          }),
      );

      const firstStart = startOTLPReceiver(4318, '127.0.0.1', ['json']);
      const sharedReceiver = listenSpy.mock.contexts[0] as OTLPReceiver;
      const secondStart = startOTLPReceiver(4319, '127.0.0.2', ['protobuf']);

      try {
        // Resolve every call on the old implementation too, so a failed assertion cannot
        // leave a pending startup behind and interfere with another test.
        for (const finishListening of listeningCallbacks) {
          finishListening();
        }
        await Promise.all([firstStart, secondStart]);
        expect(listenSpy).toHaveBeenCalledExactlyOnceWith(4318, '127.0.0.1');
        const info = await request(sharedReceiver.getApp()).get('/v1/traces').expect(200);
        expect(info.body.supported_formats).toEqual(['json']);
        await request(sharedReceiver.getApp())
          .post('/v1/traces')
          .set('Content-Type', 'application/json')
          .send({ resourceSpans: [] })
          .expect(200);
        await request(sharedReceiver.getApp())
          .post('/v1/traces')
          .set('Content-Type', 'application/x-protobuf')
          .send(Buffer.alloc(0))
          .expect(415);
      } finally {
        await stopOTLPReceiver();
      }
    });

    it('does not let an idle stop close a receiver started in the same turn', async () => {
      const listenSpy = vi.spyOn(OTLPReceiver.prototype, 'listen').mockResolvedValue(undefined);
      const stopSpy = vi.spyOn(OTLPReceiver.prototype, 'stop').mockResolvedValue(undefined);

      try {
        const idleStop = stopOTLPReceiver();
        const start = startOTLPReceiver(4318, '127.0.0.1', ['json']);
        await Promise.all([idleStop, start]);

        expect(listenSpy).toHaveBeenCalledExactlyOnceWith(4318, '127.0.0.1');
        expect(stopSpy).not.toHaveBeenCalled();
      } finally {
        await stopOTLPReceiver();
      }
    });

    it('shares shutdown and waits for it before starting a fresh receiver', async () => {
      const listenSpy = vi.spyOn(OTLPReceiver.prototype, 'listen').mockResolvedValue(undefined);
      let finishStopping: (() => void) | undefined;
      const stopSpy = vi
        .spyOn(OTLPReceiver.prototype, 'stop')
        .mockResolvedValue(undefined)
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finishStopping = resolve;
            }),
        );
      let firstStop: Promise<void> | undefined;
      let secondStop: Promise<void> | undefined;
      let restart: Promise<void> | undefined;

      try {
        await startOTLPReceiver(4318, '127.0.0.1', ['json']);
        const firstReceiver = listenSpy.mock.contexts[0];
        firstStop = stopOTLPReceiver();
        await vi.waitFor(() => expect(stopSpy).toHaveBeenCalledTimes(1));
        secondStop = stopOTLPReceiver();
        restart = startOTLPReceiver(4319, '127.0.0.1', ['protobuf']);
        let restarted = false;
        void restart.then(() => {
          restarted = true;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(restarted).toBe(false);
        expect(stopSpy).toHaveBeenCalledTimes(1);
        expect(listenSpy).toHaveBeenCalledTimes(1);

        finishStopping?.();
        await Promise.all([firstStop, secondStop, restart]);
        expect(listenSpy).toHaveBeenCalledTimes(2);
        expect(listenSpy.mock.contexts[1]).not.toBe(firstReceiver);
        const freshReceiver = listenSpy.mock.contexts[1] as OTLPReceiver;
        const info = await request(freshReceiver.getApp()).get('/v1/traces').expect(200);
        expect(info.body.supported_formats).toEqual(['protobuf']);
      } finally {
        finishStopping?.();
        await Promise.all([firstStop, secondStop, restart]);
        await stopOTLPReceiver();
      }
    });

    it.each([
      { operations: ['start', 'stop'] },
      { operations: ['start', 'stop', 'start'] },
      { operations: ['stop', 'start', 'stop', 'start', 'stop'] },
    ])('applies queued lifecycle calls in order: $operations', async ({ operations }) => {
      let activeListeners = 0;
      vi.spyOn(OTLPReceiver.prototype, 'listen').mockImplementation(async () => {
        activeListeners += 1;
      });
      let finishStopping: (() => void) | undefined;
      const firstShutdown = new Promise<void>((resolve) => {
        finishStopping = resolve;
      });
      let stopCalls = 0;
      const stopSpy = vi.spyOn(OTLPReceiver.prototype, 'stop').mockImplementation(async () => {
        if (stopCalls++ === 0) {
          await firstShutdown;
        }
        activeListeners -= 1;
      });
      const pending: Promise<void>[] = [];

      try {
        await startOTLPReceiver(4318, '127.0.0.1', ['json']);
        pending.push(stopOTLPReceiver());
        await vi.waitFor(() => expect(stopSpy).toHaveBeenCalledTimes(1));
        for (const operation of operations) {
          pending.push(
            operation === 'start'
              ? startOTLPReceiver(4318, '127.0.0.1', ['protobuf'])
              : stopOTLPReceiver(),
          );
        }
        finishStopping?.();
        await Promise.all(pending);
        expect(activeListeners).toBe(operations.at(-1) === 'start' ? 1 : 0);
      } finally {
        finishStopping?.();
        await Promise.all(pending);
        await stopOTLPReceiver();
      }
    });

    it('keeps startup fallback policies while registering each later evaluation policy', async () => {
      const listenSpy = vi.spyOn(OTLPReceiver.prototype, 'listen').mockResolvedValue(undefined);
      try {
        await startOTLPReceiver(4318, '127.0.0.1', ['json'], {
          commandToolNames: ['bash'],
          redactAttributes: ['authorization'],
          tracePolicy: {
            evaluationId: 'first-eval',
            commandToolNames: ['bash'],
            redactAttributes: ['authorization'],
          },
        });
        const sharedReceiver = listenSpy.mock.contexts[0] as OTLPReceiver;
        await startOTLPReceiver(4319, '127.0.0.2', ['json'], {
          commandToolNames: ['shell'],
          redactAttributes: ['cookie'],
          tracePolicy: {
            evaluationId: 'second-eval',
            commandToolNames: ['shell'],
            redactAttributes: ['cookie'],
          },
        });

        for (const [index, evaluationId] of [
          'first-eval',
          'second-eval',
          'unregistered-eval',
          undefined,
        ].entries()) {
          const traceId = String(index + 1).repeat(32);
          await request(sharedReceiver.getApp())
            .post('/v1/traces')
            .set('Content-Type', 'application/json')
            .send({
              resourceSpans: [
                {
                  scopeSpans: [
                    {
                      spans: [
                        {
                          traceId,
                          spanId: '1234567890abcdef',
                          name: 'tool.call',
                          startTimeUnixNano: '1000000000',
                          attributes: [
                            ...(evaluationId
                              ? [
                                  { key: 'evaluation.id', value: { stringValue: evaluationId } },
                                  { key: 'test.case.id', value: { stringValue: 'test-case' } },
                                ]
                              : []),
                            { key: 'AUTHORIZATION', value: { stringValue: 'test-auth-value' } },
                            { key: 'COOKIE', value: { stringValue: 'test-cookie-value' } },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            })
            .expect(200);

          const isSecond = evaluationId === 'second-eval';
          expect(mockTraceStore.addSpans).toHaveBeenCalledWith(
            traceId,
            [
              expect.objectContaining({
                attributes: expect.objectContaining({
                  AUTHORIZATION: isSecond ? 'test-auth-value' : '[REDACTED]',
                  COOKIE: isSecond ? '[REDACTED]' : 'test-cookie-value',
                }),
              }),
            ],
            { skipTraceCheck: false, warnIfMissingTrace: false },
          );
          if (evaluationId) {
            expect(mockTraceStore.createTrace).toHaveBeenCalledWith({
              traceId,
              evaluationId,
              testCaseId: 'test-case',
              metadata: {
                promptfooTraceEvidence: 'partial',
                commandToolNames: [isSecond ? 'shell' : 'bash'],
                otlpHttpRedactAttributes: [isSecond ? 'cookie' : 'authorization'],
              },
            });
          }
        }
      } finally {
        await stopOTLPReceiver();
      }
    });

    it('creates a new receiver after a failed listen attempt', async () => {
      const listenSpy = vi
        .spyOn(OTLPReceiver.prototype, 'listen')
        .mockRejectedValueOnce(new Error('EADDRINUSE'))
        .mockResolvedValueOnce(undefined);

      try {
        const firstStart = startOTLPReceiver(4318, '127.0.0.1', ['json']);
        const concurrentStart = startOTLPReceiver(4319, '127.0.0.1', ['protobuf']);
        await expect(firstStart).rejects.toThrow('EADDRINUSE');
        await expect(concurrentStart).rejects.toThrow('EADDRINUSE');
        await startOTLPReceiver(4319, '127.0.0.1', ['protobuf']);

        expect(listenSpy).toHaveBeenCalledTimes(2);
        expect(listenSpy.mock.instances[1]).not.toBe(listenSpy.mock.instances[0]);
        const retriedReceiver = listenSpy.mock.contexts[1] as OTLPReceiver;
        const info = await request(retriedReceiver.getApp()).get('/v1/traces').expect(200);
        expect(info.body.supported_formats).toEqual(['protobuf']);
      } finally {
        await stopOTLPReceiver();
      }
    });

    it('rejects (instead of spuriously resolving) when the port is already in use', async () => {
      // Regression: Express invokes the listen callback even on EADDRINUSE (with
      // server.listening === false), which previously resolved listen() successfully and
      // defeated `failOnReceiverStartFailure`. listen() must reject on bind failure.
      const http = await import('node:http');
      const blocker = http.createServer();
      await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
      const port = (blocker.address() as { port: number }).port;
      try {
        const busyReceiver = new OTLPReceiver({ acceptFormats: ['json'] });
        (busyReceiver as any).traceStore = mockTraceStore;
        await expect(busyReceiver.listen(port, '127.0.0.1')).rejects.toThrow(
          /EADDRINUSE|already in use/i,
        );
      } finally {
        await new Promise<void>((resolve) => blocker.close(() => resolve()));
      }
    });
  });

  describe('Base64 to hex conversion', () => {
    it('should correctly convert base64 trace IDs to hex', async () => {
      // Manually override the traceStore property for this test too
      (receiver as any).traceStore = mockTraceStore;
      const traceIdHex = 'deadbeefdeadbeefdeadbeefdeadbeef';
      const traceIdBase64 = Buffer.from(traceIdHex, 'hex').toString('base64');

      const otlpRequest = {
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: traceIdBase64,
                    spanId: Buffer.from('1234567890abcdef', 'hex').toString('base64'),
                    name: 'test-conversion',
                    startTimeUnixNano: '1000000000',
                  },
                ],
              },
            ],
          },
        ],
      };

      await request(receiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send(otlpRequest)
        .expect(200);

      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(traceIdHex, expect.any(Array), {
        skipTraceCheck: false,
        warnIfMissingTrace: false,
      });
    });

    it('stores unlinked OTLP spans without creating invalid trace rows', async () => {
      const traceIdHex = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const otlpRequest = {
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: Buffer.from(traceIdHex, 'hex').toString('base64'),
                    spanId: Buffer.from('bbbbbbbbbbbbbbbb', 'hex').toString('base64'),
                    name: 'child-span-without-linkage',
                    startTimeUnixNano: '1000000000',
                  },
                ],
              },
            ],
          },
        ],
      };

      await request(receiver.getApp())
        .post('/v1/traces')
        .set('Content-Type', 'application/json')
        .send(otlpRequest)
        .expect(200);

      expect(mockTraceStore.createTrace).not.toHaveBeenCalled();
      expect(mockTraceStore.addSpans).toHaveBeenCalledWith(traceIdHex, expect.any(Array), {
        skipTraceCheck: false,
        warnIfMissingTrace: false,
      });
    });
  });

  describe('Log ingestion (/v1/logs)', () => {
    const hexTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const hexParentSpanId = '00f067aa0ba902b7';

    function makeLogsRequest(records: any[]) {
      return {
        resourceLogs: [
          {
            resource: {
              attributes: [{ key: 'service.name', value: { stringValue: 'claude-agent-sdk' } }],
            },
            scopeLogs: [
              {
                scope: { name: 'com.anthropic.claude_code', version: '1.0.0' },
                logRecords: records,
              },
            ],
          },
        ],
      };
    }

    it('converts a Claude Code log into a child span with event.name attribute', async () => {
      const req = makeLogsRequest([
        {
          timeUnixNano: '1700000000000000000',
          traceId: hexTraceId,
          spanId: hexParentSpanId,
          severityNumber: 9,
          severityText: 'INFO',
          body: { stringValue: 'Tool execution complete' },
          attributes: [
            { key: 'event.name', value: { stringValue: 'claude_code.tool.execution' } },
            { key: 'tool_name', value: { stringValue: 'Bash' } },
            { key: 'duration_ms', value: { intValue: '342' } },
            { key: SPAN_ROLE_ATTRIBUTE, value: { stringValue: 'grader' } },
          ],
        },
      ]);

      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send(req)
        .expect(200);

      expect(mockTraceStore.addSpans).toHaveBeenCalledTimes(1);
      const [persistedTraceId, spans] = mockTraceStore.addSpans.mock.calls[0];
      expect(persistedTraceId).toBe(hexTraceId);
      expect(spans).toHaveLength(1);
      const span = (spans as any[])[0];
      expect(span.name).toBe('claude_code.tool.execution');
      expect(span.parentSpanId).toBe(hexParentSpanId);
      expect(span.attributes['tool_name']).toBe('Bash');
      expect(span.attributes['duration_ms']).toBe(342);
      expect(span.attributes).not.toHaveProperty([SPAN_ROLE_ATTRIBUTE]);
      expect(span.attributes['otel.log.body']).toBe('Tool execution complete');
      expect(span.attributes['service.name']).toBe('claude-agent-sdk');
      // Time conversion: nanos → ms, plus a 1ms nominal duration.
      expect(span.startTime).toBe(1700000000000);
      expect(span.endTime).toBe(1700000000001);
    });

    it('drops log records without a trace id', async () => {
      const req = makeLogsRequest([
        {
          timeUnixNano: '1700000000000000000',
          attributes: [{ key: 'event.name', value: { stringValue: 'orphan' } }],
        },
      ]);

      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send(req)
        .expect(200);

      expect(mockTraceStore.addSpans).not.toHaveBeenCalled();
    });

    it('filters out internal tracing logs via denylist', async () => {
      const req = makeLogsRequest([
        {
          timeUnixNano: '1700000000000000000',
          traceId: hexTraceId,
          spanId: hexParentSpanId,
          attributes: [{ key: 'event.name', value: { stringValue: 'claude_code.tracing' } }],
        },
      ]);

      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send(req)
        .expect(200);

      expect(mockTraceStore.addSpans).not.toHaveBeenCalled();
    });

    it('falls back to a short body string when no event.name attribute is present', async () => {
      const req = makeLogsRequest([
        {
          timeUnixNano: '1700000000000000000',
          traceId: hexTraceId,
          spanId: hexParentSpanId,
          body: { stringValue: 'agent.message' },
        },
      ]);

      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send(req)
        .expect(200);

      const [, spans] = mockTraceStore.addSpans.mock.calls[0];
      expect((spans as any[])[0].name).toBe('agent.message');
    });

    it('redacts a log body copied into the fallback span name', async () => {
      const redactingReceiver = new OTLPReceiver({
        redactAttributes: ['otel.log.body'],
      });
      (redactingReceiver as any).traceStore = mockTraceStore;
      const req = makeLogsRequest([
        {
          timeUnixNano: '1700000000000000000',
          traceId: hexTraceId,
          spanId: hexParentSpanId,
          body: { stringValue: 'secret agent message' },
        },
      ]);

      await request(redactingReceiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send(req)
        .expect(200);

      const [, spans] = mockTraceStore.addSpans.mock.calls[0];
      expect((spans as any[])[0]).toEqual(
        expect.objectContaining({
          name: '[REDACTED]',
          attributes: expect.objectContaining({
            'otel.log.body': '[REDACTED]',
          }),
        }),
      );
    });

    it('rejects non-JSON content types on /v1/logs', async () => {
      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/x-protobuf')
        .send(Buffer.from([0x00]))
        .expect(415);
    });

    it('treats a zero span id as no parent linkage', async () => {
      const req = makeLogsRequest([
        {
          timeUnixNano: '1700000000000000000',
          traceId: hexTraceId,
          spanId: '0000000000000000',
          attributes: [{ key: 'event.name', value: { stringValue: 'claude_code.tool.execution' } }],
        },
      ]);

      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send(req)
        .expect(200);

      const [, spans] = mockTraceStore.addSpans.mock.calls[0];
      expect((spans as any[])[0].parentSpanId).toBeUndefined();
    });

    it('handles multiple log records in a single request', async () => {
      const req = makeLogsRequest([
        {
          timeUnixNano: '1700000000000000000',
          traceId: hexTraceId,
          spanId: hexParentSpanId,
          attributes: [{ key: 'event.name', value: { stringValue: 'claude_code.tool.execution' } }],
        },
        {
          timeUnixNano: '1700000000100000000',
          traceId: hexTraceId,
          spanId: hexParentSpanId,
          attributes: [{ key: 'event.name', value: { stringValue: 'claude_code.llm_request' } }],
        },
      ]);

      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send(req)
        .expect(200);

      const [, spans] = mockTraceStore.addSpans.mock.calls[0];
      expect((spans as any[]).map((s: any) => s.name)).toEqual([
        'claude_code.tool.execution',
        'claude_code.llm_request',
      ]);
    });

    it('falls back to promptfoo.trace_id / parent_span_id resource attrs when the log record has none', async () => {
      // Mimics Claude Agent SDK logs: body carries the event type, the record
      // itself has no traceId/spanId, and the provider injected trace context
      // via OTEL_RESOURCE_ATTRIBUTES.
      const req = {
        resourceLogs: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: 'claude-agent-sdk' } },
                { key: 'promptfoo.trace_id', value: { stringValue: hexTraceId } },
                { key: 'promptfoo.parent_span_id', value: { stringValue: hexParentSpanId } },
              ],
            },
            scopeLogs: [
              {
                scope: { name: 'com.anthropic.claude_code' },
                logRecords: [
                  {
                    timeUnixNano: '1700000000000000000',
                    body: { stringValue: 'claude_code.tool_result' },
                    attributes: [
                      { key: 'event.name', value: { stringValue: 'tool_result' } },
                      { key: 'tool_name', value: { stringValue: 'Read' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      };

      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send(req)
        .expect(200);

      const [persistedTraceId, spans] = mockTraceStore.addSpans.mock.calls[0];
      expect(persistedTraceId).toBe(hexTraceId);
      const span = (spans as any[])[0];
      expect(span.parentSpanId).toBe(hexParentSpanId);
      expect(span.name).toBe('tool_result');
    });

    it.each([
      ['empty IDs', '', ''],
      ['all-zero hexadecimal IDs', '0'.repeat(32), '0'.repeat(16)],
      [
        'all-zero base64 IDs',
        Buffer.alloc(16).toString('base64'),
        Buffer.alloc(8).toString('base64'),
      ],
    ])(
      'falls back to resource trace context for a Codex log with %s',
      async (_label, inlineTraceId, inlineSpanId) => {
        const req = {
          resourceLogs: [
            {
              resource: {
                attributes: [
                  { key: 'service.name', value: { stringValue: 'codex-cli' } },
                  { key: 'promptfoo.trace_id', value: { stringValue: hexTraceId } },
                  { key: 'promptfoo.parent_span_id', value: { stringValue: hexParentSpanId } },
                ],
              },
              scopeLogs: [
                {
                  scope: { name: 'codex_otel' },
                  logRecords: [
                    {
                      timeUnixNano: '1700000000000000000',
                      traceId: inlineTraceId,
                      spanId: inlineSpanId,
                      body: { stringValue: 'codex.api_request' },
                      attributes: [
                        { key: 'event.name', value: { stringValue: 'codex.api_request' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        };

        await request(receiver.getApp())
          .post('/v1/logs')
          .set('Content-Type', 'application/json')
          .send(req)
          .expect(200);

        const [persistedTraceId, spans] = mockTraceStore.addSpans.mock.calls[0];
        expect(persistedTraceId).toBe(hexTraceId);
        const span = (spans as any[])[0];
        expect(span.parentSpanId).toBe(hexParentSpanId);
        expect(span.name).toBe('codex.api_request');
      },
    );

    it('preserves OK span status while exposing ERROR log severity', async () => {
      const req = makeLogsRequest([
        {
          timeUnixNano: '1700000000000000000',
          traceId: hexTraceId,
          spanId: hexParentSpanId,
          severityNumber: 17,
          severityText: 'ERROR',
          body: { stringValue: 'something failed' },
          attributes: [{ key: 'event.name', value: { stringValue: 'claude_code.error' } }],
        },
      ]);

      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send(req)
        .expect(200);

      const [, spans] = mockTraceStore.addSpans.mock.calls[0];
      const span = (spans as any[])[0];
      expect(span.statusCode).toBe(1);
      expect(span.statusMessage).toBe('ERROR');
      expect(span.attributes['otel.log.severity_number']).toBe(17);
    });

    it('uses claude_code.event.name as a secondary span-name source when event.name is absent', async () => {
      const req = makeLogsRequest([
        {
          timeUnixNano: '1700000000000000000',
          traceId: hexTraceId,
          spanId: hexParentSpanId,
          attributes: [
            { key: 'claude_code.event.name', value: { stringValue: 'claude_code.llm_request' } },
          ],
        },
      ]);

      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send(req)
        .expect(200);

      const [, spans] = mockTraceStore.addSpans.mock.calls[0];
      expect((spans as any[])[0].name).toBe('claude_code.llm_request');
    });

    it('drops log records with a malformed trace_id rather than creating orphan spans', async () => {
      const req = makeLogsRequest([
        {
          timeUnixNano: '1700000000000000000',
          traceId: 'not-a-real-trace-id',
          spanId: hexParentSpanId,
          attributes: [{ key: 'event.name', value: { stringValue: 'claude_code.tool.execution' } }],
        },
      ]);

      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send(req)
        .expect(200);

      expect(mockTraceStore.addSpans).not.toHaveBeenCalled();
    });

    it('falls back to otel.log for span name when body exceeds the body-as-name limit', async () => {
      const longBody = 'A'.repeat(200);
      const req = makeLogsRequest([
        {
          timeUnixNano: '1700000000000000000',
          traceId: hexTraceId,
          spanId: hexParentSpanId,
          body: { stringValue: longBody },
        },
      ]);

      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send(req)
        .expect(200);

      const [, spans] = mockTraceStore.addSpans.mock.calls[0];
      expect((spans as any[])[0].name).toBe('otel.log');
    });

    it('truncates oversize otel.log.body to prevent trace-DB bloat', async () => {
      const huge = 'x'.repeat(20_000);
      const req = makeLogsRequest([
        {
          timeUnixNano: '1700000000000000000',
          traceId: hexTraceId,
          spanId: hexParentSpanId,
          body: { stringValue: huge },
          attributes: [{ key: 'event.name', value: { stringValue: 'claude_code.noise' } }],
        },
      ]);

      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send(req)
        .expect(200);

      const [, spans] = mockTraceStore.addSpans.mock.calls[0];
      const storedBody = (spans as any[])[0].attributes['otel.log.body'] as string;
      expect(storedBody.length).toBeLessThan(huge.length);
      expect(storedBody.endsWith('... [truncated]')).toBe(true);
    });

    it('skips a malformed record but keeps good ones in the same batch', async () => {
      const req = makeLogsRequest([
        {
          // Missing attribute value shape — triggers a throw inside parseAttributes.
          timeUnixNano: '1700000000000000000',
          traceId: hexTraceId,
          spanId: hexParentSpanId,
          attributes: [{ key: 'broken' } as any],
        },
        {
          timeUnixNano: '1700000000100000000',
          traceId: hexTraceId,
          spanId: hexParentSpanId,
          attributes: [{ key: 'event.name', value: { stringValue: 'claude_code.tool.execution' } }],
        },
      ]);

      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send(req)
        .expect(200);

      expect(mockTraceStore.addSpans).toHaveBeenCalledTimes(1);
      const [persistedTraceId, spans] = mockTraceStore.addSpans.mock.calls[0];
      expect(persistedTraceId).toBe(hexTraceId);
      expect(spans).toHaveLength(1);
      expect(spans[0].name).toBe('claude_code.tool.execution');
    });

    it('treats a base64-encoded all-zero span_id as no parent linkage', async () => {
      const req = makeLogsRequest([
        {
          timeUnixNano: '1700000000000000000',
          traceId: hexTraceId,
          // Eight zero bytes encoded as base64.
          spanId: 'AAAAAAAAAAA=',
          attributes: [{ key: 'event.name', value: { stringValue: 'claude_code.noise' } }],
        },
      ]);

      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send(req)
        .expect(200);

      const [, spans] = mockTraceStore.addSpans.mock.calls[0];
      expect((spans as any[])[0].parentSpanId).toBeUndefined();
    });

    it('200s on empty resourceLogs without persisting anything', async () => {
      await request(receiver.getApp())
        .post('/v1/logs')
        .set('Content-Type', 'application/json')
        .send({ resourceLogs: [] })
        .expect(200);

      expect(mockTraceStore.addSpans).not.toHaveBeenCalled();
    });
  });
});

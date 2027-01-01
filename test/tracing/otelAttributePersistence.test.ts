import { createServer } from 'node:http';

import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { beforeAll, expect, it, onTestFinished } from 'vitest';
import { getDb } from '../../src/database';
import { spansTable } from '../../src/database/tables';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { LocalSpanExporter } from '../../src/tracing/localSpanExporter';
import { OTLPReceiver } from '../../src/tracing/otlpReceiver';
import { getTraceStore } from '../../src/tracing/store';
import { listen } from '../providers/http/receiver';
import { encodeOTLPRequest } from './otlpRequestFixture';
import type { ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';

beforeAll(() => runDbMigrations());

const exportSpans = (exporter: SpanExporter, spans: ReadableSpan[]) =>
  new Promise<ExportResult>((resolve) => exporter.export(spans, resolve));

it.each([
  ['json', false],
  ['local', false],
  ['protobuf', false],
  ['json', true],
  ['local', true],
  ['protobuf', true],
] as const)('preserves numeric attributes via %s (in-memory=%s)', async (transport, memory) => {
  const evaluation = await Eval.create({}, []);
  const store = getTraceStore();
  if (memory) {
    onTestFinished(store.beginInMemoryEvaluation(evaluation));
  }
  const capture = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter: capture })],
  });
  onTestFinished(() => provider.shutdown());
  const tracer = provider.getTracer('attribute-parity');
  const parent = tracer.startSpan('parent');
  const attributes = {
    'evaluation.id': evaluation.id,
    'test.case.id': 'numeric-case',
    finite: 3.25,
    integer: 42,
    unsafeInteger: Number.MAX_SAFE_INTEGER + 1,
    nan: NaN,
    positive: Infinity,
    negative: -Infinity,
    values: [NaN, Infinity, -Infinity, 3.25],
    nested: { value: NaN, bytes: new Uint8Array([0, 255]) },
    authorization: 'test-credential',
    'url.full': 'https://user:pass@example.org/path?token=private&region=us',
  };
  const child = tracer.startSpan(
    'numeric-child',
    { attributes },
    trace.setSpan(ROOT_CONTEXT, parent),
  );
  child.end();
  parent.end();
  await provider.forceFlush();
  const batch = capture.getFinishedSpans().filter((span) => span.name === 'numeric-child');
  expect(batch).toHaveLength(1);
  const { traceId, spanId } = child.spanContext();
  await store.createTrace({ traceId, evaluationId: evaluation.id, testCaseId: 'numeric-case' });
  const receiver = new OTLPReceiver();
  if (transport === 'local') {
    expect((await exportSpans(new LocalSpanExporter(), batch)).code).toBe(ExportResultCode.SUCCESS);
  } else if (transport === 'json') {
    const bodies: Buffer[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => bodies.push(Buffer.concat(chunks)));
      receiver.getApp()(req, res);
    });
    const origin = await listen(server);
    const exporter = new OTLPTraceExporter({ url: `${origin}/v1/traces` });
    onTestFinished(() => exporter.shutdown());
    expect((await exportSpans(exporter, batch)).code).toBe(ExportResultCode.SUCCESS);
    expect(bodies).toHaveLength(1);
    const wire = JSON.parse(bodies[0].toString()).resourceSpans[0].scopeSpans[0].spans[0];
    expect(wire).toMatchObject({ traceId, spanId, parentSpanId: parent.spanContext().spanId });
    const values = Object.fromEntries(
      wire.attributes.map((attr: { key: string; value: unknown }) => [attr.key, attr.value]),
    );
    expect(values).toMatchObject({
      finite: { doubleValue: 3.25 },
      integer: { intValue: 42 },
      unsafeInteger: { doubleValue: Number.MAX_SAFE_INTEGER + 1 },
      nan: { doubleValue: 'NaN' },
      positive: { doubleValue: 'Infinity' },
      negative: { doubleValue: '-Infinity' },
      values: {
        arrayValue: {
          values: [
            { doubleValue: 'NaN' },
            { doubleValue: 'Infinity' },
            { doubleValue: '-Infinity' },
            { doubleValue: 3.25 },
          ],
        },
      },
    });
    expect(values.unsafeInteger).not.toHaveProperty('intValue');
  } else {
    const numeric = (value: number) => ({ doubleValue: value });
    const wireAttributes = [
      ...['finite', 'unsafeInteger', 'nan', 'positive', 'negative'].map((key) => ({
        key,
        value: numeric(attributes[key as keyof typeof attributes] as number),
      })),
      { key: 'integer', value: { intValue: 42 } },
      { key: 'values', value: { arrayValue: { values: attributes.values.map(numeric) } } },
      {
        key: 'nested',
        value: {
          kvlistValue: {
            values: [
              { key: 'value', value: numeric(NaN) },
              { key: 'bytes', value: { bytesValue: Buffer.from([0, 255]) } },
            ],
          },
        },
      },
      ...['evaluation.id', 'test.case.id', 'authorization', 'url.full'].map((key) => ({
        key,
        value: { stringValue: attributes[key as keyof typeof attributes] },
      })),
    ];
    const payload = encodeOTLPRequest({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: Buffer.from(traceId, 'hex'),
                  spanId: Buffer.from(spanId, 'hex'),
                  parentSpanId: Buffer.from(parent.spanContext().spanId, 'hex'),
                  name: 'numeric-child',
                  startTimeUnixNano: 1000000000,
                  endTimeUnixNano: 2000000000,
                  attributes: wireAttributes,
                },
              ],
            },
          ],
        },
      ],
    });
    await request(receiver.getApp())
      .post('/v1/traces')
      .set('Content-Type', 'application/x-protobuf')
      .send(payload)
      .expect(200);
  }
  const expected = {
    'evaluation.id': evaluation.id,
    'test.case.id': 'numeric-case',
    finite: 3.25,
    integer: 42,
    unsafeInteger: Number.MAX_SAFE_INTEGER + 1,
    nan: 'NaN',
    positive: 'Infinity',
    negative: '-Infinity',
    values: ['NaN', 'Infinity', '-Infinity', 3.25],
    nested: { value: 'NaN', bytes: 'AP8=' },
    authorization: 'test-credential',
    'url.full': 'https://***:***@example.org/path?token=%5BREDACTED%5D&region=us',
  };
  expect(await store.getTrace(traceId)).toMatchObject({
    evaluationId: evaluation.id,
    testCaseId: 'numeric-case',
  });
  expect(await store.getSpans(traceId, { sanitizeAttributes: false })).toMatchObject([
    { spanId, parentSpanId: parent.spanContext().spanId, attributes: expected },
  ]);
  const db = await getDb();
  const rows = await db
    .select()
    .from(spansTable)
    .where(and(eq(spansTable.traceId, traceId), eq(spansTable.spanId, spanId)));
  // Inspect persisted JSON directly, without getSpans read-time sanitization.
  if (memory) {
    expect(rows).toHaveLength(0);
  } else {
    expect(rows).toMatchObject([{ attributes: expected }]);
  }
  expect(await store.getSpans(traceId)).toMatchObject([
    { attributes: { ...expected, authorization: '<redacted>' } },
  ]);
});

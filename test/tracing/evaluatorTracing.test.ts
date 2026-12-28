import { setImmediate } from 'node:timers/promises';

import { detectResources } from '@opentelemetry/resources';
import { AlwaysOffSampler, TracerProvider } from '@opentelemetry/sdk-trace';
import request from 'supertest';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { getDb } from '../../src/database';
import { spansTable, tracesTable } from '../../src/database/tables';
import { winstonLogger } from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import {
  generateTraceContextIfNeeded,
  resetTracingState,
  startOtlpReceiverIfNeeded as start,
  stopOtlpReceiverIfNeeded as stop,
} from '../../src/tracing/evaluatorTracing';
import * as genaiTracer from '../../src/tracing/genaiTracer';
import { OTLPReceiver, stopOTLPReceiver } from '../../src/tracing/otlpReceiver';
import { getTraceStore } from '../../src/tracing/store';
import { createDeferred } from '../util/utils';
import { holdPort, reservePort } from './receiverPort';

import type { TestSuite } from '../../src/types';

const store = getTraceStore();
const suite = (tracing?: TestSuite['tracing']): TestSuite => ({
  providers: [],
  prompts: [],
  tracing,
});
const first = suite({
  enabled: true,
  commandToolNames: ['shell'],
  otlp: {
    http: { enabled: true, port: 4321, acceptFormats: ['json'], redactAttributes: ['customer'] },
  },
});
const second = suite({
  enabled: true,
  commandToolNames: ['console'],
  otlp: {
    http: {
      enabled: true,
      port: 4322,
      host: '127.0.0.2',
      acceptFormats: ['protobuf'],
      redactAttributes: ['location'],
    },
  },
});
let id: string;
let other: string;
beforeAll(async () => {
  await runDbMigrations();
  id = (await Eval.create({}, [])).id;
  other = (await Eval.create({}, [])).id;
});
beforeEach(async () => {
  vi.stubEnv('PROMPTFOO_TRACING_ENABLED', undefined);
  const db = await getDb();
  await db.delete(spansTable).run();
  await db.delete(tracesTable).run();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await stopOTLPReceiver();
  resetTracingState();
});

it('creates fresh trace associations from metadata, environment and suite settings', async () => {
  expect(await generateTraceContextIfNeeded({}, undefined, 1, 2)).toBeNull();
  const meta = await generateTraceContextIfNeeded(
    { metadata: { tracingEnabled: true, evaluationId: id, testCaseId: 'named' } },
    undefined,
    1,
    2,
    suite({ enabled: false }),
  );
  const fromSuite = await generateTraceContextIfNeeded(
    { metadata: { evaluationId: id } },
    undefined,
    2,
    3,
    first,
  );
  vi.stubEnv('PROMPTFOO_TRACING_ENABLED', 'true');
  const env = await generateTraceContextIfNeeded(
    { metadata: { evaluationId: id } },
    undefined,
    3,
    4,
  );
  const ids = [meta, fromSuite, env].map((ctx) => {
    expect(ctx?.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    return ctx!.traceparent!.split('-');
  });
  expect(new Set(ids.map((parts) => parts[1])).size).toBe(3);
  expect(new Set(ids.map((parts) => parts[2])).size).toBe(3);
  expect(await store.getTrace(ids[0][1])).toMatchObject({ evaluationId: id, testCaseId: 'named' });
  expect(await store.getTrace(ids[1][1])).toMatchObject({
    testCaseId: '2-3',
    metadata: {
      commandToolNames: ['shell'],
      otlpHttpRedactAttributes: ['customer'],
      testIdx: 2,
      promptIdx: 3,
    },
  });
  expect(await store.getTrace(ids[2][1])).toMatchObject({ evaluationId: id, testCaseId: '3-4' });
});

it('preserves the root ID and sampling decision for a valid unsampled root span', async () => {
  const sdk = new TracerProvider({ sampler: new AlwaysOffSampler() });
  vi.spyOn(genaiTracer, 'getGenAITracer').mockReturnValue(sdk.getTracer('unsampled'));
  try {
    const ctx = await generateTraceContextIfNeeded(
      { metadata: { evaluationId: id } },
      undefined,
      0,
      0,
      first,
    );
    const root = ctx!.rootSpan!.spanContext();
    expect(ctx!.traceparent).toBe('00-' + root.traceId + '-' + root.spanId + '-00');
  } finally {
    await sdk.shutdown();
  }
});

it('keeps credentials, provider endpoint and opaque headers out of the emitted startup log', async () => {
  const debug = vi.spyOn(winstonLogger, 'debug');
  const provider = {
    id: 'tempo' as const,
    endpoint: 'https://trace.test/opaque-path',
    auth: { token: 'reader-secret' },
    headers: { 'X-Custom': 'tiny' },
  };
  const forwarding = {
    enabled: true,
    endpoint: 'https://collector.example',
    headers: { authorization: 'Bearer full-forwarding-secret-123456789' },
  };
  await start(suite({ enabled: true, provider, forwarding }));
  const output = JSON.stringify(debug.mock.calls);
  expect(output).toContain('tempo');
  expect(output).not.toMatch(/opaque-path|reader-secret|tiny|full-forwarding-secret-123456789/);
  expect(provider.auth.token).toBe('reader-secret');
});

async function seedExpired(idSuffix = '', ageDays = 40) {
  await (await getDb())
    .insert(tracesTable)
    .values({
      id: 'row' + idSuffix,
      traceId: 'expired' + idSuffix,
      evaluationId: id,
      testCaseId: 'test',
      createdAt: Date.now() - ageDays * 24 * 60 * 60 * 1000,
    })
    .run();
}
const storage = { type: 'sqlite', retentionDays: 30 };
it('prunes expired rows without a listener when tracing and retention are enabled', async () => {
  await seedExpired('', 31);
  await seedExpired('retained', 29);
  await start(suite({ enabled: true }));
  await start(suite({ enabled: false, storage }));
  expect(await store.getTrace('expired')).toBeTruthy();
  vi.stubEnv('PROMPTFOO_TRACING_ENABLED', 'true');
  expect(await start(suite({ enabled: false, storage }))).toBe(false);
  expect(await store.getTrace('expired')).toBeNull();
  expect(await store.getTrace('expiredretained')).toBeTruthy();
});

it('applies scenario trace overrides before opening the OTLP receiver', async () => {
  const listen = vi.spyOn(OTLPReceiver.prototype, 'listen').mockResolvedValue(4321);
  const config = [{ metadata: { tracingEnabled: true } }];
  const disabled = { metadata: { tracingEnabled: false } };
  const base = suite({ ...first.tracing!, enabled: false });
  expect(await start({ ...base, scenarios: [{ config, tests: [disabled] }] })).toBe(false);
  expect(listen).not.toHaveBeenCalled();
  expect(await start({ ...base, scenarios: [{ config, tests: [disabled, {}] }] })).toBe(true);
  expect(listen).toHaveBeenCalledOnce();
  await stop(true);
});

it('applies retention on initial acquisition and each new lease', async () => {
  vi.spyOn(OTLPReceiver.prototype, 'listen').mockImplementation(async (port = 4318) => port);
  const cfg = suite({ ...first.tracing!, storage });
  for (const suffix of ['1', '2']) {
    await seedExpired(suffix);
    expect(await start(cfg)).toBe(true);
    expect(await store.getTrace('expired' + suffix)).toBeNull();
  }
  await stop(true);
  await stop(true);
});

function atPort(config: TestSuite, port: number) {
  const tracing = config.tracing!;
  return suite({ ...tracing, otlp: { http: { ...tracing.otlp!.http!, host: '127.0.0.1', port } } });
}

it.each([
  { configured: undefined, requested: 4318, bound: 4318 },
  { configured: 0, requested: 0, bound: 49_321 },
])('records the port bound for http.port=$configured', async ({ configured, requested, bound }) => {
  const listen = vi.spyOn(OTLPReceiver.prototype, 'listen').mockResolvedValueOnce(bound);
  // Exercise a programmatic configuration before schema defaults have been applied.
  const config = {
    providers: [],
    prompts: [],
    tracing: { enabled: true, otlp: { http: { enabled: true, port: configured } } },
  } as TestSuite;
  expect(await start(config)).toBe(true);
  expect(listen).toHaveBeenCalledWith(requested, '127.0.0.1');
  expect(cliState.activeOtlpReceiver?.port).toBe(bound);
});

it('isolates startup failure policies and lets a waiting caller retry', async () => {
  const blocked = await holdPort();
  const busy = atPort(first, blocked.port);
  try {
    expect(await start(busy)).toBe(false);
    expect(cliState.activeOtlpReceiver).toBeUndefined();
    const port = await reservePort();
    await Promise.all([
      expect(start(suite({ ...busy.tracing!, failOnReceiverStartFailure: true }))).rejects.toThrow(
        'EADDRINUSE',
      ),
      expect(start(atPort(second, port))).resolves.toBe(true),
    ]);
    expect(cliState.activeOtlpReceiver?.port).toBe(port);
    const info = await request('http://127.0.0.1:' + port)
      .get('/v1/traces')
      .expect(200);
    expect(info.body.supported_formats).toEqual(['protobuf']);
    await stop(true);
    expect(cliState.activeOtlpReceiver).toBeUndefined();
  } finally {
    await blocked.release();
  }
});

it('shares one endpoint during startup, keeping each evaluation policy until it releases its lease', async () => {
  const port = await reservePort();
  const app = request('http://127.0.0.1:' + port);
  const endpoint = { host: '127.0.0.1', port, acceptFormats: ['json'] };
  const results = await Promise.all([start(atPort(first, port), id), start(second, other)]);
  expect(results).toEqual([true, true]);
  expect(cliState.activeOtlpReceiver).toEqual(endpoint);
  await app
    .post('/v1/traces')
    .set('Content-Type', 'application/x-protobuf')
    .send(Buffer.alloc(1))
    .expect(415);

  async function ingest(trace: string, evaluation: string, tool: string, redact: string) {
    const traceId = trace.repeat(32);
    const fields = {
      'evaluation.id': evaluation,
      'test.case.id': 'case',
      customer: 'alice',
      location: 'here',
    };
    const attributes = Object.entries(fields).map(([key, stringValue]) => ({
      key,
      value: { stringValue },
    }));
    const span = {
      traceId,
      spanId: '0123456789abcdef',
      name: 'request',
      startTimeUnixNano: '1700000000000000000',
      attributes,
    };
    await app
      .post('/v1/traces')
      .send({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] })
      .expect(200);
    expect(await store.getTrace(traceId)).toMatchObject({
      evaluationId: evaluation,
      metadata: { commandToolNames: [tool], otlpHttpRedactAttributes: [redact] },
    });
    expect(await store.getSpans(traceId, { sanitizeAttributes: false })).toMatchObject([
      {
        attributes: {
          customer: 'alice',
          location: 'here',
          [redact]: '[REDACTED]',
        },
      },
    ]);
  }
  await ingest('a', id, 'shell', 'customer');
  await ingest('b', other, 'console', 'location');
  await stop(false);
  await stop(true, other);
  expect(cliState.activeOtlpReceiver).toEqual(endpoint);
  await ingest('c', other, 'shell', 'customer');
  await stop(true, id);
  await reservePort(port);
  expect(cliState.activeOtlpReceiver).toBeUndefined();
});

it.each(['succeeds', 'fails'])(
  'waits for in-flight shutdown and resumes with the correct endpoint if shutdown %s',
  async (outcome) => {
    const listen = vi
      .spyOn(OTLPReceiver.prototype, 'listen')
      .mockImplementation(async (port = 4318) => port);
    const gate = createDeferred<void>();
    const close = vi.spyOn(OTLPReceiver.prototype, 'stop').mockReturnValueOnce(gate.promise);
    await start(first);
    const stopping = stop(true);
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    let settled = false;
    const restarting = start(second).then((acquired) => {
      settled = true;
      return acquired;
    });
    await setImmediate();
    expect(settled).toBe(false);
    if (outcome === 'succeeds') {
      gate.resolve();
    } else {
      gate.reject(new Error('shutdown failed'));
    }
    await stopping;
    expect(await restarting).toBe(true);
    if (outcome === 'succeeds') {
      expect(cliState.activeOtlpReceiver).toEqual({
        host: '127.0.0.2',
        port: 4322,
        acceptFormats: ['protobuf'],
      });
      expect(listen).toHaveBeenCalledTimes(2);
    } else {
      expect(cliState.activeOtlpReceiver?.port).toBe(4321);
      expect(listen).toHaveBeenCalledOnce();
    }
    await stop(true);
    expect(cliState.activeOtlpReceiver).toBeUndefined();
  },
);
it('leaves root attribute coverage unknown while resource detection is pending', async () => {
  const resource = detectResources({
    detectors: [{ detect: () => ({ attributes: { late: Promise.resolve('resource') } }) }],
  });
  const provider = new TracerProvider({ resource });
  const tracer = vi
    .spyOn(genaiTracer, 'getGenAITracer')
    .mockReturnValue(provider.getTracer('test'));
  try {
    const ctx = await generateTraceContextIfNeeded(
      { metadata: { tracingEnabled: true, evaluationId: id } },
      {},
      0,
      0,
    );
    expect(
      (await store.getTrace(ctx!.rootSpan!.spanContext().traceId))!.metadata!
        .testCaseSpanAttributeKeys,
    ).toBeUndefined();
  } finally {
    tracer.mockRestore();
    await provider.shutdown();
  }
});

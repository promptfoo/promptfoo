import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { context, DiagLogLevel, diag, propagation, trace } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LocalSpanExporter } from '../../src/tracing/localSpanExporter';
import {
  flushOtel,
  hasLocalSpanExporter,
  initializeOtel,
  isOtelInitialized,
  shutdownOtel,
} from '../../src/tracing/otelSdk';
import { VERSION } from '../../src/version';
import { receiveHttp } from '../providers/http/receiver';
import { createDeferred, mockProcessEnv } from '../util/utils';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';

const { loadOtlp } = vi.hoisted(() => ({ loadOtlp: vi.fn() }));
vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>();
  return {
    ...actual,
    createRequire: (url: string | URL) => {
      const require = actual.createRequire(url);
      return Object.assign((id: string) => {
        if (id === '@opentelemetry/exporter-trace-otlp-http') {
          loadOtlp();
        }
        return require(id);
      }, require);
    },
  };
});

const config = { enabled: true, serviceName: 'test-service', localExport: true, debug: false };
const local: ReadableSpan[] = [];
let restoreEnv: () => void;

beforeEach(() => {
  restoreEnv = mockProcessEnv({}, { clearPrefixes: ['OTEL_'] });
  local.length = 0;
  vi.spyOn(LocalSpanExporter.prototype, 'export').mockImplementation((spans, done) => {
    local.push(...spans);
    done({ code: ExportResultCode.SUCCESS });
  });
});

afterEach(async () => {
  await shutdownOtel();
  restoreEnv();
  trace.disable();
  context.disable();
  propagation.disable();
  diag.disable();
  vi.restoreAllMocks();
  loadOtlp.mockReset();
});

it('leaves the SDK inactive when tracing is disabled', async () => {
  initializeOtel({ ...config, enabled: false, endpoint: 'http://localhost:4318' });
  expect(isOtelInitialized()).toBe(false);
  expect(trace.getTracer('test').startSpan('disabled').isRecording()).toBe(false);
  expect(loadOtlp).not.toHaveBeenCalled();
  await flushOtel();
});

it('flushes the registered local provider through repeat initialization and shutdown', async () => {
  const listeners = process.listenerCount('SIGTERM');
  const first = initializeOtel(config)!;
  expect(isOtelInitialized()).toBe(true);
  trace.getTracer('test').startSpan('first').end();
  const second = initializeOtel(config)!;
  for (const setting of [
    { serviceName: 'other' },
    { localExport: false },
    { endpoint: 'https://collector.test' },
  ]) {
    expect(() => initializeOtel({ ...config, ...setting })).toThrow('Cannot share');
  }
  await first();
  await first();
  expect(local).toMatchObject([
    {
      name: 'first',
      resource: { attributes: { 'service.name': 'test-service', 'service.version': VERSION } },
    },
  ]);
  expect(loadOtlp).not.toHaveBeenCalled();
  trace.getTracer('test').startSpan('last').end();
  await second();
  expect(local.map((span) => span.name)).toEqual(['first', 'last']);
  expect(isOtelInitialized()).toBe(false);
  expect(process.listenerCount('SIGTERM')).toBe(listeners);
});

it.each([true, false])(
  'sends OTLP to the configured endpoint with localExport=%s',
  async (localExport) => {
    const requests: { url?: string; body: string }[] = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
      }
      requests.push({ url: req.url, body });
      res.end('{}');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      initializeOtel({
        ...config,
        localExport,
        endpoint: `http://127.0.0.1:${port}/custom/traces`,
      });
      const span = trace.getTracer('test').startSpan('lookup');
      span.end();
      await flushOtel();
      expect(requests).toMatchObject([{ url: '/custom/traces' }]);
      expect(JSON.parse(requests[0].body).resourceSpans[0].scopeSpans[0].spans).toMatchObject([
        { name: 'lookup', traceId: span.spanContext().traceId },
      ]);
      expect(local.map((s) => s.name)).toEqual(localExport ? ['lookup'] : []);
    } finally {
      server.close();
      await once(server, 'close');
    }
  },
);

it.each([
  { destination: 'loopback', proxied: false },
  { destination: 'a remote hostname with a loopback prefix', proxied: true },
])('routes spans and collector headers correctly for $destination', async ({ proxied }) => {
  const collector = await receiveHttp();
  const proxy = await receiveHttp();
  const restore = mockProcessEnv({
    HTTP_PROXY: proxy.origin,
    http_proxy: proxy.origin,
    NO_PROXY: '',
    no_proxy: '',
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-trace-test=fixture',
  });
  try {
    const origin = proxied ? 'http://127.0.0.1.example.invalid' : collector.origin;
    initializeOtel({ ...config, endpoint: `${origin}/v1/traces` });
    trace.getTracer('test').startSpan('lookup').end();
    await flushOtel();

    const [recipient, other] = proxied ? [proxy, collector] : [collector, proxy];
    expect(other.requests).toHaveLength(0);
    expect(recipient.requests).toMatchObject([
      {
        url: proxied ? `${origin}/v1/traces` : '/v1/traces',
        headers: { 'x-trace-test': 'fixture' },
      },
    ]);
  } finally {
    restore();
  }
});

it('enables debug diagnostics on request', () => {
  const setLogger = vi.spyOn(diag, 'setLogger').mockReturnValue(true);
  initializeOtel({ ...config, debug: true });
  expect(setLogger).toHaveBeenCalledWith(expect.anything(), DiagLogLevel.DEBUG);
});

it('contains flush and shutdown failures and clears initialization state', async () => {
  initializeOtel(config);
  vi.spyOn(TracerProvider.prototype, 'forceFlush').mockRejectedValueOnce(new Error('flush failed'));
  vi.spyOn(TracerProvider.prototype, 'shutdown').mockRejectedValueOnce(
    new Error('shutdown failed'),
  );
  await flushOtel();
  await shutdownOtel();
  expect(isOtelInitialized()).toBe(false);
});

it('respects host tracing and rejects a different configured collector', async () => {
  const release = initializeOtel(config)!;
  const cached = trace.getTracer('cached');
  await release();
  const host = new TracerProvider();
  trace.setGlobalTracerProvider(host);
  const span = cached.startSpan('after host registration');
  expect(span.isRecording()).toBe(true);
  span.end();
  const endpoint = 'http://localhost:4318';
  expect(initializeOtel({ ...config, endpoint, inheritedEndpoint: true })).toBeUndefined();
  expect(() => initializeOtel({ ...config, endpoint })).toThrow('host OpenTelemetry');
  await shutdownOtel();
  expect(hasLocalSpanExporter()).toBe(false);
  expect(trace.getTracer('host').startSpan('test').isRecording()).toBe(true);
  await host.shutdown();
});

it('joins an earlier drain without disabling a replacement or losing its listeners', async () => {
  const listeners = process.listenerCount('SIGTERM');
  const release = initializeOtel(config)!;
  const drain = createDeferred<void>();
  vi.spyOn(TracerProvider.prototype, 'shutdown').mockReturnValueOnce(drain.promise);
  const pending = shutdownOtel();
  try {
    expect(process.listenerCount('SIGTERM')).toBe(listeners + 1);
    const replacement = initializeOtel(config)!;
    const finished = vi.fn();
    const stale = release().then(finished);
    await new Promise((resolve) => setImmediate(resolve));
    expect(finished).not.toHaveBeenCalled();
    drain.resolve();
    await Promise.all([stale, pending]);
    expect(hasLocalSpanExporter()).toBe(true);
    expect(process.listenerCount('SIGTERM')).toBe(listeners + 1);
    await replacement();
    expect(process.listenerCount('SIGTERM')).toBe(listeners);
  } finally {
    drain.resolve();
    await pending;
  }
});

it('applies a single deadline to SDK and outstanding local writes', async () => {
  vi.useFakeTimers();
  initializeOtel(config);
  const localWrite = createDeferred<void>();
  vi.spyOn(LocalSpanExporter.prototype, 'forceFlush').mockReturnValueOnce(localWrite.promise);
  try {
    const flushed = flushOtel();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await flushed).toBe(false);
  } finally {
    localWrite.resolve();
    vi.useRealTimers();
  }
});

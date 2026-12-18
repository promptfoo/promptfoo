import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { DiagLogLevel, diag, trace } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import { type ReadableSpan, TracerProvider } from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LocalSpanExporter } from '../../src/tracing/localSpanExporter';
import * as otelSdk from '../../src/tracing/otelSdk';
import { VERSION } from '../../src/version';
import { receiveHttp } from '../providers/http/receiver';
import { mockProcessEnv } from '../util/utils';
import { disableTracingGlobals } from './disableTracing';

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
  await otelSdk.shutdownOtel();
  restoreEnv();
  disableTracingGlobals();
  diag.disable();
  vi.restoreAllMocks();
  loadOtlp.mockReset();
});

it('leaves the SDK inactive when tracing is disabled', async () => {
  otelSdk.initializeOtel({ ...config, enabled: false, endpoint: 'http://localhost:4318' });
  expect(otelSdk.isOtelInitialized()).toBe(false);
  expect(trace.getTracer('test').startSpan('disabled').isRecording()).toBe(false);
  expect(loadOtlp).not.toHaveBeenCalled();
  await otelSdk.flushOtel();
});

it('flushes the registered local provider through repeat initialization and shutdown', async () => {
  const listeners = process.listenerCount('SIGTERM');
  otelSdk.initializeOtel(config);
  expect(otelSdk.isOtelInitialized()).toBe(true);
  trace.getTracer('test').startSpan('first').end();
  otelSdk.initializeOtel({ ...config, serviceName: 'ignored' });
  await otelSdk.flushOtel();
  expect(local).toMatchObject([
    {
      name: 'first',
      resource: { attributes: { 'service.name': 'test-service', 'service.version': VERSION } },
    },
  ]);
  expect(loadOtlp).not.toHaveBeenCalled();
  trace.getTracer('test').startSpan('last').end();
  await otelSdk.shutdownOtel();
  expect(local.map((span) => span.name)).toEqual(['first', 'last']);
  expect(otelSdk.isOtelInitialized()).toBe(false);
  expect(process.listenerCount('SIGTERM')).toBe(listeners);
});

const cases = [true, false];
it.each(cases)('sends OTLP to the configured endpoint with localExport=%s', async (localExport) => {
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
    otelSdk.initializeOtel({
      ...config,
      localExport,
      endpoint: `http://127.0.0.1:${port}/custom/traces`,
    });
    const span = trace.getTracer('test').startSpan('lookup');
    span.end();
    await otelSdk.flushOtel();
    expect(requests).toMatchObject([{ url: '/custom/traces' }]);
    const actual = JSON.parse(requests[0].body).resourceSpans[0].scopeSpans[0].spans;
    expect(actual).toMatchObject([{ name: 'lookup', traceId: span.spanContext().traceId }]);
    expect(local.map((s) => s.name)).toEqual(localExport ? ['lookup'] : []);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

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
    otelSdk.initializeOtel({ ...config, endpoint: `${origin}/v1/traces` });
    trace.getTracer('test').startSpan('lookup').end();
    await otelSdk.flushOtel();

    const [recipient, other] = proxied ? [proxy, collector] : [collector, proxy];
    expect(other.requests).toHaveLength(0);
    const headers = { 'x-trace-test': 'fixture' };
    expect(recipient.requests).toMatchObject([
      { url: proxied ? `${origin}/v1/traces` : '/v1/traces', headers },
    ]);
  } finally {
    restore();
  }
});

it('enables debug diagnostics on request', () => {
  const setLogger = vi.spyOn(diag, 'setLogger').mockReturnValue(true);
  otelSdk.initializeOtel({ ...config, debug: true });
  expect(setLogger).toHaveBeenCalledWith(expect.anything(), DiagLogLevel.DEBUG);
});

it('contains flush and shutdown failures and clears initialization state', async () => {
  otelSdk.initializeOtel(config);
  vi.spyOn(TracerProvider.prototype, 'forceFlush').mockRejectedValueOnce(new Error('flush failed'));
  const shutdownSpy = vi.spyOn(TracerProvider.prototype, 'shutdown');
  shutdownSpy.mockRejectedValueOnce(new Error('shutdown failed'));
  await otelSdk.flushOtel();
  await otelSdk.shutdownOtel();
  expect(otelSdk.isOtelInitialized()).toBe(false);
});

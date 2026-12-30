import { INVALID_SPAN_CONTEXT, TraceFlags, trace } from '@opentelemetry/api';
import { afterEach, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import {
  getConfiguredTracingEndpoint,
  getConfiguredTracingExport,
  getTracingEndpoint,
  getTracingServiceName,
  hasActiveTracingSpan,
  isActiveTracingExport,
  waitForNativeTraceExport,
} from '../../src/providers/tracing';
import { getTraceStore } from '../../src/tracing/store';
import { createOtlpOptions } from '../factories/literalFixtures';

import type { ConfiguredTracingExport } from '../../src/providers/tracing';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  cliState.setActiveOtlpReceiver();
});

it('enables SDK telemetry for a valid active parent', () => {
  const active = vi.spyOn(trace, 'getActiveSpan');
  active.mockReturnValue(undefined);
  expect(hasActiveTracingSpan()).toBe(false);
  active.mockReturnValue(trace.wrapSpanContext(INVALID_SPAN_CONTEXT));
  expect(hasActiveTracingSpan()).toBe(false);
  active.mockReturnValue(
    trace.wrapSpanContext({
      traceId: '0123456789abcdef0123456789abcdef',
      spanId: '0123456789abcdef',
      traceFlags: TraceFlags.SAMPLED,
    }),
  );
  expect(hasActiveTracingSpan()).toBe(true);
});

const http = { enabled: true, port: 14318 };
type Receiver = typeof http & {
  host?: string;
  acceptFormats?: ConfiguredTracingExport['format'][];
};
function withReceiver<T>(receiver: Receiver, read: () => T) {
  return cliState.withRequestTracingConfig({ enabled: true, otlp: { http: receiver } }, async () =>
    read(),
  );
}

it('uses the configured endpoint inside an evaluation and the default collector after it ends', async () => {
  await withReceiver({ ...http, host: '127.0.0.2' }, () => {
    expect(getConfiguredTracingEndpoint()).toBe('http://127.0.0.2:14318');
    expect(getTracingEndpoint()).toBe('http://127.0.0.2:14318');
  });
  expect(getConfiguredTracingEndpoint()).toBeUndefined();
  expect(getTracingEndpoint()).toBe('http://127.0.0.1:4318');
});

it('defaults the host to loopback and prefers JSON when both formats are available', async () => {
  const both = await withReceiver(
    { ...http, acceptFormats: ['protobuf', 'json'] },
    getConfiguredTracingExport,
  );
  expect(both).toEqual({ endpoint: 'http://127.0.0.1:14318', format: 'json' });
});

it('exposes a port 0 receiver only after it has a bound port', async () => {
  await withReceiver({ ...http, port: 0 }, () => {
    expect(getConfiguredTracingExport()).toBeUndefined();
    cliState.setActiveOtlpReceiver({
      host: '127.0.0.1',
      port: 49321,
      acceptFormats: ['json', 'protobuf'],
    });
    expect(getConfiguredTracingEndpoint()).toBe('http://127.0.0.1:49321');
  });
});

it.each(['::1', '[::1]'])('brackets IPv6 host %s once', async (host) => {
  expect(await withReceiver({ ...http, host }, getConfiguredTracingEndpoint)).toBe(
    'http://[::1]:14318',
  );
});

it('requires an evaluation lease before using a shared receiver', async () => {
  cliState.setActiveOtlpReceiver(createOtlpOptions());
  const isActive = () => isActiveTracingExport('http://127.0.0.1:4318', 'http/json');
  expect(isActive()).toBe(false);
  await withReceiver({ ...http, enabled: false }, () => {
    expect(getConfiguredTracingExport()).toBeUndefined();
    expect(isActive()).toBe(false);
  });
  await withReceiver(http, () => {
    expect(isActiveTracingExport('http://localhost:4318', 'http/json')).toBe(true);
    expect(isActiveTracingExport('http://127.0.0.1:4318/', 'http/json')).toBe(true);
    expect(isActiveTracingExport('http://127.0.0.1:4318/v1/traces/', 'http/json')).toBe(true);
  });
});

it('selects the running receiver and suppresses spans only for supported exports to it', async () => {
  cliState.setActiveOtlpReceiver({ host: '::1', port: 24318, acceptFormats: ['protobuf'] });
  const endpoint = 'http://[::1]:24318';
  await withReceiver({ ...http, host: '127.0.0.3', acceptFormats: ['json'] }, () => {
    expect(getConfiguredTracingExport()).toEqual({ endpoint, format: 'protobuf' });
    expect(isActiveTracingExport(endpoint, 'http/protobuf')).toBe(true);
    expect(isActiveTracingExport(endpoint + '/v1/traces', 'http/protobuf')).toBe(true);
    expect(isActiveTracingExport(endpoint, 'http/json')).toBe(false);
    for (const other of [
      'https://[::1]:24318',
      'http://[::1]:14318',
      'http://collector.example.com:24318',
      endpoint + '/custom-traces',
    ]) {
      expect(isActiveTracingExport(other, 'http/protobuf'), other).toBe(false);
    }
  });
});

it('waits until the requested trace contains a child of the provider span', async () => {
  await runDbMigrations();
  const evaluation = await Eval.create({}, []);
  const store = getTraceStore();
  const traceId = 'evaluation';
  await store.createTrace({ traceId, evaluationId: evaluation.id, testCaseId: 'case' });
  const span = { spanId: 'provider', name: 'provider', startTime: 100 };
  await store.addSpans(traceId, [span]);

  vi.useFakeTimers();
  const env = { OTEL_TRACES_EXPORT_INTERVAL: '100', OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: '100' };
  const received = vi.fn();
  const waiting = waitForNativeTraceExport(traceId, 'provider', env).then(received);
  await vi.advanceTimersByTimeAsync(100);
  expect(received).not.toHaveBeenCalled();
  await store.addSpans(traceId, [{ ...span, spanId: 'native', parentSpanId: 'provider' }]);
  await vi.advanceTimersByTimeAsync(100);
  expect(received).toHaveBeenCalledWith(true);
  await waiting;
});

it('times out when the receiver has no native span', async () => {
  vi.spyOn(getTraceStore(), 'getTrace').mockResolvedValue(null);
  vi.useFakeTimers();
  const received = vi.fn();
  const waiting = waitForNativeTraceExport('trace', 'provider', {
    OTEL_TRACES_EXPORT_INTERVAL: '10',
    OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: '20',
  }).then(received);
  await vi.advanceTimersByTimeAsync(30);
  expect(received).toHaveBeenCalledWith(false);
  await waiting;
});

it('groups native spans with the configured service', () => {
  vi.stubEnv('PROMPTFOO_OTEL_SERVICE_NAME', 'support-agent-evals');
  expect(getTracingServiceName()).toBe('support-agent-evals');
});

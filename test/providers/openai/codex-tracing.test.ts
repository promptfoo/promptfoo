import { afterEach, describe, expect, it } from 'vitest';
import cliState from '../../../src/cliState';
import {
  getCodexTraceShutdownGraceMs,
  withCodexTraceExporter,
} from '../../../src/providers/openai/codex-tracing';

describe('Codex trace shutdown grace', () => {
  it.each([
    [{}, 10000],
    [{ OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: '15000', OTEL_EXPORTER_OTLP_TIMEOUT: '20000' }, 15000],
    [{ OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: '-1', OTEL_EXPORTER_OTLP_TIMEOUT: '20000' }, 20000],
    [{ OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: '250' }, 5000],
  ] as const)('allows %j to flush for %i ms', (env, ms) => {
    expect(getCodexTraceShutdownGraceMs({ ...env })).toBe(ms);
  });
});

describe('Codex trace exporter config', () => {
  afterEach(() => cliState.setActiveOtlpReceiver());

  const base = 'https://collector.example';
  function exporter(env: Record<string, string>) {
    const config = withCodexTraceExporter({ otel: { environment: 'staging' } }, env, true);
    expect(config.otel).toHaveProperty('environment', 'staging');
    return (config.otel as { trace_exporter: unknown }).trace_exporter;
  }

  it.each([
    [{}, 'http://127.0.0.1:4318/v1/traces', 'json'],
    [
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: base + '/otlp/?token=key#trace',
        OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      },
      base + '/otlp/v1/traces?token=key#trace',
      'binary',
    ],
    [
      { OTEL_EXPORTER_OTLP_ENDPOINT: base + '/v1/traces?query=1' },
      base + '/v1/traces?query=1',
      'json',
    ],
    [
      {
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: base + '/custom/?token=key',
        OTEL_EXPORTER_OTLP_ENDPOINT: base,
      },
      base + '/custom/?token=key',
      'json',
    ],
  ] as const)('configures HTTP from %j', (env, endpoint, protocol) => {
    expect(exporter({ ...env })).toEqual({ 'otlp-http': { endpoint, protocol } });
  });

  it('uses the given endpoint for gRPC', () => {
    const endpoint = 'http://collector.example:4317';
    expect(
      exporter({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc' }),
    ).toEqual({ 'otlp-grpc': { endpoint } });
  });

  it('follows the active receiver unless the user sets a trace-specific protocol', async () => {
    cliState.setActiveOtlpReceiver({ host: '127.0.0.2', port: 14318, acceptFormats: ['protobuf'] });
    const endpoint = 'http://127.0.0.2:14318/v1/traces';
    await cliState.withRequestTracingConfig(
      {
        enabled: true,
        otlp: { http: { enabled: true, host: '127.0.0.3', port: 24318, acceptFormats: ['json'] } },
      },
      async () => {
        expect(exporter({})).toEqual({ 'otlp-http': { endpoint, protocol: 'binary' } });
        expect(
          exporter({
            OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/json',
            OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
          }),
        ).toEqual({ 'otlp-http': { endpoint, protocol: 'json' } });
      },
    );
  });

  it('leaves tracing disabled for ordinary calls', () => {
    expect(withCodexTraceExporter({ model_provider: 'amazon-bedrock' }, {}, false)).toEqual({
      model_provider: 'amazon-bedrock',
    });
  });

  it.each([
    { otel: { trace_exporter: { 'otlp-http': { endpoint: base, protocol: 'binary' } } } },
    { 'otel.trace_exporter': 'none' },
    { 'otel.trace_exporter.otlp-http.endpoint': base },
    { otel: { 'trace_exporter.otlp-http.endpoint': base } },
    { otel: 'disabled' },
  ])('honors a user-supplied setting %j', (config) => {
    expect(withCodexTraceExporter(structuredClone(config), {}, true)).toEqual(config);
  });
});

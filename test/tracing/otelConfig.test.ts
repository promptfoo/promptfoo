import { expect, it } from 'vitest';
import { getOtelConfigFromEnv } from '../../src/tracing/otelConfig';
import { mockProcessEnv } from '../util/utils';

function config(env: Record<string, string>) {
  const restore = mockProcessEnv(env, { clearPrefixes: ['OTEL_', 'PROMPTFOO_OTEL_'] });
  try {
    return getOtelConfigFromEnv();
  } finally {
    restore();
  }
}

it('defaults to local export with tracing disabled', () => {
  expect(config({})).toEqual({
    enabled: false,
    serviceName: 'promptfoo',
    endpoint: undefined,
    localExport: true,
    debug: false,
  });
});

it('prefers the promptfoo endpoint and allows external-only tracing', () => {
  expect(
    config({
      PROMPTFOO_OTEL_ENABLED: 'true',
      PROMPTFOO_OTEL_SERVICE_NAME: 'my-service',
      PROMPTFOO_OTEL_LOCAL_EXPORT: 'false',
      PROMPTFOO_OTEL_ENDPOINT: 'http://custom:4318',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://standard:4318',
    }),
  ).toEqual({
    enabled: true,
    serviceName: 'my-service',
    endpoint: 'http://custom:4318',
    localExport: false,
    debug: false,
  });
});

it('supports the standard endpoint and independent debug setting', () => {
  expect(
    config({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://standard:4318', PROMPTFOO_OTEL_DEBUG: '1' }),
  ).toMatchObject({
    enabled: false,
    endpoint: 'http://standard:4318/v1/traces',
    localExport: true,
    debug: true,
  });
});

it.each([
  [' ', ' ', 'http://collector:4318/?tenant=a', 'http://collector:4318/v1/traces?tenant=a'],
  ['', '', 'http://collector/v1/traces', 'http://collector/v1/traces'],
  ['', '', 'http://collector/custom/path', 'http://collector/custom/path'],
  ['', '', 'invalid URL', 'invalid URL'],
  ['', 'http://traces:4318', 'http://collector', 'http://traces:4318'],
  ['http://override/root', 'http://traces', 'http://collector', 'http://override/root'],
])(
  'resolves override %s, signal %s and generic endpoint %s',
  (override, signal, generic, expected) => {
    expect(
      config({
        PROMPTFOO_OTEL_ENDPOINT: override,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: signal,
        OTEL_EXPORTER_OTLP_ENDPOINT: generic,
      }).endpoint,
    ).toBe(expected);
  },
);

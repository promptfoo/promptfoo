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
    endpoint: 'http://standard:4318',
    localExport: true,
    debug: true,
  });
});

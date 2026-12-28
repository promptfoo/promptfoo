import { afterEach, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { getOtelConfigFromEnv, getOtelRoutingKey } from '../../src/tracing/otelConfig';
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
    inheritedEndpoint: true,
    localExport: true,
    debug: true,
  });
});

const external = {
  enabled: true,
  localExport: true,
  serviceName: 'test',
  debug: false,
  endpoint: 'https://collector.test',
};

afterEach(() => vi.unstubAllEnvs());

it('treats suite configuration matching the inherited collector as an explicit request', () => {
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: external.endpoint };
  expect(cliState.withEnv(env, () => config(env)).inheritedEndpoint).toBeUndefined();
});

it.each([
  'OTEL_TRACES_SAMPLER',
  'OTEL_TRACES_SAMPLER_ARG',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
  'OTEL_ATTRIBUTE_COUNT_LIMIT',
  'OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT',
  'OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT',
  'OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT',
  'OTEL_SPAN_EVENT_COUNT_LIMIT',
  'OTEL_SPAN_LINK_COUNT_LIMIT',
  'OTEL_SPAN_ATTRIBUTE_PER_EVENT_COUNT_LIMIT',
  'OTEL_SPAN_ATTRIBUTE_PER_LINK_COUNT_LIMIT',
  'OTEL_BSP_MAX_QUEUE_SIZE',
  'OTEL_BSP_MAX_EXPORT_BATCH_SIZE',
  'OTEL_BSP_SCHEDULE_DELAY',
  'OTEL_BSP_EXPORT_TIMEOUT',
  'OTEL_EXPORTER_OTLP_TIMEOUT',
  'OTEL_EXPORTER_OTLP_TRACES_TIMEOUT',
  'OTEL_EXPORTER_OTLP_COMPRESSION',
  'OTEL_EXPORTER_OTLP_TRACES_COMPRESSION',
])('requires compatible process settings for %s', (key) => {
  vi.stubEnv('OTEL_TRACES_SAMPLER', 'traceidratio');
  vi.stubEnv(key, 'first');
  const initial = getOtelRoutingKey(external);
  expect(initial).toBeDefined();
  expect(getOtelRoutingKey(external)).toBe(initial);
  expect(() => cliState.withEnv({ [key]: 'second' }, () => getOtelRoutingKey(external))).toThrow(
    'process environment',
  );
  vi.stubEnv(key, 'second');
  expect(getOtelRoutingKey(external)).not.toBe(initial);
});

it.each([
  'OTEL_EXPORTER_OTLP_CERTIFICATE',
  'OTEL_EXPORTER_OTLP_TRACES_CLIENT_CERTIFICATE',
  'OTEL_EXPORTER_OTLP_TRACES_CLIENT_KEY',
])('reopens rotatable credentials in %s only for an external exporter', (key) => {
  vi.stubEnv(key, 'first.pem');
  expect(getOtelRoutingKey(external)).toBeUndefined();
  cliState.withEnv({ [key]: 'second.pem' }, () => {
    expect(getOtelRoutingKey({ ...external, endpoint: undefined })).toBeDefined();
    expect(() => getOtelRoutingKey(external)).toThrow('process environment');
  });
});

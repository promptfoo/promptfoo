import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

import { SpanStatusCode } from '@opentelemetry/api';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { receiveHttp } from '../providers/http/receiver';
import { mockProcessEnv } from '../util/utils';
import type { TracerProvider } from '@opentelemetry/sdk-trace';

const require = createRequire(import.meta.url);
const Provider =
  require('../../examples/integration-opentelemetry/javascript/provider-simple-traced.js') as new () => {
    tracerProvider: TracerProvider;
    callApi(prompt: string, context: { traceparent: string }): Promise<{ output: string }>;
    cleanup(): Promise<void>;
  };

async function setup(generic = '', specific?: string) {
  const spans: { traceId: string; name: string }[] = [];
  const { origin, requests } = await receiveHttp(async ({ body }, res) => {
    const batch: typeof spans = JSON.parse(body.toString()).resourceSpans[0].scopeSpans[0].spans;
    // Persist a shared batch after the smaller batch that finishes the second row.
    if (batch.some((span) => span.traceId !== batch[0].traceId)) {
      await delay(100);
    }
    spans.push(...batch);
    res.end('{}');
  });
  onTestFinished(
    mockProcessEnv(
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: origin + generic,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: specific && origin + specific,
      },
      { clearPrefixes: ['OTEL_'] },
    ),
  );
  const provider = new Provider();
  onTestFinished(() => provider.cleanup());
  return { provider, requests, spans };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([
  ['', undefined, '/v1/traces'],
  ['/collector/', undefined, '/collector/v1/traces'],
  ['/v1/traces', undefined, '/v1/traces'],
  ['/collector/v1/traces/?project=demo', undefined, '/collector/v1/traces?project=demo'],
  ['/ignored', '/custom-traces?project=demo', '/custom-traces?project=demo'],
])('exports OTLP for generic=%s, traces=%s', async (generic, specific, expected) => {
  const { provider, requests } = await setup(generic, specific);
  provider.tracerProvider.getTracer('probe').startSpan('probe').end();
  await provider.tracerProvider.forceFlush();
  expect(requests).toMatchObject([{ url: expected }]);
});

it('sends local HTTP spans directly even when the proxy has no loopback exemption', async () => {
  const proxy = await receiveHttp();
  const restore = mockProcessEnv({
    HTTP_PROXY: proxy.origin,
    http_proxy: proxy.origin,
    NO_PROXY: '',
    no_proxy: '',
  });
  try {
    const { provider, spans } = await setup();
    provider.tracerProvider.getTracer('probe').startSpan('local').end();
    await provider.tracerProvider.forceFlush();
    expect(proxy.requests).toHaveLength(0);
    expect(spans).toMatchObject([{ name: 'local' }]);
  } finally {
    restore();
  }
});

const quantum = { traceparent: '00-12345678901234567890123456789012-1234567890123456-01' };
const learning = { traceparent: '00-abcdefabcdefabcdefabcdefabcdefab-abcdefabcdefabcd-01' };

it('flushes failed child and workflow spans before rejecting with the original error', async () => {
  const { provider, spans } = await setup();
  const failure = new Error('simulated failure');
  vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => {
    throw failure;
  });
  await expect(provider.callApi('Explain quantum computing', quantum)).rejects.toBe(failure);
  const status = { code: SpanStatusCode.ERROR };
  expect(spans).toMatchObject([
    { name: 'query_analysis', status },
    { name: 'rag_agent_workflow', status },
  ]);
});

it('exports each concurrent workflow before its call returns', async () => {
  const { provider, spans } = await setup();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  async function run(prompt: string, context: typeof quantum) {
    const result = await provider.callApi(prompt, context);
    const [, traceId, parentSpanId] = context.traceparent.split('-');
    const row = spans.filter((span) => span.traceId === traceId);
    expect(row.find((span) => span.name === 'rag_agent_workflow')).toMatchObject({ parentSpanId });
    expect(row.filter((span) => span.name.startsWith('retrieve_document_'))).toHaveLength(3);
    return result.output;
  }
  const calls = Promise.all([
    run('Explain quantum computing', quantum),
    run('Explain machine learning', learning),
  ]);
  // Finish the simulated work before the SDK's periodic batch export.
  await vi.advanceTimersByTimeAsync(4000);
  const [first, second] = await calls;
  expect(first).toContain('Quantum computing uses qubits');
  expect(second).toContain('Machine learning finds patterns');
  expect(JSON.stringify(spans)).not.toMatch(/prompt\.text|tool\.arguments/);
});

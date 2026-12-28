import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

import { SpanStatusCode } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { receiveHttp } from '../providers/http/receiver';
import { mockProcessEnv } from '../util/utils';
import type { ExportResult } from '@opentelemetry/core';
import type { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import type { ReadableSpan, TracerProvider } from '@opentelemetry/sdk-trace';

const require = createRequire(import.meta.url);
const Provider =
  require('../../examples/integration-opentelemetry/javascript/provider-simple-traced.js') as new () => {
    tracerProvider: TracerProvider;
    exporter: OTLPTraceExporter;
    callApi(prompt: string, context: { traceparent: string }): Promise<{ output: string }>;
    cleanup(): Promise<void>;
  };

const checkTrace = require('../../examples/integration-opentelemetry/javascript/trace-assertions.js');

const workflow = {
  name: 'rag_agent_workflow',
  spanId: 'root',
  startTime: 0,
  endTime: 3000,
  attributes: { 'workflow.success': true },
};
const steps = [
  'query_analysis',
  'document_retrieval',
  'context_augmentation',
  'reasoning_chain',
  'response_generation',
].map((name) => ({
  name,
  spanId: name,
  parentSpanId: 'root',
  startTime: 0,
  endTime: name === 'document_retrieval' ? 1500 : 100,
}));

it.each([
  [1000, true],
  [1001, false],
  [-1, false],
  [NaN, false],
  [undefined, false],
  [null, false],
])('applies the duration limit to leaves, excluding parent time (%s ms)', (endTime, pass) => {
  // An omitted leaf ID must not match the root's absent parent ID.
  const leaf = { name: 'lookup', parentSpanId: 'document_retrieval', startTime: 0, endTime };
  const spans = [workflow, ...steps, leaf];
  expect(checkTrace('', { trace: { spans } })).toMatchObject({ pass });
});

it.each([undefined, { ...workflow, attributes: { 'workflow.success': false } }])(
  'requires a successful workflow span (case %#)',
  (root) => {
    const spans = root ? [root, ...steps] : steps;
    expect(checkTrace('', { trace: { spans } })).toMatchObject({
      pass: false,
      reason: 'Workflow did not complete successfully',
    });
  },
);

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

type Export = (spans: ReadableSpan[], done: (result: ExportResult) => void) => void;

it('exports complete, independent workflows and propagates each export result', async () => {
  const firstTraceId = '0123456789abcdef0123456789abcdef';
  const secondTraceId = 'abcdef0123456789abcdef0123456789';
  const parentSpanId = '0123456789abcdef';
  const failure = new Error('test export failed');
  const exportBatch = vi.fn<Export>((spans, done) => {
    const traceId = spans[0].spanContext().traceId;
    queueMicrotask(() => {
      done(
        traceId === secondTraceId
          ? { code: ExportResultCode.FAILED, error: failure }
          : { code: ExportResultCode.SUCCESS },
      );
    });
  });

  const { provider } = await setup();
  vi.spyOn(provider.exporter, 'export').mockImplementation(exportBatch);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const calls = Promise.allSettled([
    provider.callApi('Compare the documents', {
      traceparent: `00-${firstTraceId}-${parentSpanId}-01`,
    }),
    provider.callApi('Explain the documents', {
      traceparent: `00-${secondTraceId}-${parentSpanId}-01`,
    }),
  ]);

  await vi.advanceTimersByTimeAsync(4000);
  const [first, second] = await calls;
  expect(first).toMatchObject({
    status: 'fulfilled',
    value: { output: expect.any(String) },
  });
  expect(second).toEqual({ status: 'rejected', reason: failure });
  expect(exportBatch).toHaveBeenCalledTimes(2);
  const exportedTraceIds = [];
  for (const [spans] of exportBatch.mock.calls) {
    const workflow = spans.at(-1);
    expect(workflow?.name).toBe('rag_agent_workflow');
    expect(workflow?.parentSpanContext?.spanId).toBe(parentSpanId);
    expect(spans.filter((span) => span.name.startsWith('retrieve_document_'))).toHaveLength(3);
    expect(spans.find((span) => span.name === 'query_analysis')?.parentSpanContext?.spanId).toBe(
      workflow?.spanContext().spanId,
    );
    const traceId = workflow?.spanContext().traceId;
    expect(spans.every((span) => span.spanContext().traceId === traceId)).toBe(true);
    exportedTraceIds.push(traceId);
  }
  expect(exportedTraceIds).toEqual(expect.arrayContaining([firstTraceId, secondTraceId]));
});

it('preserves a workflow error when exporting its failed spans also fails', async () => {
  const failure = new Error('test export failed');
  const exportBatch = vi.fn<Export>((_spans, done) => {
    done({ code: ExportResultCode.FAILED, error: failure });
  });

  const { provider } = await setup();
  vi.spyOn(provider.exporter, 'export').mockImplementation(exportBatch);
  await expect(
    provider.callApi(
      // @ts-expect-error Exercise the malformed-input path.
      { length: 0 },
      {
        traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
      },
    ),
  ).rejects.toThrow('prompt.toLowerCase is not a function');
  expect(exportBatch).toHaveBeenCalledTimes(1);
  expect(exportBatch.mock.calls[0][0].map((span) => span.name)).toEqual([
    'query_analysis',
    'rag_agent_workflow',
  ]);
});

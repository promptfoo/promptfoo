import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { beforeAll, expect, it, vi } from 'vitest';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { LocalSpanExporter } from '../../src/tracing/localSpanExporter';
import { getTraceStore } from '../../src/tracing/store';
import type { ExportResult } from '@opentelemetry/core';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';

beforeAll(async () => {
  await runDbMigrations();
});

async function createTrace(traceId: string) {
  const evaluation = await Eval.create({}, []);
  await getTraceStore().createTrace({ evaluationId: evaluation.id, testCaseId: 'case', traceId });
}

async function sampleBatch() {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'test-service', environment: 'resource' }),
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  try {
    const tracer = provider.getTracer('test');
    const parent = tracer.startSpan('parent', { startTime: [100, 0] });
    const child = tracer.startSpan(
      'child',
      {
        startTime: [100, 500000000],
        attributes: { environment: 'span', payload: [{ bytes: new Uint8Array([0, 255]) }] },
      },
      trace.setSpan(ROOT_CONTEXT, parent),
    );
    child.addEvent('guardrail decision', { 'guardrails.decision': 'blocked' }, [101, 250000000]);
    child.setStatus({ code: 2, message: 'request failed' });
    const other = tracer.startSpan('other');
    child.end([101, 750000000]);
    other.end();
    parent.end([102, 0]);
    await provider.forceFlush();
    return {
      spans: exporter.getFinishedSpans(),
      parent: parent.spanContext(),
      child: child.spanContext(),
      other: other.spanContext(),
    };
  } finally {
    await provider.shutdown();
  }
}

function exportSpans(spans: ReadableSpan[]) {
  return new Promise<ExportResult>((resolve) => new LocalSpanExporter().export(spans, resolve));
}

it('stores a mixed SDK batch under its trace IDs with parentage, timestamps and attributes', async () => {
  const { spans, parent, child, other } = await sampleBatch();
  await createTrace(parent.traceId);
  await createTrace(other.traceId);
  expect((await exportSpans(spans)).code).toBe(ExportResultCode.SUCCESS);
  const store = getTraceStore();
  expect(await store.getSpans(parent.traceId)).toMatchObject([
    { spanId: parent.spanId, name: 'parent', parentSpanId: undefined },
    {
      spanId: child.spanId,
      parentSpanId: parent.spanId,
      name: 'child',
      startTime: 100500,
      endTime: 101750,
      events: [
        {
          name: 'guardrail decision',
          timestamp: 101250,
          attributes: { 'guardrails.decision': 'blocked' },
        },
      ],
      statusCode: 2,
      statusMessage: 'request failed',
      attributes: {
        'service.name': 'test-service',
        environment: 'span',
        payload: [{ bytes: 'AP8=' }],
      },
    },
  ]);
  expect(await store.getSpans(other.traceId)).toMatchObject([
    { spanId: other.spanId, name: 'other' },
  ]);
});

it('retries spans whose trace appears after the first attempt and skips persistent orphans', async () => {
  const { spans, parent, child, other } = await sampleBatch();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const pending = exportSpans(spans);
    await vi.advanceTimersByTimeAsync(1);
    await createTrace(parent.traceId);
    await vi.runAllTimersAsync();
    expect((await pending).code).toBe(ExportResultCode.SUCCESS);
    expect(await getTraceStore().getSpans(parent.traceId)).toMatchObject([
      { name: 'parent', spanId: parent.spanId },
      { name: 'child', spanId: child.spanId, parentSpanId: parent.spanId },
    ]);
    expect(await getTraceStore().getSpans(other.traceId)).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it('reports a storage failure and still exports the following trace', async () => {
  const { spans, other } = await sampleBatch();
  const error = new Error('database unavailable');
  await createTrace(other.traceId);
  const write = vi.spyOn(getTraceStore(), 'addSpans').mockRejectedValueOnce(error);
  try {
    expect(await exportSpans(spans)).toEqual({ code: ExportResultCode.FAILED, error });
    expect(await getTraceStore().getSpans(other.traceId)).toMatchObject([{ spanId: other.spanId }]);
  } finally {
    write.mockRestore();
  }
});

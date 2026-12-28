import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { LocalSpanExporter } from '../../src/tracing/localSpanExporter';
import { SPAN_ORIGIN_ATTRIBUTE } from '../../src/tracing/otlpOwnership';
import { getTraceStore, UNRELIABLE_SPAN_ATTRIBUTE } from '../../src/tracing/store';
import { createDeferred } from '../util/utils';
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

describe('tracked writes', () => {
  let exporter: LocalSpanExporter;
  let sample: ReadableSpan;
  const mockAddSpans = vi.fn();
  const exportSpans = (spans: ReadableSpan[]) =>
    new Promise<ExportResult>((resolve) => exporter.export(spans, resolve));
  const createMockSpan = ({
    traceId = 'trace-id-123',
    spanId = 'span-id-456',
  } = {}): ReadableSpan =>
    Object.assign(Object.create(sample), {
      spanContext: () => ({ ...sample.spanContext(), traceId, spanId }),
    });

  beforeAll(async () => {
    sample = (await sampleBatch()).spans[0];
  });
  beforeEach(() => {
    mockAddSpans.mockReset().mockResolvedValue({ stored: true });
    vi.spyOn(getTraceStore(), 'addSpans').mockImplementation(mockAddSpans);
    exporter = new LocalSpanExporter();
  });
  afterEach(() => vi.restoreAllMocks());

  it.each([63, 64])(
    'checks the user attribute limit independently of the origin (%s)',
    async (length) => {
      exporter = new LocalSpanExporter(64);
      const span = createMockSpan();
      const id = span.spanContext().traceId;
      Object.assign(span, {
        attributes: { [SPAN_ORIGIN_ATTRIBUTE]: 'a'.repeat(64), value: 'x'.repeat(length) },
      });
      const release = exporter.trackTrace(id);
      exporter.trackSpan(span);
      await exportSpans([span]);
      const { attributes } = mockAddSpans.mock.calls[0][1][0];
      expect(attributes).not.toHaveProperty([SPAN_ORIGIN_ATTRIBUTE]);
      expect(attributes[UNRELIABLE_SPAN_ATTRIBUTE] === true).toBe(length === 64);
      expect(exporter.isReliable(id)).toBe(length < 64);
      release();
    },
  );

  it('reports skipped orphan spans to the affected row when the exporter otherwise succeeds', async () => {
    vi.useFakeTimers();
    try {
      const release = exporter.trackTrace('trace-id-123');
      mockAddSpans.mockResolvedValue({ stored: false, reason: 'Missing trace record' });
      const result = exportSpans([createMockSpan()]);
      await vi.advanceTimersByTimeAsync(50);
      expect((await result).code).toBe(ExportResultCode.SUCCESS);
      await expect(exporter.forceFlush('trace-id-123')).rejects.toThrow('Missing trace record');
      release();
    } finally {
      vi.useRealTimers();
    }
  });

  it('remembers a failed trace group through later success and forgets it on release', async () => {
    const release = exporter.trackTrace('affected');
    const releaseAgain = exporter.trackTrace('affected');
    const releaseHealthy = exporter.trackTrace('healthy');
    const failure = new Error('SQLITE_BUSY');
    mockAddSpans.mockRejectedValueOnce(failure);
    const affected = createMockSpan({ traceId: 'affected' });
    const healthy = createMockSpan({ traceId: 'healthy' });
    const mixed = await exportSpans([affected, healthy]);
    expect(mixed.code).toBe(ExportResultCode.FAILED);
    expect((await exportSpans([affected])).code).toBe(ExportResultCode.SUCCESS);
    release();
    release();
    await expect(exporter.forceFlush('healthy')).resolves.toBeUndefined();
    await expect(exporter.forceFlush('affected')).rejects.toBe(failure);
    releaseAgain();
    const releaseFresh = exporter.trackTrace('affected');
    await expect(exporter.forceFlush('affected')).resolves.toBeUndefined();
    releaseFresh();
    releaseHealthy();
  });

  it('does not let an untracked span hide a tracked span that was never dispatched', async () => {
    const release = exporter.trackTrace('same-trace');
    const queued = createMockSpan({ traceId: 'same-trace', spanId: 'queued' });
    const earlier = createMockSpan({ traceId: 'same-trace', spanId: 'earlier' });
    exporter.trackSpan(queued);
    await exportSpans([earlier]);
    await expect(exporter.forceFlush('same-trace')).resolves.toBeUndefined();
    expect(exporter.isComplete('same-trace')).toBe(false);
    await exportSpans([queued]);
    await expect(exporter.forceFlush('same-trace')).resolves.toBeUndefined();
    expect(exporter.isComplete('same-trace')).toBe(true);
    release();
  });

  it('does not require dispatch for an intentionally unsampled span', async () => {
    const release = exporter.trackTrace('unsampled');
    const span = createMockSpan({ traceId: 'unsampled' });
    const spanContext = span.spanContext();
    vi.spyOn(span, 'spanContext').mockReturnValue({ ...spanContext, traceFlags: 0 });
    exporter.trackSpan(span);
    await expect(exporter.forceFlush('unsampled')).resolves.toBeUndefined();
    expect(mockAddSpans).not.toHaveBeenCalled();
    release();
  });

  it('bounds captured membership and withholds completeness after overflow', async () => {
    const release = exporter.trackTrace('large-trace');
    const spans = Array.from({ length: 10_001 }, (_, index) =>
      createMockSpan({ traceId: 'large-trace', spanId: `span-${index}` }),
    );
    for (const span of spans) {
      exporter.trackSpan(span);
    }
    await exportSpans(spans);
    await expect(exporter.forceFlush('large-trace')).resolves.toBeUndefined();
    expect(exporter.sealTrace('large-trace')).toHaveLength(10_000);
    expect(exporter.isComplete('large-trace')).toBe(false);
    release();
  });

  it('withholds only unfinished trace groups when one batch times out', async () => {
    vi.useFakeTimers();
    vi.stubEnv('OTEL_BSP_EXPORT_TIMEOUT', '20');
    try {
      exporter = new LocalSpanExporter();
      const ids = ['saved', 'stalled', 'unstarted'];
      const releases = ids.map((id) => exporter.trackTrace(id));
      const stalled = createDeferred<{ stored: boolean }>();
      const started = createDeferred<void>();
      mockAddSpans.mockResolvedValueOnce({ stored: true }).mockImplementationOnce(() => {
        started.resolve();
        return stalled.promise;
      });
      const exported = exportSpans(ids.map((traceId) => createMockSpan({ traceId })));
      await started.promise;
      // The first group is already available even while the second write remains queued.
      await expect(exporter.forceFlush('saved')).resolves.toBeUndefined();
      const drains = Promise.allSettled(ids.map((id) => exporter.forceFlush(id)));
      await vi.advanceTimersByTimeAsync(21);
      expect((await exported).code).toBe(ExportResultCode.FAILED);
      expect(await drains).toEqual([
        { status: 'fulfilled', value: undefined },
        { status: 'rejected', reason: expect.objectContaining({ name: 'TimeoutError' }) },
        { status: 'rejected', reason: expect.objectContaining({ name: 'TimeoutError' }) },
      ]);
      stalled.resolve({ stored: true });
      await vi.advanceTimersByTimeAsync(1);
      await expect(exporter.forceFlush('stalled')).rejects.toThrow('Local span export timed out');
      for (const release of releases) {
        release();
      }
    } finally {
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  });

  it('bounds flush and shutdown when an already dispatched write stalls', async () => {
    vi.useFakeTimers();
    vi.stubEnv('OTEL_BSP_EXPORT_TIMEOUT', '20');
    try {
      exporter = new LocalSpanExporter();
      const deadline = Date.now() + 20;
      const queued = createDeferred<{ stored: boolean }>();
      mockAddSpans.mockReturnValueOnce(queued.promise);
      const finished = vi.fn();
      exporter.export([createMockSpan(), createMockSpan({ traceId: 'later-trace' })], finished);
      const drains = Promise.allSettled([exporter.forceFlush(), exporter.shutdown()]);
      await vi.advanceTimersByTimeAsync(21);
      expect(finished).toHaveBeenCalledOnce();
      expect(finished).toHaveBeenCalledWith({
        code: ExportResultCode.FAILED,
        error: expect.objectContaining({ name: 'TimeoutError' }),
      });
      expect(await drains).toEqual([
        { status: 'rejected', reason: expect.objectContaining({ name: 'TimeoutError' }) },
        { status: 'rejected', reason: expect.objectContaining({ name: 'TimeoutError' }) },
      ]);
      const options = mockAddSpans.mock.calls[0][2];
      expect(options.deadline).toBe(deadline);
      expect(options.abortSignal.aborted).toBe(true);
      // A database operation may settle long after the export callback. Don't start another.
      queued.resolve({ stored: true });
      await vi.advanceTimersByTimeAsync(1);
      expect(mockAddSpans).toHaveBeenCalledOnce();
      expect(finished).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  });

  it('reports the expired batch when a synchronous write outlasts its timer', async () => {
    vi.useFakeTimers();
    vi.stubEnv('OTEL_BSP_EXPORT_TIMEOUT', '20');
    try {
      exporter = new LocalSpanExporter();
      const deadline = Date.now() + 20;
      mockAddSpans.mockImplementationOnce(async () => {
        vi.setSystemTime(deadline);
        return { stored: true };
      });
      const result = await exportSpans([createMockSpan()]);
      expect(result.code).toBe(ExportResultCode.FAILED);
      expect(result.error?.name).toBe('TimeoutError');
    } finally {
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  });

  it.each(['forceFlush', 'shutdown'] as const)(
    'waits for an already dispatched batch on %s',
    async (method) => {
      const started = createDeferred<void>();
      const write = createDeferred<{ stored: boolean }>();
      mockAddSpans.mockImplementationOnce(() => {
        started.resolve();
        return write.promise;
      });
      const provider = new TracerProvider({
        spanProcessors: [
          new BatchSpanProcessor({ exporter, maxQueueSize: 1, maxExportBatchSize: 1 }),
        ],
      });
      provider.getTracer('test').startSpan('already-dispatched').end();
      try {
        await started.promise;
        // Once the processor dispatches a batch, it is absent from its flush queue.
        const drained = vi.fn();
        const pending = (method === 'shutdown' ? provider.shutdown() : exporter.forceFlush()).then(
          drained,
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(drained).not.toHaveBeenCalled();
        write.resolve({ stored: true });
        await pending;
        expect(drained).toHaveBeenCalledOnce();
      } finally {
        write.resolve({ stored: true });
        await provider.shutdown();
      }
    },
  );
});

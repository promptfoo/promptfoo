import {
  context,
  defaultTextMapGetter,
  propagation,
  ROOT_CONTEXT,
  TraceFlags,
  trace,
} from '@opentelemetry/api';
import { InMemorySpanExporter, TracerProvider } from '@opentelemetry/sdk-trace';
import { afterEach, expect, it, vi } from 'vitest';
import {
  batchProcessorFromEnv,
  registerTracerProvider,
  traceOptionsFromEnv,
} from '../../src/tracing/tracerProvider';
import { createDeferred } from '../util/utils';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([
  // Sampler, ratio, and recording decisions for a root, sampled parent, and unsampled parent.
  [undefined, undefined, [true, true, false]],
  ['parentbased_always_on', undefined, [true, true, false]],
  ['always_on', undefined, [true, true, true]],
  ['always_off', undefined, [false, false, false]],
  ['parentbased_always_off', undefined, [false, true, false]],
  ['traceidratio', '0', [false, false, false]],
  ['parentbased_traceidratio', '0', [false, true, false]],
  ['traceidratio', '1', [true, true, true]],
  ['traceidratio', '2', [true, true, true]],
  ['traceidratio', undefined, [true, true, true]],
  ['unknown', undefined, [true, true, false]],
] as const)(
  'applies sampler %s with ratio %s to root and remote child spans',
  async (name, ratio, expected) => {
    vi.stubEnv('OTEL_TRACES_SAMPLER', name);
    vi.stubEnv('OTEL_TRACES_SAMPLER_ARG', ratio);
    const provider = new TracerProvider(traceOptionsFromEnv());
    try {
      const tracer = provider.getTracer('test');
      const parents = [
        ROOT_CONTEXT,
        ...[TraceFlags.SAMPLED, TraceFlags.NONE].map((traceFlags) =>
          trace.setSpanContext(ROOT_CONTEXT, {
            traceId: '0123456789abcdef0123456789abcdef',
            spanId: '0123456789abcdef',
            isRemote: true,
            traceFlags,
          }),
        ),
      ];
      const recording = parents.map((parent) => {
        const span = tracer.startSpan('test', {}, parent);
        const sampled = span.isRecording();
        span.end();
        return sampled;
      });
      expect(recording).toEqual(expected);
    } finally {
      await provider.shutdown();
    }
  },
);

it('applies span limits and exports a full batch without waiting for the scheduled flush', async () => {
  vi.stubEnv('OTEL_ATTRIBUTE_COUNT_LIMIT', '1');
  vi.stubEnv('OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT', '2');
  vi.stubEnv('OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT', '3');
  vi.stubEnv('OTEL_BSP_MAX_EXPORT_BATCH_SIZE', '1');
  vi.stubEnv('OTEL_BSP_SCHEDULE_DELAY', '60000');
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    ...traceOptionsFromEnv(),
    spanProcessors: [batchProcessorFromEnv(exporter)],
  });
  try {
    const span = provider.getTracer('test').startSpan('limited');
    span.setAttributes({ first: 'abcdefgh', second: 2, third: 3 });
    span.end();
    await vi.waitFor(() => expect(exporter.getFinishedSpans()).toHaveLength(1));
    expect(exporter.getFinishedSpans()[0].attributes).toEqual({ first: 'abc', second: 2 });
  } finally {
    await provider.shutdown();
  }
});

it.each(['forceFlush', 'shutdown'] as const)(
  'waits for healthy processors when %s rejects',
  async (method) => {
    vi.useFakeTimers();
    const release = createDeferred<void>();
    const failure = new Error('processor failed');
    const processor = () => ({
      onStart: vi.fn(),
      onEnd: vi.fn(),
      forceFlush: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    });
    const failing = processor();
    const healthy = processor();
    failing[method].mockRejectedValue(failure);
    healthy[method].mockReturnValue(release.promise);
    const provider = new TracerProvider({ spanProcessors: [failing, healthy] });
    let settled = false;
    const result = provider[method]().then(
      () => {
        settled = true;
        return { error: undefined };
      },
      (error: unknown) => {
        settled = true;
        return { error };
      },
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(failing[method]).toHaveBeenCalledTimes(1);
      expect(healthy[method]).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);
      release.resolve();
      expect(await result).toEqual({ error: method === 'forceFlush' ? [failure] : failure });
    } finally {
      release.resolve();
      await result;
      if (method === 'forceFlush') {
        await provider.shutdown();
      }
    }
  },
);

it('bounds propagation headers without losing a valid parent when tracestate is oversized', async () => {
  const provider = new TracerProvider();
  trace.disable();
  context.disable();
  propagation.disable();
  registerTracerProvider(provider);
  try {
    const traceId = '0123456789abcdef0123456789abcdef';
    const spanId = '0123456789abcdef';
    const future = `01-${traceId}-${spanId}-01-${'a'.repeat(200)}`;
    expect(future).toHaveLength(256);
    const extract = (traceparent: string, tracestate?: string) =>
      propagation.extract(ROOT_CONTEXT, { traceparent, tracestate }, defaultTextMapGetter);
    const accepted = extract(future);
    expect(trace.getSpanContext(accepted)).toMatchObject({ traceId, spanId, isRemote: true });
    const child = provider.getTracer('propagation').startSpan('child', {}, accepted);
    expect(child.spanContext().traceId).toBe(traceId);
    child.end();
    expect(trace.getSpanContext(extract(future + 'a'))).toBeUndefined();
    const standard = `00-${traceId}-${spanId}-01`;
    // Legal trailing whitespace keeps the normalized member valid at the raw length limit.
    const state = 'vendor=value'.padEnd(2048, ' ');
    const validState = trace.getSpanContext(extract(standard, state));
    expect(validState).toMatchObject({ traceId, spanId, isRemote: true });
    expect(validState?.traceState?.serialize()).toBe('vendor=value');
    const oversizedState = trace.getSpanContext(extract(standard, state + ' '));
    expect(oversizedState).toMatchObject({ traceId, spanId, isRemote: true });
    expect(oversizedState?.traceState?.serialize()).toBe('');
    // The default composite also bounds baggage, counting rejected entries toward the limit.
    for (const rejected of [179, 180]) {
      const baggage = [...Array(rejected).fill('invalid'), 'tenant=value'].join(',');
      const extracted = propagation.extract(
        ROOT_CONTEXT,
        { traceparent: standard, baggage },
        defaultTextMapGetter,
      );
      expect(trace.getSpanContext(extracted)).toMatchObject({ traceId, spanId });
      expect(propagation.getBaggage(extracted)?.getEntry('tenant')?.value).toBe(
        rejected === 179 ? 'value' : undefined,
      );
    }
  } finally {
    await provider.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
  }
});

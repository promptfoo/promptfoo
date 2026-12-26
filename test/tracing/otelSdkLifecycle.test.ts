import {
  type Context,
  context,
  type ProxyTracerProvider,
  propagation,
  trace,
} from '@opentelemetry/api';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initializeOtel, shutdownOtel } from '../../src/tracing/otelSdk';

// Uses the real OpenTelemetry API: the bug was in how promptfoo's globals outlive a shutdown.
const config = { enabled: true, serviceName: 'promptfoo-test', localExport: false, debug: false };

function globalDelegate() {
  return (trace.getTracerProvider() as ProxyTracerProvider).getDelegate();
}

describe('OpenTelemetry SDK lifecycle', () => {
  afterEach(async () => {
    await shutdownOtel({ force: true });
    vi.restoreAllMocks();
    trace.disable();
    context.disable();
    propagation.disable();
  });

  it('gives every traced evaluation in a process its own provider', async () => {
    const providers: unknown[] = [];
    for (const run of [1, 2]) {
      initializeOtel(config);
      providers.push(globalDelegate());
      expect(trace.getTracer('promptfoo.providers').startSpan(`eval ${run}`).isRecording()).toBe(
        true,
      );

      await shutdownOtel();
      // A shut-down provider must not keep receiving spans, which it would drop.
      expect(trace.getTracer('promptfoo.providers').startSpan('between').isRecording()).toBe(false);
    }
    expect(providers[1]).not.toBe(providers[0]);
  });

  it('gives an evaluation that starts during the final shutdown its own provider', async () => {
    initializeOtel(config);
    const first = globalDelegate();
    const shuttingDown = shutdownOtel();

    initializeOtel(config);
    const second = globalDelegate();
    await shuttingDown;

    expect(second).not.toBe(first);
    expect(globalDelegate()).toBe(second);
    expect(trace.getTracer('promptfoo.providers').startSpan('traced').isRecording()).toBe(true);
    await shutdownOtel();
  });

  it.each(['before', 'during'])('leaves application globals installed %s a run', async (timing) => {
    const host = new TracerProvider({ spanProcessors: [] });
    const propagator = {
      inject: () => {},
      extract: (ctx: Context) => ctx,
      fields: () => ['host'],
    };
    try {
      if (timing === 'during') {
        initializeOtel(config);
        trace.disable();
        propagation.disable();
      }
      expect(trace.setGlobalTracerProvider(host)).toBe(true);
      expect(propagation.setGlobalPropagator(propagator)).toBe(true);
      if (timing === 'before') {
        initializeOtel(config);
      }
      await shutdownOtel();
      expect(globalDelegate()).toBe(host);
      expect(propagation.fields()).toEqual(['host']);
    } finally {
      await host.shutdown();
    }
  });

  it('keeps tracing for an evaluation that is still running when another finishes', async () => {
    const shutdown = vi.spyOn(TracerProvider.prototype, 'shutdown');
    initializeOtel(config);
    initializeOtel(config);
    const provider = globalDelegate();

    await shutdownOtel();
    expect(shutdown).not.toHaveBeenCalled();
    expect(globalDelegate()).toBe(provider);

    await shutdownOtel();
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(trace.getTracer('promptfoo.providers').startSpan('done').isRecording()).toBe(false);
  });
});

import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';

export function createInMemoryTracer() {
  const exporter = new InMemorySpanExporter();
  const processor = new SimpleSpanProcessor({ exporter });
  const tracerProvider = new TracerProvider({ spanProcessors: [processor] });
  return { tracerProvider, exporter, processor };
}

// Keep the observer synchronous so the caller controls when cancellation is queued.
export function createLookupTracer(onLookupEnd: (span: ReadableSpan) => void) {
  return new TracerProvider({
    spanProcessors: [
      {
        onStart() {},
        onEnd(span) {
          if (span.name === 'execute_tool lookup') {
            onLookupEnd(span);
          }
        },
        async forceFlush() {},
        async shutdown() {},
      },
    ],
  });
}

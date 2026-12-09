import { context, propagation, trace } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import { SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { onTestFinished } from 'vitest';
import { registerTracerProvider } from '../../../src/tracing/tracerProvider';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';

export function installTracerSpy() {
  const spans: ReadableSpan[] = [];
  const processor = new SimpleSpanProcessor({
    exporter: {
      export(batch, done) {
        spans.push(...batch);
        done({ code: ExportResultCode.SUCCESS });
      },
      async shutdown() {},
    },
  });
  const provider = new TracerProvider({ spanProcessors: [processor] });
  registerTracerProvider(provider);
  onTestFinished(async () => {
    trace.disable();
    context.disable();
    propagation.disable();
    await provider.shutdown();
  });
  return spans;
}

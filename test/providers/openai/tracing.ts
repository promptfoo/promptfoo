import { context, propagation, trace } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import { SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { onTestFinished, vi } from 'vitest';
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

export const createAttributeRecordingSpan =
  (attributes: Record<string, unknown>) =>
  (
    _name: string,
    options: { attributes: Record<string, unknown> },
    _context: unknown,
    callback: any,
  ) => {
    Object.assign(attributes, options.attributes);
    return callback({
      setAttribute: vi.fn(),
      setStatus: vi.fn(),
      recordException: vi.fn(),
      end: vi.fn(),
    });
  };

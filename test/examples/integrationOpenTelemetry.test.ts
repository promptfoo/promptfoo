import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExportResult } from '@opentelemetry/core';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';

const filename = path.resolve(
  __dirname,
  '../../examples/integration-opentelemetry/javascript/provider-simple-traced.js',
);
const requireExample = createRequire(filename);
const { context } = requireExample('@opentelemetry/api') as typeof import('@opentelemetry/api');
const { ExportResultCode } = requireExample(
  '@opentelemetry/core',
) as typeof import('@opentelemetry/core');

type Export = (spans: ReadableSpan[], done: (result: ExportResult) => void) => void;

function loadProvider(exportBatch: Export) {
  const Provider = runInNewContext(
    fs.readFileSync(filename, 'utf8'),
    {
      module: {},
      process: { env: {} },
      console: { log: vi.fn() },
      setTimeout: queueMicrotask,
      require(name: string) {
        if (name === '@opentelemetry/exporter-trace-otlp-http') {
          return {
            OTLPTraceExporter: class {
              export = exportBatch;
            },
          };
        }
        return requireExample(name);
      },
    },
    { filename },
  );
  return new Provider();
}

describe('traced JavaScript provider', () => {
  afterEach(() => {
    context.disable();
  });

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

    const provider = loadProvider(exportBatch);
    const [first, second] = await Promise.allSettled([
      provider.callApi('Compare the documents', {
        traceparent: `00-${firstTraceId}-${parentSpanId}-01`,
      }),
      provider.callApi('Explain the documents', {
        traceparent: `00-${secondTraceId}-${parentSpanId}-01`,
      }),
    ]);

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

    const provider = loadProvider(exportBatch);
    await expect(
      provider.callApi(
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
});

import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TracerProvider } from '@opentelemetry/sdk-trace';

const requireExample = createRequire(
  new URL(
    '../../examples/integration-opentelemetry/javascript/provider-simple-traced.js',
    import.meta.url,
  ),
);
const { OTLPTraceExporter } = requireExample(
  '@opentelemetry/exporter-trace-otlp-http',
) as typeof import('@opentelemetry/exporter-trace-otlp-http');
const { InMemorySpanExporter } = requireExample(
  '@opentelemetry/sdk-trace',
) as typeof import('@opentelemetry/sdk-trace');
const { SpanStatusCode } = requireExample(
  '@opentelemetry/api',
) as typeof import('@opentelemetry/api');

const traceContext = {
  traceparent: '00-12345678901234567890123456789012-1234567890123456-01',
  evaluationId: 'trace-example-eval',
  testCaseId: 'trace-example-row',
};

const Provider = requireExample('./provider-simple-traced.js') as new () => {
  tracerProvider: TracerProvider;
  callApi(prompt: string, context: typeof traceContext): Promise<{ output: string }>;
  cleanup(): Promise<void>;
};

describe('OpenTelemetry example', () => {
  let provider: InstanceType<typeof Provider> | undefined;
  let server: Server | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await provider?.cleanup();
    provider = undefined;
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    vi.unstubAllEnvs();
  });

  function captureSpans() {
    vi.useFakeTimers();
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', undefined);
    vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', undefined);
    const exporter = new InMemorySpanExporter();
    vi.spyOn(OTLPTraceExporter.prototype, 'export').mockImplementation(
      exporter.export.bind(exporter),
    );
    provider = new Provider();
    return { instance: provider, exporter };
  }

  it.each([
    ['', undefined, '/v1/traces'],
    ['/collector/', undefined, '/collector/v1/traces'],
    ['/v1/traces', undefined, '/v1/traces'],
    ['/collector/v1/traces/?project=demo', undefined, '/collector/v1/traces?project=demo'],
    ['/ignored', '/custom-traces?project=demo', '/custom-traces?project=demo'],
    [undefined, '/custom-traces', '/custom-traces'],
  ])(
    'exports to the expected endpoint for generic=%s, traces=%s',
    async (generic, specific, expected) => {
      const requests: string[] = [];
      server = createServer((req, res) => {
        requests.push(req.url!);
        req.resume();
        res.setHeader('Content-Type', 'application/json');
        res.end('{}');
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected a TCP listener');
      }
      const base = `http://127.0.0.1:${address.port}`;
      vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', generic === undefined ? undefined : base + generic);
      vi.stubEnv(
        'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
        specific === undefined ? undefined : base + specific,
      );
      provider = new Provider();
      provider.tracerProvider.getTracer('endpoint-probe').startSpan('probe').end();
      await provider.tracerProvider.forceFlush();
      expect(requests).toEqual([expected]);
    },
  );

  it('exports failed root and child spans before rejecting with the original error', async () => {
    const { instance, exporter } = captureSpans();
    const failure = new Error('simulated retrieval workflow failure');
    vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => {
      throw failure;
    });

    const rejection = expect(
      instance.callApi('Explain quantum computing', traceContext),
    ).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(0);
    await rejection;

    const spans = exporter.getFinishedSpans();
    expect(spans.map((span) => span.name).sort()).toEqual(['query_analysis', 'rag_agent_workflow']);
    expect(spans.every((span) => span.status.code === SpanStatusCode.ERROR)).toBe(true);
    expect(
      spans.every((span) => span.spanContext().traceId === traceContext.traceparent.split('-')[1]),
    ).toBe(true);
  });

  it('flushes complete concurrent workflows without mixing topics or trace IDs', async () => {
    const { instance, exporter } = captureSpans();
    const otherContext = {
      ...traceContext,
      traceparent: '00-abcdefabcdefabcdefabcdefabcdefab-abcdefabcdefabcd-01',
      testCaseId: 'other-row',
    };
    const calls = Promise.all([
      instance.callApi('Explain quantum computing', traceContext),
      instance.callApi('Explain machine learning', otherContext),
    ]);
    await vi.runAllTimersAsync();
    const outputs = await calls;
    expect(outputs[0].output).toContain('Quantum computing uses qubits');
    expect(outputs[1].output).toContain('Machine learning finds patterns');
    const spans = exporter.getFinishedSpans();
    for (const context of [traceContext, otherContext]) {
      const rowSpans = spans.filter(
        (span) => span.spanContext().traceId === context.traceparent.split('-')[1],
      );
      const root = rowSpans.find((span) => span.name === 'rag_agent_workflow');
      expect(root?.parentSpanContext?.spanId).toBe(context.traceparent.split('-')[2]);
      expect(rowSpans.filter((span) => span.name.startsWith('retrieve_document_'))).toHaveLength(3);
      expect(
        rowSpans.every(
          (span) =>
            span.attributes['prompt.text'] === undefined &&
            span.attributes['tool.arguments'] === undefined,
        ),
      ).toBe(true);
    }
  });
});

import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockProcessEnv } from '../util/utils';
import type { TracerProvider } from '@opentelemetry/sdk-trace';

const require = createRequire(import.meta.url);
const api = require('@opentelemetry/api') as typeof import('@opentelemetry/api');
const sdk = require('@opentelemetry/sdk-trace') as typeof import('@opentelemetry/sdk-trace');
const source = fs.readFileSync(
  path.join(
    process.cwd(),
    'examples/integration-opentelemetry/javascript/provider-simple-traced.js',
  ),
  'utf8',
);
const traceContext = {
  traceparent: '00-12345678901234567890123456789012-1234567890123456-01',
  evaluationId: 'trace-example-eval',
  testCaseId: 'trace-example-row',
};

describe('OpenTelemetry example', () => {
  let restoreEnv: () => void;
  let tracerProvider: TracerProvider;
  let server: Server | undefined;

  beforeEach(() => {
    restoreEnv = mockProcessEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: undefined,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: undefined,
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    api.trace.disable();
    api.context.disable();
    api.propagation.disable();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await tracerProvider?.shutdown();
    api.trace.disable();
    api.context.disable();
    api.propagation.disable();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    restoreEnv();
    vi.restoreAllMocks();
  });

  function loadProvider(inMemory = false, random = Math.random) {
    const exporter = new sdk.InMemorySpanExporter();
    const module = { exports: {} };
    // Keep the real SDK lifecycle and context propagation; capture it for cleanup.
    vm.runInNewContext(source, {
      module,
      require: (id: string) => {
        if (id === '@opentelemetry/sdk-trace') {
          return {
            ...sdk,
            TracerProvider: class extends sdk.TracerProvider {
              constructor(options: ConstructorParameters<typeof sdk.TracerProvider>[0]) {
                super(options);
                tracerProvider = this;
              }
            },
          };
        }
        if (inMemory && id === '@opentelemetry/exporter-trace-otlp-http') {
          return {
            OTLPTraceExporter: class {
              constructor() {
                return exporter;
              }
            },
          };
        }
        return require(id);
      },
      process,
      console,
      Math: Object.create(Math, { random: { value: random } }),
      URL,
      setTimeout,
      clearTimeout,
    });
    const Provider = module.exports as new () => {
      callApi(prompt: string, context?: typeof traceContext): Promise<{ output: string }>;
    };
    return { provider: new Provider(), exporter };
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
      const restoreEndpoint = mockProcessEnv({
        OTEL_EXPORTER_OTLP_ENDPOINT: generic === undefined ? undefined : base + generic,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: specific === undefined ? undefined : base + specific,
      });
      try {
        loadProvider();
        tracerProvider.getTracer('endpoint-probe').startSpan('probe').end();
        await tracerProvider.forceFlush();
        expect(requests).toEqual([expected]);
      } finally {
        restoreEndpoint();
      }
    },
  );

  it('exports failed root and child spans before rejecting with the original error', async () => {
    vi.useFakeTimers();
    const failure = new Error('simulated retrieval workflow failure');
    const { provider, exporter } = loadProvider(true, () => {
      throw failure;
    });

    const rejection = expect(
      provider.callApi('Explain quantum computing', traceContext),
    ).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(0);
    await rejection;

    const spans = exporter.getFinishedSpans();
    expect(spans.map((span) => span.name).sort()).toEqual(['query_analysis', 'rag_agent_workflow']);
    expect(spans.every((span) => span.status.code === api.SpanStatusCode.ERROR)).toBe(true);
    expect(
      spans.every((span) => span.spanContext().traceId === traceContext.traceparent.split('-')[1]),
    ).toBe(true);
  });

  it('flushes complete concurrent workflows without mixing topics or trace IDs', async () => {
    vi.useFakeTimers();
    const { provider, exporter } = loadProvider(true);
    const otherContext = {
      ...traceContext,
      traceparent: '00-abcdefabcdefabcdefabcdefabcdefab-abcdefabcdefabcd-01',
      testCaseId: 'other-row',
    };
    const calls = Promise.all([
      provider.callApi('Explain quantum computing', traceContext),
      provider.callApi('Explain machine learning', otherContext),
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
      expect(rowSpans.filter((span) => span.name === 'rag_agent_workflow')).toHaveLength(1);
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

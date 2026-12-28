import fs from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import {
  context,
  createContextKey,
  ProxyTracerProvider,
  propagation,
  trace,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { ExportResultCode } from '@opentelemetry/core';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import logger from '../../src/logger';
import { getGenAITracer, withGenAISpan } from '../../src/tracing/genaiTracer';
import { LocalSpanExporter } from '../../src/tracing/localSpanExporter';
import {
  flushOtel,
  getOtelTracer,
  initializeOtel,
  isOtelInitialized,
  shutdownOtel,
  withOtelContext,
} from '../../src/tracing/otelSdk';
import { withGraderSpan, withTargetSpan } from '../../src/tracing/targetTracer';
import { createDeferred } from '../util/utils';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';

import type { OtelConfig } from '../../src/tracing/otelConfig';

const { remoteExports, loadOtlpExporter } = vi.hoisted(() => ({
  remoteExports: new Map<string, unknown[]>(),
  loadOtlpExporter: vi.fn(),
}));

vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>();
  return {
    ...actual,
    createRequire: (url: string | URL) => {
      const require = actual.createRequire(url);
      return Object.assign(
        (id: string) =>
          id === '@opentelemetry/exporter-trace-otlp-http' ? loadOtlpExporter() : require(id),
        require,
      );
    },
  };
});

const config: OtelConfig = {
  enabled: true,
  serviceName: 'test-service',
  localExport: true,
  debug: false,
};
let localSpans: ReadableSpan[];

async function runScoped<T>(options: Partial<OtelConfig>, fn: () => Promise<T>): Promise<T> {
  return withOtelContext(async () => {
    try {
      initializeOtel({ ...config, ...options });
      return await fn();
    } finally {
      await shutdownOtel();
    }
  });
}

beforeEach(() => {
  trace.disable();
  context.disable();
  propagation.disable();
  remoteExports.clear();
  loadOtlpExporter.mockReset().mockReturnValue({
    OTLPTraceExporter: class extends InMemorySpanExporter {
      constructor({ url }: { url: string }) {
        super();
        const spans: unknown[] = [];
        remoteExports.set(url, spans);
        const exportSpans = this.export.bind(this);
        this.export = (batch, callback) => {
          spans.push(...batch);
          exportSpans(batch, callback);
        };
      }
    },
  });
  localSpans = [];
  vi.spyOn(LocalSpanExporter.prototype, 'export').mockImplementation((spans, callback) => {
    localSpans.push(...spans);
    callback({ code: ExportResultCode.SUCCESS });
  });
});

afterEach(() => {
  trace.disable();
  context.disable();
  propagation.disable();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe('evaluation-owned OpenTelemetry', () => {
  it.each([
    'OTEL_EXPORTER_OTLP_HEADERS',
    'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
    'OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE',
    'OTEL_EXPORTER_OTLP_TRACES_CLIENT_CERTIFICATE',
  ])('binds %s to the process collector origin', async (key) => {
    vi.stubEnv(key, 'authorization=fixture');
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://localhost:4318');
    try {
      await expect(
        runScoped({ endpoint: 'http://localhost:4319' }, async () => {}),
      ).rejects.toThrow('collector origin');
      expect(loadOtlpExporter).not.toHaveBeenCalled();
      await runScoped({ endpoint: 'http://localhost:4318/v1/traces' }, async () => {});
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('loads the external exporter only when an endpoint is configured', async () => {
    await runScoped({ enabled: false }, async () => {});
    await runScoped({}, async () => {});
    expect(loadOtlpExporter).not.toHaveBeenCalled();

    await runScoped({ endpoint: 'http://localhost:4318/v1/traces' }, async () => {});
    expect(loadOtlpExporter).toHaveBeenCalledOnce();
  });

  it('keeps inherited headers on the original collector during overlapping evaluations', async () => {
    const received: IncomingHttpHeaders[][] = [[], []];
    const servers = received.map((requests) =>
      createServer((req, res) => {
        requests.push(req.headers);
        res.end('{}');
      }),
    );
    try {
      const [endpoint, other] = await Promise.all(
        servers.map(async (server) => {
          await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
          return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/traces`;
        }),
      );
      loadOtlpExporter.mockReturnValue(await import('@opentelemetry/exporter-trace-otlp-http'));
      vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', endpoint);
      vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'x-general=general');
      vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_HEADERS', 'x-traces=traces');
      await runScoped({ endpoint }, async () => {
        getGenAITracer().startSpan('first').end();
        await expect(
          runScoped({ endpoint: other }, async () => {
            getGenAITracer().startSpan('second').end();
          }),
        ).rejects.toThrow('different collector origin');
      });
      expect(received[0][0]).toMatchObject({ 'x-general': 'general', 'x-traces': 'traces' });
      expect(received[1]).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      servers.forEach((server) => server.close());
    }
  });

  it('links explicit W3C parents while preserving a non-W3C host propagator', async () => {
    const inject = vi.fn();
    propagation.setGlobalPropagator({
      fields: () => ['b3'],
      inject,
      extract: (ctx) => ctx,
    });
    const traceId = '0123456789abcdef0123456789abcdef';
    const spanId = '0123456789abcdef';
    const traceparent = `00-${traceId}-${spanId}-01`;
    await runScoped({}, async () => {
      await withTargetSpan(
        { targetType: 'provider', providerId: 'echo', traceparent },
        async () => ({ output: 'hello' }),
      );
      await withGraderSpan({ graderId: 'fixture', traceparent }, async () => ({ pass: true }));
      await withGenAISpan(
        {
          system: 'fixture',
          model: 'echo',
          operationName: 'chat',
          providerId: 'echo',
          traceparent,
        },
        async () => ({ output: 'hello' }),
      );
    });
    expect(localSpans).toHaveLength(3);
    for (const span of localSpans) {
      expect(span.spanContext().traceId).toBe(traceId);
      expect(span.parentSpanContext?.spanId).toBe(spanId);
    }
    expect(propagation.fields()).toEqual(['b3']);
    propagation.inject(context.active(), {});
    expect(inject).toHaveBeenCalledOnce();
  });

  it('does not initialize a disabled scope', async () => {
    await runScoped({ enabled: false }, async () => {
      expect(isOtelInitialized()).toBe(false);
      getGenAITracer().startSpan('disabled').end();
      await flushOtel();
    });
    expect(localSpans).toEqual([]);
  });

  it('exports sequential scopes using their own service and processors', async () => {
    for (const serviceName of ['first', 'second']) {
      await runScoped({ serviceName }, async () => {
        expect(isOtelInitialized()).toBe(true);
        initializeOtel({ ...config, serviceName: 'ignored duplicate' });
        getGenAITracer().startSpan(serviceName).end();
      });
      expect(isOtelInitialized()).toBe(false);
    }
    expect(localSpans.map((span) => [span.name, span.resource.attributes['service.name']])).toEqual(
      [
        ['first', 'first'],
        ['second', 'second'],
      ],
    );
  });

  it('isolates concurrent exporters and lets a peer keep recording after shutdown', async () => {
    const ready = createDeferred<void>();
    const release = createDeferred<void>();
    const first = runScoped(
      { serviceName: 'first', endpoint: 'https://first.invalid' },
      async () => {
        getGenAITracer().startSpan('first span').end();
        ready.resolve();
        await release.promise;
      },
    );
    await ready.promise;
    try {
      await runScoped(
        { serviceName: 'second', localExport: false, endpoint: 'https://second.invalid' },
        async () => {
          getGenAITracer().startSpan('second span').end();
          release.resolve();
          await first;
          getGenAITracer().startSpan('second after first shutdown').end();
          await flushOtel();
        },
      );
    } finally {
      release.resolve();
      await first;
    }
    expect(localSpans.map((span) => span.name)).toEqual(['first span']);
    expect(
      (remoteExports.get('https://first.invalid') as ReadableSpan[]).map(
        (span) => span.resource.attributes['service.name'],
      ),
    ).toEqual(['first']);
    expect(
      (remoteExports.get('https://second.invalid') as ReadableSpan[]).map((span) => [
        span.name,
        span.resource.attributes['service.name'],
      ]),
    ).toEqual([
      ['second span', 'second'],
      ['second after first shutdown', 'second'],
    ]);
  });

  it('shares the active evaluation tracer with a separate module instance', async () => {
    // The CLI and the public package can be separate bundles in custom providers.
    vi.resetModules();
    const otherBundle = await import('../../src/tracing/otelSdk');
    await runScoped({ serviceName: 'shared-scope' }, async () => {
      otherBundle.getOtelTracer('custom-provider').startSpan('separate bundle').end();
    });
    expect(localSpans.map((span) => [span.name, span.resource.attributes['service.name']])).toEqual(
      [['separate bundle', 'shared-scope']],
    );
  });

  it('routes a cached global tracer through sequential, overlapping, and disabled scopes', async () => {
    const custom = trace.getTracer('custom-provider-before-initialization');
    custom.startSpan('outside before').end();
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const first = runScoped({ serviceName: 'first' }, async () => {
      await custom.startActiveSpan('first parent', async (parent) => {
        custom.startSpan('first child').end();
        entered.resolve();
        await release.promise;
        parent.end();
      });
    });
    await entered.promise;
    try {
      await runScoped({ serviceName: 'second' }, async () => {
        custom.startSpan('second').end();
        await withOtelContext(async () => {
          custom.startSpan('disabled nested').end();
        });
      });
    } finally {
      release.resolve();
      await first;
    }
    await runScoped({ serviceName: 'third' }, async () => {
      custom.startActiveSpan('third', {}, (span) => span.end());
    });
    custom.startSpan('outside after').end();
    expect(localSpans.map((span) => [span.name, span.resource.attributes['service.name']])).toEqual(
      expect.arrayContaining([
        ['first parent', 'first'],
        ['first child', 'first'],
        ['second', 'second'],
        ['third', 'third'],
      ]),
    );
    expect(localSpans).toHaveLength(4);
    const parent = localSpans.find((span) => span.name === 'first parent')!;
    expect(localSpans.find((span) => span.name === 'first child')!.parentSpanContext).toEqual(
      parent.spanContext(),
    );
  });

  it.each([false, true])(
    'keeps a disabled turn tracer disabled when used by a peer scope, peer already active=%s',
    async (peerAlreadyActive) => {
      const earlyTracer = peerAlreadyActive
        ? undefined
        : withOtelContext(() => getOtelTracer('disabled-turn'));
      await runScoped({ serviceName: 'peer' }, async () => {
        const captured = earlyTracer ?? withOtelContext(() => getOtelTracer('disabled-turn'));
        // A reused connection can deliver this turn's notifications on the peer's async resource.
        captured.startSpan('disabled notification').end();
        captured.startActiveSpan('disabled active notification', (span) => span.end());
        getOtelTracer('peer').startSpan('peer control').end();
      });
      expect(localSpans.map((span) => span.name)).toEqual(['peer control']);
    },
  );

  it('retains a real host tracer captured by a disabled evaluation', async () => {
    const hostExporter = new InMemorySpanExporter();
    const host = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: hostExporter })],
    });
    expect(trace.setGlobalTracerProvider(host)).toBe(true);
    try {
      const captured = withOtelContext(() => getOtelTracer('host-owned-disabled-turn'));
      await runScoped({ serviceName: 'peer' }, async () => {
        captured.startSpan('host notification').end();
        getOtelTracer('peer').startSpan('peer control').end();
      });
      expect(hostExporter.getFinishedSpans().map((span) => span.name)).toEqual([
        'host notification',
      ]);
      expect(localSpans.map((span) => span.name)).toEqual(['peer control']);
    } finally {
      await host.shutdown();
    }
  });

  it('does not let a nested untraced scope inherit its parent provider', async () => {
    await runScoped({}, async () => {
      getGenAITracer().startSpan('traced before').end();
      await withOtelContext(async () => {
        expect(isOtelInitialized()).toBe(false);
        getGenAITracer().startSpan('untraced').end();
        await flushOtel();
        await shutdownOtel();
      });
      getGenAITracer().startSpan('traced after').end();
    });
    expect(localSpans.map((span) => span.name)).toEqual(['traced before', 'traced after']);
  });

  it('preserves async parent linkage across provider scopes', async () => {
    await runScoped({}, async () => {
      await getGenAITracer().startActiveSpan('parent', async (parent) => {
        await Promise.resolve();
        const child = getGenAITracer().startSpan('child');
        child.end();
        parent.end();
      });
    });
    const parent = localSpans.find((span) => span.name === 'parent')!;
    const child = localSpans.find((span) => span.name === 'child')!;
    expect(child.parentSpanContext).toEqual(parent.spanContext());
  });

  it('lets a host register after evaluation and routes previously cached tracers to it', async () => {
    const custom = trace.getTracer('cached-custom');
    await runScoped({}, async () => {
      custom.startSpan('first eval').end();
    });
    const hostExporter = new InMemorySpanExporter();
    const host = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: hostExporter })],
    });
    expect(trace.setGlobalTracerProvider(host)).toBe(true);
    const globalProvider = trace.getTracerProvider();
    const shutdown = vi.spyOn(host, 'shutdown');
    try {
      custom.startSpan('host after eval').end();
      await runScoped({}, async () => {
        custom.startActiveSpan('host during eval', (span) => span.end());
        getGenAITracer().startSpan('owned during eval').end();
      });
      expect(trace.getTracerProvider()).toBe(globalProvider);
      expect(shutdown).not.toHaveBeenCalled();
      expect(hostExporter.getFinishedSpans().map((span) => span.name)).toEqual([
        'host after eval',
        'host during eval',
      ]);
      expect(localSpans.map((span) => span.name)).toEqual(['first eval', 'owned during eval']);
    } finally {
      await host.shutdown();
    }
  });

  it('defers cached tracers to a host registered through a distinct API package copy', async () => {
    const require = createRequire(import.meta.url);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-otel-api-'));
    const hostExporter = new InMemorySpanExporter();
    const host = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: hostExporter })],
    });
    try {
      const entry = require.resolve('@opentelemetry/api');
      const copy = path.join(tempDir, 'api');
      fs.cpSync(path.dirname(entry), copy, { recursive: true });
      const foreignApi = require(
        path.join(copy, path.basename(entry)),
      ) as typeof import('@opentelemetry/api');
      const custom = trace.getTracer('cached-before-foreign-host');
      await runScoped({}, async () => {
        custom.startSpan('owned first').end();
      });
      expect(foreignApi.trace.setGlobalTracerProvider(host)).toBe(true);
      expect(trace.getTracerProvider()).toBeInstanceOf(foreignApi.ProxyTracerProvider);
      expect(trace.getTracerProvider()).not.toBeInstanceOf(ProxyTracerProvider);
      custom.startSpan('foreign host outside').end();
      await runScoped({}, async () => {
        custom.startActiveSpan('foreign host during', (span) => span.end());
        getGenAITracer().startSpan('owned second').end();
      });
      trace.getTracer('fresh').startSpan('foreign host after').end();
      expect(hostExporter.getFinishedSpans().map((span) => span.name)).toEqual([
        'foreign host outside',
        'foreign host during',
        'foreign host after',
      ]);
      expect(localSpans.map((span) => span.name)).toEqual(['owned first', 'owned second']);
    } finally {
      await host.shutdown();
      trace.disable();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps global routing registered while another bundle owns an active evaluation', async () => {
    vi.resetModules();
    const other = await import('../../src/tracing/otelSdk');
    await runScoped({}, async () => {
      await other.withOtelContext(async () => {
        other.initializeOtel({ ...config, serviceName: 'other' });
        await other.shutdownOtel();
      });
      trace.getTracer('new after peer shutdown').startSpan('remaining eval').end();
    });
    expect(localSpans.map((span) => span.name)).toEqual(['remaining eval']);
  });

  it('reinstalls global routing after a different API copy releases the last scope', async () => {
    const require = createRequire(import.meta.url);
    const otherApi: typeof import('@opentelemetry/api') = require('@opentelemetry/api');
    expect(otherApi.trace).not.toBe(trace);

    vi.resetModules();
    vi.doMock('@opentelemetry/api', () => otherApi);
    try {
      const other = await import('../../src/tracing/otelSdk');
      const originalProxy = trace.getTracerProvider();
      await runScoped({}, async () => {
        // A process shutdown can be dispatched through whichever bundle handles it.
        await other.shutdownOtel('process');
      });
      expect(trace.getTracerProvider()).not.toBe(originalProxy);

      const cached = trace.getTracer('cached-between-evaluations');
      await runScoped({}, async () => {
        cached.startSpan('after cross-copy shutdown').end();
        otherApi.trace.getTracer('cross-copy').startSpan('through the shared proxy').end();
      });
      expect(localSpans.map((span) => span.name)).toEqual([
        'after cross-copy shutdown',
        'through the shared proxy',
      ]);
    } finally {
      vi.doUnmock('@opentelemetry/api');
      vi.resetModules();
    }
  });

  it('releases owned context while leaving propagation process-wide', async () => {
    await runScoped({}, async () => {
      getGenAITracer().startSpan('owned').end();
    });
    const manager = new AsyncLocalStorageContextManager().enable();
    const hostPropagator = {
      fields: () => ['host-header'],
      inject: vi.fn(),
      extract: (ctx: typeof import('@opentelemetry/api').ROOT_CONTEXT) => ctx,
    };
    expect(context.setGlobalContextManager(manager)).toBe(true);
    expect(propagation.fields()).toEqual(['traceparent', 'tracestate']);
    propagation.disable();
    expect(propagation.setGlobalPropagator(hostPropagator)).toBe(true);
    const key = createContextKey('late-host');
    await context.with(context.active().setValue(key, 'value'), async () => {
      await Promise.resolve();
      expect(context.active().getValue(key)).toBe('value');
    });
    expect(propagation.fields()).toEqual(['host-header']);
  });

  it('keeps fallback globals until the last bundle releases its provider', async () => {
    vi.resetModules();
    const other = await import('../../src/tracing/otelSdk');
    await runScoped({}, async () => {
      await other.withOtelContext(async () => {
        other.initializeOtel(config);
        await other.shutdownOtel();
      });
      const key = createContextKey('remaining-evaluation');
      await context.with(context.active().setValue(key, 'value'), async () => {
        await Promise.resolve();
        expect(context.active().getValue(key)).toBe('value');
      });
      expect(propagation.fields()).toEqual(['traceparent', 'tracestate']);
    });
    expect(propagation.fields()).toEqual(['traceparent', 'tracestate']);
    const manager = new AsyncLocalStorageContextManager().enable();
    expect(context.setGlobalContextManager(manager)).toBe(true);
  });

  it('preserves globals a host replaces during an evaluation', async () => {
    const manager = new AsyncLocalStorageContextManager().enable();
    const disable = vi.spyOn(manager, 'disable');
    const hostPropagator = {
      fields: () => ['traceparent', 'tracestate'],
      inject: vi.fn(),
      extract: (ctx: typeof import('@opentelemetry/api').ROOT_CONTEXT) => ctx,
    };
    await runScoped({}, async () => {
      context.disable();
      propagation.disable();
      expect(context.setGlobalContextManager(manager)).toBe(true);
      expect(propagation.setGlobalPropagator(hostPropagator)).toBe(true);
    });
    expect(disable).not.toHaveBeenCalled();
    propagation.inject(context.active(), {});
    expect(hostPropagator.inject).toHaveBeenCalledOnce();
  });

  it('preserves a host propagator that reuses the fallback fields array', async () => {
    const inject = vi.fn();
    await runScoped({}, async () => {
      const fields = propagation.fields();
      propagation.disable();
      expect(
        propagation.setGlobalPropagator({
          fields: () => fields,
          inject,
          extract: (ctx) => ctx,
        }),
      ).toBe(true);
    });
    propagation.inject(context.active(), {});
    expect(inject).toHaveBeenCalledOnce();
  });

  it.each([{ fields: ['host-header'] }, { fields: [] }])(
    'preserves a host tracer, context manager, and custom propagator ($fields)',
    async ({ fields }) => {
      const hostExporter = new InMemorySpanExporter();
      const host = new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter: hostExporter })],
      });
      const manager = new AsyncLocalStorageContextManager().enable();
      const hostKey = createContextKey('host-marker');
      const hostPropagator = {
        fields: () => fields,
        inject: vi.fn(),
        extract: (ctx: typeof import('@opentelemetry/api').ROOT_CONTEXT) => ctx,
      };
      trace.setGlobalTracerProvider(host);
      context.setGlobalContextManager(manager);
      propagation.setGlobalPropagator(hostPropagator);
      const globalProvider = trace.getTracerProvider();
      const disable = vi.spyOn(manager, 'disable');
      const shutdown = vi.spyOn(host, 'shutdown');
      try {
        await context.with(context.active().setValue(hostKey, 'host-value'), async () => {
          await runScoped({}, async () => {
            await Promise.resolve();
            expect(context.active().getValue(hostKey)).toBe('host-value');
            getGenAITracer().startSpan('owned').end();
            trace.getTracer('host').startSpan('host during').end();
          });
        });
        expect(trace.getTracerProvider()).toBe(globalProvider);
        expect(propagation.fields()).toEqual(fields);
        propagation.inject(context.active(), {});
        expect(hostPropagator.inject).toHaveBeenCalledOnce();
        expect(disable).not.toHaveBeenCalled();
        expect(shutdown).not.toHaveBeenCalled();
        getOtelTracer('host').startSpan('host after').end();
        expect(hostExporter.getFinishedSpans().map((span) => span.name)).toEqual([
          'host during',
          'host after',
        ]);
        expect(localSpans.map((span) => span.name)).toEqual(['owned']);
      } finally {
        await host.shutdown();
      }
    },
  );

  it('flushes on SIGTERM and keeps tracing open until the CLI finishes draining', async () => {
    const existing = new Set(process.listeners('SIGTERM'));
    await runScoped({}, async () => {
      const onSignal = process.listeners('SIGTERM').find((listener) => !existing.has(listener));
      getOtelTracer('fixture').startSpan('in flight').end();
      await withOtelContext(() => onSignal!('SIGTERM'));
      expect(localSpans.map((span) => span.name)).toEqual(['in flight']);
      expect(isOtelInitialized()).toBe(true);
      getOtelTracer('fixture').startSpan('settled').end();
      await withOtelContext(() => shutdownOtel('process'));
      expect(isOtelInitialized()).toBe(false);
    });
    expect(localSpans.map((span) => span.name)).toEqual(['in flight', 'settled']);
    expect(process.listeners('SIGTERM')).toEqual([...existing]);
  });

  it.each([false, true])(
    're-arms SIGINT during an earlier shutdown (repeated shutdown=%s)',
    async (repeatShutdown) => {
      const signal = 'SIGINT';
      const existing = new Set(process.rawListeners(signal));
      const pending = createDeferred<void>();
      const stopped = createDeferred<void>();
      const realShutdown = TracerProvider.prototype.shutdown;
      const shutdown = vi
        .spyOn(TracerProvider.prototype, 'shutdown')
        .mockImplementationOnce(async function (this: TracerProvider) {
          await pending.promise;
          try {
            await realShutdown.call(this);
          } finally {
            stopped.resolve();
          }
        });
      const currentHandler = () =>
        process.rawListeners(signal).find((listener) => !existing.has(listener));
      await withOtelContext(async () => {
        initializeOtel(config);
        const firstHandler = currentHandler();
        expect(firstHandler).toBeDefined();
        try {
          // Invoke the actual once wrapper without notifying unrelated host listeners.
          withOtelContext(() => firstHandler!.call(process, signal));
          expect(shutdown).toHaveBeenCalledOnce();
          if (repeatShutdown) {
            await shutdownOtel();
            expect(shutdown).toHaveBeenCalledOnce();
          }
          await runScoped({ serviceName: 'during-shutdown' }, async () => {
            const nextHandler = currentHandler();
            expect(nextHandler).toBeDefined();
            expect(nextHandler).not.toBe(firstHandler);
            pending.resolve();
            await stopped.promise;
            expect(currentHandler()).toBe(nextHandler);
            getOtelTracer('fixture').startSpan('new owner after old shutdown').end();
            withOtelContext(() => nextHandler!.call(process, signal));
            await shutdown.mock.results.at(-1)!.value;
            expect(shutdown).toHaveBeenCalledTimes(2);
            expect(isOtelInitialized()).toBe(false);
          });
        } finally {
          pending.resolve();
          await stopped.promise;
          await shutdownOtel();
        }
      });
      expect(localSpans.map((span) => span.name)).toEqual(['new owner after old shutdown']);
      expect(process.rawListeners(signal)).toEqual([...existing]);
    },
  );

  it('re-arms beforeExit when a new provider starts during an earlier flush', async () => {
    const existing = new Set(process.rawListeners('beforeExit'));
    const pending = createDeferred<void>();
    const realFlush = TracerProvider.prototype.forceFlush;
    const flush = vi
      .spyOn(TracerProvider.prototype, 'forceFlush')
      .mockImplementationOnce(async function (this: TracerProvider) {
        await pending.promise;
        await realFlush.call(this);
      });
    const currentHandler = () =>
      process.rawListeners('beforeExit').find((listener) => !existing.has(listener));
    await runScoped({}, async () => {
      const firstHandler = currentHandler();
      expect(firstHandler).toBeDefined();
      const flushing = withOtelContext(() => firstHandler!.call(process, 0));
      try {
        expect(flush).toHaveBeenCalledOnce();
        await runScoped({ serviceName: 'during-flush' }, async () => {
          const nextHandler = currentHandler();
          expect(nextHandler).toBeDefined();
          expect(nextHandler).not.toBe(firstHandler);
          pending.resolve();
          await flushing;
          expect(currentHandler()).toBe(nextHandler);
          getOtelTracer('fixture').startSpan('new provider after earlier flush').end();
          await withOtelContext(() => nextHandler!.call(process, 0));
          expect(flush).toHaveBeenCalledTimes(3);
          expect(new Set(flush.mock.contexts).size).toBe(2);
          expect(currentHandler()).toBeUndefined();
        });
      } finally {
        pending.resolve();
        await flushing;
      }
    });
    expect(localSpans.map((span) => span.name)).toEqual(['new provider after earlier flush']);
    expect(process.rawListeners('beforeExit')).toEqual([...existing]);
  });

  it('removes owned shutdown handlers after a failed operation', async () => {
    const counts = ['SIGINT', 'SIGTERM', 'beforeExit'].map((signal) =>
      process.listenerCount(signal),
    );
    await expect(
      runScoped({}, async () => {
        throw new Error('fixture failure');
      }),
    ).rejects.toThrow('fixture failure');
    expect(
      ['SIGINT', 'SIGTERM', 'beforeExit'].map((signal) => process.listenerCount(signal)),
    ).toEqual(counts);
    expect(isOtelInitialized()).toBe(false);
  });

  it('logs flush and shutdown errors while releasing its scope', async () => {
    vi.spyOn(TracerProvider.prototype, 'forceFlush').mockRejectedValueOnce(
      new Error('flush failed'),
    );
    const realShutdown = TracerProvider.prototype.shutdown;
    vi.spyOn(TracerProvider.prototype, 'shutdown').mockImplementationOnce(async function (
      this: TracerProvider,
    ) {
      await realShutdown.call(this);
      throw new Error('shutdown failed');
    });
    const error = vi.spyOn(logger, 'error').mockImplementation(() => logger);
    await runScoped({}, async () => {
      await flushOtel();
    });
    expect(error).toHaveBeenCalledTimes(2);
    expect(isOtelInitialized()).toBe(false);
  });
});

import { createRequire } from 'node:module';
import { BlockList } from 'node:net';

import {
  type TracerProvider as ApiTracerProvider,
  DiagConsoleLogger,
  DiagLogLevel,
  diag,
  ProxyTracerProvider,
  trace,
} from '@opentelemetry/api';
import { callWithTimeout, W3CTraceContextPropagator } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import logger from '../logger';
import { VERSION } from '../version';
import { LocalSpanExporter } from './localSpanExporter';
import { getOtelRoutingKey } from './otelConfig';
import { withSpanOrigins } from './otlpOwnership';
import {
  batchProcessorFromEnv,
  registerTracerProvider,
  traceOptionsFromEnv,
} from './tracerProvider';
import type { SpanProcessor } from '@opentelemetry/sdk-trace';

import type { OtelConfig } from './otelConfig';

const require = createRequire(import.meta.url);

interface OtelSdk {
  provider: TracerProvider;
  routingKey?: string;
  localExporter?: LocalSpanExporter;
  localProcessor?: SpanProcessor;
  owners: number;
  shutdown?: Promise<void>;
}

// Use one budget for the SDK flush and any writes its batch processor already dispatched.
const FLUSH_TIMEOUT_MS = 30_000;

let sdk: OtelSdk | undefined;
const pendingShutdowns = new Set<Promise<void>>();

// Each evaluator releases the generation it acquired, even if a signal handler
// has since shut it down and another evaluation has registered a replacement.
function acquire(sdk: OtelSdk): () => Promise<void> {
  sdk.owners++;
  let released: Promise<void> | Promise<boolean> | undefined;
  return async () => {
    if (!released) {
      sdk.owners--;
      released =
        sdk.shutdown ?? (sdk.owners === 0 ? shutdownGeneration(sdk) : flushGeneration(sdk));
    }
    await released;
  };
}

// Instrumentation can cache a tracer between evaluations. Resolve its SDK at
// span creation so a retired exporter cannot silently lose the next row's spans.
const inactive = new ProxyTracerProvider();
const registration: ApiTracerProvider = {
  getTracer(...scope) {
    const current = () => {
      const active = globalDelegate();
      return (active === registration ? (sdk?.provider ?? inactive) : active).getTracer(...scope);
    };
    return {
      startSpan: (...args) => current().startSpan(...args),
      startActiveSpan(...args: unknown[]) {
        const tracer = current();
        return Reflect.apply(tracer.startActiveSpan, tracer, args);
      },
    };
  },
};

// The OTLP exporter now reads HTTP_PROXY even for local collectors.
// Only override the agent for cleartext loopback. HTTPS needs the SDK's TLS settings.
function isLoopbackHttp(endpoint: string) {
  const { protocol, hostname } = new URL(endpoint);
  if (protocol !== 'http:') {
    return false;
  }
  if (hostname === 'localhost' || hostname === 'localhost.') {
    return true;
  }
  const loopback = new BlockList();
  loopback.addSubnet('127.0.0.0', 8);
  loopback.addAddress('::1', 'ipv6');
  return hostname.startsWith('[')
    ? loopback.check(hostname.slice(1, -1), 'ipv6')
    : loopback.check(hostname);
}

/**
 * Initialize the OpenTelemetry SDK for tracing LLM provider calls.
 *
 * This sets up:
 * - A TracerProvider with promptfoo service info
 * - LocalSpanExporter for storing spans in TraceStore (SQLite)
 * - Optional OTLPTraceExporter for external backends (Jaeger, Honeycomb, etc.)
 *
 * Returns a release callback for this evaluation. Process shutdown can still
 * force all active exports to drain via shutdownOtel.
 *
 * @param config - OTEL configuration
 */
export function initializeOtel(config: OtelConfig): (() => Promise<void>) | undefined {
  if (!config.enabled) {
    logger.debug('[OtelSdk] OTEL tracing is disabled');
    return;
  }

  const routingKey = getOtelRoutingKey(config);
  if (sdk) {
    if (globalDelegate() !== registration) {
      throw new Error(
        'The active OpenTelemetry provider was replaced by the host. Finish the current traced evaluations before starting another.',
      );
    }
    if (!routingKey || routingKey !== sdk.routingKey) {
      throw new Error(
        'Cannot share the active OpenTelemetry SDK. Run evaluations with different trace settings or file-based OTLP TLS credentials sequentially or in separate processes.',
      );
    }
    return acquire(sdk);
  }

  logger.debug('[OtelSdk] Initializing OpenTelemetry SDK', {
    serviceName: config.serviceName,
    externalExport: Boolean(config.endpoint),
    localExport: config.localExport,
  });

  // Enable debug logging if requested
  if (config.debug) {
    diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.DEBUG);
  }

  // Create resource with service info
  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: config.serviceName,
    [ATTR_SERVICE_VERSION]: VERSION,
  });

  // Collect span processors
  const spanProcessors: SpanProcessor[] = [];
  const traceOptions = traceOptionsFromEnv();

  // Add local exporter (writes to TraceStore/SQLite)
  const localExporter = config.localExport
    ? new LocalSpanExporter(traceOptions.spanLimits?.attributeValueLengthLimit)
    : undefined;
  const localProcessor = localExporter && batchProcessorFromEnv(localExporter);
  if (localProcessor && localExporter) {
    spanProcessors.push({
      onStart: (span, parentContext) => {
        localExporter.trackSpan(span);
        localProcessor.onStart(span, parentContext);
      },
      onEnd: (span) => {
        localExporter.trackSpan(span);
        localProcessor.onEnd(span);
      },
      forceFlush: () => localProcessor.forceFlush(),
      shutdown: () => localProcessor.shutdown(),
    });
    logger.debug('[OtelSdk] Added local span exporter');
  }

  // Add external OTLP exporter if endpoint configured
  let collector: SpanProcessor | undefined;
  if (config.endpoint) {
    // Local-only tracing does not need the external exporter and its transports.
    const { OTLPTraceExporter } =
      require('@opentelemetry/exporter-trace-otlp-http') as typeof import('@opentelemetry/exporter-trace-otlp-http');
    const exporter = new OTLPTraceExporter({
      url: config.endpoint,
      httpAgentOptions: isLoopbackHttp(config.endpoint)
        ? { keepAlive: true, proxyEnv: {} }
        : undefined,
    });
    collector = batchProcessorFromEnv(exporter);
    logger.debug('[OtelSdk] Added OTLP exporter');
  }

  spanProcessors.push(withSpanOrigins(collector));
  const provider = new TracerProvider({ ...traceOptions, resource, spanProcessors });

  // Register the provider globally
  const registered = registerTracerProvider(registration, new W3CTraceContextPropagator());
  const generation = { provider, routingKey, localExporter, localProcessor, owners: 0 };
  if (!registered) {
    void shutdownGeneration(generation);
    if (config.endpoint && !config.inheritedEndpoint) {
      throw new Error(
        'A host OpenTelemetry provider is already registered. Configure trace export on the host or run this evaluation in a separate process.',
      );
    }
    return;
  }
  sdk = generation;
  logger.info('[OtelSdk] OpenTelemetry SDK initialized successfully');

  setSignalHandlers(true);
  return acquire(sdk);
}

// SIGTERM flushes first so the evaluator can finish recording during CLI cleanup.
// Refresh once-listeners for each generation, including during an earlier drain.
function setSignalHandlers(enabled: boolean) {
  for (const [event, handler] of [
    ['SIGTERM', flushOtel],
    ['SIGINT', shutdownOtel],
    ['beforeExit', flushOtel],
  ] as const) {
    process.removeListener(event, handler);
    if (enabled) {
      process.once(event, handler);
    }
  }
}

function shutdownGeneration(generation: OtelSdk): Promise<void> {
  if (generation.shutdown) {
    return generation.shutdown;
  }

  logger.debug('[OtelSdk] Shutting down OpenTelemetry SDK');

  const { provider } = generation;
  const drain: Promise<void> = Promise.resolve()
    .then(() => provider.shutdown())
    .finally(() => generation.localExporter?.forceFlush())
    .then(
      () => logger.info('[OtelSdk] OpenTelemetry SDK shut down successfully'),
      (error) => logger.error('[OtelSdk] Error shutting down OpenTelemetry SDK', { error }),
    )
    .finally(() => {
      pendingShutdowns.delete(drain);
      if (pendingShutdowns.size === 0) {
        // Keep the first signal graceful during the last export. A new SDK
        // also needs fresh once-listeners if a signal started the previous drain.
        setSignalHandlers(Boolean(sdk));
      }
    });
  generation.shutdown = drain;
  pendingShutdowns.add(drain);

  sdk = undefined;
  if (globalDelegate() === registration) {
    trace.disable();
  }
  return drain;
}

/** Force shutdown on process exit and wait for any exporters already draining. */
export async function shutdownOtel(): Promise<void> {
  if (sdk) {
    void shutdownGeneration(sdk);
  }
  await Promise.all(pendingShutdowns);
}

/** Flush the active exporter and wait for previously started exports. */
export function flushOtel(): Promise<boolean> {
  return flushGeneration(sdk, pendingShutdowns);
}

async function flushGeneration(
  generation?: OtelSdk,
  drains: Iterable<Promise<void>> = [],
  traceId?: string,
): Promise<boolean> {
  try {
    // The SDK flushes its queued batches. Also join local writes already dispatched
    // in the background. An external exporter failure need not hide local evidence.
    const flushing = traceId
      ? generation?.localProcessor?.forceFlush()
      : generation?.provider.forceFlush({ timeoutMillis: FLUSH_TIMEOUT_MS });
    const sdkFlush = flushing?.catch((error) => {
      logger.error('[OtelSdk] Error flushing spans', { error });
    });
    const localFlush = () => generation?.localExporter?.forceFlush(traceId);
    // Scoped failures remain observable after the SDK dispatches late batches. A
    // process-wide drain must snapshot outstanding writes while they are in flight.
    const local = traceId && sdkFlush ? sdkFlush.then(localFlush) : localFlush();
    await callWithTimeout(Promise.all([...drains, sdkFlush, local]), FLUSH_TIMEOUT_MS);
    return true;
  } catch (error) {
    logger.error('[OtelSdk] Local trace evidence unavailable after flush', { error });
    return false;
  }
}

/**
 * Check if OTEL SDK is initialized and enabled.
 */
export function isOtelInitialized(): boolean {
  return sdk !== undefined;
}

// Global proxies are shared even when the host loads another copy of the API.
function globalDelegate(): ApiTracerProvider {
  const active = trace.getTracerProvider();
  return 'getDelegate' in active && typeof active.getDelegate === 'function'
    ? active.getDelegate()
    : active;
}

/** Follow this row's writes on the SDK that originally recorded its provider call. */
export function trackLocalTrace(traceId: string) {
  const generation = sdk;
  if (!generation?.localExporter || globalDelegate() !== registration) {
    return undefined;
  }
  const exporter = generation.localExporter;
  return {
    flush: () => flushGeneration(generation, [], traceId),
    seal: () => exporter.sealTrace(traceId),
    isReliable: () => exporter.isReliable(traceId),
    isComplete: () =>
      !generation.shutdown && globalDelegate() === registration && exporter.isComplete(traceId),
    release: exporter.trackTrace(traceId),
  };
}

/** Whether the running SDK exports provider invocation spans to the local TraceStore. */
export function hasLocalSpanExporter(): boolean {
  return !!sdk?.localExporter && globalDelegate() === registration;
}

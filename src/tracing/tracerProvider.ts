import { context, diag, ProxyTracerProvider, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  CompositePropagator,
  getNumberFromEnv,
  getStringFromEnv,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
} from '@opentelemetry/sdk-trace';
import type { ContextManager, TextMapPropagator, TracerProvider } from '@opentelemetry/api';
import type { SpanExporter, TracerProviderOptions } from '@opentelemetry/sdk-trace';

export function registerTracerProvider(
  provider: TracerProvider,
  propagator: TextMapPropagator = new CompositePropagator({
    propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
  }),
): () => void {
  const installedProvider = trace.setGlobalTracerProvider(provider);
  const contextManager = new AsyncLocalStorageContextManager().enable();
  const installedContext = context.setGlobalContextManager(contextManager);
  if (!installedContext) {
    contextManager.disable();
  }
  const installedPropagator = propagation.setGlobalPropagator(propagator);

  return () => {
    const globalProvider = trace.getTracerProvider();
    if (
      installedProvider &&
      globalProvider instanceof ProxyTracerProvider &&
      globalProvider.getDelegate() === provider
    ) {
      trace.disable();
    }
    // OpenTelemetry has no public identity getters for these registrations.
    // Leave the globals in place if ownership cannot be verified.
    const contextApi = context as unknown as { _getContextManager?: () => ContextManager };
    if (installedContext && contextApi._getContextManager?.() === contextManager) {
      context.disable();
    }
    const propagationApi = propagation as unknown as {
      _getGlobalPropagator?: () => TextMapPropagator;
    };
    if (installedPropagator && propagationApi._getGlobalPropagator?.() === propagator) {
      propagation.disable();
    }
  };
}

function samplerFromEnv() {
  const name = getStringFromEnv('OTEL_TRACES_SAMPLER');
  switch (name) {
    case undefined:
    case 'parentbased_always_on':
      return undefined; // The SDK default.
    case 'always_on':
      return new AlwaysOnSampler();
    case 'always_off':
      return new AlwaysOffSampler();
    case 'parentbased_always_off':
      return new ParentBasedSampler({ root: new AlwaysOffSampler() });
    case 'traceidratio':
    case 'parentbased_traceidratio': {
      const ratio = getNumberFromEnv('OTEL_TRACES_SAMPLER_ARG');
      const valid = ratio !== undefined && ratio >= 0 && ratio <= 1;
      if (!valid) {
        diag.error('OTEL_TRACES_SAMPLER_ARG must be between 0 and 1. Using 1.');
      }
      const sampler = new TraceIdRatioBasedSampler(valid ? ratio : 1);
      return name === 'traceidratio' ? sampler : new ParentBasedSampler({ root: sampler });
    }
    default:
      diag.error(`Unknown OTEL_TRACES_SAMPLER "${name}". Using the default sampler.`);
      return undefined;
  }
}

// SDK 3 takes explicit options for settings that sdk-trace-node read from the environment.
export function traceOptionsFromEnv(): TracerProviderOptions {
  return {
    sampler: samplerFromEnv(),
    spanLimits: {
      attributeCountLimit:
        getNumberFromEnv('OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT') ??
        getNumberFromEnv('OTEL_ATTRIBUTE_COUNT_LIMIT'),
      attributeValueLengthLimit:
        getNumberFromEnv('OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT') ??
        getNumberFromEnv('OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT'),
      eventCountLimit: getNumberFromEnv('OTEL_SPAN_EVENT_COUNT_LIMIT'),
      linkCountLimit: getNumberFromEnv('OTEL_SPAN_LINK_COUNT_LIMIT'),
      attributePerEventCountLimit: getNumberFromEnv('OTEL_SPAN_ATTRIBUTE_PER_EVENT_COUNT_LIMIT'),
      attributePerLinkCountLimit: getNumberFromEnv('OTEL_SPAN_ATTRIBUTE_PER_LINK_COUNT_LIMIT'),
    },
  };
}

export function batchProcessorFromEnv(exporter: SpanExporter) {
  return new BatchSpanProcessor({
    exporter,
    maxQueueSize: getNumberFromEnv('OTEL_BSP_MAX_QUEUE_SIZE'),
    maxExportBatchSize: getNumberFromEnv('OTEL_BSP_MAX_EXPORT_BATCH_SIZE'),
    scheduledDelayMillis: getNumberFromEnv('OTEL_BSP_SCHEDULE_DELAY'),
    exportTimeoutMillis: getNumberFromEnv('OTEL_BSP_EXPORT_TIMEOUT'),
  });
}

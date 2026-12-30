import cliState from '../../cliState';
import {
  extractTraceIdFromTraceparent,
  fetchTraceContext,
  type TraceContextData,
} from '../../tracing/traceContext';

import type { AtomicTestCase } from '../../types/index';
import type { TracingConfig } from '../types';

export function resolveTracingOptions({
  strategyId,
  test,
  config,
}: {
  strategyId: string;
  test?: AtomicTestCase;
  config?: Record<string, unknown>;
}) {
  const layers = [
    cliState.config?.redteam?.tracing,
    test?.metadata?.tracing,
    test?.metadata?.strategyConfig?.tracing,
    config?.tracing,
  ] as (TracingConfig | undefined)[];

  // All strategy overrides take precedence over all general settings, in the same order.
  const overrides = strategyId ? layers.map((layer) => layer?.strategies?.[strategyId]) : [];
  // Metadata can contain arbitrary keys, including __proto__.
  const merged: TracingConfig = Object.assign(Object.create(null), ...layers, ...overrides);
  // Only the root tracing config can supply credentials, query delay and redaction.
  const root = cliState.requestTracingConfig ?? cliState.config?.tracing;

  return {
    enabled: Boolean(merged.enabled),
    includeInAttack: merged.includeInAttack ?? true,
    includeInGrading: merged.includeInGrading ?? true,
    includeInternalSpans: merged.includeInternalSpans ?? false,
    maxSpans: merged.maxSpans ?? 50,
    maxDepth: merged.maxDepth ?? 5,
    maxRetries: merged.maxRetries ?? 3,
    retryDelayMs: merged.retryDelayMs ?? 500,
    spanFilter: merged.spanFilter,
    sanitizeAttributes: merged.sanitizeAttributes ?? true,
    provider: root?.provider,
    queryDelay: root?.queryDelay ?? 3000,
    redactAttributes: root?.otlp?.http?.redactAttributes,
  };
}

export type RedteamTracingOptions = ReturnType<typeof resolveTracingOptions>;

// Keep skipped turns synchronous so they do not introduce a new cancellation point.
export function fetchTurnTrace(
  tracing: RedteamTracingOptions,
  turn: {
    traceparent?: string;
    cached?: boolean;
    iterationStart: number;
    abortSignal?: AbortSignal;
  },
): Promise<TraceContextData | null> | null {
  if (
    !tracing.enabled ||
    !(tracing.includeInAttack || tracing.includeInGrading) ||
    turn.cached ||
    !turn.traceparent
  ) {
    return null;
  }

  const traceId = extractTraceIdFromTraceparent(turn.traceparent);
  if (!traceId) {
    return null;
  }

  return fetchTraceContext(traceId, {
    abortSignal: turn.abortSignal,
    earliestStartTime: turn.iterationStart,
    includeInternalSpans: tracing.includeInternalSpans,
    maxSpans: tracing.maxSpans,
    maxDepth: tracing.maxDepth,
    maxRetries: tracing.maxRetries,
    retryDelayMs: tracing.retryDelayMs,
    spanFilter: tracing.spanFilter,
    sanitizeAttributes: tracing.sanitizeAttributes,
    providerConfig: tracing.provider,
    queryDelay: tracing.queryDelay,
    redactAttributes: tracing.redactAttributes,
  });
}

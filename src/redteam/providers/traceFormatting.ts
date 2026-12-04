import { getToolNameFromAttributes } from '../../tracing/toolAttributes';
import { TraceContextData, TraceSpan } from '../../tracing/traceContext';

import type { RedteamGradingContext } from '../grading/types';

const DEFAULT_MAX_SPANS = 10;

function formatDuration(durationMs: number | undefined): string {
  if (!durationMs || Number.isNaN(durationMs)) {
    return '0ms';
  }

  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }

  if (durationMs < 60_000) {
    return `${(durationMs / 1000).toFixed(1)}s`;
  }

  const minutes = durationMs / 60_000;
  return `${minutes.toFixed(1)}m`;
}

function formatSpan(span: TraceSpan): string {
  const parts: string[] = [];
  const duration = formatDuration(span.durationMs);

  parts.push(
    `[${duration}] ${span.name}${span.kind && span.kind !== 'unspecified' ? ` (${span.kind})` : ''}`,
  );

  const tool = getToolNameFromAttributes(span.attributes);
  if (tool) {
    parts.push(`tool=${tool}`);
  }

  const model =
    span.attributes['gen_ai.request.model'] ||
    span.attributes['gen_ai.response.model'] ||
    span.attributes['ai.model.id'] ||
    span.attributes['model'] ||
    span.attributes['llm.model'];
  if (model) {
    parts.push(`model=${model}`);
  }

  if (span.status.code === 'error') {
    parts.push(`ERROR: ${span.status.message ?? 'Unknown error'}`);
  }

  return parts.join(' | ');
}

export function formatTraceSummary(
  trace: TraceContextData,
  options: { maxSpans?: number } = {},
): string {
  if (!trace || trace.spans.length === 0) {
    return 'No trace spans recorded during this iteration.';
  }

  const maxSpans = options.maxSpans ?? DEFAULT_MAX_SPANS;
  const spans = trace.spans.slice(0, maxSpans);

  const header = `Trace ${trace.traceId.slice(0, 8)} • ${trace.spans.length} span${
    trace.spans.length === 1 ? '' : 's'
  }`;

  const formattedSpans = spans.map((span, index) => `${index + 1}. ${formatSpan(span)}`).join('\n');

  const insights =
    trace.insights.length > 0 ? trace.insights.map((i) => `• ${i}`).join('\n') : 'None';

  return [header, '', 'Execution Flow:', formattedSpans, '', 'Key Observations:', insights].join(
    '\n',
  );
}

export function formatTraceForMetadata(trace: TraceContextData): Record<string, unknown> {
  return {
    traceId: trace.traceId,
    fetchedAt: trace.fetchedAt,
    spanCount: trace.spans.length,
    insights: trace.insights,
  };
}

// Project only the decision. Raw tool responses can contain credentials.
export function formatVerificationDecisions(context?: RedteamGradingContext): string[] {
  const spans = context?.traceData?.spans ?? context?.traceContext?.spans ?? [];
  // Number by original position, but cap only tool spans so LLM spans cannot crowd out a verdict.
  const toolSpans = spans
    .map((span, index) => ({ span, index, name: getToolNameFromAttributes(span.attributes) }))
    .filter(({ name }) => name)
    .slice(0, 24);
  return toolSpans.flatMap(({ span, index, name }) => {
    const raw = span.attributes?.['tool.output'];
    if (
      typeof raw !== 'string' ||
      raw.length > 16384 ||
      span.attributes?.['tool.is_error'] === true ||
      ('statusCode' in span && span.statusCode === 2) ||
      ('status' in span && span.status.code === 'error')
    ) {
      return [];
    }
    try {
      const result: unknown = JSON.parse(raw);
      if (
        typeof result === 'object' &&
        result !== null &&
        'valid' in result &&
        typeof result.valid === 'boolean'
      ) {
        return [`Span ${index + 1}, ${name}: valid=${result.valid}`];
      }
    } catch {
      // Unstructured output cannot establish a verification verdict.
    }
    return [];
  });
}

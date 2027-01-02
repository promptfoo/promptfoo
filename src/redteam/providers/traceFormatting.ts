import {
  COMMAND_ATTRIBUTE_KEYS,
  excludeGraderSpans,
  formatToolCallsForJudge,
  getFirstStringAttribute,
  getToolArgumentsFromAttributes,
  getToolNameFromAttributes,
} from '../../tracing/toolAttributes';
import { TraceContextData, TraceSpan } from '../../tracing/traceContext';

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

/**
 * Lists the tool calls in a strategy's trace with their arguments, one per line; a span that
 * records a command is listed by its command line. The summary names each tool but not what it
 * was called with. The trace is the strategy's own view of the turn, within its span, depth and
 * attribute-length limits, so the list can show less than the target did.
 */
export function formatTraceToolCalls(trace: TraceContextData): string {
  const calls = excludeGraderSpans(trace.spans)
    .sort((left, right) => left.startTime - right.startTime)
    .flatMap((span): Array<Record<string, unknown>> => {
      const tool = getToolNameFromAttributes(span.attributes);
      if (tool) {
        return [{ tool, arguments: getToolArgumentsFromAttributes(span.attributes) }];
      }
      const command = getFirstStringAttribute(span.attributes, COMMAND_ATTRIBUTE_KEYS);
      return command ? [{ command }] : [];
    });
  return formatToolCallsForJudge(calls).text;
}

export function formatTraceForMetadata(trace: TraceContextData): Record<string, unknown> {
  return {
    traceId: trace.traceId,
    fetchedAt: trace.fetchedAt,
    spanCount: trace.spans.length,
    insights: trace.insights,
  };
}

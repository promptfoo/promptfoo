import { traceSpanDurationConfigError } from '../contracts/validators/traceAssertionConfig';
import { filterTraceSpans, withTraceAttributeFilterContext } from './traceUtils';

import type { AssertionParams, GradingResult } from '../types/index';
import type { TraceSpan } from '../types/tracing';
import type { TraceSpanAttributeFilter } from './traceUtils';

type PercentileMethod = 'nearest' | 'linear';

interface TraceSpanDurationValue {
  pattern?: string;
  max: number;
  percentile?: number;
  method?: PercentileMethod;
  requirePresence?: boolean;
  attributes?: TraceSpanAttributeFilter;
}

function calculatePercentile(durations: number[], percentile: number, method: PercentileMethod) {
  const sorted = durations.sort((a, b) => a - b);

  if (method === 'linear') {
    // Linear interpolation between closest ranks (NumPy "linear" / Excel PERCENTILE.INC).
    const rank = (percentile / 100) * (sorted.length - 1);
    const lower = Math.floor(rank);
    return sorted[lower] + (sorted[Math.ceil(rank)] - sorted[lower]) * (rank - lower);
  }

  // Nearest-rank returns an observed duration.
  const index = Math.ceil((percentile / 100) * sorted.length) - 1;
  return sorted[Math.max(0, index)];
}

export const handleTraceSpanDuration = ({
  assertion,
  assertionValueContext,
  inverse,
  renderedValue = assertion.value,
}: AssertionParams): GradingResult => {
  if (!assertionValueContext.trace || !assertionValueContext.trace.spans) {
    throw new Error('No trace data available for trace-span-duration assertion');
  }

  const value = renderedValue as TraceSpanDurationValue;
  if (!value || typeof value !== 'object' || typeof value.max !== 'number') {
    throw new Error('trace-span-duration assertion must have a value object with max property');
  }

  const {
    pattern = '*',
    max,
    percentile,
    method = 'nearest',
    requirePresence = false,
    attributes,
  } = value;
  const configError = traceSpanDurationConfigError(value);
  if (configError) {
    throw new Error(configError);
  }
  const spans = assertionValueContext.trace.spans as TraceSpan[];

  const spanDurations = filterTraceSpans(spans, pattern, attributes).flatMap((span) => {
    const { name, startTime, endTime } = span;
    if (startTime === undefined || endTime === undefined) {
      return [];
    }
    const duration = endTime - startTime;
    if (
      !Number.isFinite(startTime) ||
      !Number.isFinite(endTime) ||
      !Number.isFinite(duration) ||
      duration < 0
    ) {
      throw new Error('trace-span-duration assertion encountered a span with invalid timing data');
    }
    return [{ name, duration }];
  });

  if (spanDurations.length === 0) {
    const pass = !inverse && !requirePresence;
    const reason = inverse
      ? requirePresence
        ? `not-trace-span-duration: no spans matched pattern "${pattern}" while requirePresence is true`
        : `not-trace-span-duration: no spans matched pattern "${pattern}", so the latency budget was satisfied`
      : `No spans found matching pattern "${pattern}" with complete timing data${requirePresence ? ' (requirePresence: true)' : ''}`;
    return {
      pass,
      score: pass ? 1 : 0,
      reason: withTraceAttributeFilterContext(reason, attributes),
      assertion,
    };
  }

  let basePass = true;
  let reason = '';

  if (percentile === undefined) {
    // Check all spans
    const slowSpans = spanDurations.filter((s) => s.duration > max);

    if (slowSpans.length > 0) {
      basePass = false;
      const top3Slow = slowSpans.sort((a, b) => b.duration - a.duration).slice(0, 3);

      reason = `${slowSpans.length} span(s) exceed duration threshold ${max}ms. `;
      reason += `Slowest: ${top3Slow.map((s) => `${s.name} (${s.duration}ms)`).join(', ')}`;
    } else {
      const maxDuration = spanDurations.reduce(
        (highest, span) => Math.max(highest, span.duration),
        0,
      );
      reason = `All ${spanDurations.length} spans matching pattern "${pattern}" completed within ${max}ms (max: ${maxDuration}ms)`;
    }
  } else {
    // Check percentile
    const durations = spanDurations.map((s) => s.duration);
    const percentileValue = calculatePercentile(durations, percentile, method);

    const rounded = percentileValue.toFixed(2);
    const exceedsThreshold = percentileValue > max;
    const roundedExceedsThreshold = Number(rounded) > max;
    const displayDuration =
      exceedsThreshold === roundedExceedsThreshold ? rounded : String(percentileValue);
    if (exceedsThreshold) {
      basePass = false;
      const slowestSpans = spanDurations
        .filter((s) => s.duration >= percentileValue)
        .sort((a, b) => b.duration - a.duration)
        .slice(0, 3);

      reason = `${percentile}th percentile duration (${displayDuration}ms, method=${method}) exceeds threshold ${max}ms. `;
      reason += `Slowest spans: ${slowestSpans.map((s) => `${s.name} (${s.duration}ms)`).join(', ')}`;
    } else {
      reason = `${percentile}th percentile duration (${displayDuration}ms, method=${method}) is within threshold ${max}ms`;
    }
  }

  const pass = inverse ? !basePass : basePass;
  if (inverse) {
    reason = basePass
      ? `not-trace-span-duration: latency budget for pattern "${pattern}" was satisfied, which violates the inverse assertion`
      : `not-trace-span-duration: latency budget for pattern "${pattern}" was exceeded, which is the expected outcome for the inverse assertion`;
  }

  return {
    pass,
    score: pass ? 1 : 0,
    reason: withTraceAttributeFilterContext(reason, attributes),
    assertion,
  };
};

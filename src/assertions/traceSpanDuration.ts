import { traceSpanDurationConfigError } from '../contracts/validators/traceAssertionConfig';
import { filterTraceSpans, traceVerdict } from './traceUtils';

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
    const reason = `No spans found matching pattern "${pattern}" with complete timing data${requirePresence ? ' (requirePresence: true)' : ''}`;
    return traceVerdict(assertion, inverse, true, reason, attributes, requirePresence);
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
    // Sort once for both rank selection and slow-span diagnostics.
    spanDurations.sort((a, b) => b.duration - a.duration);
    const count = spanDurations.length;
    const atRank = (rank: number) => spanDurations[count - 1 - rank].duration;
    let percentileValue: number;
    if (method === 'linear') {
      const position = percentile * (count - 1);
      const lower = atRank(Math.floor(position / 100));
      const upper = atRank(Math.ceil(position / 100));
      percentileValue = lower + (upper - lower) * ((position % 100) / 100);
    } else {
      percentileValue = atRank(Math.max(0, Math.ceil((percentile * count) / 100) - 1));
    }

    const detail = `${percentile}th percentile duration (${percentileValue}ms) [${method}]`;
    if (percentileValue > max) {
      basePass = false;
      const slowestSpans = spanDurations.slice(0, 3).filter((s) => s.duration >= percentileValue);

      reason = `${detail} exceeds threshold ${max}ms. `;
      reason += `Slowest spans: ${slowestSpans.map((s) => `${s.name} (${s.duration}ms)`).join(', ')}`;
    } else {
      reason = `${detail} is within threshold ${max}ms`;
    }
  }

  return traceVerdict(assertion, inverse, basePass, reason, attributes);
};

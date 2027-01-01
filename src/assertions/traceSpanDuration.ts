import { filterTraceSpans, withTraceAttributeFilterContext } from './traceUtils';

import type { AssertionParams, GradingResult } from '../types/index';
import type { TraceSpan } from '../types/tracing';
import type { TraceSpanAttributeFilter } from './traceUtils';

interface TraceSpanDurationValue {
  pattern?: string;
  max: number;
  percentile?: number;
  attributes?: TraceSpanAttributeFilter;
}

function calculatePercentile(durations: number[], percentile: number): number {
  if (durations.length === 0) {
    return 0;
  }

  const sorted = [...durations].sort((a, b) => a - b);
  const index = Math.ceil((percentile / 100) * sorted.length) - 1;
  return sorted[Math.max(0, index)];
}

export const handleTraceSpanDuration = ({
  assertion,
  assertionValueContext,
  inverse,
}: AssertionParams): GradingResult => {
  if (!assertionValueContext.trace || !assertionValueContext.trace.spans) {
    throw new Error('No trace data available for trace-span-duration assertion');
  }

  const value = assertion.value as TraceSpanDurationValue;
  if (!value || typeof value !== 'object' || typeof value.max !== 'number') {
    throw new Error('trace-span-duration assertion must have a value object with max property');
  }

  const { pattern = '*', max, percentile, attributes } = value;
  if (!Number.isFinite(max) || max < 0) {
    throw new Error('trace-span-duration max must be a finite non-negative number');
  }

  if (
    percentile !== undefined &&
    (!Number.isFinite(percentile) || percentile < 0 || percentile > 100)
  ) {
    throw new Error('trace-span-duration assertion percentile must be a number between 0 and 100');
  }

  const spans = assertionValueContext.trace.spans as TraceSpan[];

  // Filter spans by pattern and calculate durations
  const matchingSpans = filterTraceSpans(spans, pattern, attributes).filter(
    (span) => span.startTime !== undefined && span.endTime !== undefined,
  );

  if (matchingSpans.length === 0) {
    const pass = !inverse;
    return {
      pass,
      score: pass ? 1 : 0,
      reason: withTraceAttributeFilterContext(
        `No spans found matching pattern "${pattern}" with complete timing data`,
        attributes,
      ),
      assertion,
    };
  }

  const spanDurations = matchingSpans.map((span) => {
    return {
      name: span.name,
      duration: span.endTime! - span.startTime,
    };
  });

  let pass = true;
  let reason = '';

  if (percentile === undefined) {
    // Check all spans
    const slowSpans = spanDurations.filter((s) => s.duration > max);

    if (slowSpans.length > 0) {
      pass = false;
      const top3Slow = slowSpans.sort((a, b) => b.duration - a.duration).slice(0, 3);

      reason = `${slowSpans.length} span(s) exceed duration threshold ${max}ms. `;
      reason += `Slowest: ${top3Slow.map((s) => `${s.name} (${s.duration}ms)`).join(', ')}`;
    } else {
      const maxDuration = spanDurations.reduce(
        (maxDuration, span) => Math.max(maxDuration, span.duration),
        -Infinity,
      );
      reason = `All ${matchingSpans.length} spans matching pattern "${pattern}" completed within ${max}ms (max: ${maxDuration}ms)`;
    }
  } else {
    // Check percentile
    const durations = spanDurations.map((s) => s.duration);
    const percentileValue = calculatePercentile(durations, percentile);

    if (percentileValue > max) {
      pass = false;
      const slowestSpans = spanDurations
        .filter((s) => s.duration >= percentileValue)
        .sort((a, b) => b.duration - a.duration)
        .slice(0, 3);

      reason = `${percentile}th percentile duration (${percentileValue}ms) exceeds threshold ${max}ms. `;
      reason += `Slowest spans: ${slowestSpans.map((s) => `${s.name} (${s.duration}ms)`).join(', ')}`;
    } else {
      reason = `${percentile}th percentile duration (${percentileValue}ms) is within threshold ${max}ms`;
    }
  }

  const finalPass = inverse ? !pass : pass;
  return {
    pass: finalPass,
    score: finalPass ? 1 : 0,
    reason: withTraceAttributeFilterContext(reason, attributes),
    assertion,
  };
};

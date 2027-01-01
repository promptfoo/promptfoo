import { filterTraceSpans, withTraceAttributeFilterContext } from './traceUtils';

import type { AssertionParams, GradingResult } from '../types/index';
import type { TraceSpan } from '../types/tracing';
import type { TraceSpanAttributeFilter } from './traceUtils';

interface TraceSpanCountValue {
  pattern: string;
  min?: number;
  max?: number;
  attributes?: TraceSpanAttributeFilter;
}

export const handleTraceSpanCount = ({
  assertion,
  assertionValueContext,
  inverse,
}: AssertionParams): GradingResult => {
  if (!assertionValueContext.trace || !assertionValueContext.trace.spans) {
    throw new Error('No trace data available for trace-span-count assertion');
  }

  const value = assertion.value as TraceSpanCountValue;
  if (!value || typeof value !== 'object' || !value.pattern) {
    throw new Error('trace-span-count assertion must have a value object with pattern property');
  }

  const { pattern, min, max, attributes } = value;
  for (const bound of [min, max]) {
    if (bound !== undefined && (!Number.isInteger(bound) || bound < 0)) {
      throw new Error('trace-span-count min and max must each be a non-negative integer');
    }
  }
  if (min !== undefined && max !== undefined && min > max) {
    throw new Error('trace-span-count minimum must not exceed maximum');
  }
  const spans = assertionValueContext.trace.spans as TraceSpan[];

  // Count spans matching the pattern
  const matchingSpans = filterTraceSpans(spans, pattern, attributes);
  const count = matchingSpans.length;

  // Check against constraints
  let pass = true;
  let reason = '';

  if (min !== undefined && count < min) {
    pass = false;
    reason = `Found ${count} spans matching pattern "${pattern}", expected at least ${min}`;
  } else if (max !== undefined && count > max) {
    pass = false;
    reason = `Found ${count} spans matching pattern "${pattern}", expected at most ${max}`;
  } else {
    reason = `Found ${count} spans matching pattern "${pattern}"`;
    if (min !== undefined && max !== undefined) {
      reason += ` (expected ${min}-${max})`;
    } else if (min !== undefined) {
      reason += ` (expected at least ${min})`;
    } else if (max !== undefined) {
      reason += ` (expected at most ${max})`;
    }
  }

  // Add matched span names for debugging
  if (matchingSpans.length > 0) {
    const spanNames = [...new Set(matchingSpans.map((s) => s.name))];
    reason += `. Matched spans: ${spanNames.join(', ')}`;
  }

  const finalPass = inverse ? !pass : pass;
  return {
    pass: finalPass,
    score: finalPass ? 1 : 0,
    reason: withTraceAttributeFilterContext(reason, attributes),
    assertion,
  };
};

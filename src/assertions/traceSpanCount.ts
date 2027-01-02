import { filterTraceSpans, traceVerdict, validateTraceCount } from './traceUtils';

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
  renderedValue = assertion.value,
  assertionValueContext,
  inverse,
}: AssertionParams): GradingResult => {
  if (!assertionValueContext.trace || !assertionValueContext.trace.spans) {
    throw new Error('No trace data available for trace-span-count assertion');
  }

  const value = renderedValue as TraceSpanCountValue;
  if (!value || typeof value !== 'object' || typeof value.pattern !== 'string' || !value.pattern) {
    throw new Error('trace-span-count assertion must have a value object with pattern property');
  }

  const { pattern, min, max, attributes } = value;
  validateTraceCount(min, 'trace-span-count assertion min');
  validateTraceCount(max, 'trace-span-count assertion max');
  if (min !== undefined && max !== undefined && min > max) {
    throw new Error('trace-span-count assertion min must not exceed max');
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

  return traceVerdict(assertion, inverse, pass, reason, attributes);
};

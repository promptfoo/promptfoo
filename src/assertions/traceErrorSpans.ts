import { traceErrorSpansConfigError } from '../contracts/validators/traceAssertionConfig';
import { filterTraceSpans, withTraceAttributeFilterContext } from './traceUtils';

import type { AssertionParams, GradingResult } from '../types/index';
import type { TraceSpan } from '../types/tracing';
import type { TraceSpanAttributeFilter } from './traceUtils';

interface TraceErrorSpansValue {
  max_count?: number;
  max_percentage?: number;
  pattern?: string;
  attributes?: TraceSpanAttributeFilter;
  requirePresence?: boolean;
}

function resolveTraceErrorSpansValue(value: unknown) {
  const configError = traceErrorSpansConfigError(value);
  if (configError) {
    throw new Error(configError);
  }

  const config = typeof value === 'number' ? { max_count: value } : (value as TraceErrorSpansValue);
  const {
    max_count,
    max_percentage,
    pattern = '*',
    requirePresence = false,
    attributes,
  } = config ?? {};
  const maxCount = max_percentage === undefined ? (max_count ?? 0) : max_count;

  return { maxCount, maxPercentage: max_percentage, pattern, requirePresence, attributes };
}

function isErrorSpan(span: TraceSpan): boolean {
  // Check various ways a span might indicate an error
  if (span.statusCode === 2) {
    return true;
  }

  if (span.statusCode && span.statusCode >= 400) {
    return true;
  }

  // Check for error-related attributes
  if (span.attributes) {
    // Common attribute names that might indicate errors
    const errorKeys = ['error', 'exception', 'failed', 'failure'];
    for (const key of errorKeys) {
      if (
        span.attributes[key] === true ||
        span.attributes[key] === 'true' ||
        (typeof span.attributes[key] === 'object' && span.attributes[key] !== null)
      ) {
        return true;
      }
    }

    // Check for HTTP status codes in attributes (handle both string and number types)
    const httpStatusCode = span.attributes['http.status_code'];
    if (httpStatusCode !== undefined && httpStatusCode !== null) {
      const statusCodeNum = Number(httpStatusCode);
      if (!isNaN(statusCodeNum) && statusCodeNum >= 400) {
        return true;
      }
    }

    // Check for OTEL standard error attributes
    if (
      span.attributes['otel.status_code'] === 'ERROR' ||
      span.attributes['status.code'] === 'ERROR'
    ) {
      return true;
    }
  }

  // Check status message for error indicators
  if (span.statusMessage) {
    const errorPatterns = /error|failed|failure|exception|timeout|abort/i;
    if (errorPatterns.test(span.statusMessage)) {
      return true;
    }
  }

  return false;
}

export const handleTraceErrorSpans = ({
  assertion,
  assertionValueContext,
  inverse,
  renderedValue = assertion.value,
}: AssertionParams): GradingResult => {
  if (!assertionValueContext.trace || !assertionValueContext.trace.spans) {
    throw new Error('No trace data available for trace-error-spans assertion');
  }

  const { maxCount, maxPercentage, pattern, requirePresence, attributes } =
    resolveTraceErrorSpansValue(renderedValue);

  const spans = assertionValueContext.trace.spans as TraceSpan[];

  // Filter spans by pattern
  const matchingSpans = filterTraceSpans(spans, pattern, attributes);

  if (matchingSpans.length === 0) {
    const pass = !inverse && !requirePresence;
    const reason = inverse
      ? requirePresence
        ? `not-trace-error-spans: no spans matched pattern "${pattern}" while requirePresence is true`
        : `not-trace-error-spans: no spans matched pattern "${pattern}", so the error budget was satisfied`
      : `No spans found matching pattern "${pattern}"${requirePresence ? ' (requirePresence: true)' : ''}`;
    return {
      pass,
      score: pass ? 1 : 0,
      reason: withTraceAttributeFilterContext(reason, attributes),
      assertion,
    };
  }

  // Find error spans
  const errorSpans = matchingSpans.filter(isErrorSpan);
  const errorCount = errorSpans.length;
  const errorPercentage = (errorCount * 100) / matchingSpans.length;

  const countExceeded = maxCount !== undefined && errorCount > maxCount;
  const percentageExceeded = maxPercentage !== undefined && errorPercentage > maxPercentage;
  const basePass = !countExceeded && !percentageExceeded;
  let reason = '';

  if (inverse) {
    reason = basePass
      ? `not-trace-error-spans: error budget was satisfied for pattern "${pattern}" (${errorCount} errors), which violates the inverse assertion`
      : `not-trace-error-spans: error budget was not satisfied for pattern "${pattern}" (${errorCount} errors), which is the expected outcome for the inverse assertion`;
  } else if (countExceeded) {
    const errorDetails = errorSpans.slice(0, 3).map((span) => {
      let detail = span.name;
      if (span.statusMessage) {
        detail += ` (${span.statusMessage})`;
      } else if (span.statusCode) {
        detail += ` (status: ${span.statusCode})`;
      }
      return detail;
    });

    reason = `Found ${errorCount} error spans, expected at most ${maxCount}. `;
    reason += `Errors: ${errorDetails.join(', ')}`;
    if (errorSpans.length > 3) {
      reason += ` and ${errorSpans.length - 3} more`;
    }
  } else if (percentageExceeded) {
    const rounded = errorPercentage.toFixed(1);
    const displayPercentage = Number(rounded) > maxPercentage ? rounded : String(errorPercentage);
    reason = `Error rate ${displayPercentage}% exceeds threshold ${maxPercentage}% `;
    reason += `(${errorCount} errors out of ${matchingSpans.length} spans)`;
  } else if (errorCount === 0) {
    reason = `No errors found in ${matchingSpans.length} spans matching pattern "${pattern}"`;
  } else {
    reason = `Found ${errorCount} error(s) in ${matchingSpans.length} spans (${errorPercentage.toFixed(1)}%)`;
    if (maxCount !== undefined) {
      reason += `, within threshold of ${maxCount}`;
    }
    if (maxPercentage !== undefined) {
      reason += `, within threshold of ${maxPercentage}%`;
    }
  }

  const pass = inverse ? !basePass : basePass;

  return {
    pass,
    score: pass ? 1 : 0,
    reason: withTraceAttributeFilterContext(reason, attributes),
    assertion,
  };
};

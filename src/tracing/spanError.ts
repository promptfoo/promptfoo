import { isRedactedTraceAttribute } from './sanitizeAttributes';

import type { SpanData } from './store';

export const HOSTED_ERROR_STATUS_COMPLETE = 'promptfoo.openai.error_status_complete';
export const HOSTED_ERROR_STATUS_VERSION = 'otlp-v4';

/** Classify recorded evidence as an error, healthy, or unknown. */
export function getCapturedSpanError(span: SpanData, native: boolean): boolean | undefined {
  // Older hosted imports collapsed multiple diagnostics into a potentially incorrect code.
  const legacy =
    native && span.attributes?.[HOSTED_ERROR_STATUS_COMPLETE] !== HOSTED_ERROR_STATUS_VERSION;
  const code = legacy ? undefined : span.statusCode;
  const message = legacy ? undefined : span.statusMessage;
  let unknown = native
    ? legacy || (code !== 0 && code !== 1)
    : (code === 0 || code === undefined) &&
      typeof message === 'string' &&
      message.includes('[REDACTED]');
  const observed = isSpanError(code, message, (key) => {
    const value = span.attributes?.[key];
    if (!native && isRedactedTraceAttribute(value)) {
      unknown = true;
      // A hidden primary HTTP status still takes precedence over the fallback key.
      return NaN;
    }
    return value;
  });
  return observed || (unknown ? undefined : false);
}

/** Classify a span before persisting, or from its decoded trace attributes during grading. */
export function isSpanError(
  statusCode: number | undefined,
  statusMessage: string | undefined,
  attribute: (key: string) => unknown,
  httpFailure?: boolean,
): boolean {
  if (statusCode === 2 || (statusCode !== undefined && statusCode >= 400)) {
    return true;
  }
  for (const key of ['error', 'exception', 'failed', 'failure']) {
    const value = attribute(key);
    if (value === true || value === 'true' || (typeof value === 'object' && value !== null)) {
      return true;
    }
  }
  const errorType = attribute('error.type');
  return (
    (httpFailure ??
      Number(attribute('http.response.status_code') ?? attribute('http.status_code')) >= 400) ||
    (typeof errorType === 'string' && /\S/.test(errorType)) ||
    attribute('otel.status_code') === 'ERROR' ||
    attribute('status.code') === 'ERROR' ||
    ((statusCode === undefined || statusCode === 0) &&
      /error|failed|failure|exception|timeout|abort/i.test(statusMessage ?? ''))
  );
}

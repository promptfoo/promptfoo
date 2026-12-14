import { readBoundedText } from './fetch/responseBody';
import { sanitizeObject, sanitizeUrl, sanitizeUrlEncodedString } from './sanitizer';

const URL_ATTRIBUTES = new Set(['url', 'url.full', 'url.original', 'url.path', 'http.target']);

/** Keep non-secret URL components in OpenTelemetry spans and log contexts. */
export function sanitizeUrlAttribute(key: string, value: string) {
  if (key === 'url.query' || key === 'url.fragment') {
    const prefix = /^[?#]/.test(value) ? value[0] : '';
    return prefix + sanitizeUrlEncodedString(value.slice(prefix.length));
  }
  return URL_ATTRIBUTES.has(key) || key.endsWith('.url') ? sanitizeUrl(value) : value;
}

export function sanitizeLogContext(context: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(context)) {
    fields[key] =
      typeof value === 'string' ? sanitizeUrlAttribute(key.toLowerCase(), value) : value;
  }
  return sanitizeObject(fields, { context: 'log context' });
}

export interface RequestLogOptions {
  url: string;
  requestBody: BodyInit | null | undefined;
  requestMethod: string;
  response?: Response | null;
  error?: boolean;
  omitResponseBody?: boolean;
}

export async function requestLogContext({
  url,
  requestBody,
  requestMethod,
  response,
  omitResponseBody,
}: RequestLogOptions) {
  let responseText = '';
  // Do not tee SSE streams. Bound other bodies too, since gateways can mislabel them.
  if (
    response &&
    !omitResponseBody &&
    !response.headers?.get('content-type')?.toLowerCase().includes('text/event-stream')
  ) {
    try {
      responseText = await readBoundedText(response.clone(), 64 * 1024, { requireComplete: true });
    } catch {
      responseText = 'Unable to read response';
    }
  }
  return {
    message: 'API request',
    url: sanitizeUrl(url),
    method: requestMethod,
    requestBody: sanitizeObject(requestBody, { context: 'request body' }),
    ...(response && {
      status: response.status,
      statusText: response.statusText,
    }),
    ...(responseText && { response: responseText }),
  };
}

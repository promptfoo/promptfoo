import logger from '../../logger';
import { getNormalizedToolAttributes } from '../toolAttributes';
import {
  fetchWithProxy,
  readLimitedResponse,
  releaseResponse,
  validateTraceProviderEndpoint,
} from './fetch';
import { TraceProviderError } from './types';

import type { SpanData } from '../store';
import type {
  FetchTraceOptions,
  FetchTraceResult,
  TraceProvider,
  TraceProviderConfig,
} from './types';

interface BraintrustSpan {
  id?: string;
  span_id?: string;
  root_span_id?: string;
  span_parents?: string[];
  created?: string;
  input?: unknown;
  output?: unknown;
  error?: unknown;
  metadata?: Record<string, unknown>;
  metrics?: Record<string, unknown>;
  span_attributes?: Record<string, unknown>;
}

interface BraintrustQueryResponse {
  rows?: unknown[];
  data?: unknown[];
}

const MAX_SPANS = 10_000;
const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/i;
const PROJECT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A JSON number may be half a floating-point step away from the wire value.
function halfStep(value: number): number {
  return Number.isFinite(value) ? 2 ** (Math.floor(Math.log2(Math.abs(value))) - 53) : 0;
}

function timestamp(value: unknown) {
  if (typeof value === 'number') {
    const scale = value < 10_000_000_000 ? 1000 : 1;
    if (!Number.isFinite(value) || Math.abs(value * scale) > 8.64e15) {
      return undefined;
    }
    // Split before scaling so equal timestamps in different units still compare equal.
    const whole = Math.trunc(value);
    const uncertainty = halfStep(value) * scale;
    return {
      ms: whole * scale,
      fraction: (value - whole) * scale,
      uncertainty,
      storedMs: Math.round(value * scale),
    };
  }
  if (typeof value === 'string') {
    // Keep the submillisecond tail separate so it cannot round up past a cutoff.
    const ms = Date.parse(value);
    const tail = /\d{2}:\d{2}:\d{2}\.\d{3}(\d{1,6})/.exec(value)?.[1];
    const fraction = tail ? Number(`0.${tail}`) : 0;
    // Preserve Date.parse output for storage and trajectory ordering.
    return Number.isNaN(ms) ? undefined : { ms, fraction, uncertainty: 0, storedMs: ms };
  }
  return undefined;
}

function spanTiming(row: BraintrustSpan, cutoff?: number) {
  const startTime = timestamp(row.metrics?.start) ?? timestamp(row.created);
  if (!startTime) {
    return null;
  }
  if (cutoff !== undefined) {
    const tolerance = Number.isInteger(cutoff) ? 0 : halfStep(cutoff);
    if (startTime.fraction + startTime.uncertainty + tolerance < cutoff - startTime.ms) {
      return null;
    }
  }

  const endTime = timestamp(row.metrics?.end);
  if (row.metrics?.end != null && !endTime) {
    return null;
  }
  if (endTime) {
    const reversedBy = startTime.ms - endTime.ms + (startTime.fraction - endTime.fraction);
    const tolerance = Math.min(1, startTime.uncertainty + endTime.uncertainty);
    if (reversedBy > 0 && reversedBy >= tolerance) {
      return null;
    }
  }
  return {
    startTime: startTime.storedMs,
    ...(endTime && { endTime: Math.max(startTime.storedMs, endTime.storedMs) }),
  };
}

function isSpanId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function transformSpan(value: unknown, options?: FetchTraceOptions): SpanData | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const row = value as BraintrustSpan;
  // Empty span IDs historically fell back to the event ID. Reject malformed non-string IDs.
  const spanId = row.span_id == null || row.span_id === '' ? row.id : row.span_id;
  if (!isSpanId(spanId)) {
    return null;
  }
  const timing = spanTiming(row, options?.earliestStartTime);
  if (!timing) {
    return null;
  }
  if (
    row.span_parents != null &&
    (!Array.isArray(row.span_parents) || !row.span_parents.every(isSpanId))
  ) {
    return null;
  }

  const parentSpanId = row.span_parents
    ?.slice()
    .reverse()
    .find((parent) => parent !== spanId);
  const name =
    typeof row.span_attributes?.name === 'string' ? row.span_attributes.name : 'braintrust.span';
  const isToolSpan = row.span_attributes?.type === 'tool';
  const attributes: Record<string, unknown> = {
    ...row.metadata,
    ...row.span_attributes,
    ...(row.metrics && { 'braintrust.metrics': row.metrics }),
    ...(row.input !== undefined && { 'braintrust.input': row.input }),
    ...(row.output !== undefined && { 'braintrust.output': row.output }),
    ...(typeof row.span_attributes?.type === 'string' && {
      'braintrust.span.type': row.span_attributes.type,
    }),
    ...(isToolSpan && getNormalizedToolAttributes(name, row.input)),
  };

  return {
    spanId,
    ...(parentSpanId && { parentSpanId }),
    name,
    ...timing,
    attributes,
    statusCode: row.error ? 2 : 1,
    ...(typeof row.error === 'string' && row.error && { statusMessage: row.error }),
  };
}

/** Retrieve Braintrust project traces correlated with an OpenTelemetry trace ID. */
export class BraintrustProvider implements TraceProvider {
  readonly id = 'braintrust';
  private readonly baseUrl: string;
  private readonly projectId: string;
  private readonly token: string;

  constructor(private readonly config: TraceProviderConfig) {
    if (!config.endpoint) {
      throw new Error('Braintrust provider requires endpoint configuration');
    }
    if (!config.projectId || !PROJECT_ID_PATTERN.test(config.projectId)) {
      throw new Error('Braintrust provider requires a valid projectId');
    }
    if (!config.auth?.token) {
      throw new Error('Braintrust provider requires an auth token');
    }

    validateTraceProviderEndpoint(config.endpoint, 'Braintrust');
    if (
      config.timeout !== undefined &&
      (!Number.isSafeInteger(config.timeout) || config.timeout <= 0)
    ) {
      throw new Error('Braintrust provider timeout must be a positive integer');
    }

    this.baseUrl = config.endpoint.replace(/\/$/, '');
    this.projectId = config.projectId;
    this.token = config.auth.token;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = { ...this.config.headers };
    for (const header of Object.keys(headers)) {
      if (['accept', 'authorization', 'content-type'].includes(header.toLowerCase())) {
        delete headers[header];
      }
    }

    return {
      ...headers,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.token}`,
    };
  }

  async fetchTrace(traceId: string, options?: FetchTraceOptions): Promise<FetchTraceResult | null> {
    if (!TRACE_ID_PATTERN.test(traceId) || /^0+$/.test(traceId)) {
      throw new TraceProviderError('Trace ID must contain 32 hexadecimal characters');
    }

    const normalizedTraceId = traceId.toLowerCase();
    const maxSpans = Math.min(options?.maxSpans ?? MAX_SPANS, MAX_SPANS);
    // Braintrust native root_span_id values do not necessarily match W3C trace IDs.
    // Customers should log the propagated ID as metadata.trace_id or metadata.promptfoo_trace_id.
    // The traces shape returns every span in a matching trace, including child spans that do
    // not repeat the correlation metadata.
    const query = [
      'SELECT id, span_id, root_span_id, span_parents, created, input, output,',
      '  error, metadata, metrics, span_attributes',
      `FROM project_logs('${this.projectId}', shape => 'traces')`,
      'WHERE created >= now() - INTERVAL 1 DAY',
      `  AND (metadata.trace_id = '${normalizedTraceId}'`,
      `    OR metadata.promptfoo_trace_id = '${normalizedTraceId}'`,
      `    OR metadata."promptfoo.trace_id" = '${normalizedTraceId}'`,
      `    OR root_span_id = '${normalizedTraceId}')`,
      `LIMIT ${maxSpans}`,
    ].join('\n');

    const timeoutSignal = AbortSignal.timeout(this.config.timeout ?? 10_000);
    const signal = options?.abortSignal
      ? AbortSignal.any([timeoutSignal, options.abortSignal])
      : timeoutSignal;
    const response = await fetchWithProxy(`${this.baseUrl}/btql`, {
      disableTransientRetries: true,
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify({ query, fmt: 'json' }),
      redirect: 'error',
      signal,
    });

    if (response.status === 404) {
      await releaseResponse(response, 'Braintrust');
      throw new TraceProviderError(
        'Braintrust BTQL endpoint returned HTTP 404; check the endpoint and project configuration',
        { statusCode: response.status },
      );
    }
    const body = await readLimitedResponse(response, 'Braintrust');

    const result = JSON.parse(body) as BraintrustQueryResponse;
    const rows = result.rows ?? result.data;
    if (!Array.isArray(rows)) {
      throw new TraceProviderError('Braintrust returned an invalid query response');
    }
    if (rows.length === 0) {
      return null;
    }

    const spans: SpanData[] = [];
    for (const row of rows) {
      if (spans.length >= maxSpans) {
        break;
      }
      const span = transformSpan(row, options);
      if (!span) {
        logger.warn('[BraintrustProvider] Skipping malformed span');
        continue;
      }
      spans.push(span);
    }

    return spans.length > 0 ? { spans, fetchedAt: Date.now() } : null;
  }
}

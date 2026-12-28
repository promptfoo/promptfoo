import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { getActiveSpanRole, type PromptfooSpanRole, SPAN_ROLE_ATTRIBUTE } from './spanRoles';
import type { Span } from '@opentelemetry/api';
import type { SpanProcessor } from '@opentelemetry/sdk-trace';

import type { ParsedTrace } from './types';

// A collector may return wrappers long after export, including when the host owns
// the exporter. Bind each role to one wrapper without retaining completed spans.
const key = randomBytes(32);
const HOSTED_REQUEST_ATTRIBUTE = 'promptfoo.openai.hosted_trace_requested';
export const SPAN_ORIGIN_ATTRIBUTE = 'promptfoo.span.origin';

function origin(
  traceId: string,
  spanId: string,
  parentId: string | undefined,
  name: string,
  role: string | undefined,
  hosted: boolean,
) {
  return createHmac('sha256', key)
    .update(JSON.stringify([traceId, spanId, parentId || '', name, role, hosted]))
    .digest();
}

// Reserve SDK attribute capacity for telemetry. Add the signature only to the
// copy sent to the collector. Host-owned SDKs require an ordinary attribute.
const origins = new WeakMap<object, string | null>();
const hostedRequests = new WeakSet<Span>();

export function withSpanOrigins(collector?: SpanProcessor): SpanProcessor {
  return {
    onStart(span, context) {
      origins.set(span, collector ? '' : null);
      collector?.onStart(span, context);
    },
    onEnd(span) {
      const signature = origins.get(span);
      origins.delete(span);
      collector?.onEnd(
        signature
          ? Object.assign(Object.create(span), {
              attributes: { ...span.attributes, [SPAN_ORIGIN_ATTRIBUTE]: signature },
            })
          : span,
      );
    },
    forceFlush: async () => collector?.forceFlush(),
    shutdown: async () => collector?.shutdown(),
  };
}

export function markEvaluatorSpan(
  span: Span,
  role: PromptfooSpanRole | undefined,
  name: string,
  parentId?: string,
  hosted = hostedRequests.has(span),
): void {
  if ((!role && !hosted) || origins.get(span) === null || !span.isRecording()) {
    return;
  }
  if (hosted) {
    hostedRequests.add(span);
  }
  const { traceId, spanId } = span.spanContext();
  const signature = origin(traceId, spanId, parentId, name, role, hosted).toString('hex');
  if (origins.has(span)) {
    origins.set(span, signature);
  } else {
    span.setAttribute(SPAN_ORIGIN_ATTRIBUTE, signature);
  }
}

export function markHostedRequest(span: Span, traceparent: string): void {
  span.setAttribute(HOSTED_REQUEST_ATTRIBUTE, true);
  markEvaluatorSpan(span, getActiveSpanRole(), 'invoke_agent', traceparent.split('-')[2], true);
}

// Verify the original wire tuple. Only remove fields from the destination so
// a redaction policy can still scrub echoes and withhold the role itself.
export function setReceivedSpanOwnership(
  { traceId, span }: ParsedTrace,
  attributes = span.attributes,
): void {
  if (!attributes) {
    return;
  }
  // Only the native importer writes this marker directly to the trace store.
  delete attributes['promptfoo.openai.hosted_trace'];
  const hosted = span.attributes?.[HOSTED_REQUEST_ATTRIBUTE] === true;
  if (!hosted) {
    delete attributes[HOSTED_REQUEST_ATTRIBUTE];
  }
  const role = span.attributes?.[SPAN_ROLE_ATTRIBUTE];
  const received = span.attributes?.[SPAN_ORIGIN_ATTRIBUTE];
  delete attributes[SPAN_ORIGIN_ATTRIBUTE];
  if (
    (role !== undefined && typeof role !== 'string') ||
    typeof received !== 'string' ||
    !/^[a-f0-9]{64}$/.test(received) ||
    !timingSafeEqual(
      Buffer.from(received, 'hex'),
      origin(traceId, span.spanId, span.parentSpanId, span.name, role, hosted),
    )
  ) {
    delete attributes[SPAN_ROLE_ATTRIBUTE];
    delete attributes[HOSTED_REQUEST_ATTRIBUTE];
  }
}

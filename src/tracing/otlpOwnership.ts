import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { type PromptfooSpanRole, SPAN_ROLE_ATTRIBUTE } from './spanRoles';
import type { Span } from '@opentelemetry/api';
import type { SpanProcessor } from '@opentelemetry/sdk-trace';

import type { ParsedTrace } from './types';

// A collector may return wrappers long after export, including when the host owns
// the exporter. Bind each role to one wrapper without retaining completed spans.
const key = randomBytes(32);
export const SPAN_ORIGIN_ATTRIBUTE = 'promptfoo.span.origin';

function origin(
  traceId: string,
  spanId: string,
  parentId: string | undefined,
  name: string,
  role: string,
) {
  return createHmac('sha256', key)
    .update(JSON.stringify([traceId, spanId, parentId || '', name, role]))
    .digest();
}

// Reserve SDK attribute capacity for telemetry. Add the signature only to the
// copy sent to the collector. Host-owned SDKs require an ordinary attribute.
const origins = new WeakMap<object, PromptfooSpanRole | null>();

export function withSpanOrigins(collector?: SpanProcessor): SpanProcessor {
  return {
    onStart(span, context) {
      origins.set(span, null);
      collector?.onStart(span, context);
    },
    onEnd(span) {
      const role = origins.get(span);
      origins.delete(span);
      if (!collector || !role) {
        return collector?.onEnd(span);
      }
      // Authenticate the final SDK identity, including child spans renamed after creation.
      const { traceId, spanId } = span.spanContext();
      const signature = origin(
        traceId,
        spanId,
        span.parentSpanContext?.spanId,
        span.name,
        role,
      ).toString('hex');
      collector.onEnd(
        Object.assign(Object.create(span), {
          attributes: { ...span.attributes, [SPAN_ORIGIN_ATTRIBUTE]: signature },
        }),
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
): void {
  if (!role || !span.isRecording()) {
    return;
  }
  if (origins.has(span)) {
    origins.set(span, role);
    return;
  }
  const { traceId, spanId } = span.spanContext();
  span.setAttribute(
    SPAN_ORIGIN_ATTRIBUTE,
    origin(traceId, spanId, parentId, name, role).toString('hex'),
  );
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
  const role = span.attributes?.[SPAN_ROLE_ATTRIBUTE];
  const received = span.attributes?.[SPAN_ORIGIN_ATTRIBUTE];
  delete attributes[SPAN_ORIGIN_ATTRIBUTE];
  if (
    typeof role !== 'string' ||
    typeof received !== 'string' ||
    !/^[a-f0-9]{64}$/.test(received) ||
    !timingSafeEqual(
      Buffer.from(received, 'hex'),
      origin(traceId, span.spanId, span.parentSpanId, span.name, role),
    )
  ) {
    delete attributes[SPAN_ROLE_ATTRIBUTE];
  }
}

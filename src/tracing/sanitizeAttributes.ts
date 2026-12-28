import { isUrlAttribute, sanitizeUrlAttribute } from '../logger';
import { hasBodyCaptureMarker, PromptfooAttributes, truncateBody } from './genaiTracer';

// A downgrade marker only: its absence never establishes complete or reliable evidence.
export const UNRELIABLE_SPAN_ATTRIBUTE = 'promptfoo.trace.evidence.unreliable';

export const MAX_HOSTED_ARGUMENT_BYTES = 64 * 1024;
const HOSTED_ARGUMENT_KEYS = ['tool.arguments', 'gen_ai.tool.call.arguments'];

export interface AttributeSanitizationOptions {
  onRedact?: (value: unknown) => void;
  redactAttributes?: string[];
  sanitizeSensitiveAttributes?: boolean;
  truncateValues?: boolean;
}

// Match normalized names; the cookie pattern also covers set-cookie.
const SENSITIVE_ATTRIBUTE_PATTERN = /authorization|cookie|token|apikey|secret|password|passphrase/;

/** Older exports could remove a body without recording whether the span originally had one. */
export function isMissingTraceBodyUncertain(
  key: string,
  attributes: Record<string, unknown>,
  metadata?: Record<string, unknown>,
): boolean {
  if (Object.prototype.hasOwnProperty.call(attributes, key)) {
    return false;
  }
  const { REQUEST_BODY, RESPONSE_BODY, REQUEST_BODY_STRIPPED, RESPONSE_BODY_STRIPPED } =
    PromptfooAttributes;
  if (key !== REQUEST_BODY && key !== RESPONSE_BODY) {
    return false;
  }
  const marker = key === REQUEST_BODY ? REQUEST_BODY_STRIPPED : RESPONSE_BODY_STRIPPED;
  return (
    metadata?.localBodyAttributeLossTracked !== true ||
    Object.prototype.hasOwnProperty.call(attributes, marker)
  );
}

// Match normalized names; the cookie pattern also covers set-cookie.
const MAX_ATTRIBUTE_LENGTH = 400;
const CUSTOM_REDACTION = '[REDACTED]';
const SENSITIVE_REDACTION = '<redacted>';

const SAFE_TOKEN_ATTRIBUTE_KEYS = new Set([
  'gen_ai.request.max_tokens',
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.output_tokens',
  'gen_ai.usage.reasoning.output_tokens',
  'gen_ai.usage.cache_read.input_tokens',
  'gen_ai.usage.cache_creation.input_tokens',
  'promptfoo.usage.total_tokens',
  'promptfoo.usage.cached_response_tokens',
  'promptfoo.usage.accepted_prediction_tokens',
  'promptfoo.usage.rejected_prediction_tokens',
  // Preserve token counts from externally instrumented LLM applications.
  'llm.usage.prompt_tokens',
  'llm.usage.completion_tokens',
  'llm.usage.total_tokens',
  // Keep historical span attributes readable after upgrading.
  'gen_ai.usage.total_tokens',
  'gen_ai.usage.cached_tokens',
  'gen_ai.usage.reasoning_tokens',
  'gen_ai.usage.accepted_prediction_tokens',
  'gen_ai.usage.rejected_prediction_tokens',
  'gen_ai.usage.cache_read_input_tokens',
  'gen_ai.usage.cache_creation_input_tokens',
]);

/** Preserve recognized token-count fields even when extending credential-name detection. */
export function isSensitiveTraceAttribute(
  key: string,
  additionalCheck?: (key: string) => boolean,
): boolean {
  const lowerKey = key.toLowerCase();
  return (
    !SAFE_TOKEN_ATTRIBUTE_KEYS.has(lowerKey) &&
    (SENSITIVE_ATTRIBUTE_PATTERN.test(lowerKey.replace(/[^a-z0-9]/g, '')) ||
      additionalCheck?.(key) === true)
  );
}

export function isRedactedTraceAttribute(value: unknown): boolean {
  return value === CUSTOM_REDACTION || value === SENSITIVE_REDACTION;
}

/** Replaced values can only rule out matches incompatible with the retained prefix. */
export function isUncertainTraceAttributeMatch(
  key: string,
  stored: unknown,
  expected: unknown,
): boolean {
  if (isRedactedTraceAttribute(stored)) {
    return true;
  }
  if (typeof stored !== 'string' || typeof expected !== 'string') {
    return false;
  }
  const truncated = stored.length === MAX_ATTRIBUTE_LENGTH + 1 && stored.endsWith('…');
  const matchesStored = (value: string) =>
    truncated
      ? value.length > MAX_ATTRIBUTE_LENGTH && value.startsWith(stored.slice(0, -1))
      : value === stored;
  if (truncated && matchesStored(expected)) {
    return true;
  }
  const lowerKey = key.toLowerCase();
  if (isUrlAttribute(lowerKey)) {
    const sanitized = sanitizeUrlAttribute(lowerKey, expected);
    if (
      matchesStored(sanitized) &&
      (sanitized !== expected || /%5bredacted%5d|\[REDACTED\]|\*\*\*:\*\*\*@/i.test(stored))
    ) {
      return true;
    }
  }
  if (!hasBodyCaptureMarker(stored) && !(truncated && stored.includes('<'))) {
    return false;
  }
  // GenAI sanitizes bodies and provider-specific attributes before export shortens them again.
  // The export may have cut a redaction placeholder after its opening '<'.
  return (
    stored === expected ||
    matchesStored(truncateBody(expected, false)) ||
    matchesStored(truncateBody(expected))
  );
}

export function sanitizeTraceAttributes(
  attributes: Record<string, any> | null | undefined,
  options: AttributeSanitizationOptions = {},
): Record<string, any> {
  if (!attributes) {
    return {};
  }

  const {
    redactAttributes = [],
    sanitizeSensitiveAttributes = true,
    truncateValues = true,
  } = options;
  const customPatterns = [
    ...new Set(
      redactAttributes
        .map((pattern) => (typeof pattern === 'string' ? pattern.trim().toLowerCase() : ''))
        .filter((pattern) => pattern.length > 0),
    ),
  ];

  const sanitizeValue = (key: string, value: any): any => {
    // Match OTLP ProtoJSON and preserve these values through JSON-backed storage.
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return String(value);
    }
    if (typeof value === 'string') {
      const text = sanitizeUrlAttribute(key, value);
      return truncateValues && text.length > MAX_ATTRIBUTE_LENGTH
        ? `${text.slice(0, MAX_ATTRIBUTE_LENGTH)}…`
        : text;
    }
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(key, item));
    }
    if (value && typeof value === 'object') {
      return sanitizeObject(value);
    }
    return value;
  };

  // The receiver strips the native owner from untrusted span attributes.
  // Older received spans carry the receiver's span kind alongside any forged owner.
  const owner = attributes['promptfoo.openai.hosted_trace'];
  const hostedArguments = attributes['gen_ai.tool.call.arguments'];
  const preserveHosted =
    typeof owner === 'string' &&
    /^(?!0+$)[0-9a-f]{16}$/i.test(owner) &&
    !('otel.span.kind' in attributes) &&
    attributes['gen_ai.operation.name'] === 'execute_tool' &&
    typeof hostedArguments === 'string' &&
    hostedArguments.length <= MAX_HOSTED_ARGUMENT_BYTES &&
    hostedArguments === attributes['tool.arguments'] &&
    new TextEncoder().encode(hostedArguments).byteLength <= MAX_HOSTED_ARGUMENT_BYTES;

  const matches = (key: string) => customPatterns.some((pattern) => key.includes(pattern));
  // The aliases can carry the same payload even on untrusted or malformed spans.
  if (HOSTED_ARGUMENT_KEYS.some(matches)) {
    customPatterns.push(...HOSTED_ARGUMENT_KEYS);
  }
  const sanitizeObject = (object: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(object).map(([key, value]) => {
        const lowerKey = key.toLowerCase();
        const argument =
          preserveHosted && object === attributes && HOSTED_ARGUMENT_KEYS.includes(key);
        if (matches(lowerKey)) {
          options.onRedact?.(value);
          return [key, CUSTOM_REDACTION];
        }
        if (sanitizeSensitiveAttributes && isSensitiveTraceAttribute(lowerKey)) {
          return [key, SENSITIVE_REDACTION];
        }
        return [key, argument ? value : sanitizeValue(lowerKey, value)];
      }),
    );
  const sanitized = sanitizeObject(attributes);
  // Redaction must never make a damaged span appear trustworthy.
  if (attributes[UNRELIABLE_SPAN_ATTRIBUTE] === true) {
    sanitized[UNRELIABLE_SPAN_ATTRIBUTE] = true;
  }
  return sanitized;
}

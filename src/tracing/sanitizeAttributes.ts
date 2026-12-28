import { sanitizeUrlAttribute } from '../logger';

// A downgrade marker only: its absence never establishes complete or reliable evidence.
export const UNRELIABLE_SPAN_ATTRIBUTE = 'promptfoo.trace.evidence.unreliable';

export interface AttributeSanitizationOptions {
  onRedact?: (value: unknown) => void;
  redactAttributes?: string[];
  sanitizeSensitiveAttributes?: boolean;
  truncateValues?: boolean;
}

// Match normalized names; the cookie pattern also covers set-cookie.
const SENSITIVE_ATTRIBUTE_PATTERN = /authorization|cookie|token|apikey|secret|password|passphrase/;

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
      return truncateValues && text.length > 400 ? `${text.slice(0, 400)}…` : text;
    }
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(key, item));
    }
    if (value && typeof value === 'object') {
      return sanitizeObject(value);
    }
    return value;
  };

  const sanitizeObject = (object: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(object).map(([key, value]) => {
        const lowerKey = key.toLowerCase();
        if (customPatterns.some((pattern) => lowerKey.includes(pattern))) {
          options.onRedact?.(value);
          return [key, '[REDACTED]'];
        }
        if (sanitizeSensitiveAttributes && isSensitiveTraceAttribute(lowerKey)) {
          return [key, '<redacted>'];
        }
        return [key, sanitizeValue(lowerKey, value)];
      }),
    );
  const sanitized = sanitizeObject(attributes);
  // Redaction must never make a damaged span appear trustworthy.
  if (attributes[UNRELIABLE_SPAN_ATTRIBUTE] === true) {
    sanitized[UNRELIABLE_SPAN_ATTRIBUTE] = true;
  }
  return sanitized;
}

import { hasBodyCaptureMarker, PromptfooAttributes, truncateBody } from './genaiTracer';

export const MAX_HOSTED_ARGUMENT_BYTES = 64 * 1024;

export interface AttributeSanitizationOptions {
  redactAttributes?: string[];
  sanitizeSensitiveAttributes?: boolean;
  truncateValues?: boolean;
}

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
const SENSITIVE_ATTRIBUTE_PATTERN = /authorization|cookie|token|apikey|secret|password|passphrase/;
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
export function isUncertainTraceAttributeMatch(stored: unknown, expected: unknown): boolean {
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

  const sanitizeValue = (value: any): any => {
    if (typeof value === 'string') {
      return truncateValues && value.length > MAX_ATTRIBUTE_LENGTH
        ? `${value.slice(0, MAX_ATTRIBUTE_LENGTH)}…`
        : value;
    }
    if (Array.isArray(value)) {
      return value.map(sanitizeValue);
    }
    if (value && typeof value === 'object') {
      return sanitizeTraceAttributes(value as Record<string, any>, options);
    }
    return value;
  };

  // Only native importer spans carry this owner. Their two bounded JSON aliases
  // must remain parseable when exported and replayed. Custom redactions still win.
  const argumentKeys = ['tool.arguments', 'gen_ai.tool.call.arguments'];
  const hostedArguments = attributes['gen_ai.tool.call.arguments'];
  const preserveHosted =
    typeof attributes['promptfoo.openai.hosted_trace'] === 'string' &&
    /^[0-9a-f]{16}$/.test(attributes['promptfoo.openai.hosted_trace']) &&
    attributes['gen_ai.operation.name'] === 'execute_tool' &&
    typeof hostedArguments === 'string' &&
    hostedArguments.length <= MAX_HOSTED_ARGUMENT_BYTES &&
    hostedArguments === attributes['tool.arguments'];

  const sanitized: Record<string, any> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (customPatterns.some((pattern) => key.toLowerCase().includes(pattern))) {
      sanitized[key] = CUSTOM_REDACTION;
      continue;
    }
    if (sanitizeSensitiveAttributes && isSensitiveTraceAttribute(key)) {
      sanitized[key] = SENSITIVE_REDACTION;
      continue;
    }
    if (preserveHosted && argumentKeys.includes(key)) {
      sanitized[key] = customPatterns.some((pattern) =>
        argumentKeys.some((alias) => alias.includes(pattern)),
      )
        ? CUSTOM_REDACTION
        : value;
    } else {
      sanitized[key] = sanitizeValue(value);
    }
  }

  return sanitized;
}

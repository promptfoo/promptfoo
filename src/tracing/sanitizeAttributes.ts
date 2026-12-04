export const MAX_HOSTED_ARGUMENT_BYTES = 64 * 1024;
const HOSTED_ARGUMENT_KEYS = ['tool.arguments', 'gen_ai.tool.call.arguments'];

export interface AttributeSanitizationOptions {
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

  const matchesCustomRedaction = (key: string) =>
    customPatterns.some((pattern) => key.toLowerCase().includes(pattern));
  const sanitizeValue = (value: any): any => {
    if (typeof value === 'string') {
      return truncateValues && value.length > 400 ? `${value.slice(0, 400)}…` : value;
    }
    if (Array.isArray(value)) {
      return value.map(sanitizeValue);
    }
    if (value && typeof value === 'object') {
      return sanitizeRecord(value as Record<string, any>);
    }
    return value;
  };

  function sanitizeRecord(record: Record<string, any>, preserveHosted = false) {
    const redactHosted = preserveHosted && HOSTED_ARGUMENT_KEYS.some(matchesCustomRedaction);
    const sanitized: Record<string, any> = {};
    for (const [key, value] of Object.entries(record)) {
      const isHostedArgument = preserveHosted && HOSTED_ARGUMENT_KEYS.includes(key);
      if (matchesCustomRedaction(key) || (isHostedArgument && redactHosted)) {
        sanitized[key] = '[REDACTED]';
      } else if (sanitizeSensitiveAttributes && isSensitiveTraceAttribute(key)) {
        sanitized[key] = '<redacted>';
      } else {
        sanitized[key] = isHostedArgument ? value : sanitizeValue(value);
      }
    }
    return sanitized;
  }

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
  return sanitizeRecord(attributes, preserveHosted);
}

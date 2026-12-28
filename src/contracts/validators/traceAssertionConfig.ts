// Shared value checks for trace assertion handlers and the Eval Creator.
function finiteNonNegativeNumberError(value: unknown, label: string): string | undefined {
  return Number.isFinite(value) && (value as number) >= 0
    ? undefined
    : `${label} must be a finite non-negative number`;
}

function finiteNonNegativeIntegerError(value: unknown, label: string): string | undefined {
  return Number.isInteger(value) && (value as number) >= 0
    ? undefined
    : `${label} must be a finite non-negative integer`;
}

export function traceAttributesError(attributes: unknown): string | undefined {
  if (
    attributes !== undefined &&
    (!attributes ||
      typeof attributes !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(attributes)) ||
      Object.values(attributes).some(
        (value) =>
          typeof value !== 'string' && typeof value !== 'boolean' && !Number.isFinite(value),
      ))
  ) {
    return 'Trace assertion attributes must be an object with string, boolean, or finite number values';
  }
  return undefined;
}

export function traceSpanCountBoundsError(value: {
  min?: unknown;
  max?: unknown;
  attributes?: unknown;
}): string | undefined {
  const { min, max } = value;
  if (min === undefined && max === undefined) {
    return 'trace-span-count assertion must include a min or max property';
  }
  for (const [key, bound] of Object.entries({ min, max })) {
    if (bound !== undefined) {
      const error = finiteNonNegativeIntegerError(bound, `trace-span-count assertion ${key}`);
      if (error) {
        return error;
      }
    }
  }
  return min !== undefined && max !== undefined && (max as number) < (min as number)
    ? 'trace-span-count assertion max must be greater than or equal to min'
    : traceAttributesError(value.attributes);
}

export function traceSpanDurationConfigError(value: {
  pattern?: unknown;
  max?: unknown;
  attributes?: unknown;
  percentile?: unknown;
  method?: unknown;
  requirePresence?: unknown;
}): string | undefined {
  const { pattern, max, percentile, method = 'nearest', requirePresence } = value;
  const error =
    finiteNonNegativeNumberError(max, 'trace-span-duration assertion max') ??
    filterError('trace-span-duration', pattern, requirePresence);
  if (error) {
    return error;
  }
  if (percentile !== undefined) {
    if (
      !Number.isFinite(percentile) ||
      (percentile as number) < 0 ||
      (percentile as number) > 100
    ) {
      return 'trace-span-duration assertion percentile must be between 0 and 100';
    }
    if (method !== 'nearest' && method !== 'linear') {
      return 'trace-span-duration assertion method must be "nearest" or "linear"';
    }
  }
  return traceAttributesError(value.attributes);
}

export function traceErrorSpansConfigError(value: unknown): string | undefined {
  if (typeof value === 'number') {
    return finiteNonNegativeIntegerError(value, 'trace-error-spans assertion max_count');
  }
  if (value === undefined) {
    return undefined;
  }
  if (
    !value ||
    typeof value !== 'object' ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    return 'trace-error-spans assertion requires a number or a configuration object';
  }
  const {
    pattern,
    requirePresence,
    max_count = 0,
    max_percentage = 0,
    attributes,
  } = value as Record<string, unknown>;
  return (
    filterError('trace-error-spans', pattern, requirePresence) ??
    finiteNonNegativeIntegerError(max_count, 'trace-error-spans assertion max_count') ??
    finiteNonNegativeNumberError(max_percentage, 'trace-error-spans assertion max_percentage') ??
    ((max_percentage as number) > 100
      ? 'trace-error-spans assertion max_percentage must be between 0 and 100'
      : traceAttributesError(attributes))
  );
}

function filterError(type: string, pattern: unknown = '*', requirePresence: unknown = false) {
  if (typeof pattern !== 'string' || !pattern.trim()) {
    return `${type} assertion pattern must be a non-empty string`;
  }
  if (typeof requirePresence !== 'boolean') {
    return `${type} assertion requirePresence must be a boolean`;
  }
}

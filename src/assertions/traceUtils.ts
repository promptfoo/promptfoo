/**
 * Shared utilities for trace assertions
 */

export type TraceSpanAttributeFilter = Record<string, string | number | boolean>;

export function traceVerdict<T extends { type: string }>(
  assertion: T,
  inverse: boolean,
  matches: boolean,
  reason: string,
  attributes?: TraceSpanAttributeFilter,
) {
  const pass = inverse ? !matches : matches;
  const keys = Object.keys(attributes ?? {});
  const detail = keys.length
    ? `${reason}. Attribute filters applied to keys: ${JSON.stringify(keys)}.`
    : reason;
  return {
    assertion,
    pass,
    score: pass ? 1 : 0,
    reason: inverse ? `${assertion.type} ${pass ? 'passed' : 'failed'}: ${detail}` : detail,
  };
}

export function validateTraceCount(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
    throw new Error(`${name} must be a finite non-negative integer`);
  }
}

export function validateTraceLimit(value: number | undefined, name: string, upper?: number): void {
  if (
    value !== undefined &&
    (!Number.isFinite(value) || value < 0 || (upper !== undefined && value > upper))
  ) {
    throw new Error(
      `${name} must be ${upper === undefined ? 'a finite non-negative number' : `a number between 0 and ${upper}`}`,
    );
  }
}

export function filterTraceSpans<T extends { name: string; attributes?: Record<string, unknown> }>(
  spans: T[],
  pattern: string,
  attributes?: unknown,
): T[] {
  if (typeof pattern !== 'string' || !pattern.trim()) {
    throw new Error('Trace assertion pattern must be a non-empty string');
  }
  if (attributes !== undefined) {
    if (
      attributes === null ||
      typeof attributes !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(attributes)) ||
      Object.values(attributes).some(
        (value) =>
          typeof value !== 'string' &&
          typeof value !== 'boolean' &&
          !(typeof value === 'number' && Number.isFinite(value)),
      )
    ) {
      throw new Error(
        'Trace assertion attributes must be an object with string, boolean, or finite number values',
      );
    }
  }

  const entries = Object.entries(attributes ?? {});
  return spans.filter(
    (span) =>
      matchesPattern(span.name, pattern) &&
      entries.every(
        ([key, value]) =>
          span.attributes !== undefined &&
          span.attributes !== null &&
          Object.prototype.hasOwnProperty.call(span.attributes, key) &&
          span.attributes[key] === value,
      ),
  );
}

/**
 * Match a span name against a glob-like pattern.
 * Supports * (any characters) and ? (single character) wildcards, including line breaks.
 *
 * @param spanName - The span name to match
 * @param pattern - The glob pattern to match against
 * @returns true if the span name matches the pattern
 */
export function matchesPattern(spanName: string, pattern: string): boolean {
  // Convert glob-like pattern to regex
  const regexPattern = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&') // Escape special regex chars
    .replace(/\*/g, '.*') // Convert * to .*
    .replace(/\?/g, '.'); // Convert ? to .

  const regex = new RegExp(`^${regexPattern}$`, 'is');
  return regex.test(spanName);
}

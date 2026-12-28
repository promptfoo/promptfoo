import { traceAttributesError } from '../contracts/validators/traceAssertionConfig';

import type { Assertion, GradingResult } from '../types/index';

/**
 * Shared utilities for trace assertions
 */

export type TraceSpanAttributeFilter = Record<string, string | number | boolean>;

// Script results can contain target data. Substitute named variables once without
// interpreting that data as template code or mutating the original configuration.
export function renderTraceFilters<T>(config: T, vars: Record<string, unknown>): T {
  if (
    !config ||
    typeof config !== 'object' ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(config))
  ) {
    return config;
  }
  const rendered = { ...config } as Record<string, unknown>;
  const getVariable = (key: string | undefined) => {
    const value = key && Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : undefined;
    if (typeof value !== 'string' && typeof value !== 'boolean' && !Number.isFinite(value)) {
      throw new Error('Trace filters require a named test variable with a scalar value');
    }
    return value;
  };
  const renderString = (value: string) =>
    value.replace(/\{\{\s*([\w.-]+)\s*\}\}|\{\{|\{%/g, (_match, key: string | undefined) =>
      String(getVariable(key)),
    );
  if (typeof rendered.pattern === 'string') {
    rendered.pattern = renderString(rendered.pattern);
  }
  if (rendered.attributes && !traceAttributesError(rendered.attributes)) {
    rendered.attributes = Object.fromEntries(
      Object.entries(rendered.attributes).map(([key, value]) => {
        if (typeof value !== 'string') {
          return [key, value];
        }
        const variable = /^\{\{\s*([\w.-]+)\s*\}\}$/.exec(value);
        return [key, variable ? getVariable(variable[1]) : renderString(value)];
      }),
    );
  }
  return rendered as T;
}

/** An absent required span is missing evidence, even for an inverse assertion. */
export function traceVerdict(
  assertion: Assertion,
  inverse: boolean,
  satisfied: boolean,
  reason: string,
  attributes?: TraceSpanAttributeFilter,
  missingRequired = false,
): GradingResult {
  const pass = !missingRequired && (inverse ? !satisfied : satisfied);
  if (inverse) {
    reason = `${assertion.type} ${pass ? 'passed' : 'failed'}. ${reason}`;
  }
  const keys = Object.keys(attributes ?? {});
  if (keys.length) {
    reason += `. Attribute filters applied to keys: ${JSON.stringify(keys)}.`;
  }
  return { assertion, pass, score: pass ? 1 : 0, reason };
}

export function filterTraceSpans<T extends { name: string; attributes?: Record<string, unknown> }>(
  spans: T[],
  pattern: string,
  attributes?: unknown,
): T[] {
  const error = traceAttributesError(attributes);
  if (error) {
    throw new Error(error);
  }

  const entries = Object.entries(attributes ?? {});
  const regex = compileSpanPattern(pattern);
  return spans.filter(
    (span) =>
      regex.test(span.name) &&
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
  return compileSpanPattern(pattern).test(spanName);
}

function compileSpanPattern(pattern: string): RegExp {
  // Convert glob-like pattern to regex
  const regexPattern = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&') // Escape special regex chars
    .replace(/\*+/g, '.*') // Convert * to .*
    .replace(/\?/g, '.'); // Convert ? to .

  return new RegExp(`^${regexPattern}$`, 'is');
}

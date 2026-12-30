import { ToolNamesSchema, toolSetMessage } from '../contracts/validators/trajectoryToolSet';
import { getToolNameFromAttributes, TOOL_NAME_ATTRIBUTE_KEYS } from '../tracing/toolAttributes';

import type { AssertionParams, GradingResult } from '../types/index';

export function getToolSetEvidenceError(spans: unknown, cached?: boolean, observed?: Set<string>) {
  if (cached) {
    return 'A cached response has no fresh tool-set evidence. Retry without caching.';
  }
  if (!Array.isArray(spans) || spans.length === 0) {
    return 'No trace data available for trajectory:tool-set assertion';
  }
  for (const span of spans) {
    const attributes = span?.attributes;
    if (!attributes) {
      continue;
    }
    const name = getToolNameFromAttributes(attributes);
    if (name?.includes('[REDACTED]')) {
      return 'A redacted tool name cannot establish an exact tool set';
    }
    if (name) {
      observed?.add(name);
    } else if (TOOL_NAME_ATTRIBUTE_KEYS.some((key) => Object.hasOwn(attributes, key))) {
      return 'An invalid tool name cannot establish an exact tool set';
    }
  }
  return undefined;
}

export const handleTrajectoryToolSet = (params: AssertionParams): GradingResult => {
  const parsed = ToolNamesSchema.safeParse(params.renderedValue ?? params.assertion.value);
  if (!parsed.success) {
    throw new Error(toolSetMessage);
  }
  const actual = new Set<string>();
  const error = getToolSetEvidenceError(
    params.assertionValueContext.trace?.spans,
    params.assertionValueContext.providerResponse?.cached,
    actual,
  );
  if (error) {
    throw new Error(error);
  }
  const expected = new Set(parsed.data.map((name) => name.trim()));
  const missing = [...expected].filter((name) => !actual.delete(name));
  // Grading reasons can feed other LLMs. Never include arbitrary observed names or arguments.
  const unexpected = actual.size;
  const matches = !missing.length && !unexpected;
  const pass = matches !== params.inverse;
  return {
    pass,
    score: pass ? 1 : 0,
    reason: matches
      ? `Observed tool set matches${params.inverse ? ', which fails the inverse assertion' : ''}.`
      : `Tool set differs. Missing: ${JSON.stringify(missing)}. Unexpected tools: ${unexpected}.`,
    assertion: params.assertion,
  };
};

import { filterTargetSpans } from '../tracing/spanFilter';

import type { AssertionParams } from '../types/index';

/** Trace handlers require evidence from the target provider. */
export function prepareHostedTraceAssertion(
  { baseType, providerResponse, assertionValueContext }: AssertionParams,
  useStoredTraceOwnership: boolean,
): string | undefined {
  if (!baseType.startsWith('trajectory:') && !baseType.startsWith('trace-')) {
    return undefined;
  }
  if (providerResponse.metadata?.hostedTrace?.source === 'openai:agents-api') {
    return 'Hosted trace evidence is unavailable for this assertion.';
  }

  const trace = assertionValueContext.trace;
  // Only the store can supply ownership for a hosted grader sharing the target trace.
  if (!useStoredTraceOwnership || !trace) {
    return undefined;
  }
  const hosted = trace.spans.some(
    ({ attributes }) =>
      attributes?.['promptfoo.openai.hosted_trace_requested'] === true ||
      typeof attributes?.['promptfoo.openai.hosted_trace'] === 'string',
  );
  if (!hosted) {
    return undefined;
  }
  const targetSpans = filterTargetSpans(trace.spans);
  if (targetSpans.length === 0) {
    return 'No target spans were available after excluding hosted grader evidence.';
  }
  if (
    targetSpans.some(
      ({ attributes }) => attributes?.['promptfoo.openai.hosted_trace_requested'] === true,
    )
  ) {
    return 'The OpenAI Agents API trace capture metadata is missing or invalid for this assertion.';
  }
  assertionValueContext.trace = { ...trace, spans: targetSpans };
  return undefined;
}

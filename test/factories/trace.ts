import { runAssertion } from '../../src/assertions/index';

import type { Assertion } from '../../src/types/index';
import type { TraceData, TraceSpan } from '../../src/types/tracing';

export function createTrace(spans: Array<Pick<TraceSpan, 'name'> & Partial<TraceSpan>>): TraceData {
  return {
    traceId: 'test-trace-id',
    evaluationId: 'test-evaluation-id',
    testCaseId: 'test-case-id',
    spans: spans.map((span, index) => ({ spanId: String(index), startTime: 0, ...span })),
  };
}

export function runTraceAssertion(assertion: Assertion, trace?: TraceData) {
  return runAssertion({
    assertion,
    test: {},
    providerResponse: { output: '' },
    traceId: trace?.traceId,
    traceData: trace,
  });
}

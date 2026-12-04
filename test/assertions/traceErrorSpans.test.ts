import { describe, expect, it } from 'vitest';
import { handleTraceErrorSpans } from '../../src/assertions/traceErrorSpans';
import { createMockProvider, createProviderResponse } from '../factories/provider';

import type { AssertionParams, AtomicTestCase } from '../../src/types/index';
import type { TraceData } from '../../src/types/tracing';

const createNoErrorSpansAssertion = () => ({
  type: 'trace-error-spans' as const,
  value: { max_count: 0 },
});

const mockProvider = createMockProvider({
  id: 'mock',
  response: createProviderResponse({ output: 'mock' }),
});

const mockTraceDataWithErrors: TraceData = {
  traceId: 'test-trace-id',
  evaluationId: 'test-evaluation-id',
  testCaseId: 'test-test-case-id',
  metadata: { test: 'value' },
  spans: [
    {
      spanId: 'span-1',
      name: 'http.request',
      startTime: 1000,
      endTime: 1500,
      statusCode: 200,
    },
    {
      spanId: 'span-2',
      name: 'api.call',
      startTime: 1600,
      endTime: 2000,
      statusCode: 500,
      statusMessage: 'Internal Server Error',
    },
    {
      spanId: 'span-3',
      name: 'database.query',
      startTime: 2100,
      endTime: 2200,
      attributes: {
        error: true,
        'error.message': 'Connection timeout',
      },
    },
    {
      spanId: 'span-4',
      name: 'cache.get',
      startTime: 2300,
      endTime: 2400,
      attributes: {
        'http.status_code': 404,
      },
    },
    {
      spanId: 'span-5',
      name: 'service.process',
      startTime: 2500,
      endTime: 2600,
      attributes: {
        'otel.status_code': 'ERROR',
      },
    },
    {
      spanId: 'span-6',
      name: 'llm.completion',
      startTime: 2700,
      endTime: 3000,
      statusCode: 200,
    },
  ],
};

const defaultParams = {
  baseType: 'trace-error-spans' as const,
  assertionValueContext: {
    vars: {},
    test: {} as AtomicTestCase,
    prompt: 'test prompt',
    logProbs: undefined,
    provider: mockProvider,
    providerResponse: { output: 'test output' },
  },
  output: 'test output',
  outputString: 'test output',
  providerResponse: { output: 'test output' },
  test: {} as AtomicTestCase,
  inverse: false,
};

describe('handleTraceErrorSpans', () => {
  it('should pass when no errors exist and max_count is 0', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: createNoErrorSpansAssertion(),
      renderedValue: { max_count: 0 },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: {
          traceId: 'no-errors',
          evaluationId: 'test-evaluation-id',
          testCaseId: 'test-test-case-id',
          metadata: { test: 'value' },
          spans: [
            { spanId: '1', name: 'op1', startTime: 0, endTime: 100, statusCode: 200 },
            { spanId: '2', name: 'op2', startTime: 100, endTime: 200, statusCode: 201 },
          ],
        },
      },
    };

    const result = handleTraceErrorSpans(params);
    expect(result).toEqual({
      pass: true,
      score: 1,
      reason: 'No errors found in 2 spans matching pattern "*"',
      assertion: params.assertion,
    });
  });

  it('should fail when errors exceed max_count', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: {
        type: 'trace-error-spans',
        value: { max_count: 2 },
      },
      renderedValue: { max_count: 2 },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: mockTraceDataWithErrors,
      },
    };

    const result = handleTraceErrorSpans(params);
    expect(result).toEqual({
      pass: false,
      score: 0,
      reason:
        'Found 4 error spans, expected at most 2. Errors: api.call (Internal Server Error), database.query, cache.get and 1 more',
      assertion: params.assertion,
    });
  });

  it('should detect errors by status code', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: createNoErrorSpansAssertion(),
      renderedValue: { max_count: 0 },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: {
          traceId: 'status-errors',
          evaluationId: 'test-evaluation-id',
          testCaseId: 'test-test-case-id',
          metadata: { test: 'value' },
          spans: [
            { spanId: '1', name: 'api.call', startTime: 0, endTime: 100, statusCode: 500 },
            { spanId: '2', name: 'api.call', startTime: 100, endTime: 200, statusCode: 403 },
          ],
        },
      },
    };

    const result = handleTraceErrorSpans(params);
    expect(result).toEqual({
      pass: false,
      score: 0,
      reason:
        'Found 2 error spans, expected at most 0. Errors: api.call (status: 500), api.call (status: 403)',
      assertion: params.assertion,
    });
  });

  it('should detect OTLP error status codes', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: createNoErrorSpansAssertion(),
      renderedValue: { max_count: 0 },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: {
          traceId: 'otlp-status-errors',
          evaluationId: 'test-evaluation-id',
          testCaseId: 'test-test-case-id',
          metadata: { test: 'value' },
          spans: [
            {
              spanId: '1',
              name: 'tool.lookup',
              startTime: 0,
              endTime: 100,
              statusCode: 2,
              statusMessage: 'Tool failed',
            },
          ],
        },
      },
    };

    const result = handleTraceErrorSpans(params);
    expect(result).toEqual({
      pass: false,
      score: 0,
      reason: 'Found 1 error spans, expected at most 0. Errors: tool.lookup (Tool failed)',
      assertion: params.assertion,
    });
  });

  it('should detect errors by attributes', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: createNoErrorSpansAssertion(),
      renderedValue: { max_count: 0 },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: {
          traceId: 'attr-errors',
          evaluationId: 'test-evaluation-id',
          testCaseId: 'test-test-case-id',
          metadata: { test: 'value' },
          spans: [
            {
              spanId: '1',
              name: 'op1',
              startTime: 0,
              endTime: 100,
              attributes: { error: true },
            },
            {
              spanId: '2',
              name: 'op2',
              startTime: 100,
              endTime: 200,
              attributes: { exception: { type: 'RuntimeError', message: 'Failed' } },
            },
          ],
        },
      },
    };

    const result = handleTraceErrorSpans(params);
    expect(result).toEqual({
      pass: false,
      score: 0,
      reason: 'Found 2 error spans, expected at most 0. Errors: op1, op2',
      assertion: params.assertion,
    });
  });

  it('should check error percentage when max_percentage is specified', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: {
        type: 'trace-error-spans',
        value: { max_percentage: 50 },
      },
      renderedValue: { max_percentage: 50 },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: {
          ...mockTraceDataWithErrors,
          evaluationId: 'test-evaluation-id',
          testCaseId: 'test-test-case-id',
          metadata: { test: 'value' },
        },
      },
    };

    const result = handleTraceErrorSpans(params);
    expect(result).toEqual({
      pass: false,
      score: 0,
      reason: 'Error rate 66.7% exceeds threshold 50% (4 errors out of 6 spans)',
      assertion: params.assertion,
    });
  });

  it('accepts an error rate exactly equal to its percentage budget', () => {
    const value = { max_percentage: 28 };
    const result = handleTraceErrorSpans({
      ...defaultParams,
      assertion: { type: 'trace-error-spans', value },
      renderedValue: value,
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: {
          ...mockTraceDataWithErrors,
          spans: Array.from({ length: 25 }, (_, index) => ({
            name: 'op',
            spanId: String(index),
            startTime: 0,
            endTime: 1,
            statusCode: index < 7 ? 500 : 200,
          })),
        },
      },
    });
    expect(result.pass).toBe(true);
  });

  it('should pass when error percentage is within limit', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: {
        type: 'trace-error-spans',
        value: { max_percentage: 70 },
      },
      renderedValue: { max_percentage: 70 },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: {
          ...mockTraceDataWithErrors,
          evaluationId: 'test-evaluation-id',
          testCaseId: 'test-test-case-id',
          metadata: { test: 'value' },
        },
      },
    };

    const result = handleTraceErrorSpans(params);
    expect(result).toEqual({
      pass: true,
      score: 1,
      reason: 'Found 4 error(s) in 6 spans (66.7%), within threshold of 70%',
      assertion: params.assertion,
    });
  });

  it('should filter spans by pattern', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: {
        type: 'trace-error-spans',
        value: { pattern: '*api*', max_count: 0 },
      },
      renderedValue: { pattern: '*api*', max_count: 0 },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: {
          ...mockTraceDataWithErrors,
          evaluationId: 'test-evaluation-id',
          testCaseId: 'test-test-case-id',
          metadata: { test: 'value' },
        },
      },
    };

    const result = handleTraceErrorSpans(params);
    expect(result).toEqual({
      pass: false,
      score: 0,
      reason: 'Found 1 error spans, expected at most 0. Errors: api.call (Internal Server Error)',
      assertion: params.assertion,
    });
  });

  it('should reject a whitespace-only pattern', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: {
        type: 'trace-error-spans',
        value: { pattern: '   ', max_count: 0 },
      },
      renderedValue: { pattern: '   ', max_count: 0 },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: mockTraceDataWithErrors,
      },
    };

    expect(() => handleTraceErrorSpans(params)).toThrow(
      'trace-error-spans assertion pattern must be a non-empty string',
    );
  });

  it('should handle simple number value for backwards compatibility', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: {
        type: 'trace-error-spans',
        value: 1,
      },
      renderedValue: 1,
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: {
          ...mockTraceDataWithErrors,
          evaluationId: 'test-evaluation-id',
          testCaseId: 'test-test-case-id',
          metadata: { test: 'value' },
        },
      },
    };

    const result = handleTraceErrorSpans(params);
    expect(result).toEqual({
      pass: false,
      score: 0,
      reason:
        'Found 4 error spans, expected at most 1. Errors: api.call (Internal Server Error), database.query, cache.get and 1 more',
      assertion: params.assertion,
    });
  });

  it('should detect errors by status message', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: createNoErrorSpansAssertion(),
      renderedValue: { max_count: 0 },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: {
          traceId: 'msg-errors',
          evaluationId: 'test-evaluation-id',
          testCaseId: 'test-test-case-id',
          metadata: { test: 'value' },
          spans: [
            {
              spanId: '1',
              name: 'op1',
              startTime: 0,
              endTime: 100,
              statusMessage: 'Operation failed due to timeout',
            },
            {
              spanId: '2',
              name: 'op2',
              startTime: 100,
              endTime: 200,
              statusMessage: 'Exception: NullPointerException',
            },
          ],
        },
      },
    };

    const result = handleTraceErrorSpans(params);
    expect(result).toEqual({
      pass: false,
      score: 0,
      reason:
        'Found 2 error spans, expected at most 0. Errors: op1 (Operation failed due to timeout), op2 (Exception: NullPointerException)',
      assertion: params.assertion,
    });
  });

  it('should fail when no trace data is available', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: createNoErrorSpansAssertion(),
      renderedValue: { max_count: 0 },
    };

    expect(() => handleTraceErrorSpans(params)).toThrow(
      'No trace data available for trace-error-spans assertion',
    );
  });

  it('should handle empty trace spans', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: createNoErrorSpansAssertion(),
      renderedValue: { max_count: 0 },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: {
          traceId: 'empty-trace',
          evaluationId: 'test-evaluation-id',
          testCaseId: 'test-test-case-id',
          metadata: { test: 'value' },
          spans: [],
        },
      },
    };

    const result = handleTraceErrorSpans(params);
    expect(result).toEqual({
      pass: true,
      score: 1,
      reason: 'No spans found matching pattern "*"',
      assertion: params.assertion,
    });
  });

  it('should fail when no spans match and requirePresence is true', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: {
        type: 'trace-error-spans',
        value: { pattern: 'missing_*', max_count: 0, requirePresence: true },
      },
      renderedValue: { pattern: 'missing_*', max_count: 0, requirePresence: true },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: mockTraceDataWithErrors,
      },
    };

    const result = handleTraceErrorSpans(params);
    expect(result.pass).toBe(false);
    expect(result.score).toBe(0);
    expect(result.reason).toContain('No spans found matching pattern "missing_*"');
    expect(result.reason).toContain('requirePresence: true');
  });

  it('should fail inverse assertions when no spans match and requirePresence is false', () => {
    const params: AssertionParams = {
      ...defaultParams,
      inverse: true,
      assertion: {
        type: 'not-trace-error-spans',
        value: { pattern: 'missing_*', max_count: 0 },
      },
      renderedValue: { pattern: 'missing_*', max_count: 0 },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: mockTraceDataWithErrors,
      },
    };

    const result = handleTraceErrorSpans(params);
    expect(result.pass).toBe(false);
    expect(result.score).toBe(0);
    expect(result.reason).toContain('not-trace-error-spans');
    expect(result.reason).toContain('error budget was satisfied');
  });

  it('should fail inverse assertions when required spans are absent', () => {
    const params: AssertionParams = {
      ...defaultParams,
      inverse: true,
      assertion: {
        type: 'not-trace-error-spans',
        value: { pattern: 'missing_*', max_count: 0, requirePresence: true },
      },
      renderedValue: { pattern: 'missing_*', max_count: 0, requirePresence: true },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: mockTraceDataWithErrors,
      },
    };

    const result = handleTraceErrorSpans(params);
    expect(result.pass).toBe(false);
    expect(result.score).toBe(0);
    expect(result.reason).toContain('requirePresence is true');
  });

  it('should default to max_count 0 when no value specified', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: {
        type: 'trace-error-spans',
        value: {},
      },
      renderedValue: {},
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: {
          ...mockTraceDataWithErrors,
          evaluationId: 'test-evaluation-id',
          testCaseId: 'test-test-case-id',
          metadata: { test: 'value' },
        },
      },
    };

    const result = handleTraceErrorSpans(params);
    expect(result).toEqual({
      pass: false,
      score: 0,
      reason:
        'Found 4 error spans, expected at most 0. Errors: api.call (Internal Server Error), database.query, cache.get and 1 more',
      assertion: params.assertion,
    });
  });

  it('should handle both max_count and max_percentage', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: {
        type: 'trace-error-spans',
        value: { max_count: 5, max_percentage: 50 },
      },
      renderedValue: { max_count: 5, max_percentage: 50 },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: mockTraceDataWithErrors, // 4 errors, 66.7%
      },
    };

    const result = handleTraceErrorSpans(params);
    // Should fail on percentage even though count is OK
    expect(result).toEqual({
      pass: false,
      score: 0,
      reason: 'Error rate 66.7% exceeds threshold 50% (4 errors out of 6 spans)',
      assertion: params.assertion,
    });
  });

  it('should invert the result for not-trace-error-spans (errors expected)', () => {
    const params: AssertionParams = {
      ...defaultParams,
      inverse: true,
      assertion: {
        type: 'not-trace-error-spans',
        value: { max_count: 0 },
      },
      renderedValue: { max_count: 0 },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: mockTraceDataWithErrors,
      },
    };

    const result = handleTraceErrorSpans(params);
    // Base assertion fails (errors are present), inverse passes.
    expect(result.pass).toBe(true);
    expect(result.score).toBe(1);
    expect(result.reason).toContain('not-trace-error-spans');
    expect(result.reason).toContain('error budget was not satisfied');
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])(
    'should reject invalid max_count values (%s)',
    (max_count) => {
      const params: AssertionParams = {
        ...defaultParams,
        assertion: { type: 'trace-error-spans', value: { max_count } },
        renderedValue: { max_count },
        assertionValueContext: {
          ...defaultParams.assertionValueContext,
          trace: mockTraceDataWithErrors,
        },
      };

      expect(() => handleTraceErrorSpans(params)).toThrow(
        'trace-error-spans assertion max_count must be a finite non-negative integer',
      );
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])(
    'should reject invalid max_percentage values (%s)',
    (max_percentage) => {
      const params: AssertionParams = {
        ...defaultParams,
        assertion: { type: 'trace-error-spans', value: { max_percentage } },
        renderedValue: { max_percentage },
        assertionValueContext: {
          ...defaultParams.assertionValueContext,
          trace: mockTraceDataWithErrors,
        },
      };

      expect(() => handleTraceErrorSpans(params)).toThrow(
        'trace-error-spans assertion max_percentage must be a finite non-negative number',
      );
    },
  );

  it('should reject percentages above 100', () => {
    const params: AssertionParams = {
      ...defaultParams,
      assertion: { type: 'trace-error-spans', value: { max_percentage: 101 } },
      renderedValue: { max_percentage: 101 },
      assertionValueContext: {
        ...defaultParams.assertionValueContext,
        trace: mockTraceDataWithErrors,
      },
    };

    expect(() => handleTraceErrorSpans(params)).toThrow(
      'trace-error-spans assertion max_percentage must be between 0 and 100',
    );
  });
});

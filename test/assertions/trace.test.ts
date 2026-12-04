import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';
import { assertionUsesTrace, runAssertion, runAssertions } from '../../src/assertions/index';
import cliState from '../../src/cliState';
import { withProviderCallTracingContext } from '../../src/scheduler/providerCallExecutionContext';
import { getTraceStore } from '../../src/tracing/store';
import { mockProcessEnv } from '../util/utils';

import type {
  Assertion,
  AtomicTestCase,
  GradingResult,
  ProviderResponse,
} from '../../src/types/index';
import type { TraceData } from '../../src/types/tracing';

const createSpanCountAssertion = (value: string = 'context.trace === undefined') => ({
  type: 'javascript' as const,
  value,
});

// Mock the trace store
vi.mock('../../src/tracing/store');

// Mock Python execution
vi.mock('../../src/python/wrapper', () => ({
  runPythonCode: vi.fn((code: string, _functionName: string, args: any[]) => {
    // Simple Python interpreter mock for our test cases
    const [_output, context] = args;

    // Handle the specific test cases
    if (code.includes("len(context.trace['spans']) == 2")) {
      return context.trace && context.trace.spans && context.trace.spans.length === 2;
    }

    if (code.includes('root_spans') && code.includes('leaf_spans')) {
      const trace = context.trace;
      if (!trace) {
        return false;
      }
      const rootSpans = trace.spans.filter((s: any) => !s.parentSpanId);
      const leafSpans = trace.spans.filter((s: any) => s.parentSpanId);
      return rootSpans.length === 1 && leafSpans.length === 1;
    }

    if (code.includes('avg_duration')) {
      const trace = context.trace;
      if (!trace) {
        return false;
      }
      const durations = trace.spans
        .filter((s: any) => s.endTime)
        .map((s: any) => s.endTime - s.startTime);
      const avgDuration = durations.reduce((a: number, b: number) => a + b, 0) / durations.length;
      return {
        pass: true,
        score: 0.9,
        reason: `Average span duration: ${avgDuration}ms`,
      };
    }

    return false;
  }),
}));

describe('trace assertions', () => {
  const originalBasePath = cliState.basePath;
  const originalTraceFetchEnv = {
    PROMPTFOO_TRACE_FETCH_MAX_ATTEMPTS: process.env.PROMPTFOO_TRACE_FETCH_MAX_ATTEMPTS,
    PROMPTFOO_TRACE_FETCH_RETRY_DELAY_MS: process.env.PROMPTFOO_TRACE_FETCH_RETRY_DELAY_MS,
    PROMPTFOO_TRACE_FETCH_STABLE_POLLS: process.env.PROMPTFOO_TRACE_FETCH_STABLE_POLLS,
  };
  const mockTraceStore = {
    getTrace: vi.fn(),
  };

  const restoreTraceFetchEnv = () => {
    for (const [name, value] of Object.entries(originalTraceFetchEnv)) {
      if (value === undefined) {
        mockProcessEnv({ [name]: undefined });
      } else {
        mockProcessEnv({ [name]: value });
      }
    }
  };

  beforeEach(() => {
    mockTraceStore.getTrace.mockReset();
    vi.clearAllMocks();
    restoreTraceFetchEnv();
    mockProcessEnv({ PROMPTFOO_TRACE_FETCH_RETRY_DELAY_MS: '0' });
    mockProcessEnv({ PROMPTFOO_TRACE_FETCH_STABLE_POLLS: '1' });
    vi.mocked(getTraceStore).mockReturnValue(
      mockTraceStore as unknown as ReturnType<typeof getTraceStore>,
    );
  });

  afterEach(() => {
    cliState.basePath = originalBasePath;
    restoreTraceFetchEnv();
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  const mockTest: AtomicTestCase = {
    vars: { test: 'value' },
  };

  const mockProviderResponse: ProviderResponse = {
    output: 'Test output',
  };

  const mockTraceData: TraceData = {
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
        attributes: { 'http.method': 'GET' },
        statusCode: 200,
      },
      {
        spanId: 'span-2',
        parentSpanId: 'span-1',
        name: 'api.call',
        startTime: 1100,
        endTime: 1400,
        attributes: { 'api.name': 'test-api' },
      },
    ],
  };

  describe.each(['json', 'yaml'])('external %s assertion configs', (extension) => {
    const filters = { pattern: '{{ operation }}', attributes: { 'http.method': '{{method}}' } };
    it.each([
      ['trace-error-spans', { ...filters, requirePresence: true, max_count: 1 }],
      ['trace-span-count', { ...filters, min: 1, max: 1 }],
      ['trace-span-duration', { ...filters, requirePresence: true, max: 500 }],
    ] as const)('loads structured %s values', async (type, value) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-trace-assertions-'));
      mockTraceStore.getTrace.mockResolvedValue({
        ...mockTraceData,
        spans: [{ ...mockTraceData.spans[0], statusCode: 500 }],
      });
      try {
        const filename = path.join(directory, `${type}.${extension}`);
        fs.writeFileSync(
          filename,
          extension === 'json' ? JSON.stringify(value) : yaml.stringify(value),
        );
        const result = await runAssertion({
          assertion: { type, value: `file://${filename}` },
          test: { ...mockTest, vars: { operation: 'http.*', method: 'GET' } },
          providerResponse: mockProviderResponse,
          traceId: mockTraceData.traceId,
        });
        expect(result).toMatchObject({ pass: true, score: 1 });
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    });
  });

  it('preserves numeric and boolean attributes selected by test variables', async () => {
    const traceData = {
      ...mockTraceData,
      spans: [
        {
          ...mockTraceData.spans[0],
          attributes: { status: 503, retryable: false, label: 'attempt-2' },
        },
      ],
    };
    const value = {
      pattern: 'http.*',
      min: 1,
      attributes: {
        status: '{{status}}',
        retryable: '{{retryable}}',
        label: 'attempt-{{attempt}}',
      },
    };
    const result = await runAssertion({
      assertion: { type: 'trace-span-count', value },
      test: { vars: { status: 503, retryable: false, attempt: 2 } },
      providerResponse: mockProviderResponse,
      traceId: traceData.traceId,
      traceData,
    });
    expect(result.pass).toBe(true);
    expect(value.attributes.status).toBe('{{status}}');
  });

  it('rejects a non-scalar variable rather than evaluating a different filter', async () => {
    await expect(
      runAssertion({
        assertion: {
          type: 'trace-error-spans',
          value: { attributes: { status: '{{status}}' } },
        },
        test: { vars: { status: [503] } },
        providerResponse: mockProviderResponse,
        traceId: mockTraceData.traceId,
        traceData: mockTraceData,
      }),
    ).rejects.toThrow('scalar value');
  });

  it('handles large traces without passing durations as function arguments', async () => {
    const span = mockTraceData.spans[0];
    const result = await runAssertion({
      assertion: { type: 'trace-span-duration', value: { max: 500 } },
      test: mockTest,
      providerResponse: mockProviderResponse,
      traceId: mockTraceData.traceId,
      traceData: { ...mockTraceData, spans: Array(150_000).fill(span) },
    });
    expect(result.pass).toBe(true);
    expect(result.reason).toContain('max: 500ms');
  });

  it('rejects a string budget instead of silently using zero', async () => {
    mockTraceStore.getTrace.mockResolvedValue(mockTraceData);
    await expect(
      runAssertion({
        assertion: { type: 'not-trace-error-spans', value: '{{budget}}' },
        test: { vars: { budget: 2 } },
        providerResponse: mockProviderResponse,
        traceId: mockTraceData.traceId,
      }),
    ).rejects.toThrow('requires a number');
  });

  it('reports the nonzero duration that exceeded the threshold', async () => {
    mockTraceStore.getTrace.mockResolvedValue({
      ...mockTraceData,
      spans: [{ name: 'lookup', spanId: '1', startTime: 0, endTime: 0.001 }],
    });
    const result = await runAssertion({
      assertion: { type: 'trace-span-duration', value: { max: 0, percentile: 99 } },
      test: mockTest,
      providerResponse: mockProviderResponse,
      traceId: mockTraceData.traceId,
    });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('0.001ms');
  });

  describe('deterministic assertions with span attribute filters', () => {
    it.each<{ assertion: Assertion; pass: boolean }>([
      { assertion: { type: 'trace-span-count', value: { max: 2 } }, pass: true },
      { assertion: { type: 'trace-span-count', value: { min: 3 } }, pass: false },
      { assertion: { type: 'trace-span-duration', value: { max: 500 } }, pass: true },
      {
        assertion: { type: 'trace-span-duration', value: { max: 200, percentile: 50 } },
        pass: true,
      },
      {
        assertion: { type: 'trace-span-duration', value: { max: 200, percentile: 95 } },
        pass: false,
      },
      { assertion: { type: 'trace-error-spans', value: { max_count: 1 } }, pass: true },
      {
        assertion: { type: 'trace-error-spans', value: { max_percentage: 49 } },
        pass: false,
      },
      {
        assertion: { type: 'trace-error-spans', value: { max_percentage: 50 } },
        pass: true,
      },
    ])('applies filters before grading $assertion', async ({ assertion, pass }) => {
      const spans = [
        { spanId: 'search-ok', duration: 100, tool: 'search', statusCode: 0 },
        { spanId: 'search-error', duration: 300, tool: 'search', statusCode: 2 },
        { spanId: 'fetch-error', duration: 5000, tool: 'fetch', statusCode: 2 },
        { spanId: 'unknown-error', duration: 9000, tool: undefined, statusCode: 2 },
      ].map(({ spanId, duration, tool, statusCode }) => ({
        spanId,
        name: 'execute_tool',
        startTime: 1000,
        endTime: 1000 + duration,
        attributes: tool ? { 'gen_ai.tool.name': tool } : {},
        statusCode,
      }));
      mockTraceStore.getTrace.mockResolvedValue({ ...mockTraceData, spans });

      const result = await runAssertion({
        assertion: {
          ...assertion,
          value: {
            ...(assertion.value as object),
            pattern: 'execute_*',
            attributes: { 'gen_ai.tool.name': 'search' },
          },
        },
        test: mockTest,
        providerResponse: mockProviderResponse,
        traceId: 'test-trace-id',
      });

      expect(result.pass).toBe(pass);
      expect(result.score).toBe(pass ? 1 : 0);
      expect(result.reason).toContain('Attribute filters applied to keys: ["gen_ai.tool.name"]');
      expect(result.reason).not.toContain('search');
    });

    it.each<{ assertion: Assertion; pass: boolean }>([
      { assertion: { type: 'trace-span-count', value: { min: 1 } }, pass: false },
      { assertion: { type: 'trace-span-duration', value: { max: 500 } }, pass: true },
      { assertion: { type: 'trace-error-spans', value: { max_count: 0 } }, pass: true },
    ])('explains an empty attribute selection for $assertion', async ({ assertion, pass }) => {
      mockTraceStore.getTrace.mockResolvedValue(mockTraceData);
      const result = await runAssertion({
        assertion: {
          ...assertion,
          value: {
            ...(assertion.value as object),
            pattern: '*',
            attributes: { 'gen_ai.tool.name': 'private-tool-value' },
          },
        },
        test: mockTest,
        providerResponse: mockProviderResponse,
        traceId: 'test-trace-id',
      });

      expect(result.pass).toBe(pass);
      expect(result.reason).toContain('Attribute filters applied to keys: ["gen_ai.tool.name"]');
      expect(result.reason).not.toContain('private-tool-value');
    });
  });

  describe('javascript assertions with trace', () => {
    it('uses the evaluation tracing context for the grader test index', async () => {
      const graderSpan = vi.fn();
      const test: AtomicTestCase = {
        metadata: { evaluationId: 'test-evaluation-id' },
        vars: { input: 'ordinary user variable' },
      };

      await withProviderCallTracingContext(
        {
          getActiveTraceparent: () => undefined,
          testIndex: 5,
          withGraderSpan: async (options, invoke) => {
            graderSpan(options);
            return invoke();
          },
          withProviderSpan: async ({ callContext }, invoke) => invoke(callContext),
        },
        () =>
          runAssertion({
            assertion: { type: 'contains', value: 'Test' },
            test,
            providerResponse: mockProviderResponse,
            traceId: 'test-trace-id',
          }),
      );

      expect(graderSpan).toHaveBeenCalledWith({
        graderId: 'contains',
        evalId: 'test-evaluation-id',
        testIndex: 5,
      });
      expect(test.vars).toEqual({ input: 'ordinary user variable' });
    });

    it('should treat ruby assertions as trace-aware', () => {
      expect(
        assertionUsesTrace({
          type: 'ruby',
          value: 'context.trace && context.trace.spans.length > 0',
        }),
      ).toBe(true);
    });

    it('should pass trace data to javascript assertion', async () => {
      mockTraceStore.getTrace.mockResolvedValue(mockTraceData);

      const assertion: Assertion = {
        type: 'javascript',
        value: `
          if (!context.trace) return false;
          return context.trace.spans.length === 2 && 
                 context.trace.traceId === 'test-trace-id';
        `,
      };

      const result: GradingResult = await runAssertion({
        assertion,
        test: mockTest,
        providerResponse: mockProviderResponse,
        traceId: 'test-trace-id',
      });

      expect(result.pass).toBe(true);
      expect(mockTraceStore.getTrace).toHaveBeenCalledWith('test-trace-id', {
        sanitizeAttributes: false,
      });
    });

    it('should retry until trace spans are available', async () => {
      mockProcessEnv({ PROMPTFOO_TRACE_FETCH_MAX_ATTEMPTS: '3' });
      mockProcessEnv({ PROMPTFOO_TRACE_FETCH_RETRY_DELAY_MS: '0' });
      mockProcessEnv({ PROMPTFOO_TRACE_FETCH_STABLE_POLLS: '1' });

      mockTraceStore.getTrace
        .mockResolvedValueOnce({
          ...mockTraceData,
          spans: [],
        })
        .mockResolvedValueOnce(mockTraceData);

      const assertion: Assertion = createSpanCountAssertion('context.trace?.spans?.length === 2');

      const result: GradingResult = await runAssertion({
        assertion,
        test: mockTest,
        providerResponse: mockProviderResponse,
        traceId: 'test-trace-id',
      });

      expect(result.pass).toBe(true);
      expect(mockTraceStore.getTrace).toHaveBeenCalledTimes(2);
    });

    it('should use default retry timing when trace fetch env vars are unset', async () => {
      mockProcessEnv({ PROMPTFOO_TRACE_FETCH_RETRY_DELAY_MS: undefined });
      mockProcessEnv({ PROMPTFOO_TRACE_FETCH_STABLE_POLLS: undefined });
      vi.useFakeTimers();

      mockTraceStore.getTrace.mockResolvedValue(mockTraceData);

      const resultPromise = runAssertion({
        assertion: createSpanCountAssertion('context.trace?.spans?.length === 2'),
        test: mockTest,
        providerResponse: mockProviderResponse,
        traceId: 'test-trace-id',
      });

      await vi.advanceTimersByTimeAsync(250);
      const result = await resultPromise;

      expect(result.pass).toBe(true);
      expect(mockTraceStore.getTrace).toHaveBeenCalledTimes(2);
    });

    it('should wait for span count to stabilize', async () => {
      mockProcessEnv({ PROMPTFOO_TRACE_FETCH_MAX_ATTEMPTS: '4' });
      mockProcessEnv({ PROMPTFOO_TRACE_FETCH_RETRY_DELAY_MS: '0' });
      mockProcessEnv({ PROMPTFOO_TRACE_FETCH_STABLE_POLLS: '2' });

      mockTraceStore.getTrace
        .mockResolvedValueOnce({
          ...mockTraceData,
          spans: [mockTraceData.spans[0]],
        })
        .mockResolvedValueOnce(mockTraceData)
        .mockResolvedValueOnce(mockTraceData);

      const assertion: Assertion = createSpanCountAssertion('context.trace?.spans?.length === 2');

      const result: GradingResult = await runAssertion({
        assertion,
        test: mockTest,
        providerResponse: mockProviderResponse,
        traceId: 'test-trace-id',
      });

      expect(result.pass).toBe(true);
      expect(mockTraceStore.getTrace).toHaveBeenCalledTimes(3);
    });

    it('should handle missing trace gracefully', async () => {
      mockTraceStore.getTrace.mockResolvedValue(null);

      const assertion: Assertion = createSpanCountAssertion();

      const result: GradingResult = await runAssertion({
        assertion,
        test: mockTest,
        providerResponse: mockProviderResponse,
        traceId: 'non-existent-trace',
      });

      expect(result.pass).toBe(true);
    });

    it('should reuse a preloaded missing trace instead of retrying once per assertion', async () => {
      mockProcessEnv({ PROMPTFOO_TRACE_FETCH_MAX_ATTEMPTS: '2' });
      mockProcessEnv({ PROMPTFOO_TRACE_FETCH_RETRY_DELAY_MS: '0' });
      mockProcessEnv({ PROMPTFOO_TRACE_FETCH_STABLE_POLLS: '1' });

      mockTraceStore.getTrace.mockResolvedValue(null);

      const result = await runAssertions({
        test: {
          ...mockTest,
          assert: [createSpanCountAssertion(), createSpanCountAssertion()],
        },
        providerResponse: mockProviderResponse,
        traceId: 'non-existent-trace',
      });

      expect(result.pass).toBe(true);
      expect(mockTraceStore.getTrace).toHaveBeenCalledTimes(2);
    });

    it('should pass trace data to file:// scripts for non-trace assertion types', async () => {
      mockTraceStore.getTrace.mockResolvedValue(mockTraceData);
      cliState.basePath = path.resolve(__dirname, '../fixtures/file-script-assertions');

      const result: GradingResult = await runAssertion({
        assertion: {
          type: 'equals',
          value: 'file://rubric-generator.cjs:traceSpanName',
        },
        test: mockTest,
        providerResponse: {
          ...mockProviderResponse,
          output: 'http.request',
        },
        traceId: 'test-trace-id',
      });

      expect(result.pass).toBe(true);
    });

    it('should calculate trace duration correctly', async () => {
      mockTraceStore.getTrace.mockResolvedValue(mockTraceData);

      const assertion: Assertion = {
        type: 'javascript',
        value: `
          const duration = Math.max(...context.trace.spans.map(s => s.endTime || 0)) - 
                          Math.min(...context.trace.spans.map(s => s.startTime));
          return duration === 500; // 1500 - 1000
        `,
      };

      const result: GradingResult = await runAssertion({
        assertion,
        test: mockTest,
        providerResponse: mockProviderResponse,
        traceId: 'test-trace-id',
      });

      expect(result.pass).toBe(true);
    });

    it('should detect error spans', async () => {
      const traceWithError: TraceData = {
        traceId: 'error-trace',
        evaluationId: 'test-evaluation-id',
        testCaseId: 'test-test-case-id',
        metadata: { test: 'value' },
        spans: [
          ...mockTraceData.spans,
          {
            spanId: 'error-span',
            name: 'failed.request',
            startTime: 2000,
            endTime: 2100,
            statusCode: 500,
            statusMessage: 'Internal Server Error',
          },
        ],
      };
      mockTraceStore.getTrace.mockResolvedValue(traceWithError);

      const assertion: Assertion = {
        type: 'javascript',
        value: `
          const errorSpans = context.trace.spans.filter(s => s.statusCode >= 400);
          return errorSpans.length === 1 && errorSpans[0].statusCode === 500;
        `,
      };

      const result: GradingResult = await runAssertion({
        assertion,
        test: mockTest,
        providerResponse: mockProviderResponse,
        traceId: 'error-trace',
      });

      expect(result.pass).toBe(true);
    });

    it('should work without traceId', async () => {
      const assertion: Assertion = {
        type: 'javascript',
        value: 'context.trace === undefined && output === "Test output"',
      };

      const result: GradingResult = await runAssertion({
        assertion,
        test: mockTest,
        providerResponse: mockProviderResponse,
        // No traceId provided
      });

      expect(result.pass).toBe(true);
      expect(mockTraceStore.getTrace).not.toHaveBeenCalled();
    });
  });

  describe('python assertions with trace', () => {
    it('should pass trace data to python assertion', async () => {
      mockTraceStore.getTrace.mockResolvedValue(mockTraceData);

      const assertion: Assertion = {
        type: 'python',
        value: `
if not hasattr(context, 'trace') or context.trace is None:
    return False
return len(context.trace['spans']) == 2
        `,
      };

      const result: GradingResult = await runAssertion({
        assertion,
        test: mockTest,
        providerResponse: mockProviderResponse,
        traceId: 'test-trace-id',
      });

      expect(result.pass).toBe(true);
    });

    it('should analyze span hierarchy in python', async () => {
      mockTraceStore.getTrace.mockResolvedValue(mockTraceData);

      const assertion: Assertion = {
        type: 'python',
        value: `
root_spans = [s for s in context.trace['spans'] if not s.get('parentSpanId')]
leaf_spans = [s for s in context.trace['spans'] if s.get('parentSpanId')]
return len(root_spans) == 1 and len(leaf_spans) == 1
        `,
      };

      const result: GradingResult = await runAssertion({
        assertion,
        test: mockTest,
        providerResponse: mockProviderResponse,
        traceId: 'test-trace-id',
      });

      expect(result.pass).toBe(true);
    });

    it('should return grading result object from python', async () => {
      mockTraceStore.getTrace.mockResolvedValue(mockTraceData);

      const assertion: Assertion = {
        type: 'python',
        value: `
avg_duration = sum(s['endTime'] - s['startTime'] for s in context.trace['spans'] if s.get('endTime')) / len(context.trace['spans'])
return {
    'pass': True,
    'score': 0.9,
    'reason': f"Average span duration: {avg_duration}ms"
}
        `,
      };

      const result: GradingResult = await runAssertion({
        assertion,
        test: mockTest,
        providerResponse: mockProviderResponse,
        traceId: 'test-trace-id',
      });

      expect(result.pass).toBe(true);
      expect(result.score).toBe(0.9);
      expect(result.reason).toContain('Average span duration');
    });
  });

  describe('trace store error handling', () => {
    it('should handle trace store errors gracefully', async () => {
      mockTraceStore.getTrace.mockRejectedValue(new Error('Database error'));

      const assertion: Assertion = createSpanCountAssertion();

      const result: GradingResult = await runAssertion({
        assertion,
        test: mockTest,
        providerResponse: mockProviderResponse,
        traceId: 'test-trace-id',
      });

      expect(result.pass).toBe(true);
      expect(mockTraceStore.getTrace).toHaveBeenCalledWith('test-trace-id', {
        sanitizeAttributes: false,
      });
    });
  });
});

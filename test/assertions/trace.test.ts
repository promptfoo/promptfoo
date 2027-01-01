import * as path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssertion, runAssertions } from '../../src/assertions/index';
import cliState from '../../src/cliState';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { withProviderCallTracingContext } from '../../src/scheduler/providerCallExecutionContext';
import { getTraceStore } from '../../src/tracing/store';
import { createTrace, runTraceAssertion } from '../factories/trace';
import { mockProcessEnv } from '../util/utils';

import type { Assertion, AtomicTestCase } from '../../src/types/index';

const trace = createTrace([
  { spanId: 'request', name: 'http.request', startTime: 1000, endTime: 1500, statusCode: 200 },
  { name: 'api.call', parentSpanId: 'request', startTime: 1100, endTime: 1400, statusCode: 500 },
]);

describe('deterministic assertions with span attribute filters', () => {
  const name = 'execute_tool';
  const attributes = { 'gen_ai.tool.name': 'search' };
  const toolTrace = createTrace([
    { name, attributes, endTime: 100, statusCode: 0 },
    { name, attributes, endTime: 300, statusCode: 2 },
    { name, attributes: { 'gen_ai.tool.name': 'fetch' }, endTime: 5000, statusCode: 2 },
    { name, endTime: 9000, statusCode: 2 },
  ]);

  it.each([
    ['trace-span-count', { min: 2, max: 2 }, true],
    ['trace-span-count', { min: 3 }, false],
    ['trace-span-duration', { max: 500 }, true],
    ['trace-span-duration', { max: 200, percentile: 50 }, true],
    ['trace-span-duration', { max: 200, percentile: 95 }, false],
    ['trace-error-spans', { max_count: 1 }, true],
    ['trace-error-spans', { max_percentage: 49 }, false],
    ['trace-error-spans', { max_percentage: 50 }, true],
  ] as const)('applies filters before grading %s with %j', async (type, limit, pass) => {
    const result = await runTraceAssertion(
      { type, value: { pattern: 'execute_*', attributes, ...limit } },
      toolTrace,
    );
    expect(result).toMatchObject({ pass, score: pass ? 1 : 0 });
    const negated = await runTraceAssertion(
      { ...result.assertion!, type: `not-${type}` },
      toolTrace,
    );
    expect(negated).toMatchObject({ pass: !pass, score: Number(!pass) });
    expect(negated.reason).toContain(`not-${type} ${pass ? 'failed' : 'passed'}`);
    expect(result.reason).toContain('gen_ai.tool.name');
    expect(result.reason).not.toContain('search');
  });

  it.each([
    ['trace-span-count', { min: 1 }, false],
    ['trace-span-duration', { max: 500 }, true],
    ['trace-error-spans', { max_count: 0 }, true],
  ] as const)('explains an empty attribute selection for %s', async (type, limit, pass) => {
    const value = {
      pattern: '*',
      attributes: { 'gen_ai.tool.name': 'private-tool-value' },
      ...limit,
    };
    const result = await runTraceAssertion({ type, value }, toolTrace);
    expect(result.pass).toBe(pass);
    const negated = await runTraceAssertion(
      { ...result.assertion!, type: `not-${type}` },
      toolTrace,
    );
    expect(negated).toMatchObject({ pass: !pass, score: Number(!pass) });
    expect(negated.reason).toContain(`not-${type} ${pass ? 'failed' : 'passed'}`);
    expect(result.reason).toContain('gen_ai.tool.name');
    expect(result.reason).not.toContain('private-tool-value');
  });
});

it('includes the exact error percentage boundary before negation', async () => {
  const spans = createTrace(
    Array.from({ length: 100 }, (_, i) => ({ name: 'call', statusCode: i < 55 ? 2 : 1 })),
  );
  const value = { max_percentage: 55 };
  for (const type of ['trace-error-spans', 'not-trace-error-spans'] as const) {
    const result = await runTraceAssertion({ type, value }, spans);
    expect(result.pass).toBe(type === 'trace-error-spans');
  }
});

describe('script context', () => {
  it('passes parent IDs and timestamps to an inline Python assertion', async () => {
    const result = await runTraceAssertion(
      {
        type: 'python',
        value: `
parent, child = context["trace"]["spans"]
return child["parentSpanId"] == parent["spanId"] and child["endTime"] - child["startTime"] == 300
`,
      },
      trace,
    );
    expect(result).toMatchObject({ pass: true });
  });

  it('passes trace spans to an inline Ruby assertion', async () => {
    const result = await runTraceAssertion(
      {
        type: 'ruby',
        value: 'context["trace"]["spans"].first["name"] == "http.request"',
      },
      trace,
    );
    expect(result).toMatchObject({ pass: true });
  });
});

describe('loading assertion traces', () => {
  const providerResponse = { output: 'Test output' };
  const hasSpans = { type: 'javascript', value: 'context.trace?.spans.length === 2' } as const;
  const missing = {
    type: 'javascript',
    value: 'context.trace === undefined && output === "Test output"',
  } as const;
  const grade = (assertion: Assertion) =>
    runAssertion({ assertion, test: {}, providerResponse, traceId: trace.traceId });
  const store = getTraceStore();
  const mockLookup = () => vi.spyOn(store, 'getTrace').mockResolvedValue(trace);
  let restoreEnv: () => void;
  const originalBasePath = cliState.basePath;

  beforeEach(() => {
    restoreEnv = mockProcessEnv({
      PROMPTFOO_TRACE_FETCH_RETRY_DELAY_MS: '0',
      PROMPTFOO_TRACE_FETCH_STABLE_POLLS: '1',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    restoreEnv();
    cliState.basePath = originalBasePath;
  });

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
          providerResponse: { output: 'Test output' },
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

  it('loads complete stored span attributes, timing and status for JavaScript', async () => {
    await runDbMigrations();
    const evaluation = await Eval.create({}, []);
    await store.createTrace({ ...trace, evaluationId: evaluation.id });
    await store.addSpans(trace.traceId, [
      { ...trace.spans[0], attributes: { 'tool.arguments': 'x'.repeat(450) } },
      trace.spans[1],
    ]);
    const result = await grade({
      type: 'javascript',
      value: `
        const request = context.trace.spans.find(span => span.name === 'http.request');
        const call = context.trace.spans.find(span => span.name === 'api.call');
        return context.trace.traceId === 'test-trace-id' &&
          request.attributes['tool.arguments'].length === 450 &&
          request.endTime - request.startTime === 500 && call.statusCode === 500;
      `,
    });
    expect(result).toMatchObject({ pass: true });
  });

  it('retries an empty trace even when one stable observation suffices', async () => {
    mockLookup().mockResolvedValueOnce(createTrace([]));
    expect((await grade(hasSpans)).pass).toBe(true);
    expect(store.getTrace).toHaveBeenCalledTimes(2);
  });

  it('waits for a second stable observation by default', async () => {
    mockProcessEnv({
      PROMPTFOO_TRACE_FETCH_RETRY_DELAY_MS: undefined,
      PROMPTFOO_TRACE_FETCH_STABLE_POLLS: undefined,
    });
    mockLookup();
    vi.useFakeTimers();
    const pending = grade(hasSpans);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getTrace).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(store.getTrace).toHaveBeenCalledTimes(2);
    expect((await pending).pass).toBe(true);
  });

  it('resets the stabilization count when another span arrives', async () => {
    mockProcessEnv({ PROMPTFOO_TRACE_FETCH_STABLE_POLLS: '2' });
    mockLookup().mockResolvedValueOnce(createTrace([trace.spans[0]]));
    expect((await grade(hasSpans)).pass).toBe(true);
    expect(store.getTrace).toHaveBeenCalledTimes(3);
  });

  it('shares an exhausted lookup across the batch', async () => {
    mockProcessEnv({ PROMPTFOO_TRACE_FETCH_MAX_ATTEMPTS: '2' });
    mockLookup().mockResolvedValue(null);
    const result = await runAssertions({
      test: { assert: [missing, missing] },
      providerResponse,
      traceId: trace.traceId,
    });
    expect(result.pass).toBe(true);
    expect(store.getTrace).toHaveBeenCalledTimes(2);
  });

  it('loads trace data for a file script supplying an equals value', async () => {
    mockLookup();
    cliState.basePath = path.resolve(__dirname, '../fixtures/file-script-assertions');
    const result = await runAssertion({
      assertion: { type: 'equals', value: 'file://rubric-generator.cjs:traceSpanName' },
      test: {},
      providerResponse: { output: 'http.request' },
      traceId: trace.traceId,
    });
    expect(result.pass).toBe(true);
  });

  it('skips the store when the caller omits the trace ID', async () => {
    mockLookup();
    const result = await runAssertion({ assertion: missing, test: {}, providerResponse });
    expect(result.pass).toBe(true);
    expect(store.getTrace).not.toHaveBeenCalled();
  });

  it('lets the script grade when the store fails', async () => {
    mockLookup().mockRejectedValue(new Error('Database error'));
    expect((await grade(missing)).pass).toBe(true);
    expect(store.getTrace).toHaveBeenCalled();
  });
});

it.each([
  ['trace-span-count', { pattern: '*', min: 2, max: 1 }, 'min must not exceed max'],
  ['trace-span-count', { pattern: '*', min: '2' }, 'finite non-negative'],
  ['trace-span-count', { pattern: '*', min: 0.5 }, 'integer'],
  ['trace-span-count', { pattern: {} }, 'pattern'],
  ['trace-span-duration', { max: 5, pattern: ' ' }, 'pattern'],
  ['trace-error-spans', { pattern: false }, 'pattern'],
  ['trace-error-spans', { max_count: 0.5 }, 'integer'],
  ['trace-span-duration', { max: -1 }, 'finite non-negative'],
  ['trace-error-spans', { max_percentage: -1 }, 'between 0 and 100'],
  ['trace-error-spans', 'invalid', 'must be a number or an object'],
] as const)('rejects invalid constraints and absent traces for %s', async (type, value, error) => {
  for (const name of [type, `not-${type}`] as const) {
    await expect(runTraceAssertion({ type: name, value }, { ...trace, spans: [] })).rejects.toThrow(
      error,
    );
    await expect(
      runTraceAssertion({ type: name, value: { pattern: '*', max: 1 } }),
    ).rejects.toThrow('No trace data');
  }
});

it.each([
  ['trace-span-count', { pattern: 'exec*', max: 0 }],
  ['trace-span-duration', { pattern: 'EXEC?ls', max: 100 }],
  ['trace-error-spans', { pattern: '*', max_count: 0 }],
] as const)('includes multiline names for %s', async (type, value) => {
  const spans = createTrace([{ name: 'exec\nls', startTime: 1000, endTime: 1500, statusCode: 2 }]);
  expect(await runTraceAssertion({ type, value }, spans)).toMatchObject({ pass: false });
});

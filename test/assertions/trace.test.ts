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
    expect(result.reason).toContain('gen_ai.tool.name');
    expect(result.reason).not.toContain('private-tool-value');
  });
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
  ['trace-span-count', { pattern: 'exec*', max: 0 }],
  ['trace-span-duration', { pattern: 'EXEC?ls', max: 100 }],
  ['trace-error-spans', { pattern: '*', max_count: 0 }],
] as const)('includes multiline names for %s', async (type, value) => {
  const spans = createTrace([{ name: 'exec\nls', startTime: 1000, endTime: 1500, statusCode: 2 }]);
  expect(await runTraceAssertion({ type, value }, spans)).toMatchObject({ pass: false });
});

it.each([
  ['trace-span-duration', 80, true],
  ['not-trace-span-duration', 80, false],
  ['trace-span-duration', 79.999, false],
  ['not-trace-span-duration', 79.999, true],
] as const)('applies %s to the inclusive linear p90 budget %i', async (type, max, pass) => {
  const trace = createTrace([10, 10, 10, 110].map((endTime) => ({ name: 'request', endTime })));
  expect(
    (await runTraceAssertion({ type, value: { max, percentile: 90, method: 'linear' } }, trace))
      .pass,
  ).toBe(pass);
});

it.each([
  'trace-span-duration',
  'not-trace-span-duration',
  'trace-error-spans',
  'not-trace-error-spans',
] as const)('fails %s when required evidence is missing', async (type) => {
  const value = { pattern: 'missing', max: 100, requirePresence: true };
  expect((await runTraceAssertion({ type, value }, trace)).pass).toBe(false);
});

it('matches rendered names and typed attributes without evaluating target templates', async () => {
  const traceData = createTrace([{ name: '{{unknown}}', attributes: { count: 2 } }]);
  const options = {
    test: { vars: { operation: '{{unknown}}', n: 2 } },
    providerResponse: { output: '' },
    traceId: traceData.traceId,
    traceData,
  };
  const value = { pattern: '{{operation}}', attributes: { count: '{{n}}' }, min: 1 };
  expect(
    (await runAssertion({ ...options, assertion: { type: 'trace-span-count', value } })).pass,
  ).toBe(true);
  expect(
    (await runAssertion({ ...options, assertion: { type: 'not-trace-span-count', value } })).pass,
  ).toBe(false);
});

it('keeps the displayed passing error rate below its precise budget', async () => {
  const spans = createTrace([2, 2, 0].map((statusCode) => ({ name: 'tool', statusCode })));
  const grade = await runTraceAssertion(
    { type: 'trace-error-spans', value: { max_percentage: 66.68 } },
    spans,
  );
  expect(grade.pass).toBe(true);
  expect(grade.reason).toContain('66.66');
});

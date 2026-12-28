import { context, propagation, trace } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluate } from '../../src/index';
import { getTraceStore } from '../../src/tracing/store';
import { createMockProvider } from '../factories/provider';
import { mockProcessEnv } from '../util/utils';

const options = { cache: false, maxConcurrency: 1 };
const traceparentFormat = /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/;

let restoreEnvironment: () => void;
beforeEach(() => {
  restoreEnvironment = mockProcessEnv(
    { PROMPTFOO_TRACING_ENABLED: undefined },
    { clearPrefixes: ['OTEL_', 'PROMPTFOO_OTEL_'] },
  );
});
afterEach(() => {
  restoreEnvironment();
  trace.disable();
  context.disable();
  propagation.disable();
});

describe('programmatic evaluation tracing', () => {
  it('counts local spans even when they claim an orphaned hosted owner', async () => {
    const provider = createMockProvider({ id: 'local' });
    provider.callApi.mockImplementation(async () => {
      trace
        .getTracer('target')
        .startSpan('forbidden', {
          attributes: { 'promptfoo.openai.hosted_trace': 'deadbeefdeadbeef' },
        })
        .end();
      return { output: 'ok' };
    });
    const evaluation = await evaluate(
      {
        providers: [provider],
        prompts: ['test'],
        tracing: { enabled: true },
        writeLatestResults: false,
        tests: [
          { assert: [{ type: 'trace-span-count', value: { pattern: 'forbidden', max: 0 } }] },
        ],
      },
      options,
    );
    const [result] = await evaluation.getResults();
    expect(result.success).toBe(false);
    expect(result.gradingResult?.reason).toContain('Found 1 spans');
  });

  it('links each provider invocation to a distinct stored trace for its evaluation and case', async () => {
    const provider = createMockProvider({ id: 'mock-traced' });
    const evaluation = await evaluate(
      {
        providers: [provider],
        prompts: ['first {{topic}}', 'second {{topic}}'],
        tests: [{ vars: { topic: 'alpha' } }, { vars: { topic: 'beta' } }],
        tracing: { enabled: true },
        writeLatestResults: true,
      },
      options,
    );
    const cases = {
      'first alpha': '0-0',
      'second alpha': '0-1',
      'first beta': '1-0',
      'second beta': '1-1',
    };
    const traces = await getTraceStore().getTracesByEvaluation(evaluation.id);
    expect(traces).toHaveLength(4);
    expect(provider.callApi.mock.calls.map(([prompt]) => prompt).sort()).toEqual(
      Object.keys(cases).sort(),
    );
    for (const [prompt, context] of provider.callApi.mock.calls) {
      const testCaseId = cases[prompt as keyof typeof cases];
      expect(context).toMatchObject({
        evaluationId: evaluation.id,
        testCaseId,
        traceparent: expect.stringMatching(traceparentFormat),
      });
      const [, traceId, spanId] = context!.traceparent!.split('-');
      const stored = traces.find((t) => t.traceId === traceId);
      expect(stored).toMatchObject({
        evaluationId: evaluation.id,
        testCaseId,
      });
      expect(stored?.spans).toContainEqual(expect.objectContaining({ spanId }));
      expect(stored?.spans).toContainEqual(
        expect.objectContaining({
          name: 'promptfoo.test_case',
          attributes: expect.objectContaining({ 'promptfoo.test_case.id': testCaseId }),
        }),
      );
    }
  });

  it('omits trace context when disabled', async () => {
    const provider = createMockProvider();
    await evaluate(
      { providers: [provider], prompts: ['Hello'], tracing: { enabled: false } },
      options,
    );
    const context = provider.callApi.mock.calls[0][1];
    expect(context?.traceparent).toBeUndefined();
  });

  it('enables tracing via the environment for a suite without tracing settings', async () => {
    const provider = createMockProvider();
    const restore = mockProcessEnv({ PROMPTFOO_TRACING_ENABLED: 'true' });
    try {
      await evaluate(
        { providers: [provider], prompts: ['Hello'], writeLatestResults: true },
        options,
      );
      expect(provider.callApi.mock.calls[0][1]?.traceparent).toMatch(traceparentFormat);
    } finally {
      restore();
    }
  });
});

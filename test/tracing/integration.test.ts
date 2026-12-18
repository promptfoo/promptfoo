import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluate } from '../../src/index';
import { getTraceStore } from '../../src/tracing/store';
import { createMockProvider } from '../factories/provider';
import { mockProcessEnv } from '../util/utils';
import { disableTracingGlobals } from './disableTracing';

const options = { cache: false, maxConcurrency: 1 };
const traceparentFormat = /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/;

let restoreEnvironment: () => void;
beforeEach(() => {
  const clearPrefixes = ['OTEL_', 'PROMPTFOO_OTEL_'];
  restoreEnvironment = mockProcessEnv({ PROMPTFOO_TRACING_ENABLED: undefined }, { clearPrefixes });
});
afterEach(() => {
  restoreEnvironment();
  disableTracingGlobals();
});

describe('programmatic evaluation tracing', () => {
  it('links each provider invocation to a distinct stored trace for its evaluation and case', async () => {
    const provider = createMockProvider({ id: 'mock-traced' });
    const prompts = ['first {{topic}}', 'second {{topic}}'];
    const tests = [{ vars: { topic: 'alpha' } }, { vars: { topic: 'beta' } }];
    const tracing = { enabled: true };
    const suite = { providers: [provider], prompts, tests, tracing, writeLatestResults: true };
    const evaluation = await evaluate(suite, options);
    const cases = {
      'first alpha': '0-0',
      'second alpha': '0-1',
      'first beta': '1-0',
      'second beta': '1-1',
    };
    const traces = await getTraceStore().getTracesByEvaluation(evaluation.id);
    expect(traces).toHaveLength(4);
    const actual = provider.callApi.mock.calls.map(([prompt]) => prompt).sort();
    expect(actual).toEqual(Object.keys(cases).sort());
    for (const [prompt, context] of provider.callApi.mock.calls) {
      const testCaseId = cases[prompt as keyof typeof cases];
      expect(context).toMatchObject({
        evaluationId: evaluation.id,
        testCaseId,
        traceparent: expect.stringMatching(traceparentFormat),
      });
      const [, traceId, spanId] = context!.traceparent!.split('-');
      const stored = traces.find((t) => t.traceId === traceId);
      expect(stored).toMatchObject({ evaluationId: evaluation.id, testCaseId });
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
    const tracing = { enabled: false };
    await evaluate({ providers: [provider], prompts: ['Hello'], tracing }, options);
    expect(provider.callApi.mock.calls[0][1]?.traceparent).toBeUndefined();
  });

  it('enables tracing via the environment for a suite without tracing settings', async () => {
    const provider = createMockProvider();
    const restore = mockProcessEnv({ PROMPTFOO_TRACING_ENABLED: 'true' });
    try {
      const prompts = ['Hello'];
      await evaluate({ providers: [provider], prompts, writeLatestResults: true }, options);
      expect(provider.callApi.mock.calls[0][1]?.traceparent).toMatch(traceparentFormat);
    } finally {
      restore();
    }
  });
});

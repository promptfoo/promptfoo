import { afterEach, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { AssertionsResult } from '../../src/assertions/assertionsResult';
import { withCacheEnabled } from '../../src/cache';
import { matchesClassification } from '../../src/matchers/classification';
import { HuggingfaceTextClassificationProvider } from '../../src/providers/huggingface';
import { OpenAiDecisionsProvider } from '../../src/providers/openai/decisions';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import { clearAgentCache } from '../../src/util/fetch/index';
import { accumulateGradingTokenUsage, createEmptyTokenUsage } from '../../src/util/tokenUsageUtils';
import { createMockProvider } from '../factories/provider';
import { createDeferred } from '../util/utils';

import type { Assertion, ProviderClassificationResponse } from '../../src/types';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearAgentCache();
});

const classifier = (response: ProviderClassificationResponse) =>
  Object.assign(createMockProvider(), {
    callClassificationApi: vi.fn().mockResolvedValue(response),
  });
const scores = { low: 0.25, high: 0.625 };
const providerResponse = { output: 'classify me' };
const grade = (provider: ReturnType<typeof classifier>, assertion: Assertion) =>
  runAssertion({
    prompt: 'question',
    providerResponse,
    assertion,
    test: { vars: { label: 'low' }, options: { provider } },
  });

it('resolves a rendered label, preserves the fractional score and uses the maximum for an omitted label', async () => {
  const provider = classifier({ classification: scores });
  const assertion = { type: 'classifier' as const, value: '{{label}}', threshold: 0.25 };
  const result = await grade(provider, assertion);
  expect(result).toMatchObject({
    pass: true,
    score: 0.25,
    reason: expect.stringMatching(/low.*0\.25.*>=/),
  });
  expect(result.tokensUsed).toBeUndefined();
  expect(provider.callClassificationApi).toHaveBeenCalledWith('classify me');
  expect(await grade(provider, { type: 'classifier', threshold: 0.625 })).toMatchObject({
    pass: true,
    score: 0.625,
  });
  expect(await grade(provider, { type: 'classifier' })).toMatchObject({
    pass: false,
    score: 0.625,
    reason: expect.stringMatching(/Maximum.*0\.63.*</),
  });
  expect(await grade(provider, { type: 'not-classifier', value: 'low' })).toMatchObject({
    pass: true,
    score: 0.75,
  });
  expect(
    await grade(provider, { type: 'not-classifier', value: 'absent', threshold: 0 }),
  ).toMatchObject({ pass: false, score: 1 });
  expect(await grade(provider, { type: 'not-classifier', value: 'absent' })).toMatchObject({
    pass: true,
    score: 1,
  });
});

it('preserves reasoning and incurred usage on a fractional grade', async () => {
  const usage = {
    prompt: 12,
    completion: 4,
    numRequests: 1,
    completionDetails: { reasoning: 2 },
    incurredTokenUsage: { total: 16, prompt: 12, completion: 4, numRequests: 1 },
  };
  const provider = classifier({ classification: scores, tokenUsage: structuredClone(usage) });
  expect(await grade(provider, { type: 'classifier', value: 'high' })).toMatchObject({
    pass: false,
    score: 0.625,
    tokensUsed: { ...usage, total: 16, cached: 0 },
  });
  const cached = classifier({
    classification: scores,
    tokenUsage: { prompt: 12, completion: 4, cached: 16, numRequests: 0 },
  });
  expect(await grade(cached, { type: 'classifier', threshold: 0.5 })).toMatchObject({
    pass: true,
    tokensUsed: { prompt: 12, completion: 4, cached: 16, total: 0, numRequests: 0 },
  });
});

it.each([
  ...[false, true].map((cached) => ({
    response: { classification: {}, noLabelsDetected: true, error: 'timed out' },
    reason: 'timed out',
    cached,
  })),
  { response: { error: 'timed out' }, reason: 'timed out', cached: false },
  { response: {}, reason: 'Unknown error fetching classification', cached: true },
  { response: { classification: {} }, reason: 'No classification scores returned', cached: true },
])(
  'keeps $reason a grader failure for both assertion directions',
  async ({ response, reason, cached }) => {
    const usage = { total: 16, prompt: 12, completion: 4, numRequests: 1 };
    const provider = classifier({ ...response, cached, tokenUsage: usage });
    for (const type of ['classifier', 'not-classifier'] as const) {
      const result = await grade(provider, {
        type,
        value: type === 'classifier' ? undefined : 'absent',
      });
      expect(result).toMatchObject({
        pass: false,
        score: 0,
        assertion: { type },
        reason,
        metadata: { graderError: true },
        tokensUsed: usage,
      });
      expect(Boolean(result.metadata?.cachedResponse)).toBe(cached);
    }
  },
);
it('rejects an invalid label before spending a classifier request', async () => {
  const provider = classifier({ classification: scores });
  await expect(grade(provider, { type: 'classifier', value: { bad: true } })).rejects.toThrow(
    /string value/,
  );
  expect(provider.callClassificationApi).not.toHaveBeenCalled();
});
it('selects the configured HuggingFace classifier over the test provider', async () => {
  const other = classifier({ classification: { low: 0 } });
  const spy = vi
    .spyOn(HuggingfaceTextClassificationProvider.prototype, 'callClassificationApi')
    .mockResolvedValue({ classification: { low: 0.75 } });
  expect(
    await grade(other, {
      type: 'classifier',
      value: 'low',
      threshold: 0.5,
      provider: { id: 'hf:text-classification:foobar' },
    }),
  ).toMatchObject({ pass: true, score: 0.75 });
  expect(spy).toHaveBeenCalledWith('classify me');
  expect(other.callClassificationApi).not.toHaveBeenCalled();
});

function decisionsProvider() {
  return new OpenAiDecisionsProvider('classification-fixture', {
    config: {
      apiKey: 'fixture-key',
      instructions: 'Classify the output.',
      labels: ['safe', 'unsafe'],
    },
  });
}

function decisionsResponse(refusal = false) {
  return Response.json({
    model: 'classification-fixture',
    answers: [
      refusal
        ? { name: 'classification', type: 'refusal' }
        : {
            name: 'classification',
            type: 'choice',
            choice: 'safe',
            confidence: 0.625,
            probabilities: [
              { value: 'safe', probability: 0.625 },
              { value: 'unsafe', probability: 0.375 },
            ],
          },
    ],
    usage: { input_tokens: 9, output_tokens: 1, total_tokens: 10 },
  });
}
it.each([
  { verdict: 'passing', threshold: 0.5, refusal: false, pass: true },
  { verdict: 'failing', threshold: 0.9, refusal: false, pass: false },
  { verdict: 'refusal', threshold: 0.5, refusal: true, pass: false },
])(
  'accounts for real cached Decisions classifications with a $verdict verdict',
  async ({ verdict, threshold, refusal, pass }) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(decisionsResponse(refusal));
    vi.stubGlobal('fetch', fetch);
    const provider = decisionsProvider();

    await withCacheEnabled(true, async () => {
      const output = `Classification accounting fixture: ${verdict}`;
      const fresh = await matchesClassification('safe', output, threshold, { provider });
      const cached = await matchesClassification('safe', output, threshold, { provider });
      expect(fetch).toHaveBeenCalledTimes(1);

      const assertionsResult = new AssertionsResult();
      assertionsResult.addResult({ index: 0, result: fresh });
      assertionsResult.addResult({ index: 1, result: cached });
      const result = await assertionsResult.testResult();
      const accounting = createEmptyTokenUsage();
      accumulateGradingTokenUsage(accounting, result.tokensUsed, {
        cached: result.metadata?.cachedResponse,
      });

      expect(accounting).toMatchObject({
        assertions: { total: 20, cached: 10, numRequests: 2 },
        incurredTokenUsage: { assertions: { total: 10, numRequests: 1 } },
      });
      expect(result.metadata?.cachedResponse).toBeUndefined();
      expect(cached).toMatchObject({
        pass,
        score: refusal ? 0 : 0.625,
        metadata: { cachedResponse: true, ...(refusal && { graderError: true }) },
      });
      expect(fresh.metadata?.cachedResponse).toBeUndefined();
      if (refusal) {
        expect(fresh.metadata?.graderError).toBe(true);
        expect(cached.reason).toContain('refused to classify');
      }
    });
  },
);

function decisions(abortSignal: AbortSignal) {
  return withCacheEnabled(false, () =>
    withProviderCallExecutionContext({ abortSignal }, () =>
      matchesClassification('safe', 'classification fixture', 0.5, {
        provider: decisionsProvider(),
      }),
    ),
  );
}
it('does not send a request when grading has already been aborted', async () => {
  const reason = new Error('cancelled');
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(decisionsResponse());
  vi.stubGlobal('fetch', fetch);
  await expect(decisions(AbortSignal.abort(reason))).rejects.toBe(reason);
  expect(fetch).not.toHaveBeenCalled();
});

it('aborts an in-flight classifier transport request without returning a verdict', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled in flight');
  const started = createDeferred<AbortSignal | null | undefined>();
  const response = createDeferred<Response>();
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation((_url, options) => {
    const signal = options?.signal;
    signal?.addEventListener('abort', () => response.reject(signal.reason), { once: true });
    started.resolve(signal);
    return response.promise;
  });
  vi.stubGlobal('fetch', fetch);
  const pending = decisions(controller.signal);
  try {
    const signal = await Promise.race([started.promise, pending.then(() => undefined)]);
    controller.abort(reason);
    expect(signal?.aborted).toBe(true);
    await expect(pending).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledOnce();
  } finally {
    response.resolve(decisionsResponse());
    await pending.catch(() => {});
  }
});

it.each([NaN, Infinity, -0.1, 1.1, '1', null])('fails closed for score %j', async (invalid) => {
  const provider = classifier({
    classification: { low: invalid as number, high: 1 },
    cached: true,
    tokenUsage: { total: 3 },
  });
  for (const type of ['classifier', 'not-classifier'] as const) {
    for (const value of ['high', undefined]) {
      expect(await grade(provider, { type, value, threshold: 0.5 })).toMatchObject({
        pass: false,
        score: 0,
        metadata: { graderError: true, cachedResponse: true },
        tokensUsed: { total: 3 },
      });
    }
  }
});

it('rejects partial errors, arrays and inherited labels', async () => {
  for (const response of [
    { classification: scores, error: 'Partial result' },
    { classification: [0.9] },
  ]) {
    const provider = classifier(response as ProviderClassificationResponse);
    expect(await grade(provider, { type: 'not-classifier', value: 'missing' })).toMatchObject({
      pass: false,
      metadata: { graderError: true },
    });
  }
  expect(
    await grade(classifier({ classification: scores }), {
      type: 'classifier',
      value: 'constructor',
      threshold: 0.5,
    }),
  ).toMatchObject({ pass: false, score: 0 });
});

it.each([undefined, 'harmful', 'constructor', '__proto__', 'toString'])(
  'scores %s as zero for a confirmed empty classification',
  async (expected) => {
    const provider = classifier({ classification: {}, noLabelsDetected: true });
    const subject =
      expected === undefined
        ? 'Maximum classification score'
        : 'Classification ' + expected + ' has score';
    expect(await matchesClassification(expected, 'classify me', 0.5, { provider })).toEqual({
      pass: false,
      score: 0,
      reason: subject + ' 0.00 < 0.5',
    });
    expect(
      await grade(provider, { type: 'not-classifier', value: expected, threshold: 0.5 }),
    ).toMatchObject({
      pass: true,
      score: 1,
    });
  },
);

it('requires an explicit boolean to confirm no labels', async () => {
  const provider = classifier({ classification: {} });
  provider.callClassificationApi.mockResolvedValueOnce({
    classification: {},
    noLabelsDetected: 'false',
  });
  expect(await grade(provider, { type: 'not-classifier', value: 'absent' })).toMatchObject({
    pass: false,
    score: 0,
    reason: 'No classification scores returned',
    metadata: { graderError: true },
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SequenceProvider } from '../../src/providers/sequence';
import { createProviderRateLimitOptions } from '../../src/scheduler/providerWrapper';

import type { CallApiContextParams, ProviderResponse } from '../../src/types/index';

async function runSequence(...steps: ProviderResponse[]) {
  const inputs = steps.map((_, index) => `step ${index} {{prompt}}`);
  const provider = new SequenceProvider({ config: { inputs } });
  const callApi = vi.fn();
  for (const step of steps) {
    callApi.mockResolvedValueOnce(step);
  }
  const context = {
    originalProvider: { id: () => 'mock-target', callApi },
    prompt: { raw: 'hello', label: 'hello' },
    vars: {},
  };
  const result = await provider.callApi('hello', context);
  return { result, callApi };
}

describe('SequenceProvider', () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it('should apply context filters to prompt and variable inputs before sending each request', async () => {
    const provider = new SequenceProvider({
      config: {
        inputs: ['{{ prompt | shout }}', 'Follow up: {{ topic | shout }}'],
        separator: ' | ',
      },
    });
    const callApi = vi
      .fn()
      .mockResolvedValueOnce({ output: 'First response' })
      .mockResolvedValueOnce({ output: 'Second response' });
    const context: CallApiContextParams = {
      prompt: { raw: 'hello', label: 'test prompt' },
      vars: { topic: 'robotics' },
      filters: { shout: (text: string) => text.toUpperCase() },
      originalProvider: { id: () => 'test-provider', callApi },
    };

    const result = await provider.callApi('hello', context);

    expect(callApi).toHaveBeenCalledTimes(2);
    expect(callApi).toHaveBeenNthCalledWith(1, 'HELLO', context, undefined);
    expect(callApi).toHaveBeenNthCalledWith(2, 'Follow up: ROBOTICS', context, undefined);
    expect(result.output).toBe('First response | Second response');
  });

  it('should render built-in filters and variables without custom context filters', async () => {
    const provider = new SequenceProvider({
      config: { inputs: ['{{ prompt | upper }}: {{ topic }}'] },
    });
    const callApi = vi.fn().mockResolvedValue({ output: 'Response' });
    const context: CallApiContextParams = {
      prompt: { raw: 'hello', label: 'test prompt' },
      vars: { topic: 'robotics' },
      originalProvider: { id: () => 'test-provider', callApi },
    };

    const result = await provider.callApi('hello', context);

    expect(callApi).toHaveBeenCalledTimes(1);
    expect(callApi).toHaveBeenCalledWith('HELLO: robotics', context, undefined);
    expect(result.output).toBe('Response');
  });

  it('sends each input in order and joins the outputs and costs', async () => {
    const { result, callApi } = await runSequence(
      { output: 'one', cost: 0.02 },
      { output: 'two', cost: 0.01 },
    );

    expect(callApi.mock.calls.map(([prompt]) => prompt)).toEqual(['step 0 hello', 'step 1 hello']);
    expect(result).toMatchObject({ output: 'one\n---\ntwo', cost: 0.03, incurredCost: 0.03 });
  });

  it('keeps cost and token usage when a later step fails and stops sending inputs', async () => {
    const { result, callApi } = await runSequence(
      { output: 'one', cost: 0.02, tokenUsage: { prompt: 10, completion: 5, total: 15 } },
      { error: 'step two failed', cost: 0.01, tokenUsage: { prompt: 4, completion: 0, total: 4 } },
      { output: 'never sent' },
    );
    expect(callApi).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      error: 'step two failed',
      cost: 0.03,
      incurredCost: 0.03,
      tokenUsage: { prompt: 14, completion: 5, total: 19 },
    });
  });

  it.each([true, false])('counts cached steps after a cached=%s first response', async (cached) => {
    const first = { output: 'one', cached, cost: 0.02, tokenUsage: { total: 5, numRequests: 1 } };
    const replay = { cached: true, cost: 0.03, tokenUsage: { total: 2, numRequests: 1 } };
    for (const last of [{ output: 'two' }, { error: 'failed' }]) {
      const { result } = await runSequence(first, { ...last, ...replay });
      expect(result).toMatchObject({
        cached,
        cost: 0.05,
        incurredCost: cached ? 0 : 0.02,
        tokenUsage: { total: 7, cached: cached ? 7 : 2, numRequests: 2 },
      });
    }
  });

  it.each([true, false])('adds explicit charges after cached=%s', async (cached) => {
    const { result } = await runSequence(
      { output: 'one', cached, cost: 0.02 },
      { error: 'failed', cost: 0.01, incurredCost: 0.01 },
    );
    expect(result).toMatchObject({ cost: 0.03, incurredCost: cached ? 0.01 : 0.03 });
  });

  it('counts the cost of a cached step without charging for it', async () => {
    const { result } = await runSequence(
      { output: 'one', cached: true, cost: 0.02 },
      { output: 'two', cost: 0.01 },
    );
    expect(result).toMatchObject({ cached: false, cost: 0.03, incurredCost: 0.01 });
  });

  it.each([true, false])(
    'keeps the known subtotal of a cached=%s partial failure',
    async (cached) => {
      const { result } = await runSequence(
        { output: 'one', cost: 0.02 },
        {
          error: 'partial',
          cached,
          metadata: { costIncomplete: true, knownCost: 0.01, tag: 'kept' },
        },
      );
      expect(result.cost).toBeUndefined();
      expect(result.incurredCost).toBe(cached ? 0.02 : undefined);
      expect(result.metadata).toMatchObject({ costIncomplete: true, knownCost: 0.03, tag: 'kept' });
    },
  );

  it('does not mark the sequence as cached when only the failing step was cached', async () => {
    const { result } = await runSequence(
      { output: 'one', cost: 0.02 },
      { error: 'failed', cached: true },
    );
    expect(result).toMatchObject({
      error: 'failed',
      cached: false,
      cost: 0.02,
      incurredCost: 0.02,
    });
  });

  it('retains logical requests when a retry replays an entire sequence', async () => {
    const step = { output: 'cached', cached: true };
    const { result } = await runSequence(step, step);
    const retried = createProviderRateLimitOptions().finalizeResult!(result, [{ error: 'retry' }]);
    expect(retried.tokenUsage).toMatchObject({
      numRequests: 3,
      incurredTokenUsage: { numRequests: 1 },
    });
  });

  it.each([true, false])('uses only live quota headers (cached=%s)', async (cached) => {
    const headers = { 'x-ratelimit-remaining-requests': '0', 'retry-after': '60' };
    const http = { status: 200, statusText: 'OK', headers };
    const failure = { error: 'rate limit reached', cached, metadata: { http } };
    const { result } = await runSequence({ output: 'one', cost: 0.02 }, failure);
    const retried = createProviderRateLimitOptions().finalizeResult!(failure, [
      { error: 'retry', cost: 0.02 },
    ]);

    // A provider and its scheduler can come from separate ESM and CommonJS bundles.
    vi.resetModules();
    const scheduler = await import('../../src/scheduler/providerWrapper');
    const limits = scheduler.createProviderRateLimitOptions();

    expect(result.cached).toBe(false);
    expect(retried.cached).toBe(false);
    for (const response of [failure, result, retried]) {
      expect(response.metadata?.http).toEqual(http);
      expect(limits.isRateLimited?.(response)).toBe(!cached);
      expect(limits.getHeaders?.(response)).toEqual(cached ? undefined : headers);
      expect(limits.getRetryAfter?.(response)).toBe(cached ? undefined : 60_000);
    }
  });

  it('keeps a charge without a reported cost', async () => {
    const { result } = await runSequence({ error: 'failed', incurredCost: 0.02 });
    expect(result.cost).toBeUndefined();
    expect(result.incurredCost).toBe(0.02);
  });

  it.each([-1, NaN, Infinity, Number.MAX_VALUE])('rejects unsafe totals (%s)', async (cost) => {
    const { result } = await runSequence({ output: 'first', cost }, { output: 'second', cost });
    expect(result.cost).toBeUndefined();
    expect(result.incurredCost).toBeUndefined();
  });

  it.each([undefined, 0])('distinguishes an unpriced call from zero (%s)', async (cost) => {
    const { result } = await runSequence({ output: 'one', cost: 0.01 }, { output: 'two', cost });
    expect(result.cost).toBe(cost === 0 ? 0.01 : undefined);
    expect(result.incurredCost).toBe(cost === 0 ? 0.01 : undefined);
  });

  it('keeps an entirely unknown first attempt incomplete after a successful retry', async () => {
    const { result: attempt } = await runSequence(
      { output: 'unpriced' },
      { error: 'retry', metadata: { retryableErrorKind: 'transient_availability' } },
    );
    const result = createProviderRateLimitOptions().finalizeResult?.(
      { output: 'recovered', cost: 0.03 },
      [attempt],
    );
    expect(result?.cost).toBeUndefined();
    expect(result?.incurredCost).toBeUndefined();
    expect(result?.metadata).toMatchObject({ costIncomplete: true, knownCost: 0.03 });
  });

  it('keeps all known charges through an unpriced step and partial failure', async () => {
    const { result } = await runSequence(
      { output: 'first', cost: 0.02 },
      { output: 'unpriced' },
      { error: 'partial', metadata: { costIncomplete: true, knownCost: 0.01 } },
    );
    expect(result.cost).toBeUndefined();
    expect(result.incurredCost).toBeUndefined();
    expect(result.metadata?.knownCost).toBeCloseTo(0.03);
  });
});

import { getEventListeners } from 'node:events';

import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { callProviderWithContext } from '../../src/matchers/providers';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { createXAIProvider } from '../../src/providers/xai/chat';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import {
  createProviderRateLimitOptions,
  wrapProviderWithRateLimiting,
} from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { getFetchRetryContextMaxRetries } from '../../src/util/fetch/retryContext';
import { createDeferred } from '../util/utils';

import type { ApiProvider, ProviderResponse } from '../../src/types/providers';

describe('scheduler ordering and failure diagnostics', () => {
  let registry: RateLimitRegistry;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
    registry = new RateLimitRegistry({ maxConcurrency: 1 });
  });
  afterEach(() => {
    registry.dispose();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  function fixture(maxRetries: number) {
    const response = createDeferred<ProviderResponse>();
    const callApi = vi
      .fn<ApiProvider['callApi']>()
      .mockReturnValueOnce(response.promise)
      .mockResolvedValue({ output: 'next caller' });
    const provider = { id: () => 'pool', config: { maxRetries }, callApi };
    return {
      provider,
      callApi,
      response,
      wrapped: wrapProviderWithRateLimiting(provider, registry),
    };
  }
  function metrics() {
    return Object.values(registry.getMetrics())[0];
  }

  const success = (quota: 'requests' | 'tokens', headers: Record<string, string> = {}) => ({
    output: 'paid',
    metadata: {
      http: {
        status: 200,
        statusText: 'OK',
        headers: {
          ...headers,
          [`x-ratelimit-limit-${quota}`]: '10',
          [`x-ratelimit-remaining-${quota}`]: '0',
          [`x-ratelimit-reset-${quota}`]: '2s',
        },
      },
    },
  });
  it.each([
    {
      kind: 'returned throttle',
      result: { error: '429 rate limit exceeded' },
      delay: 60000,
      budget: 0,
    },
    {
      kind: 'thrown throttle',
      result: new Error('429 rate limit; retry after 2 seconds'),
      delay: 2000,
      budget: 0,
    },
    { kind: 'completed response', result: success('requests'), delay: 2000, budget: 3 },
    { kind: 'token-exhausted response', result: success('tokens'), delay: 2000, budget: 3 },
    {
      kind: 'response with requests remaining but no tokens',
      result: success('tokens', {
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-requests': '10',
      }),
      delay: 2000,
      budget: 3,
    },
    {
      kind: 'completed response after cancellation',
      result: success('requests'),
      delay: 2000,
      budget: 3,
    },
  ])(
    'records quota from a $kind before granting the next slot',
    async ({ kind, result, delay, budget }) => {
      const { response, wrapped, callApi } = fixture(budget);
      const firstCaller = new AbortController();
      const nextCaller = new AbortController();
      const learned = vi.fn();
      registry.on('ratelimit:learned', learned);
      const first = wrapped.callApi('first', undefined, { abortSignal: firstCaller.signal });
      await vi.advanceTimersByTimeAsync(0);
      const next = wrapped.callApi('next', undefined, { abortSignal: nextCaller.signal });
      expect(metrics()).toMatchObject({ activeRequests: 1, queueDepth: 1 });
      expect(callApi).toHaveBeenCalledOnce();
      if (kind === 'completed response after cancellation') {
        firstCaller.abort();
      }
      if (result instanceof Error) {
        response.reject(result);
        await expect(first).rejects.toBe(result);
      } else {
        response.resolve(result);
        await expect(first).resolves.toEqual(result);
      }
      if ('output' in result) {
        expect(learned).toHaveBeenCalledOnce();
        expect(metrics()).toMatchObject({ completedRequests: 1, failedRequests: 0 });
      }
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(metrics()).toMatchObject({ activeRequests: 0, queueDepth: 1, retriedRequests: 0 });
      expect(callApi).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await expect(next).resolves.toEqual({ output: 'next caller' });
      expect(callApi).toHaveBeenCalledTimes(2);
      expect(metrics()).toMatchObject({
        totalRequests: 2,
        activeRequests: 0,
        queueDepth: 0,
        retriedRequests: 0,
      });
      expect(getEventListeners(nextCaller.signal, 'abort')).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  const boundaries = {
    registry(provider: ApiProvider, signal: AbortSignal) {
      return registry.execute(
        provider,
        () => provider.callApi('fixture', undefined, { abortSignal: signal }),
        createProviderRateLimitOptions(signal),
      );
    },
    wrapper(provider: ApiProvider, signal: AbortSignal) {
      return wrapProviderWithRateLimiting(provider, registry).callApi('fixture', undefined, {
        abortSignal: signal,
      });
    },
    grader(provider: ApiProvider, signal: AbortSignal) {
      return withProviderCallExecutionContext(
        { abortSignal: signal, rateLimitRegistry: registry },
        () => callProviderWithContext(provider, 'fixture', 'rubric', {}),
      );
    },
  };
  it.each(Object.entries(boundaries))(
    'returns the original backend diagnostic through %s following caller cancellation',
    async (_label, invoke) => {
      const { provider, response, callApi } = fixture(3);
      const controller = new AbortController();
      const failure = {
        error: '429 backend failure',
        metadata: {
          http: {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'retry-after-ms': '60000' },
          },
          requestId: 'backend-id',
        },
      };
      const pending = invoke(provider, controller.signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(callApi).toHaveBeenCalledOnce();
      controller.abort(new Error('stop waiting'));
      response.resolve(failure);
      await expect(pending).resolves.toBe(failure);
      expect(metrics()).toMatchObject({ activeRequests: 0, queueDepth: 0, retriedRequests: 0 });
      expect(vi.getTimerCount()).toBe(0);
      expect(callApi).toHaveBeenCalledOnce();
    },
  );

  it('returns an xAI preparation failure after cancellation without sending a request', async () => {
    const target = createXAIProvider('xai:grok-4', {
      config: { config: { apiKey: 'fixture', maxRetries: 3 } },
    });
    assert(target instanceof OpenAiChatCompletionProvider);
    const preparation = createDeferred<Awaited<ReturnType<typeof target.getOpenAiBody>>>();
    const prepare = vi.spyOn(target, 'getOpenAiBody').mockReturnValue(preparation.promise);
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected transport dispatch'));
    const controller = new AbortController();
    const pending = boundaries.wrapper(target, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(prepare).toHaveBeenCalledOnce();
    controller.abort();
    preparation.reject(new Error('xAI preparation failed'));
    await expect(pending).resolves.toMatchObject({
      error: expect.stringContaining('x.ai API error: xAI preparation failed'),
    });
    expect(prepare).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(metrics()).toMatchObject({ activeRequests: 0, retriedRequests: 0 });
  });

  it('keeps the configured retry context and propagates an independent exception after abort', async () => {
    const controller = new AbortController();
    const failure = new Error('unrelated network timeout');
    const callApi = vi.fn(async () => {
      expect(getFetchRetryContextMaxRetries()).toBe(3);
      controller.abort('cancelled');
      throw failure;
    });
    const provider = { id: () => 'throwing', config: { maxRetries: 3 }, callApi };
    await expect(boundaries.wrapper(provider, controller.signal)).rejects.toBe(failure);
    expect(callApi).toHaveBeenCalledOnce();
    expect(metrics()).toMatchObject({ activeRequests: 0, failedRequests: 1, retriedRequests: 0 });
  });
});

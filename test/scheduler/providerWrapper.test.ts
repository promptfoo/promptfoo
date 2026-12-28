import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import {
  isRateLimitWrapped,
  wrapProvidersWithRateLimiting,
  wrapProviderWithRateLimiting,
} from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { createMockProvider } from '../factories/provider';
import { createDeferred } from '../util/utils';

import type { ApiProvider, ProviderResponse } from '../../src/types/providers';

let registry: RateLimitRegistry;
beforeEach(() => {
  vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
  registry = new RateLimitRegistry({ maxConcurrency: 1 });
});
afterEach(() => {
  registry.dispose();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function wrap(callApi: () => Promise<ProviderResponse>, maxRetries = 1) {
  return wrapProviderWithRateLimiting(
    { id: () => 'fixture', config: { maxRetries }, callApi },
    registry,
  );
}

it('preserves prototype calls and separately schedules every target just once when wrapped again', async () => {
  class Target {
    #key: string;
    constructor(public label: string) {
      this.#key = label + '-id';
    }
    hasWebSearchCapability() {
      return !!this.#key;
    }
    getImageInputFormat() {
      return 'responses' as const;
    }
    id() {
      return this.#key;
    }
    async callApi(prompt: string) {
      return { output: this.#key + prompt };
    }
  }
  const raw = [new Target('a'), new Target('b')];
  expect(isRateLimitWrapped(raw[0])).toBe(false);
  const targets = wrapProvidersWithRateLimiting(
    wrapProvidersWithRateLimiting(raw, registry),
    registry,
  );
  expect(targets[0].hasWebSearchCapability?.()).toBe(true);
  expect(targets[0].getImageInputFormat?.()).toBe('responses');
  expect(targets.map((p) => [p.label, p.id(), isRateLimitWrapped(p)])).toEqual([
    ['a', 'a-id', true],
    ['b', 'b-id', true],
  ]);
  expect(await Promise.all(targets.map((p) => p.callApi('!')))).toEqual([
    { output: 'a-id!' },
    { output: 'b-id!' },
  ]);
  expect(Object.values(registry.getMetrics()).map((m) => m.completedRequests)).toEqual([1, 1]);
});

const quota = {
  error: 'busy',
  metadata: {
    http: { status: 429, statusText: 'busy', headers: { 'retry-after-ms': '0' } },
    knownCost: 0.001,
    costIncomplete: true,
  },
  output: 'partial',
  tokenUsage: { prompt: 100, completion: 10, total: 110, numRequests: 2 },
} satisfies ProviderResponse;

it.each([true, false])(
  'returns the terminal response with accurate metrics after a rate-limit retry, recovered=%s',
  async (recovered) => {
    vi.useFakeTimers();
    const final = recovered ? { output: 'recovered' } : { ...quota, output: 'last' };
    const expected = structuredClone(final);
    const failed = vi.fn();
    const completed = vi.fn();
    registry.on('request:failed', failed);
    registry.on('request:completed', completed);
    const callApi = vi
      .fn()
      .mockResolvedValueOnce({
        error: 'Tool 429',
        metadata: { errorOrigin: 'tool', rateLimitKind: 'rate_limit' },
        cost: 1,
      })
      .mockResolvedValue(final);
    const pending = wrap(callApi).callApi('answer');
    await vi.runAllTimersAsync();
    expect(await pending).toEqual(expected);
    expect(callApi).toHaveBeenCalledTimes(2);
    expect(failed).toHaveBeenCalledTimes(recovered ? 0 : 1);
    expect(completed).toHaveBeenCalledTimes(recovered ? 1 : 0);
    expect(Object.values(registry.getMetrics())[0]).toMatchObject({
      retriedRequests: 1,
      activeRequests: 0,
      completedRequests: recovered ? 1 : 0,
      failedRequests: recovered ? 0 : 1,
    });
  },
);

it('adds an exhaustion diagnostic only to a copy of a status-only failure', async () => {
  const result = { ...quota, error: undefined };
  const request = vi.fn().mockResolvedValue(result);
  expect(await wrap(request, 0).callApi('x')).toMatchObject({
    error: expect.stringContaining('after 1 attempts'),
    output: 'partial',
    tokenUsage: { total: 110 },
    metadata: { http: { status: 429 } },
  });
  expect(result.error).toBeUndefined();
  expect(request).toHaveBeenCalledOnce();
});

async function expectAttempts(failure: Error | ProviderResponse, attempts = 1) {
  const request = vi.fn();
  if (failure instanceof Error) {
    request.mockRejectedValue(failure);
  } else {
    request.mockResolvedValue(failure);
  }
  const pending = wrap(request).callApi('x');
  const outcome =
    failure instanceof Error
      ? expect(pending).rejects.toBe(failure)
      : expect(pending).resolves.toEqual(failure);
  await Promise.all([outcome, vi.runAllTimersAsync()]);
  expect(request).toHaveBeenCalledTimes(attempts);
}

it('preserves unrelated failures without throttling the provider', async () => {
  vi.useFakeTimers();
  await expectAttempts(Object.assign(new Error('missing diagnostic'), { message: undefined }));
  await expectAttempts(Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }));
  await expectAttempts(
    Object.assign(new Error('write EPROTO: certificate has expired'), { code: 'EPROTO' }),
  );
  await expectAttempts({
    error: 'Rating limit exceeded expectations',
    metadata: { http: { status: 200, statusText: 'OK' } },
  });
  await expectAttempts({
    error: 'Tool rate limit exceeded (429)',
    metadata: { errorOrigin: 'tool' },
  });
  expect(Object.values(registry.getMetrics())).toMatchObject([{ rateLimitHits: 0 }]);
});

it.each([
  ['429', 2],
  ['429 Too Many Requests', 2],
  ['Request failed with status code 429.', 2],
  ['API call error: Error: 429', 2],
  ['API error: 429 {"message":"please retry"}', 2],
  ['{"statusCode":429,"message":"try later"}', 2],
  ['HTTP 200: model returned 429', 2],
  ['Azure Content Safety API returned 429:  - Please try again later.', 2],
  ['Service returned 429.', 2],
  ['HTTP/2 429', 2],
  ['API call error: Status RESOURCE_EXHAUSTED, Code 429, Message:\n\nPlease try again later.', 2],
  ['Error 429: Please try again later.', 2],
  ['API error 429: Please try again later.', 2],
  ['PromptfooModel task API error: HTTP 429 upstream busy', 2],
  ['OpenClaw tool invoke failed (429): upstream busy', 2],
  ['API call error: 429 status code (no body)', 2],
  ['The model returned 429 tokens', 1],
  ['Search returned 429 records', 1],
  ['Service returned req-429', 1],
  ['Azure Content Safety API returned 400: invalid example: API returned 429: try again', 1],
  ['API error: 429 tokens exceed the context limit', 1],
  ['Error: 429 tokens', 1],
  ['Example API error: 429 tokens exceeds the maximum', 1],
  ['Error 400: Invalid example: Error 429: retry later', 1],
  ['API error 400: Unexpected API error 429: retry later', 1],
  ['API call error: Status INVALID_ARGUMENT, Code 400, Message:\n\nUnexpected Code 429', 1],
  ['Request failed: req-429-x', 1],
  ['API error (429)', 2],
  ['{"error":{"code":429}}', 2],
  ['RATE LIMIT exceeded', 2],
  ['HTTP 400: prompt is too long: 204291 tokens > 200000 maximum', 1],
  ['API error: 500 Internal Server Error (request_id: req_a4290f)', 1],
  ['Invalid value for max_tokens: 4290', 1],
  ['Invalid value for max_tokens: 1429', 1],
  ['request_id: a429b', 1],
  ['API error: Quota exceeded: HTTP 429 Too Many Requests', 1],
] as const)('schedules returned and thrown %s errors (attempts=%i)', async (message, attempts) => {
  vi.useFakeTimers();
  await expectAttempts({ error: message }, attempts);
  await expectAttempts(new Error(message), attempts);
  expect(Object.values(registry.getMetrics())).toMatchObject([
    { rateLimitHits: attempts === 2 ? 4 : 0 },
  ]);
});

it('keeps transport errors and generic rate-limit exhaustion as exceptions', async () => {
  const cause = new Error('429');
  const provider = wrap(async () => {
    throw cause;
  }, 0);
  await expect(provider.callApi('x')).rejects.toBe(cause);
  await expect(
    registry.execute({ ...provider, id: () => 'other' }, async () => 429, {
      isRateLimited: (status) => status === 429,
    }),
  ).rejects.toMatchObject({ name: 'RateLimitExhaustedError' });
  expect(Object.values(registry.getMetrics())).toMatchObject([
    { failedRequests: 1, activeRequests: 0 },
    { failedRequests: 1, activeRequests: 0 },
  ]);
});

it.each([true, false])(
  'sums safe usage and cost across transient availability retries, recovered=%s',
  async (recovered) => {
    vi.useFakeTimers();
    const transient = {
      error: 'offline',
      metadata: { retryableErrorKind: 'transient_availability' },
    };
    const terminal = recovered ? { output: 'yes' } : transient;
    const callApi = vi
      .fn()
      .mockResolvedValueOnce({
        ...transient,
        cost: 0.25,
        tokenUsage: {
          prompt: 3,
          completion: 2,
          total: 5,
          numRequests: 2,
          completionDetails: { reasoning: 1 },
        },
      })
      .mockResolvedValueOnce({
        ...transient,
        cached: true,
        cost: -1,
        tokenUsage: {
          prompt: 1.5,
          completion: NaN,
          numRequests: 3,
          completionDetails: { reasoning: -1 },
        },
      })
      .mockResolvedValueOnce({
        ...terminal,
        cost: 0.5,
        tokenUsage: { prompt: 7, completion: 1, total: 8, completionDetails: { reasoning: 2 } },
      });
    const pending = wrap(callApi, 2).callApi('x');
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({
      ...terminal,
      cost: 0.75,
      tokenUsage: {
        prompt: 10,
        completion: 3,
        total: 13,
        numRequests: 3,
        completionDetails: { reasoning: 3 },
      },
    });
    expect(callApi).toHaveBeenCalledTimes(3);
    expect(Object.values(registry.getMetrics())).toMatchObject([
      { failedRequests: recovered ? 0 : 1, completedRequests: recovered ? 1 : 0 },
    ]);
  },
);

it('returns safe usage on exhausted availability retries', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const retry = vi.fn();
  registry.on('request:retrying', retry);
  const metadata = { retryableErrorKind: 'transient_availability' };
  const call = vi
    .fn()
    .mockResolvedValueOnce({ error: 'busy', metadata, cost: NaN, tokenUsage: { completion: 1.2 } })
    .mockResolvedValueOnce({
      error: 'offline',
      metadata,
      cost: Infinity,
      tokenUsage: { prompt: -1, numRequests: NaN },
    });
  const pending = wrap(call).callApi('x');
  await vi.advanceTimersByTimeAsync(1999);
  expect(retry).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ reason: 'error', attempt: 1, delayMs: 2000 }),
  );
  expect(call).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toEqual({ error: 'offline', metadata, tokenUsage: { numRequests: 2 } });
  expect(Object.values(registry.getMetrics())).toMatchObject([
    { failedRequests: 1, completedRequests: 0 },
  ]);
});

it.each([{ rateLimitKind: 'quota' }, { rateLimitRetryable: false }] as const)(
  'keeps billing failures from throttling the next caller (%j)',
  async (flags) => {
    const result = {
      ...quota,
      metadata: {
        ...flags,
        http: {
          status: 429,
          statusText: 'busy',
          headers: { 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '60s' },
        },
      },
    };
    vi.useFakeTimers();
    const request = vi.fn().mockResolvedValueOnce(result).mockResolvedValueOnce({ output: 'next' });
    const provider = wrap(request);
    const first = provider.callApi('first');
    const next = provider.callApi('next');
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(2);
    expect(await first).toEqual(result);
    expect(await next).toEqual({ output: 'next' });
  },
);

it('returns the original failure with the scheduler disabled', async () => {
  vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'true');
  registry.dispose();
  registry = new RateLimitRegistry({ maxConcurrency: 1 });
  const fn = vi.fn().mockResolvedValue(quota);
  expect(await wrap(fn).callApi('x')).toMatchObject({
    output: 'partial',
    error: 'busy',
    metadata: { http: { status: 429 } },
    tokenUsage: { total: 110 },
  });
  expect(fn).toHaveBeenCalledOnce();
  expect(registry.getMetrics()).toEqual({});
});

function nested(ms: string) {
  return {
    metadata: {
      headers: { 'retry-after': '60' },
      http: { ...quota.metadata.http, headers: { 'Retry-After-MS': ms, 'Retry-After': '30' } },
    },
  };
}

const overflow = '9'.repeat(400);
it.each([
  ['nested milliseconds', nested('24'), 24],
  ['milliseconds with a suffix', nested('12ms'), 12],
  [
    'legacy seconds when the millisecond hint is a numeric zero',
    { error: '429', metadata: { headers: { 'Retry-After-MS': 0, 'Retry-After': '3' } } },
    3000,
  ],
  ['nested seconds after overflow', nested(overflow), 30000],
  [
    'immediate retry',
    {
      error: 'Quota exceeded: tool 429',
      metadata: { errorOrigin: 'tool', ...nested('0').metadata },
    },
    0,
  ],
  ['legacy seconds', { error: '429', metadata: { headers: { 'Retry-After': ' 30 ' } } }, 30000],
  ['exception with delay', new Error('Too many requests, retry after 3'), 3000],
  ['overflowing exception hint', new Error('HTTP 429: retry after ' + overflow), 60000, 2000],
  ['server window longer than retry cap', new Error('HTTP 429: retry after 65'), 65000, 60000],
] as const)(
  'schedules the second attempt after %s',
  async (_case, failure, elapsed, backoff: number = elapsed) => {
    vi.useFakeTimers({ now: 0 });
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const retrying = vi.fn();
    registry.on('request:retrying', retrying);
    const request = vi.fn(async (): Promise<ProviderResponse> => ({ output: Date.now() }));
    if (failure instanceof Error) {
      request.mockRejectedValueOnce(failure);
    } else {
      request.mockResolvedValueOnce(failure);
    }
    const answer = wrap(request).callApi('x');
    await vi.runAllTimersAsync();
    expect(await answer).toEqual({ output: elapsed });
    expect(retrying).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ delayMs: backoff }));
  },
);

it('dispatches the next request after the retry delay on the thrown error', async () => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const call = vi
    .fn()
    .mockRejectedValueOnce(
      Object.assign(new Error('HTTP 503 service restart'), { retryAfterMs: 15000 }),
    )
    .mockResolvedValueOnce({ output: 'ready' });
  const pending = wrap(call).callApi('x');
  await vi.advanceTimersByTimeAsync(14999);
  expect(call).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(call).toHaveBeenCalledTimes(2);
  await expect(pending).resolves.toMatchObject({ output: 'ready' });
});

let mockProvider: ApiProvider;
beforeEach(() => {
  mockProvider = createMockProvider();
});
it.each([
  ['callEmbeddingApi', ['text']],
  ['callClassificationApi', ['text']],
  ['callSimilarityApi', ['expected', 'actual']],
  ['callModerationApi', ['prompt', 'response']],
] as const)('rate limits %s and forwards its receiver and arguments', async (method, inputs) => {
  const context = { prompt: { raw: 'text', label: 'text' }, vars: {} };
  const options = { abortSignal: new AbortController().signal };
  const response = { tokenUsage: { total: 2 } };
  const operation = vi.fn().mockResolvedValue(response);
  Object.defineProperty(mockProvider, method, { value: operation });
  if (method === 'callEmbeddingApi') {
    mockProvider.supportsEmbeddingCancellation = true;
  }
  const mockExecute = vi.spyOn(registry, 'execute');

  const wrapped = wrapProviderWithRateLimiting(mockProvider, registry);
  const args = [...inputs, ...(method === 'callClassificationApi' ? [] : [context]), options];
  const result = await Reflect.apply(wrapped[method]!, wrapped, args);

  expect(result).toBe(response);
  expect(mockExecute).toHaveBeenCalledOnce();
  expect(mockExecute).toHaveBeenCalledWith(
    mockProvider,
    expect.any(Function),
    expect.objectContaining({
      abortSignal: options.abortSignal,
      getHeaders: expect.any(Function),
      isRateLimited: expect.any(Function),
      getRetryAfter: expect.any(Function),
    }),
  );
  expect(operation).toHaveBeenCalledWith(...args);
  expect(operation.mock.contexts[0]).toBe(mockProvider);
});

it('ignores non-callable inherited operations', () => {
  const provider = Object.assign(Object.create({ callSimilarityApi: 'unsupported' }), mockProvider);
  expect(wrapProviderWithRateLimiting(provider, registry).callSimilarityApi).toBeUndefined();
});

it('removes a cancelled legacy embedding call from the registry queue', async () => {
  const registry = new RateLimitRegistry({ maxConcurrency: 1, minConcurrency: 1 });
  const controller = new AbortController();
  const started = createDeferred<void>();
  const release = createDeferred<void>();
  const callEmbeddingApi = vi.fn(async () => {
    started.resolve();
    await release.promise;
    return { embedding: [1] };
  });
  const wrapped = wrapProviderWithRateLimiting({ ...mockProvider, callEmbeddingApi }, registry);

  try {
    const active = wrapped.callEmbeddingApi!('active');
    await started.promise;
    const queued = withProviderCallExecutionContext({ abortSignal: controller.signal }, () =>
      wrapped.callEmbeddingApi!('queued'),
    );
    const settled = Promise.allSettled([active, queued]);
    controller.abort();
    release.resolve();

    expect((await settled)[1]).toEqual({
      status: 'rejected',
      reason: controller.signal.reason,
    });
    expect(callEmbeddingApi).toHaveBeenCalledExactlyOnceWith('active');
  } finally {
    release.resolve();
    registry.dispose();
  }
});

it('does not access excluded operation getters when wrapping', () => {
  const provider = {
    ...mockProvider,
    promptfooCapabilities: ['callApi'] as const,
    get callEmbeddingApi(): never {
      throw new Error('unsupported');
    },
  };
  expect(wrapProviderWithRateLimiting(provider, registry).callEmbeddingApi).toBeUndefined();
});
it.each(['callApi', 'callEmbeddingApi'] as const)(
  'defers cleanup until a cancelled %s settles',
  async (method) => {
    const registry = new RateLimitRegistry({ maxConcurrency: 1, minConcurrency: 1 });
    const controller = new AbortController();
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    const cleaned = createDeferred<void>();
    const cleanup = vi.fn(() => cleaned.resolve());
    const wrapped = wrapProviderWithRateLimiting(
      {
        ...mockProvider,
        cleanup,
        async [method]() {
          started.resolve();
          await release.promise;
          return { output: 'ok', embedding: [1] };
        },
      },
      registry,
    );

    try {
      await providerRegistry.withEvaluation(async () => {
        await providerRegistry.cleanupWhenIdle([wrapped]);
        const invocation = withProviderCallExecutionContext(
          { abortSignal: controller.signal },
          () => providerRegistry.withProvider(wrapped, () => wrapped[method]!('active')),
        );
        await started.promise;
        controller.abort();
        await expect(invocation).rejects.toBe(controller.signal.reason);
      });
      expect(cleanup).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      registry.dispose();
    }
    await cleaned.promise;
    expect(cleanup).toHaveBeenCalledOnce();
  },
);

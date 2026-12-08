import { getEventListeners } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { loadApiProvider } from '../../src/providers';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { createDeferred } from '../util/utils';

import type { ApiProvider, CallApiOptionsParams } from '../../src/types/providers';

const routes = [
  ['openrouter:fixture-model', 'https://openrouter.ai/api/v1/chat/completions'],
  [
    'snowflake:fixture-model',
    'https://fixture-account.snowflakecomputing.com/api/v2/cortex/inference:complete',
  ],
] as const;

function success(prompt: string, headers?: HeadersInit) {
  return Response.json(
    {
      choices: [{ message: { role: 'assistant', content: prompt }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    },
    { headers },
  );
}

const quotaHeaders = { 'retry-after': '5', 'content-type': 'application/json' };
function limited(body: object = {}) {
  return Response.json(body, {
    status: 429,
    statusText: 'Too Many Requests',
    headers: quotaHeaders,
  });
}

describe.each(routes)('%s scheduled chat', (id, url) => {
  let provider: ApiProvider;
  let wrapped: ApiProvider;
  let registry: RateLimitRegistry;
  let a: AbortController;
  let b: AbortController;
  let onHeaders: NonNullable<CallApiOptionsParams['onResponseHeaders']>;
  const pending: Promise<unknown>[] = [];
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const metrics = () => Object.values(registry.getMetrics())[0];

  beforeEach(async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'fixture');
    vi.stubEnv('SNOWFLAKE_API_KEY', 'fixture');
    vi.stubEnv('SNOWFLAKE_ACCOUNT_IDENTIFIER', 'fixture-account');
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch'));
    provider = await loadApiProvider(id, { options: { config: { maxRetries: 1 } } });
    registry = new RateLimitRegistry({ maxConcurrency: 1 });
    wrapped = wrapProviderWithRateLimiting(provider, registry);
    a = new AbortController();
    b = new AbortController();
    onHeaders = vi.fn();
  });

  afterEach(async () => {
    a.abort();
    b.abort();
    await vi.runAllTimersAsync();
    await Promise.allSettled(pending.splice(0));
    registry.dispose();
    await provider.cleanup?.();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function call(prompt: 'A' | 'B') {
    const options =
      prompt === 'A'
        ? { abortSignal: a.signal, onResponseHeaders: onHeaders }
        : { abortSignal: b.signal };
    const result = withCacheEnabled(false, () => wrapped.callApi(prompt, undefined, options));
    pending.push(result.catch(() => {}));
    return result;
  }

  function requests() {
    return vi.mocked(fetch).mock.calls.map(([input, options]) => ({
      url: String(input),
      prompt: JSON.parse(String(options?.body)).messages[0].content,
    }));
  }

  function expectFinished(failed: number) {
    expect(requests()).toEqual([
      { url, prompt: 'A' },
      { url, prompt: 'B' },
    ]);
    expect(metrics()).toMatchObject({
      failedRequests: failed,
      completedRequests: 2 - failed,
      retriedRequests: 0,
      activeRequests: 0,
      queueDepth: 0,
    });
    expect(getEventListeners(a.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(b.signal, 'abort')).toHaveLength(0);
    expect(b.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  }

  it('cancels the lower retry while keeping its original quota deadline for queued B', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // The lower retry includes jitter.
    vi.mocked(fetch).mockResolvedValueOnce(limited()).mockResolvedValueOnce(success('second'));
    const resetAt = Date.now() + 5000;
    const first = call('A');
    await tick(1000);
    expect(onHeaders).toHaveBeenCalledExactlyOnceWith(quotaHeaders, {
      headers: quotaHeaders,
      status: 429,
      resetAt,
    });
    const second = call('B');
    expect(metrics()).toMatchObject({ activeRequests: 1, queueDepth: 1 });
    const reason = Object.freeze(Object.assign(new Error('stop waiting'), { name: 'AbortError' }));
    a.abort(reason);
    await expect(first).rejects.toBe(reason);
    expect(metrics()).toMatchObject({ activeRequests: 0, queueDepth: 1, failedRequests: 1 });
    expect(getEventListeners(a.signal, 'abort')).toHaveLength(0);
    await tick(3999);
    expect(fetch).toHaveBeenCalledOnce();
    await tick(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(second).resolves.toMatchObject({
      output: 'second',
      tokenUsage: { total: 3, numRequests: 1 },
    });
    expectFinished(1);
  });

  it('holds B until a successful response with exhausted quota resets', async () => {
    const headers = { 'ratelimit-remaining': '0', 'ratelimit-reset': '5s' };
    vi.mocked(fetch)
      .mockResolvedValueOnce(success('first', headers))
      .mockResolvedValueOnce(success('second'));
    await expect(call('A')).resolves.toMatchObject({ output: 'first', cached: false });
    expect(onHeaders).toHaveBeenCalledExactlyOnceWith({
      ...headers,
      'content-type': 'application/json',
    });
    const second = call('B');
    await tick(4999);
    expect(fetch).toHaveBeenCalledOnce();
    await tick(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(second).resolves.toMatchObject({ output: 'second' });
    expectFinished(0);
  });

  it.each([
    [
      'billing limit',
      1,
      { error: { code: 'billing_hard_limit_reached', message: 'out of credit' } },
    ],
    ['zero retries', 0, {}],
  ] as const)(
    'returns a direct 429 without selecting a backoff for %s',
    async (_kind, retries, body) => {
      vi.mocked(fetch).mockResolvedValueOnce(limited(body));
      const result = withFetchRetryContext(retries, () =>
        withCacheEnabled(false, () =>
          provider.callApi('A', undefined, { onResponseHeaders: onHeaders }),
        ),
      );
      await vi.runAllTimersAsync();
      expect(requests()).toEqual([{ url, prompt: 'A' }]);
      expect((await result).error).toContain('429');
      expect(onHeaders).not.toHaveBeenCalled();
    },
  );

  it('aborts the first transport with a normalized error and lets the next request finish', async () => {
    const response = createDeferred<Response>();
    const signals: AbortSignal[] = [];
    vi.mocked(fetch).mockImplementation((_input, options) => {
      const signal = options!.signal!;
      signals.push(signal);
      return Promise.race([
        response.promise,
        new Promise<Response>((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
      ]);
    });
    try {
      const first = call('A');
      await tick(1000);
      const second = call('B');
      expect(signals.map((s) => s.aborted)).toEqual([false]);
      expect(metrics()).toMatchObject({ activeRequests: 1, queueDepth: 1 });
      const reason = Object.freeze(new Error('network timeout from caller'));
      a.abort(reason);
      await tick(0);
      expect(signals.map((s) => s.aborted)).toEqual([true, false]);
      await expect(first).rejects.toMatchObject({ name: 'AbortError', message: reason.message });
      expect(await first.catch((err) => err.cause)).toBe(reason);
      expect(metrics()).toMatchObject({ activeRequests: 1, failedRequests: 1, avgLatencyMs: 1000 });
      response.resolve(success('second'));
      await expect(second).resolves.toMatchObject({
        output: 'second',
        cached: false,
        tokenUsage: { total: 3, prompt: 1, completion: 2, numRequests: 1 },
      });
      expectFinished(1);
      expect(metrics()).toMatchObject({ avgLatencyMs: 500, rateLimitHits: 0 });
    } finally {
      response.resolve(success('settled'));
    }
  });

  it('returns the provider error envelope for an unrelated transport abort', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(
      Object.freeze(Object.assign(new Error('socket timeout'), { name: 'AbortError' })),
    );
    const result = withCacheEnabled(false, () => wrapped.callApi('A'));
    await vi.runAllTimersAsync();
    expect(await result).toEqual({ error: 'API call error: AbortError: socket timeout' });
    expect(requests()).toEqual([{ url, prompt: 'A' }]);
    expect(metrics()).toMatchObject({
      activeRequests: 0,
      completedRequests: 1,
      failedRequests: 0,
      retriedRequests: 0,
      rateLimitHits: 0,
    });
  });
});

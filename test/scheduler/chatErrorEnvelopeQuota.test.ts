import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled, withCacheNamespace } from '../../src/cache';
import { loadApiProvider } from '../../src/providers';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { createDeferred } from '../util/utils';

import type { ApiProvider } from '../../src/types/providers';

const headers = {
  'content-type': 'application/json',
  'x-request-id': 'low-quota',
  'ratelimit-limit': '100',
  'ratelimit-remaining': '1',
};
const metadata = { http: { status: 200, statusText: 'OK', headers } };
const usage = { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 };
const error = { message: 'upstream failure', type: 'server', code: 'unavailable' };
const failure = { error, detail: 'retained' };
const heading = 'API error: upstream failure, Type: server, Code: unavailable';
const text = { message: { role: 'assistant', content: 'output' } };
const tool = {
  message: {
    role: 'assistant',
    tool_calls: [
      { id: 'call-tool', type: 'function', function: { name: 'fixture', arguments: '{}' } },
    ],
  },
  finish_reason: 'tool_calls',
};
const reason = Object.freeze(new DOMException('caller stopped on low quota', 'AbortError'));

function lowQuota(payload: object) {
  return Response.json(payload, { statusText: 'OK', headers });
}

describe('Chat outcomes when the caller stops on a quota warning', () => {
  let provider: ApiProvider;
  let wrapped: ApiProvider;
  let registry: RateLimitRegistry;
  let caller: AbortController;
  let namespace: string;
  const callback = vi.fn();
  const warned = vi.fn();

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch'));
    caller = new AbortController();
    namespace = randomUUID();
    callback.mockResolvedValue('tool output');
    provider = await loadApiProvider('openai:chat:gpt-4o-mini', {
      options: {
        config: {
          apiBaseUrl: 'https://warning.fixture.test/v1',
          apiKey: 'fixture',
          maxRetries: 0,
          cost: 0.01,
          functionToolCallbacks: { fixture: callback },
        },
      },
    });
    registry = new RateLimitRegistry({ maxConcurrency: 1 });
    wrapped = wrapProviderWithRateLimiting(provider, registry);
    registry.on('ratelimit:warning', warned);
  });

  afterEach(async () => {
    registry.dispose();
    await provider.cleanup?.();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  type CacheMode = 'disabled' | 'enabled' | 'bust';

  function call(mode: CacheMode = 'disabled', abortSignal?: AbortSignal) {
    const context =
      mode === 'bust'
        ? { bustCache: true, prompt: { raw: 'hello', label: 'hello' }, vars: {} }
        : undefined;
    return withCacheNamespace(namespace, () =>
      withCacheEnabled(mode !== 'disabled', () =>
        wrapped.callApi('hello', context, { abortSignal }),
      ),
    );
  }

  function stopOnWarning(payload: object, mode?: CacheMode) {
    vi.mocked(fetch).mockResolvedValueOnce(lowQuota(payload));
    // The warning wakes a separate caller, which cancels in its own continuation.
    registry.once('ratelimit:warning', () => queueMicrotask(() => caller.abort(reason)));
    return call(mode, caller.signal);
  }

  function expectStopped() {
    expect(warned).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestRatio: 0.01 }));
    expect(caller.signal.aborted).toBe(true);
    expect(Object.values(registry.getMetrics())).toMatchObject([
      { activeRequests: 0, queueDepth: 0, retriedRequests: 0, rateLimitHits: 0 },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  }

  it.each([
    { payload: failure, diagnostic: heading },
    {
      payload: { choices: null, error: { message: 'rejected' } },
      diagnostic: 'API error: rejected',
    },
    {
      payload: { choices: [], error: { message: '', code: 'failed' } },
      diagnostic: 'API error: , Code: failed',
    },
  ])(
    'retains a completed error without a competing choice ($diagnostic)',
    async ({ payload, diagnostic }) => {
      await expect(stopOnWarning(payload)).resolves.toEqual({
        error: `${diagnostic}\n\n${JSON.stringify(payload, null, 2)}`,
        metadata,
      });
      expectStopped();
      expect(Object.values(registry.getMetrics())).toMatchObject([{ failedRequests: 1 }]);
    },
  );

  it.each([
    { choice: text, incidental: error, output: 'output' },
    { choice: text, incidental: null, output: 'output' },
    { choice: text, incidental: false, output: 'output' },
    { choice: tool, incidental: error, output: 'tool output' },
  ])(
    'gives a choice precedence over $incidental but cancels before delivering $output',
    async ({ choice, incidental, output }) => {
      const payload = { choices: [choice], error: incidental, usage };
      await expect(stopOnWarning(payload)).rejects.toBe(reason);
      expectStopped();
      expect(callback).not.toHaveBeenCalled();
      vi.mocked(fetch).mockResolvedValueOnce(lowQuota(payload));
      await expect(call()).resolves.toMatchObject({ output, guardrails: { flagged: false } });
      expect(warned).toHaveBeenCalledTimes(2);
      if (choice === tool) {
        expect(callback).toHaveBeenCalledOnce();
      }
    },
  );

  it.each([
    {
      choice: { message: { role: 'assistant', content: null, refusal: 'cannot comply' } },
      output: 'cannot comply',
      usage,
      cost: 0.05,
      tokenUsage: { total: 5, prompt: 2, completion: 3, numRequests: 1 },
    },
    {
      choice: { message: { role: 'assistant', content: null }, finish_reason: 'content_filter' },
      output: 'Content filtered by provider',
      usage: undefined,
      cost: undefined,
      tokenUsage: {},
    },
  ])(
    'keeps the refusal "$output" ahead of an incidental error and abort',
    async ({ choice, output, usage, cost, tokenUsage }) => {
      const result = await stopOnWarning({ choices: [choice], error, usage });
      expect(result).toMatchObject({
        output,
        isRefusal: true,
        guardrails: { flagged: true },
        metadata,
      });
      expect(result.error).toBeUndefined();
      expect(result.tokenUsage).toEqual(tokenUsage);
      expect(result.cost).toBe(cost);
      expectStopped();
    },
  );

  it.each([
    { error: { code: 'failed' } },
    { error: { message: 42 } },
    { error: 'upstream failure' },
    { error, choices: [null] },
    { error, choices: {} },
  ])('honors cancellation for a malformed diagnostic %j', async (payload) => {
    await expect(stopOnWarning(payload)).rejects.toBe(reason);
    expectStopped();
  });

  it('refetches a noncacheable diagnostic after cancellation', async () => {
    const expected = { error: `${heading}\n\n${JSON.stringify(failure, null, 2)}`, metadata };
    await expect(stopOnWarning(failure, 'enabled')).resolves.toEqual(expected);
    expectStopped();
    vi.mocked(fetch).mockResolvedValueOnce(lowQuota(failure));
    await expect(call('enabled')).resolves.toEqual(expected);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(warned).toHaveBeenCalledTimes(2);
  });

  it('bypasses a stored success for a fresh diagnostic on bustCache', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ choices: [text] }));
    await expect(call('enabled')).resolves.toMatchObject({ output: 'output', cached: false });
    await expect(stopOnWarning(failure, 'bust')).resolves.toMatchObject({
      error: expect.stringContaining(heading),
      metadata,
    });
    expectStopped();
    await expect(call('enabled')).resolves.toMatchObject({ output: 'output', cached: true });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('waits for the complete body before issuing a quota warning', async () => {
    const reading = createDeferred<void>();
    vi.mocked(fetch).mockImplementationOnce(async (_url, options) => {
      const stream = new ReadableStream(
        {
          start(body) {
            body.enqueue(Buffer.from('{"error":'));
            options!.signal!.addEventListener('abort', () => body.error(reason), { once: true });
          },
          pull() {
            reading.resolve();
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream, { headers });
    });
    const pending = call('disabled', caller.signal);
    await reading.promise;
    expect(Object.values(registry.getMetrics())).toMatchObject([{ activeRequests: 1 }]);
    caller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(warned).not.toHaveBeenCalled();
    expect(Object.values(registry.getMetrics())).toMatchObject([
      { activeRequests: 0, queueDepth: 0, retriedRequests: 0 },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

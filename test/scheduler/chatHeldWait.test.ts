import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled, withCacheNamespace } from '../../src/cache';
import { loadApiProvider } from '../../src/providers';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { createDeferred } from '../util/utils';

import type { ApiProvider, CallApiOptionsParams } from '../../src/types/providers';

const headers = { 'content-type': 'application/json', 'x-request-id': 'tools' };
const quotaHeaders = {
  ...headers,
  'ratelimit-limit': '10',
  'ratelimit-remaining': '0',
  'ratelimit-reset': '60',
};

const toolCalls = ['held', 'later'].map((name) => ({
  id: name,
  type: 'function',
  function: { name, arguments: '{}' },
}));
function tools(responseHeaders = headers) {
  return Response.json(
    {
      choices: [
        { message: { role: 'assistant', tool_calls: toolCalls }, finish_reason: 'tool_calls' },
      ],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    },
    { headers: responseHeaders, statusText: 'OK' },
  );
}

function success() {
  return Response.json({ choices: [{ message: { role: 'assistant', content: 'live' } }] });
}

describe('Chat quota while waiting for a tool', () => {
  let provider: ApiProvider;
  let wrapped: ApiProvider;
  let registry: RateLimitRegistry;
  let namespace: string;
  let cacheEnabled: boolean;
  let tool: ReturnType<typeof createDeferred<string>>;
  let owner: AbortController;
  let liveResponse: ReturnType<typeof createDeferred<Response>>;
  const held = vi.fn<() => Promise<string>>();
  const later = vi.fn<() => string>();
  const learned = vi.fn();
  const observed = vi.fn();

  beforeEach(async ({ task }) => {
    namespace = task.name;
    cacheEnabled = true;
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
    owner = new AbortController();
    tool = createDeferred<string>();
    liveResponse = createDeferred<Response>();
    held.mockReset().mockReturnValue(tool.promise);
    later.mockReset().mockReturnValue('later');
    provider = await loadApiProvider('openai:chat:gpt-4o-mini', {
      options: {
        config: {
          apiBaseUrl: 'https://held.fixture.test/v1',
          apiKey: 'fixture',
          cost: 0.01,
          functionToolCallbacks: { held, later },
        },
      },
    });
    registry = new RateLimitRegistry({ maxConcurrency: 1 });
    registry.on('ratelimit:learned', learned);
    wrapped = wrapProviderWithRateLimiting(provider, registry);
  });

  afterEach(async () => {
    owner.abort();
    tool.resolve('cleanup');
    liveResponse.resolve(success());
    await vi.runAllTimersAsync();
    registry.dispose();
    await provider.cleanup?.();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function request(prompt: string, options?: CallApiOptionsParams, target = wrapped) {
    return withCacheNamespace(namespace, () =>
      withCacheEnabled(cacheEnabled, () => target.callApi(prompt, undefined, options)),
    );
  }

  async function warmCache() {
    vi.mocked(fetch).mockResolvedValueOnce(tools(quotaHeaders));
    held.mockResolvedValueOnce('warm');
    await expect(request('A', undefined, provider)).resolves.toMatchObject({
      output: 'warm\nlater',
      cached: false,
    });
    held.mockClear();
    later.mockClear();
    // The relative 60s quota has expired. The cached response is still usable.
    await vi.advanceTimersByTimeAsync(61_000);
  }

  async function expectDispatchAfter(wait: number) {
    if (wait > 0) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(fetch).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
    } else {
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  }

  it.each([
    { source: 'cached quota', name: 'Error' },
    { source: 'fresh quota', name: 'AbortException' },
    { source: 'no quota', name: 'string' },
  ])('releases a cancelled tool with $source before it settles', async ({ source, name }) => {
    const exhausted = source === 'fresh quota';
    cacheEnabled = source !== 'no quota';
    if (source === 'cached quota') {
      await warmCache();
    } else {
      vi.mocked(fetch).mockResolvedValueOnce(tools(exhausted ? quotaHeaders : headers));
    }
    vi.mocked(fetch).mockReturnValueOnce(liveResponse.promise);
    const first = request('A', { abortSignal: owner.signal, onResponseHeaders: observed });
    await vi.advanceTimersByTimeAsync(1000);
    expect(held).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    if (source === 'cached quota') {
      expect(observed).not.toHaveBeenCalled();
    } else {
      expect(observed).toHaveBeenCalledExactlyOnceWith(exhausted ? quotaHeaders : headers);
    }

    const second = request('B');
    await vi.advanceTimersByTimeAsync(0);
    expect(Object.values(registry.getMetrics())).toMatchObject([
      { activeRequests: 1, queueDepth: 1 },
    ]);
    const reason =
      name === 'string'
        ? 'cancelled'
        : Object.freeze(Object.assign(new Error('cancelled'), { name }));
    owner.abort(reason);
    const rejection = expect(first).rejects;
    if (name === 'Error' || name === 'string') {
      await rejection.toMatchObject({ name: 'AbortError', message: 'cancelled', cause: reason });
    } else {
      await rejection.toBe(reason);
    }
    expect(learned).toHaveBeenCalledTimes(exhausted ? 1 : 0);
    await expectDispatchAfter(exhausted ? 59_000 : 0);

    if (exhausted) {
      tool.reject(new Error('late failure'));
    } else {
      tool.resolve('late result');
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(later).not.toHaveBeenCalled();
    expect(observed).toHaveBeenCalledTimes(source === 'cached quota' ? 0 : 1);
    expect(fetch).toHaveBeenCalledTimes(2);
    // B still owns the only slot when A's callback finally settles.
    expect(Object.values(registry.getMetrics())).toMatchObject([{ activeRequests: 1 }]);
    liveResponse.resolve(success());
    await expect(second).resolves.toMatchObject({ output: 'live', cached: false });
    expect(Object.values(registry.getMetrics())).toMatchObject([
      {
        activeRequests: 0,
        queueDepth: 0,
        totalRequests: 2,
        completedRequests: 1,
        failedRequests: 1,
        retriedRequests: 0,
        rateLimitHits: 0,
        avgLatencyMs: 500,
      },
    ]);

    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['success', 'failure'])(
    'respects fresh quota after a tool returns a %s',
    async (outcome) => {
      cacheEnabled = false;
      vi.mocked(fetch).mockResolvedValueOnce(tools(quotaHeaders)).mockResolvedValueOnce(success());
      const first = request('A', { abortSignal: owner.signal });
      await vi.advanceTimersByTimeAsync(1000);
      expect(held).toHaveBeenCalledOnce();
      const second = request('B');
      if (outcome === 'failure') {
        tool.reject(new Error('independent tool failure'));
      } else {
        tool.resolve('done');
      }
      const result = await first;
      expect(result).toMatchObject({
        output: outcome === 'failure' ? toolCalls : 'done\nlater',
        cached: false,
        cost: 0.05,
        tokenUsage: { total: 5, prompt: 2, completion: 3, numRequests: 1 },
        guardrails: { flagged: false },
        metadata: { http: { status: 200, statusText: 'OK', headers: quotaHeaders } },
      });
      expect(result.error).toBeUndefined();
      owner.abort();
      await expectDispatchAfter(59_000);
      await expect(second).resolves.toMatchObject({ output: 'live', cached: false });
      expect(learned).toHaveBeenCalledOnce();
      expect(Object.values(registry.getMetrics())).toMatchObject([
        {
          activeRequests: 0,
          queueDepth: 0,
          completedRequests: 2,
          failedRequests: 0,
          retriedRequests: 0,
        },
      ]);
    },
  );

  it('retains metadata and existing final-header learning for an uncancelled cache hit', async () => {
    await warmCache();
    held.mockResolvedValueOnce('cached');
    await expect(request('A')).resolves.toMatchObject({
      output: 'cached\nlater',
      cached: true,
      metadata: { http: { status: 200, statusText: 'OK', headers: quotaHeaders } },
    });
    expect(learned).toHaveBeenCalledOnce();
    vi.mocked(fetch).mockResolvedValueOnce(success());
    const second = request('B');
    await expectDispatchAfter(60_000);
    await expect(second).resolves.toMatchObject({ output: 'live', cached: false });
  });
});

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withCacheEnabled, withCacheNamespace } from '../../src/cache';
import { loadApiProvider } from '../../src/providers';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { HttpRateLimitError } from '../../src/util/fetch/errors';

import type { ApiProvider, CallApiOptionsParams } from '../../src/types/providers';

const openai = 'openai:chat:gpt-4o-mini';
const overrides = ['openrouter:fixture-model', 'snowflake:fixture-model'];
const chats = [openai, ...overrides];
const xai = 'xai:grok-4';
const message = 'metrics rate limit exceeded';
const success = (answer: string, headers?: HeadersInit) =>
  Response.json(
    { choices: [{ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }] },
    { headers },
  );
const available = { 'ratelimit-limit': '10', 'ratelimit-remaining': '9' };
let registry: RateLimitRegistry;
const providers: ApiProvider[] = [];
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
beforeEach(() => {
  vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
  vi.stubEnv('PROMPTFOO_RETRY_5XX', 'false');
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => success('received', available));
  registry = new RateLimitRegistry({ maxConcurrency: 1 });
});
afterEach(async () => {
  registry.dispose();
  for (const p of providers.splice(0)) {
    await p.cleanup?.();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function raw(id: string, maxRetries = 1) {
  const target = await loadApiProvider(id, {
    options: { config: { apiKey: 'fixture', apiBaseUrl: 'https://models.test/v1', maxRetries } },
  });
  providers.push(target);
  return target;
}

function wrap(target: ApiProvider) {
  const wrapped = wrapProviderWithRateLimiting(target, registry);
  return (prompt: string, options?: CallApiOptionsParams) =>
    withCacheEnabled(false, () => wrapped.callApi(prompt, undefined, options));
}

async function finish<T>(p: Promise<T>) {
  // Attach a rejection handler before advancing the clock for rejected calls.
  const [result] = await Promise.all([p, vi.runAllTimersAsync()]);
  return result;
}

function fail(error: Error) {
  Object.freeze(error);
  return vi.fn(() => {
    throw error;
  });
}

function expectIdle(rateLimitHits = 0, retriedRequests = 0) {
  expect(Object.values(registry.getMetrics())).toMatchObject([
    { rateLimitHits, retriedRequests, activeRequests: 0, queueDepth: 0 },
  ]);
  expect(vi.getTimerCount()).toBe(0);
}

it.each([
  ...chats.map((id) => ({ id, diagnostic: message })),
  ...['502 Bad Gateway', 'invalid API key', 'authentication error'].map((suffix) => ({
    id: xai,
    diagnostic: message + ': ' + suffix,
  })),
])(
  'returns a converted $id observer error without retry or throttle for $diagnostic',
  async ({ id, diagnostic }) => {
    const call = wrap(await raw(id));
    const observer = fail(new Error(diagnostic));
    const result = await finish(call('x', { onResponseHeaders: observer }));
    const expected = 'API call error: Error: ' + diagnostic;
    expect(result.error).toBe(
      id === xai
        ? 'x.ai API error: ' +
            expected +
            '\n\nTip: Ensure your XAI_API_KEY environment variable is set correctly. You can get an API key from https://x.ai/'
        : expected,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(observer).toHaveBeenCalledTimes(1);
    expectIdle();
  },
);

it.each(overrides)('%s serves a cache hit without replaying its response observer', async (id) => {
  const target = wrapProviderWithRateLimiting(await raw(id), registry);
  const observer = vi
    .fn()
    .mockReturnValueOnce(undefined)
    .mockImplementation(() => {
      throw new Error(message);
    });
  const call = () => target.callApi('cached', undefined, { onResponseHeaders: observer });
  await withCacheNamespace('stored-observer-' + id, () =>
    withCacheEnabled(true, async () => {
      expect(await call()).toMatchObject({ output: 'received', cached: false });
      expect(await call()).toMatchObject({ output: 'received', cached: true });
    }),
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(observer).toHaveBeenCalledTimes(1);
});

it.each([
  { id: openai, exhausted: true },
  { id: openai, exhausted: false },
  ...overrides.map((id) => ({ id, exhausted: false })),
])(
  'keeps the $id wire deadline when the caller reports a conflicting limit (exhausted=$exhausted)',
  async ({ id, exhausted }) => {
    const call = wrap(await raw(id, id === openai ? 1 : 0));
    vi.mocked(fetch).mockResolvedValueOnce(
      success('first', {
        'ratelimit-limit': '10',
        'ratelimit-remaining': exhausted ? '0' : '9',
        'ratelimit-reset': '5s',
      }),
    );
    const headers = {
      'ratelimit-limit': '10',
      'ratelimit-remaining': '0',
      'ratelimit-reset': '60s',
      'x-service': 'caller-metrics',
    };
    const observer = fail(
      id === openai ? new HttpRateLimitError({ status: 429, headers }) : new Error(message),
    );
    const first = call('A', { onResponseHeaders: observer });
    const next = call('B');
    expect(Object.values(registry.getMetrics())).toMatchObject([
      { activeRequests: 1, queueDepth: 1 },
    ]);
    await tick(0);
    if (exhausted) {
      await tick(4999);
      expect(fetch).toHaveBeenCalledTimes(1);
      await tick(1);
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    const result = await first;
    if (id === openai) {
      expect(result.error).toContain('429');
      expect(result.metadata).toMatchObject({
        rateLimitKind: 'rate_limit',
        http: { status: 429, headers },
      });
    } else {
      expect(result.error).toBe('API call error: Error: ' + message);
    }
    expect(await next).toMatchObject({ output: 'received' });
    expect(observer).toHaveBeenCalledTimes(1);
    expectIdle();
  },
);

it.each([...overrides, xai].flatMap((id) => [200, 429].map((status) => ({ id, status }))))(
  'still retries a provider quota in $id HTTP $status with a quiet observer',
  async ({ id, status }) => {
    const call = wrap(await raw(id));
    const observer = vi.fn();
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json(
        { error: { message: id === xai ? message + ': 502 Bad Gateway' : message } },
        { status, headers: { 'retry-after': '1' } },
      ),
    );
    expect(await finish(call('x', { onResponseHeaders: observer }))).toMatchObject({
      output: 'received',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(observer).toHaveBeenCalledTimes(2);
    expectIdle(1, status === 200 ? 1 : 0);
  },
);

it('retries native xAI 502s before notifying the caller', async () => {
  vi.stubEnv('PROMPTFOO_RETRY_5XX', 'true');
  const call = wrap(await raw(xai));
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json(
      { error: { message: 'Bad Gateway' } },
      { status: 502, statusText: 'Bad Gateway' },
    ),
  );
  const observer = vi.fn();
  expect(await finish(call('x', { onResponseHeaders: observer }))).toMatchObject({
    output: 'received',
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(observer).toHaveBeenCalledTimes(1);
  expectIdle();
});

it.each([...overrides, xai])(
  'passes the caller abort through %s before an observer runs',
  async (id) => {
    const call = wrap(await raw(id));
    const observer = vi.fn();
    const controller = new AbortController();
    const reason = Object.freeze(
      Object.assign(new Error('caller stopped'), { name: 'AbortException' }),
    );
    vi.mocked(fetch).mockImplementationOnce(
      (_url, options) =>
        new Promise((_, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        }),
    );
    const pending = call('x', { abortSignal: controller.signal, onResponseHeaders: observer });
    await tick(0);
    expect(fetch).toHaveBeenCalledOnce();
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(observer).not.toHaveBeenCalled();
    expectIdle();
  },
);

it.each(chats)('%s keeps an observer AbortError when the caller then aborts', async (id) => {
  const call = wrap(await raw(id));
  const controller = new AbortController();
  const failure = Object.freeze(
    Object.assign(new Error('metrics stopped'), { name: 'AbortError' }),
  );
  const result = await call('x', {
    abortSignal: controller.signal,
    onResponseHeaders: () => {
      queueMicrotask(() => controller.abort('separate cancellation'));
      throw failure;
    },
  });
  expect(controller.signal.reason).toBe('separate cancellation');
  expect(result.error).toBe('API call error: AbortError: metrics stopped');
  expect(fetch).toHaveBeenCalledOnce();
  expect(Object.values(registry.getMetrics())).toMatchObject([{ failedRequests: 1 }]);
  expectIdle();
});

it.each([message, 'observer network timeout'])(
  'does not retry a raw observer exception %s',
  async (diagnostic) => {
    const failure = new Error(diagnostic);
    const callApi = vi.fn<ApiProvider['callApi']>(async (_p, _c, opts) => {
      opts?.onResponseHeaders?.(available);
      return { output: 'unused' };
    });
    const call = wrap({ id: () => 'raw', config: { maxRetries: 1 }, callApi });
    await expect(finish(call('x', { onResponseHeaders: fail(failure) }))).rejects.toBe(failure);
    expect(callApi).toHaveBeenCalledOnce();
    expectIdle();
  },
);

it('recognizes the caller failure through a structural registry that forwards headers', async () => {
  const target = await raw(openai);
  const structural: Pick<RateLimitRegistry, 'execute' | 'dispose'> = {
    execute: (p, fn, opts) =>
      registry.execute(p, (owned) => fn((...args) => owned?.(...args)), opts),
    dispose: () => registry.dispose(),
  };
  const observer = fail(new Error(message));
  const pending = withCacheEnabled(false, () =>
    withProviderCallExecutionContext({ rateLimitRegistry: structural }, () =>
      callTargetProvider(target, 'x', undefined, { onResponseHeaders: observer }),
    ),
  );
  expect((await finish(pending)).error).toBe('API call error: Error: ' + message);
  expect(fetch).toHaveBeenCalledTimes(1);
  expectIdle();
});

it('retries a genuine model quota after a provider catches an observer exception', async () => {
  const failure = new Error(message);
  const callApi = vi
    .fn<ApiProvider['callApi']>()
    .mockImplementationOnce(async (_p, _c, opts) => {
      expect(() => opts?.onResponseHeaders?.(available)).toThrow(failure);
      return {
        error: message,
        metadata: { http: { status: 429, statusText: 'busy', headers: { 'retry-after-ms': '1' } } },
      };
    })
    .mockResolvedValue({ output: 'recovered' });
  const call = wrap({ id: () => 'absorbs', config: { maxRetries: 1 }, callApi });
  expect(await finish(call('x', { onResponseHeaders: fail(failure) }))).toEqual({
    output: 'recovered',
  });
  expect(callApi).toHaveBeenCalledTimes(2);
  expectIdle(1, 1);
});

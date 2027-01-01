import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { createDeferred } from '../util/utils';

import type { ApiProvider } from '../../src/types/providers';

const headers = { 'ratelimit-limit': '10', 'ratelimit-remaining': '0', 'ratelimit-reset': '5s' };
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const states: RateLimitRegistry[] = [];
function state() {
  const registry = new RateLimitRegistry({ maxConcurrency: 3 });
  states.push(registry);
  return registry;
}
function wrap(registry: RateLimitRegistry, id: string, callApi: ApiProvider['callApi']) {
  return wrapProviderWithRateLimiting(
    { id: () => id, config: { maxRetries: 1 }, callApi },
    registry,
  );
}
beforeEach(() => {
  vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
  vi.useFakeTimers();
});
afterEach(() => {
  for (const registry of states.splice(0)) {
    registry.dispose();
  }
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each(['same registry', 'equal keys in separate registries'])(
  'observes only child quota before calling the explicit observer (%s)',
  async (kind) => {
    const outer = state();
    const same = kind === 'same registry';
    const inner = same ? outer : state();
    const selected = { headers, status: 429, resetAt: Date.now() + 5000 };
    const child = wrap(inner, 'child', async (_p, _c, opts) => {
      opts?.onResponseHeaders?.(headers, selected);
      return { output: 'child' };
    });
    const parent = wrap(outer, same ? 'parent' : 'child', child.callApi);
    const observer = vi.fn(() => inner.getMetrics().child.rateLimitHits);
    expect(await parent.callApi('x', undefined, { onResponseHeaders: observer })).toEqual({
      output: 'child',
    });
    expect(observer).toHaveBeenCalledExactlyOnceWith(headers, selected);
    expect(observer).toHaveReturnedWith(1);
    expect(outer.getMetrics()[parent.id()].rateLimitHits).toBe(0);
    const send = vi.fn(async (label: string) => label);
    const ready = outer.execute(parent, () => send('parent'));
    const waiting = inner.execute(child, () => send('child'));
    await tick(0);
    expect(send).toHaveBeenCalledExactlyOnceWith('parent');
    await tick(4999);
    expect(send).toHaveBeenCalledOnce();
    await tick(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await Promise.all([ready, waiting])).toEqual(['parent', 'child']);
  },
);

it('preserves a retry-shaped caller exception through two registries without leaking capacity', async () => {
  const outer = state();
  const inner = state();
  const failure = Object.freeze(new Error('observer rate limit exceeded'));
  const child = wrap(inner, 'child', async (_p, _c, opts) => {
    opts?.onResponseHeaders?.(headers);
    return { output: 'unused' };
  });
  const parent = wrap(outer, 'parent', child.callApi);
  const observer = vi.fn(() => {
    throw failure;
  });
  const rejected = expect(
    parent.callApi('x', undefined, { onResponseHeaders: observer }),
  ).rejects.toBe(failure);
  await Promise.all([rejected, vi.runAllTimersAsync()]);
  expect(observer).toHaveBeenCalledOnce();
  for (const pool of [outer.getMetrics().parent, inner.getMetrics().child]) {
    expect(pool).toMatchObject({
      activeRequests: 0,
      queueDepth: 0,
      failedRequests: 1,
      retriedRequests: 0,
      rateLimitHits: 0,
    });
  }
});

it.each([false, true])(
  'observes same-pool quota only once despite a late result (selected backoff=%s)',
  async (selected) => {
    const registry = state();
    const warnings = vi.fn();
    registry.on('ratelimit:warning', warnings);
    const complete = createDeferred<void>();
    const backoff = selected ? { headers, status: 429, resetAt: Date.now() + 5000 } : undefined;
    const child = wrap(registry, 'shared', async (_p, _c, opts) => {
      opts?.onResponseHeaders?.(headers, backoff);
      await complete.promise;
      return selected ? { output: 'done' } : { output: 'done', metadata: { headers } };
    });
    const parent = wrap(registry, 'shared', child.callApi);
    const observer = vi.fn();
    const pending = parent.callApi('x', undefined, { onResponseHeaders: observer });
    await tick(1000);
    complete.resolve();
    expect((await pending).output).toBe('done');
    const send = vi.fn(async () => 'next');
    const next = registry.execute(parent, send);
    await tick(3999);
    expect(send).not.toHaveBeenCalled();
    await tick(1);
    expect(send).toHaveBeenCalledOnce();
    await next;
    expect(observer).toHaveBeenCalledExactlyOnceWith(headers, backoff);
    expect(warnings).toHaveBeenCalledOnce();
    expect(registry.getMetrics().shared).toMatchObject({
      rateLimitHits: selected ? 1 : 0,
      activeRequests: 0,
      queueDepth: 0,
      completedRequests: 3,
    });
  },
);

it.each(['stopped', new DOMException('request timeout', 'AbortError')])(
  'preserves a pre-aborted wrapped caller’s reason %s before dispatch',
  async (reason) => {
    const registry = state();
    const callApi = vi.fn();
    const child = wrap(registry, 'child', callApi);
    await expect(
      child.callApi('x', undefined, { abortSignal: AbortSignal.abort(reason) }),
    ).rejects.toBe(reason);
    expect(callApi).not.toHaveBeenCalled();
    expect(registry.getMetrics().child).toMatchObject({
      failedRequests: 0,
      activeRequests: 0,
      queueDepth: 0,
    });
  },
);

it('passes options and invokes the caller observer with scheduling disabled', async () => {
  vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'true');
  const registry = state();
  const observer = vi.fn();
  const child = wrap(registry, 'child', async (_p, _c, opts) => {
    opts?.onResponseHeaders?.(headers);
    return { output: opts?.includeLogProbs ? 'included' : 'missing' };
  });
  expect(
    await child.callApi('x', undefined, { onResponseHeaders: observer, includeLogProbs: true }),
  ).toEqual({ output: 'included' });
  expect(observer).toHaveBeenCalledExactlyOnceWith(headers);
  expect(registry.getMetrics()).toEqual({});
});

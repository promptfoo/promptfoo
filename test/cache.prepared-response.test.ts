import { setImmediate } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { clearCache, fetchWithCache, getCache, withCacheEnabled } from '../src/cache';
import { clearAgentCache } from '../src/util/fetch/index';
import { createDeferred } from './util/utils';

import type { FetchWithCacheResult } from '../src/cache';
import type { FetchRateLimitObservation } from '../src/util/fetch/index';

vi.mock('../src/logger');
const url = 'https://cache.test/request';
const transport = vi.fn<typeof global.fetch>();
beforeEach(async () => {
  await clearCache();

  vi.stubGlobal('fetch', transport.mockReset());
});
afterEach(() => {
  clearAgentCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const stopped = Object.freeze(new DOMException('caller stopped after preparation', 'AbortError'));
const diagnostic = { error: { code: 'provider_failure', message: 'completed diagnostic' } };
const headers = { 'x-request-id': 'upstream' };
type Mode = 'cache' | 'bust' | 'disabled';

function call(
  options: RequestInit,
  observe: (response: FetchWithCacheResult<unknown>) => void,
  mode: Mode = 'cache',
) {
  return withCacheEnabled(mode !== 'disabled', () =>
    fetchWithCache(url, options, 1000, 'json', mode === 'bust', 0, observe),
  );
}

function expectObservation(
  observe: Mock,
  {
    data,
    cached,
    status,
    statusText,
    latencyMs,
    coalesced,
    headers,
  }: FetchWithCacheResult<unknown>,
) {
  expect(observe).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ data, cached, status, statusText, latencyMs }),
  );
  const observed = observe.mock.calls[0][0];
  expect(observed.coalesced).toBe(coalesced);
  // The scheduler uses this identity to avoid learning the same quota twice.
  expect(observed.headers).toBe(headers);
}

it.each([undefined, 'tenant'])('shares responses across timing modes for %s', async (cacheKey) => {
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });
  transport.mockImplementation(async () => {
    vi.advanceTimersByTime(5);
    const response = Response.json('ok');
    const read = response.text.bind(response);
    response.text = () => {
      vi.advanceTimersByTime(20);
      return read();
    };
    return response;
  });
  const request = (includeBodyInLatency: boolean, bust = false) =>
    fetchWithCache(url, {}, 1000, 'json', { cacheKey, includeBodyInLatency, bust });
  await withCacheEnabled(true, async () => {
    const [leader, joined] = await Promise.all([request(false), request(true)]);
    expect(leader).toMatchObject({ cached: false, latencyMs: 5 });
    expect(joined).toMatchObject({ cached: false, coalesced: true, latencyMs: 25 });
    expect(await request(true)).toMatchObject({ cached: true, latencyMs: 25 });
    expect(await request(true, true)).toMatchObject({ cached: false, latencyMs: 25 });
    expect(await request(false)).toMatchObject({ cached: true, latencyMs: 5 });
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

describe('fresh response observations', () => {
  it('notifies both coalesced consumers before cancellation and observes a later publication failure', async () => {
    const publication = createDeferred<string>();
    const write = vi.spyOn(getCache(), 'set').mockReturnValueOnce(publication.promise);
    transport
      .mockResolvedValueOnce(Response.json('shared'))
      .mockResolvedValueOnce(Response.json('retry'));
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const first = vi.fn(),
      joined = vi.fn();
    const outcomes = Promise.allSettled([call(options, first), call(options, joined)]);
    await setImmediate();
    expect(write).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ data: 'shared', cached: false }),
    );
    expect(first.mock.calls[0][0].coalesced).toBeUndefined();
    expect(joined).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ data: 'shared', cached: false, coalesced: true }),
    );
    controller.abort(stopped);
    const results = await Promise.race([outcomes, setImmediate('waiting')]);
    publication.reject(new Error('late publication failure'));
    await setImmediate();
    expect(results).toEqual([
      { status: 'rejected', reason: stopped },
      { status: 'rejected', reason: stopped },
    ]);
    expect((await call({}, vi.fn())).data).toBe('retry');
  });

  it.each(['signal', 'authorization'])(
    'keeps independently owned %s responses and their observers isolated',
    async (boundary) => {
      transport
        .mockResolvedValueOnce(Response.json('first'))
        .mockResolvedValueOnce(Response.json('second'));
      const signal = new AbortController().signal;
      const first = vi.fn(),
        second = vi.fn();
      const a = { signal, headers: { authorization: 'Bearer a' } };
      const b =
        boundary === 'signal'
          ? { ...a, signal: new AbortController().signal }
          : { ...a, headers: { authorization: 'Bearer b' } };
      const [left, right] = await Promise.all([call(a, first), call(b, second)]);
      expect([left.data, right.data]).toEqual(['first', 'second']);
      expectObservation(first, left);
      expectObservation(second, right);
      expect([left.coalesced, right.coalesced]).toEqual([undefined, undefined]);
    },
  );

  it.each(['bust', 'disabled'] as const)(
    'retains a fully prepared body error after caller cancellation with %s',
    async (mode) => {
      transport
        .mockResolvedValueOnce(Response.json('warm'))
        .mockResolvedValueOnce(Response.json(diagnostic, { headers }))
        .mockResolvedValueOnce(Response.json('retry', { headers }));
      await call({}, vi.fn());
      const controller = new AbortController();
      const observe = vi.fn(() => controller.abort(stopped));
      const failure = await call({ signal: controller.signal }, observe, mode);
      expect(failure).toMatchObject({ cached: false, data: diagnostic, status: 200, headers });
      expectObservation(observe, failure);
      const retry = vi.fn();
      const result = await call({}, retry, mode);
      expect(result).toMatchObject({ cached: false, data: 'retry', headers });
      expectObservation(retry, result);
      expect(await call({}, vi.fn())).toMatchObject({ cached: true, data: 'warm' });
    },
  );

  it.each([200, 503])(
    'attributes a shared HTTP %i diagnostic even after cancelling both consumers',
    async (status) => {
      vi.stubEnv('PROMPTFOO_RETRY_5XX', 'false');
      const payload = status === 200 ? diagnostic : { message: 'server failed' };
      transport
        .mockResolvedValueOnce(Response.json(payload, { status, headers }))
        .mockResolvedValueOnce(Response.json('rejected', { status: 400 }))
        .mockResolvedValueOnce(Response.json('retry'));
      const controller = new AbortController();
      const options = { signal: controller.signal };
      const leader = vi.fn(() => controller.abort(stopped));
      const joined = vi.fn();
      const [first, second] = await Promise.all([call(options, leader), call(options, joined)]);
      const expected = { data: payload, cached: false, status, headers };
      expect(first).toMatchObject(expected);
      expect(first.coalesced).toBeUndefined();
      expect(second).toMatchObject({ ...expected, coalesced: true, latencyMs: first.latencyMs });
      expectObservation(leader, first);
      expectObservation(joined, second);
      expect(transport).toHaveBeenCalledOnce();
      expect(await call({}, vi.fn())).toMatchObject({
        cached: false,
        data: 'rejected',
        status: 400,
      });
      expect(await call({}, vi.fn())).toMatchObject({ cached: false, data: 'retry', status: 200 });
    },
  );

  it('cancels a success with a falsy error while completing the write for a live caller', async () => {
    const payload = { value: 'success', error: false };
    transport.mockResolvedValueOnce(Response.json(payload));
    const controller = new AbortController();
    const prepared = createDeferred<FetchWithCacheResult<unknown>>();
    const pending = call({ signal: controller.signal }, prepared.resolve);
    const observed = await prepared.promise;
    controller.abort(stopped);
    expect(observed.data).toEqual(payload);
    await expect(pending).rejects.toBe(stopped);
    await setImmediate();
    expect(await call({}, vi.fn())).toMatchObject({ cached: true, data: payload });
    expect(transport).toHaveBeenCalledOnce();
  });
});

describe('backoff observation', () => {
  const failure = new Error('network timeout in the observer');
  const options = { method: 'POST', body: '{}' };
  const limited = (seconds: string) =>
    Response.json(
      { error: { code: 'rate_limit_exceeded' } },
      { status: 429, headers: { 'retry-after': seconds } },
    );
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    transport.mockResolvedValueOnce(limited('2')).mockResolvedValueOnce(limited('3'));
  });

  function request(
    backoff: (observation: FetchRateLimitObservation) => void,
    prepared: (result: FetchWithCacheResult<unknown>) => void,
    mode: Mode = 'cache',
  ) {
    return withCacheEnabled(mode !== 'disabled', () =>
      fetchWithCache(url, options, 1000, 'json', mode === 'bust', 2, prepared, backoff),
    );
  }

  it.each(['cache', 'bust', 'disabled'] as const)(
    'isolates a throwing %s observer from retries and late transport rejection',
    async (mode) => {
      transport
        .mockRejectedValueOnce(new Error('late failure'))
        .mockResolvedValueOnce(Response.json('fresh'));
      const backoff = vi.fn(() => {
        throw failure;
      });
      const prepared = vi.fn();
      const pending = request(backoff, prepared, mode).catch((e) => e);
      await vi.advanceTimersByTimeAsync(0);
      expect(await pending).toBe(failure);
      expect(transport).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(6000);
      expect(backoff).toHaveBeenCalledOnce();
      expect(prepared).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
      expect((await request(vi.fn(), prepared, mode)).data).toBe('fresh');
    },
  );

  it('keeps coalesced backoff observers independent and replays only the active window', async () => {
    transport.mockResolvedValueOnce(Response.json('shared', { headers }));
    const start = Date.now();
    const first = {
      status: 429,
      resetAt: start + 2000,
      headers: expect.objectContaining({ 'retry-after': '2' }),
    };
    // Retry at 2.5 s selects a new three-second window, before jitter.
    const second = {
      status: 429,
      resetAt: start + 5500,
      headers: expect.objectContaining({ 'retry-after': '3' }),
    };
    function join() {
      const quota = vi.fn();
      const prepared = vi.fn();
      return { quota, prepared, pending: request(quota, prepared) };
    }

    const failed = vi.fn((event: FetchRateLimitObservation) => {
      Reflect.set(event, 'resetAt', 0);
      Reflect.set(event.headers, 'retry-after', '0');
      throw failure;
    });
    const noResponse = vi.fn();
    const rejected = request(failed, noResponse).catch((e) => e);
    const live = join();
    await vi.advanceTimersByTimeAsync(1999);
    expect(await rejected).toBe(failure);
    expect(live.quota).toHaveBeenCalledExactlyOnceWith(first);
    const active = join();
    await vi.advanceTimersByTimeAsync(1);
    expect(active.quota).toHaveBeenCalledExactlyOnceWith(first);
    const expired = join();
    await vi.advanceTimersByTimeAsync(0);
    expect(expired.quota).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(4000);
    expect(expired.quota).toHaveBeenCalledExactlyOnceWith(second);
    expect(live.quota.mock.calls).toEqual([[first], [second]]);
    expect(active.quota.mock.calls).toEqual([[first], [second]]);
    for (const { pending, prepared } of [live, active, expired]) {
      const result = await pending;
      expect(result).toMatchObject({ cached: false, coalesced: true, data: 'shared', headers });
      expectObservation(prepared, result);
    }
    expect(failed).toHaveBeenCalledOnce();
    expect(noResponse).not.toHaveBeenCalled();
    const stored = vi.fn();
    expect((await request(stored, stored)).cached).toBe(true);
    expect(stored).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('refetches a completed HTTP error with a ready miss', async () => {
  vi.stubEnv('PROMPTFOO_RETRY_5XX', 'false');
  vi.spyOn(getCache(), 'get').mockResolvedValue(undefined);
  transport
    .mockResolvedValueOnce(Response.json('unavailable', { status: 503 }))
    .mockResolvedValueOnce(Response.json('rejected', { status: 400 }))
    .mockResolvedValueOnce(Response.json('fixed'));
  const request = () => fetchWithCache(url, {}, 1000, 'json', false, 0);
  expect(await request()).toMatchObject({ data: 'unavailable', status: 503, cached: false });
  expect(await request()).toMatchObject({ data: 'rejected', status: 400, cached: false });
  expect(await request()).toMatchObject({ data: 'fixed', status: 200, cached: false });
});

it('propagates an ordinary cache lookup failure without dispatch', async () => {
  const failure = new Error('cache read failure');
  vi.spyOn(getCache(), 'get').mockRejectedValueOnce(failure);
  await expect(fetchWithCache(url)).rejects.toBe(failure);
  expect(transport).not.toHaveBeenCalled();
});

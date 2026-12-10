import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache, fetchWithCache, getCache, withCacheEnabled } from '../src/cache';
import { clearAgentCache } from '../src/util/fetch/index';
import { createDeferred } from './util/utils';

vi.mock('../src/logger');
const url = 'https://cache.test/request';
const transport = vi.fn<typeof global.fetch>();
beforeEach(async () => {
  await clearCache();
  vi.useFakeTimers();
  vi.stubGlobal('fetch', transport.mockReset());
});
afterEach(() => {
  clearAgentCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// Model a transport that waits for headers, honoring just the signal it is sent.
function holdNextRequest() {
  const response = createDeferred<Response>();
  transport.mockImplementationOnce((_, init) => {
    const signal = init!.signal!;
    signal.throwIfAborted();
    signal.addEventListener('abort', () => response.reject(signal.reason), { once: true });
    return response.promise;
  });
  return (data: string) => response.resolve(Response.json(data));
}

describe('fetchWithCache Request ownership', () => {
  it('rejects pre-aborted inherited signals before lookup but detaches signal: null on a miss and hit', async () => {
    const request = new Request(url, { signal: AbortSignal.abort('owner stopped') });
    const get = vi.spyOn(getCache(), 'get');
    await expect(fetchWithCache(request)).rejects.toMatchObject({
      name: 'AbortError',
      message: 'owner stopped',
    });
    expect(get).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
    transport.mockResolvedValueOnce(Response.json('detached'));
    expect(await fetchWithCache(request, { signal: null })).toMatchObject({
      cached: false,
      data: 'detached',
    });
    expect(await fetchWithCache(request, { signal: null })).toMatchObject({
      cached: true,
      data: 'detached',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('continues a detached cache lookup across the original owner’s cancellation', async () => {
    const owner = new AbortController();
    const lookup = createDeferred<undefined>();
    vi.spyOn(getCache(), 'get').mockReturnValueOnce(lookup.promise);
    transport.mockResolvedValueOnce(Response.json('detached'));
    const pending = fetchWithCache(new Request(url, { signal: owner.signal }), { signal: null });
    owner.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport).not.toHaveBeenCalled();
    lookup.resolve(undefined);
    expect((await pending).data).toBe('detached');
  });

  it.each(['inherited', 'detached'] as const)(
    'isolates inherited and detached requests with %s owner first',
    async (first) => {
      const owner = new AbortController();
      const request = new Request(url, { signal: owner.signal });
      const finishFirst = holdNextRequest();
      const finishSecond = holdNextRequest();
      const inherited = () => fetchWithCache(request, {}, 1000, 'json', false, 0).catch((e) => e);
      const detached = () => fetchWithCache(request, { signal: null }, 1000, 'json', false, 0);
      const leader = first === 'inherited' ? inherited() : detached();
      await vi.advanceTimersByTimeAsync(0);
      const follower = first === 'inherited' ? detached() : inherited();
      const joined = detached();
      await vi.advanceTimersByTimeAsync(0);
      owner.abort(new Error('stop inherited'));
      finishFirst(first === 'inherited' ? 'inherited' : 'detached');
      finishSecond(first === 'inherited' ? 'detached' : 'inherited');
      const [cancelled, separate] = first === 'inherited' ? [leader, follower] : [follower, leader];
      expect(await cancelled).toMatchObject({ name: 'AbortError', message: 'stop inherited' });
      expect(await separate).toMatchObject({ data: 'detached', cached: false });
      expect(await joined).toMatchObject({ data: 'detached', cached: false, coalesced: true });
      expect(await detached()).toMatchObject({ data: 'detached', cached: true });
      expect(transport).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(['bypassed', 'disabled'])('honors the replacement signal with cache %s', async (mode) => {
    const owner = new AbortController();
    const replacement = new AbortController();
    const request = new Request(url, { signal: owner.signal });
    const bust = mode === 'bypassed';
    holdNextRequest();
    holdNextRequest();
    const inherited = fetchWithCache(request, {}, 1000, 'json', true, 0).catch((e) => e);
    const replaced = withCacheEnabled(bust, () =>
      fetchWithCache(request, { signal: replacement.signal }, 1000, 'json', bust, 0),
    ).catch((e) => e);
    await vi.advanceTimersByTimeAsync(0);
    owner.abort(new Error('inherited'));
    expect(transport.mock.calls[1][1]?.signal?.aborted).toBe(false);
    replacement.abort(new Error('replacement'));
    expect(await inherited).toMatchObject({ name: 'AbortError', message: 'inherited' });
    expect(await replaced).toMatchObject({ name: 'AbortError', message: 'replacement' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('enforces the transport timeout on detached requests', async () => {
    const owner = new AbortController();
    holdNextRequest();
    const pending = fetchWithCache(
      new Request(url, { signal: owner.signal }),
      { signal: null },
      1000,
      'json',
      true,
      0,
    ).catch((e) => e);
    await vi.advanceTimersByTimeAsync(1);
    owner.abort('ignored');
    await vi.advanceTimersByTimeAsync(999);
    expect((await pending).message).toContain('timed out');
    expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it('retries a transport failure after detaching a pre-aborted Request', async () => {
    transport
      .mockRejectedValueOnce(new Error('independent connection failure'))
      .mockResolvedValueOnce(Response.json('retried'));
    const request = new Request(url, { signal: AbortSignal.abort() });
    const pending = fetchWithCache(request, { signal: null }, 1000, 'json', true, 1);
    await vi.runAllTimersAsync();
    expect((await pending).data).toBe('retried');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

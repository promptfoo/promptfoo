import { setImmediate } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache, fetchWithCache, getCache } from '../src/cache';
import { clearAgentCache } from '../src/util/fetch/index';
import { withFetchRetryContext } from '../src/util/fetch/retryContext';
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

const bodyError = new Error('ECONNRESET while reading response');
const broken = () =>
  new Response(
    new ReadableStream({
      start(c) {
        c.error(bodyError);
      },
    }),
  );

it.each(['hit', 'miss'])('cancels the caller before a pending cache %s settles', async (result) => {
  transport.mockResolvedValueOnce(Response.json('stored'));
  await fetchWithCache(url);

  const cache = getCache();
  const get = cache.get.bind(cache);
  const started = createDeferred<unknown>();
  const resume = createDeferred<void>();
  vi.spyOn(cache, 'get').mockImplementationOnce(async (key) => {
    const value = await get(key);
    started.resolve(value);
    await resume.promise;
    return value;
  });
  const target = result === 'hit' ? url : `${url}/absent`;
  const controller = new AbortController();
  const pending = fetchWithCache(target, { signal: controller.signal }).catch((error) => error);
  const value = await started.promise;

  controller.abort();
  const outcome = await Promise.race([pending, setImmediate('waiting')]);
  resume.resolve();
  await setImmediate();
  expect(value != null).toBe(result === 'hit');
  expect(outcome).toBe(controller.signal.reason);
  await expect(fetchWithCache(url)).resolves.toMatchObject({ data: 'stored', cached: true });
  expect(transport).toHaveBeenCalledOnce();
});

describe('body retries and response deadlines', () => {
  it.each([
    { explicit: 0, context: 1, attempts: 1 },
    { explicit: 1, context: 0, attempts: 2 },
    { explicit: undefined, context: 0, attempts: 1 },
    { explicit: undefined, context: 1, attempts: 2 },
    { explicit: undefined, context: undefined, attempts: 3 },
    { explicit: 5, context: undefined, attempts: 3 },
  ])(
    'limits body attempts to $attempts (explicit $explicit, context $context)',
    async ({ explicit, context, attempts }) => {
      transport.mockImplementation(async () => broken());
      const pending = withFetchRetryContext(context, () =>
        fetchWithCache(url, {}, 1000, 'text', true, explicit),
      ).catch((e) => e);
      await vi.runAllTimersAsync();
      expect((await pending).cause).toBe(bodyError);
      expect(transport).toHaveBeenCalledTimes(attempts);
    },
  );

  it('uses a templated duration to classify a buffered quota error', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(10.5);
    transport.mockImplementationOnce(async () => {
      clock.mockReturnValue(12.5);
      return Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 });
    });
    await expect(fetchWithCache(url, {}, '650', 'json', true, 0)).rejects.toMatchObject({
      kind: 'quota',
      code: 'insufficient_quota',
    });
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each([
    {
      status: 200,
      maxRetries: 2,
      expected: { message: expect.stringMatching(/timed out after 1000 ms/i) },
    },
    {
      status: 429,
      maxRetries: 0,
      expected: { name: 'HttpRateLimitError', status: 429, kind: 'rate_limit', retryAfterMs: 7000 },
    },
  ])(
    'aborts a partial HTTP $status POST body at the original deadline',
    async ({ status, maxRetries, expected }) => {
      const headers = createDeferred<Response>();
      transport.mockReturnValueOnce(headers.promise);
      const pending = fetchWithCache(url, { method: 'POST' }, 1000, 'text', true, maxRetries).catch(
        (e) => e,
      );
      await vi.advanceTimersByTimeAsync(600);
      const signal = transport.mock.calls[0][1]!.signal!;
      headers.resolve(
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('partial body'));
              signal.addEventListener('abort', () => c.error(signal.reason), { once: true });
            },
          }),
          { status, headers: { 'Retry-After': '7' } },
        ),
      );
      await vi.advanceTimersByTimeAsync(399);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      expect(await pending).toMatchObject(expected);
      expect(transport).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [100, 1000],
    [1000, 100],
  ])('isolates active %i and %i ms deadlines while sharing stored hits', async (first, second) => {
    const done = createDeferred<void>();
    transport.mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            async start(c) {
              await done.promise;
              c.enqueue(new TextEncoder().encode('complete'));
              c.close();
            },
          }),
        ),
    );
    const read = (timeout: number | '1e3') =>
      fetchWithCache(url, {}, timeout, 'text', false, 0).catch((e) => e);
    const leader = read(first);
    const follower = read(second);
    const numericEquivalent = read('1e3');
    await vi.advanceTimersByTimeAsync(200);
    done.resolve();
    const [short, long] = first === 100 ? [leader, follower] : [follower, leader];
    expect((await short).message).toMatch(/timed out after 100 ms/i);
    expect(await long).toMatchObject({ data: 'complete', cached: false });
    expect(await numericEquivalent).toMatchObject({
      data: 'complete',
      cached: false,
      coalesced: true,
    });
    expect(await read(100)).toMatchObject({ data: 'complete', cached: true });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('does not replay a consumed PUT body when the response stalls', async () => {
    const request = new Request(url, { method: 'PUT', body: 'data' });
    transport.mockImplementationOnce(async () => {
      await request.text();
      return new Response(new ReadableStream());
    });
    const pending = fetchWithCache(request, {}, 100, 'text', true, 1).catch((e) => e);
    await vi.runAllTimersAsync();
    expect((await pending).message).toContain('timed out after 100 ms');
    expect(request.bodyUsed).toBe(true);
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each(['stalled body', 'connection failure'])(
    'gives the GET retry a fresh deadline after %s',
    async (failure) => {
      if (failure === 'stalled body') {
        transport.mockResolvedValueOnce(new Response(new ReadableStream()));
      } else {
        transport.mockRejectedValueOnce(new Error('connection reset'));
      }
      transport.mockImplementationOnce(
        async () =>
          new Response(
            new ReadableStream({
              start(c) {
                setTimeout(() => {
                  c.enqueue(new TextEncoder().encode('complete'));
                  c.close();
                }, 500);
              },
            }),
          ),
      );
      const pending = fetchWithCache(url, {}, 1000, 'text', true, 1);
      await vi.runAllTimersAsync();
      expect((await pending).data).toBe('complete');
      expect(transport.mock.calls[1][1]?.signal?.aborted).toBe(false);
      if (failure === 'stalled body') {
        expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(true);
      }
    },
  );

  it('stops a pending body retry before another transport dispatch', async () => {
    const controller = new AbortController();
    const reason = new Error('stop retrying');
    transport.mockImplementation(async () => broken());
    const pending = fetchWithCache(url, { signal: controller.signal }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(reason);
    expect(await pending).toMatchObject({ name: 'AbortError', cause: reason });
    await vi.runAllTimersAsync();
    expect(transport).toHaveBeenCalledOnce();
  });

  it('preserves a body failure independent of cancellation without retrying', async () => {
    const controller = new AbortController();
    let body!: ReadableStreamDefaultController;
    transport.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(c) {
            body = c;
          },
        }),
      ),
    );
    const pending = fetchWithCache(url, { signal: controller.signal }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    body.error(bodyError);
    expect((await pending).cause).toBe(bodyError);
    expect(transport).toHaveBeenCalledOnce();
  });
});

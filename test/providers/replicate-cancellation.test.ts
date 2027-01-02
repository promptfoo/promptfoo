import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCache,
  getCache,
  getCacheTtlMs,
  withCacheEnabled,
  withCacheNamespace,
} from '../../src/cache';
import {
  ReplicateImageProvider,
  ReplicateModerationProvider,
  ReplicateProvider,
} from '../../src/providers/replicate';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { createDeferred } from '../util/utils';

const fetch = vi.fn<typeof globalThis.fetch>();
const config = { config: { apiKey: 'secret' } };
const text = new ReplicateProvider('owner/model', config);
const image = new ReplicateImageProvider('owner/model:version', config);
const guard = new ReplicateModerationProvider('owner/model', config);
const processing = () => Response.json({ id: 'job', status: 'processing' });
const success = (output = 'done') => Response.json({ status: 'succeeded', output });
const tick = () => vi.advanceTimersByTimeAsync(0);
const abort = { name: 'AbortError', message: 'stop' };

beforeEach(() => {
  vi.useFakeTimers();
  fetch.mockReset().mockRejectedValue(new Error('Unexpected fetch'));
  vi.stubGlobal('fetch', fetch);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await clearCache();
});
function run(provider: ReplicateProvider, signal?: AbortSignal, cache = true) {
  return withFetchRetryContext(0, () =>
    withCacheEnabled(cache, () => provider.callApi('q', undefined, { abortSignal: signal })),
  );
}
function row(provider = text) {
  const controller = new AbortController();
  const result = run(provider, controller.signal);
  return {
    result,
    signal: controller.signal,
    async stop() {
      controller.abort(new Error('stop'));
      await expect(result).rejects.toMatchObject(abort);
    },
  };
}
function holdFetch() {
  const { promise, resolve, reject } = createDeferred<Response>();
  fetch.mockImplementationOnce((_url, opts) => {
    opts?.signal?.addEventListener('abort', () => reject(opts.signal?.reason), { once: true });
    return promise;
  });
  return resolve;
}
const methods = () => fetch.mock.calls.map(([, opts]) => opts?.method);

it('returns a normal target delivery without also reporting a paused response', async () => {
  const onTargetResponse = vi.fn();
  fetch.mockResolvedValueOnce(success('answer'));
  const result = await withProviderCallExecutionContext(
    { targetProvider: text, onTargetResponse },
    () => run(text, new AbortController().signal, false),
  );
  expect(result).toMatchObject({ output: 'answer', tokenUsage: { numRequests: 1 } });
  expect(onTargetResponse).not.toHaveBeenCalled();
  expect(methods()).toEqual(['POST']);
});

describe.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
] as const)('target delivery (cache %s, polling %s)', (cache, polling) => {
  it.each([
    ['delivered', 'succeeded', ['an', 'swer'], 1],
    ['delivered', 'succeeded', 'answer', 1],
    ['paused first', 'succeeded', 'answer', 0],
    ['auxiliary', 'succeeded', 'answer', 0],
    ['delivered', 'processing', 'partial', 0],
    ['delivered', 'failed', 'partial', 0],
    ['delivered', 'succeeded', { invalid: true }, 0],
  ] as const)(
    'retains only completed target submissions on pause (%s, %s, %j)',
    async (timing, status, output, count) => {
      const controller = new AbortController();
      const pause = () => controller.abort(new Error('stop'));
      const response = Response.json({ status, output });
      vi.spyOn(response, 'text').mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            queueMicrotask(() => {
              if (timing === 'paused first') {
                pause();
              }
              resolve(JSON.stringify({ status, output }));
              if (timing !== 'paused first') {
                pause();
              }
            });
          }),
      );
      if (polling) {
        fetch.mockResolvedValueOnce(processing());
      }
      fetch.mockResolvedValueOnce(response);
      const onTargetResponse = vi.fn();
      const result = withProviderCallExecutionContext(
        { targetProvider: timing === 'auxiliary' ? undefined : text, onTargetResponse },
        () => run(text, controller.signal, cache),
      );
      await expect(result).rejects.toMatchObject(abort);
      expect(methods()).toEqual(polling ? ['POST', 'GET'] : ['POST']);
      expect(onTargetResponse).toHaveBeenCalledTimes(count);
      if (count) {
        expect(onTargetResponse).toHaveBeenCalledWith('q', {
          output: 'answer',
          tokenUsage: expect.objectContaining({ numRequests: 1 }),
        });
      }
    },
  );
});

it.each(['raw', 'provider'] as const)(
  'retains a target paused during %s cache publication',
  async (stage) => {
    const controller = new AbortController();
    const onTargetResponse = vi.fn();
    const writing = createDeferred<void>();
    const release = createDeferred<void>();
    const cache = getCache();
    const set = cache.set.bind(cache);
    vi.spyOn(cache, 'set').mockImplementation(async (key, value, ttl) => {
      if (key.startsWith('replicate:') === (stage === 'provider')) {
        writing.resolve();
        await release.promise;
      }
      return set(key, value, ttl);
    });
    fetch.mockResolvedValueOnce(success('answer'));
    const result = withProviderCallExecutionContext(
      { targetProvider: text, onTargetResponse },
      () => run(text, controller.signal),
    );
    try {
      await writing.promise;
      controller.abort(new Error('stop'));
      await expect(result).rejects.toMatchObject(abort);
      expect(onTargetResponse).toHaveBeenCalledTimes(1);
      expect(onTargetResponse).toHaveBeenCalledWith('q', {
        output: 'answer',
        tokenUsage: expect.objectContaining({ numRequests: 1 }),
      });
      expect(methods()).toEqual(['POST']);
    } finally {
      release.resolve();
      await tick();
    }
  },
);

it('does not claim a shared delivery for a target that left before the body arrived', async () => {
  const controller = new AbortController();
  const onTargetResponse = vi.fn();
  const finish = holdFetch();
  const target = withProviderCallExecutionContext({ targetProvider: text, onTargetResponse }, () =>
    run(text, controller.signal),
  );
  const survivor = run(text);
  await tick();
  controller.abort(new Error('stop'));
  await expect(target).rejects.toMatchObject(abort);
  expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(false);
  finish(success('answer'));
  expect(await survivor).toMatchObject({ output: 'answer', tokenUsage: { numRequests: 1 } });
  expect(onTargetResponse).not.toHaveBeenCalled();
  expect(methods()).toEqual(['POST']);
});

it('keeps one bill when a target pauses during shared cache publication', async () => {
  const controller = new AbortController();
  const onTargetResponse = vi.fn();
  const writing = createDeferred<void>();
  const release = createDeferred<void>();
  vi.spyOn(getCache(), 'set').mockImplementationOnce(async (_key, value) => {
    writing.resolve();
    await release.promise;
    return value;
  });
  const finish = holdFetch();
  const target = withProviderCallExecutionContext({ targetProvider: text, onTargetResponse }, () =>
    run(text, controller.signal),
  );
  const survivor = run(text);
  await tick();
  finish(success('answer'));
  try {
    await writing.promise;
    controller.abort(new Error('stop'));
    await expect(target).rejects.toMatchObject(abort);
    expect(onTargetResponse).toHaveBeenCalledTimes(1);
    expect(onTargetResponse).toHaveBeenCalledWith('q', {
      output: 'answer',
      tokenUsage: expect.objectContaining({ numRequests: 1 }),
    });
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(false);
  } finally {
    release.resolve();
  }
  expect(await survivor).toMatchObject({
    output: 'answer',
    cached: true,
    tokenUsage: { numRequests: 0 },
  });
  expect(methods()).toEqual(['POST']);
});

it.each([
  [text, { output: 'done', tokenUsage: { numRequests: 1 } }],
  [image, { output: '![q](done)', cached: false }],
] as const)(
  'shares a creation and transfers the bill when the first %s caller leaves',
  async (provider, expected) => {
    const finish = holdFetch();
    const first = row(provider);
    const second = row(provider);
    await tick();
    expect(methods()).toEqual(['POST']);
    await first.stop();
    finish(success());
    expect(await second.result).toMatchObject(expected);
    await expect(run(provider, first.signal)).rejects.toMatchObject(abort);
    expect(methods()).toEqual(['POST']);
  },
);

it('shares a synchronous prediction and its bill only within the same cache namespace', async () => {
  const finish = holdFetch();
  const finishSeparate = holdFetch();
  const call = (scope: string) => withCacheNamespace(scope, () => run(text));
  const first = call('a');
  const second = call('a');
  await tick();
  const separate = call('b');
  await tick();
  finishSeparate(success('separate'));
  finish(success());
  expect(await first).toMatchObject({ output: 'done', tokenUsage: { numRequests: 1 } });
  expect(await second).toMatchObject({
    output: 'done',
    cached: true,
    tokenUsage: { numRequests: 0 },
  });
  expect(await separate).toMatchObject({ output: 'separate', tokenUsage: { numRequests: 1 } });
  expect(methods()).toEqual(['POST', 'POST']);
});

it('aborts the unused submission when both callers leave, allowing a new job', async () => {
  holdFetch();
  const first = row();
  const second = row();
  await tick();
  await first.stop();
  await second.stop();
  expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  fetch.mockResolvedValueOnce(success('fresh'));
  expect((await row().result).output).toBe('fresh');
  expect(methods()).toEqual(['POST', 'POST']);
});
it('separates running jobs across a cache clear', async () => {
  const finish = holdFetch();
  const old = row();
  await tick();
  await clearCache();
  fetch.mockResolvedValueOnce(success('new'));
  const next = row();
  await tick();
  finish(success('old'));
  expect((await next.result).output).toBe('new');
  expect((await old.result).output).toBe('old');
});

describe('a row joining a job that is already polling', () => {
  async function pendingRows() {
    fetch.mockResolvedValueOnce(processing());
    const finishFirst = holdFetch();
    const finishLate = holdFetch();
    const first = row();
    await tick();
    expect(methods()).toEqual(['POST', 'GET']);
    // Let the cached creation expire while the remote job is still running.
    vi.setSystemTime(Date.now() + getCacheTtlMs() + 1);
    const late = row();
    await tick();
    expect(methods().filter((m) => m === 'POST')).toHaveLength(1);
    return {
      first,
      late,
      finish() {
        finishFirst(success());
        finishLate(success());
      },
    };
  }
  it('bills the completion once', async () => {
    const { first, late, finish } = await pendingRows();
    finish();
    const results = await Promise.all([first.result, late.result]);
    expect(results.map((r) => r.output)).toEqual(['done', 'done']);
    expect(results.map((r) => r.tokenUsage?.numRequests).sort()).toEqual([0, 1]);
  });
  it('bills the surviving row when the creator stops polling', async () => {
    const { first, late, finish } = await pendingRows();
    await first.stop();
    finish();
    expect(await late.result).toMatchObject({ output: 'done', tokenUsage: { numRequests: 1 } });
  });
  it('releases the creation when all pollers leave', async () => {
    const { first, late } = await pendingRows();
    await Promise.all([first.stop(), late.stop()]);
    fetch.mockReset().mockResolvedValueOnce(success('fresh'));
    expect((await row().result).output).toBe('fresh');
    expect(methods()).toEqual(['POST']);
  });
});

it.each([text, image])(
  'skips submission when a %s caller cancels during cache lookup',
  async (provider) => {
    const miss = createDeferred<undefined>();
    const lookup = vi.spyOn(getCache(), 'get').mockReturnValueOnce(miss.promise);
    const active = row(provider);
    await tick();
    expect(lookup).toHaveBeenCalledOnce();
    const cancelled = active.stop();
    miss.resolve(undefined);
    await cancelled;
    await tick();
    expect(fetch).not.toHaveBeenCalled();
  },
);

const moderate = (signal?: AbortSignal) =>
  withFetchRetryContext(0, () =>
    withCacheEnabled(false, () =>
      guard.callModerationApi('q', 'a', undefined, { abortSignal: signal }),
    ),
  );
describe.each([
  ['moderation', moderate],
  ['image', (signal?: AbortSignal) => run(image, signal, false)],
] as const)('%s cancellation', (_kind, call) => {
  it('stops during the polling delay and leaves the remote job alone', async () => {
    fetch.mockImplementation(async () => processing());
    const controller = new AbortController();
    const result = call(controller.signal);
    await tick();
    expect(methods()).toEqual(['POST', 'GET']);
    controller.abort(new Error('stop'));
    await expect(result).rejects.toMatchObject(abort);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(methods()).toEqual(['POST', 'GET']);
  });
  it('preserves a transport AbortError even with no caller signal', async () => {
    const error = new DOMException('stop', 'AbortError');
    fetch.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(error);
          },
        }),
      ),
    );
    await expect(call()).rejects.toBe(error);
  });
});
it('rejects pre-cancelled moderation before submitting', async () => {
  const reason = new DOMException('stop', 'AbortError');
  await expect(moderate(AbortSignal.abort(reason))).rejects.toBe(reason);
  expect(fetch).not.toHaveBeenCalled();
});
it('reports transport failure during moderation', async () => {
  fetch.mockRejectedValue(new Error('offline'));
  expect((await moderate()).error).toMatch(/API call error: .*offline/);
});

describe.each(['creation', 'polling'])('image %s after headers arrive', (phase) => {
  async function reading() {
    const controller = new AbortController();
    const read = createDeferred<ReadableStreamDefaultController>();
    if (phase === 'polling') {
      fetch.mockResolvedValueOnce(processing());
    }
    const stream = new ReadableStream({ pull: (body) => read.resolve(body) }, { highWaterMark: 0 });
    fetch.mockResolvedValueOnce(new Response(stream));
    const result = run(image, controller.signal, false);
    const body = await read.promise;
    const signal = fetch.mock.calls.at(-1)?.[1]?.signal;
    fetch.mockClear();
    return { controller, result, body, signal };
  }
  it.each([new Error('stop'), new DOMException('stop', 'TimeoutError')])(
    'normalizes a custom cancellation %s',
    async (reason) => {
      const { controller, result, body, signal } = await reading();
      controller.abort(reason);
      body.error(signal?.reason);
      expect(signal?.aborted).toBe(true);
      await expect(result).rejects.toMatchObject(abort);
      await vi.advanceTimersByTimeAsync(2000);
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it('retains an ordinary body failure and its cause', async () => {
    const { body, result } = await reading();
    const cause = new Error('broken body');
    body.error(cause);
    await expect(result).rejects.toMatchObject({ name: 'Error', cause });
    expect(fetch).not.toHaveBeenCalled();
  });
});

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeferred, mockProcessEnv } from '../util/utils';

import type * as CacheModule from '../../src/cache';
import type { ApiProvider } from '../../src/types';

const headers = { 'content-type': 'application/json', 'x-request-id': 'publication-fixture' };
const usage = { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5, cost: 0.05 };
const refusals = [
  {
    name: 'message refusal',
    choice: {
      message: { role: 'assistant', content: null, refusal: 'Synthetic refusal' },
      finish_reason: 'stop',
    },
    output: 'Synthetic refusal',
  },
  {
    name: 'content filter with output',
    choice: {
      message: { role: 'assistant', content: 'Synthetic filtered response' },
      finish_reason: 'content_filter',
    },
    output: 'Synthetic filtered response',
  },
  {
    name: 'content filter without output',
    choice: {
      message: { role: 'assistant', content: null },
      finish_reason: 'content_filter',
    },
    output: 'Content filtered by the model provider.',
  },
  {
    name: 'gateway choice refusal',
    choice: {
      message: { role: 'assistant', content: 'Synthetic partial response' },
      finish_reason: 'error',
      error: { message: 'Synthetic gateway refusal', metadata: { error_type: 'refusal' } },
    },
    output: 'Synthetic partial response',
  },
];

describe('OpenRouter completed refusals during disk publication', () => {
  let cacheModule: typeof CacheModule;
  let createOpenRouterProvider: typeof import('../../src/providers/openrouter').createOpenRouterProvider;
  let observers: typeof import('../../src/util/fetch/responseHeadersObserver');
  let directory: string;
  let restoreEnvironment: () => void;
  let provider: ApiProvider;
  const publications: Promise<unknown>[] = [];
  const releases: (() => void)[] = [];

  beforeAll(async () => {
    vi.resetModules();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openrouter-disk-publication-'));
    restoreEnvironment = mockProcessEnv({
      PROMPTFOO_CACHE_TYPE: 'disk',
      PROMPTFOO_CACHE_PATH: directory,
      PROMPTFOO_CACHE_ENABLED: 'true',
      PROMPTFOO_RETRY_5XX: 'false',
    });
    cacheModule = await import('../../src/cache');
    ({ createOpenRouterProvider } = await import('../../src/providers/openrouter'));
    observers = await import('../../src/util/fetch/responseHeadersObserver');
    const marker = randomUUID();
    await cacheModule.getCache().set(marker, marker);
    expect(fs.readFileSync(path.join(directory, 'cache.json'), 'utf8')).toContain(marker);
  });

  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fixture request'));
    provider = createOpenRouterProvider('openrouter:gpt-4o-mini', {
      config: {
        config: {
          apiBaseUrl: 'https://publication.fixture.test/v1',
          apiKey: 'fixture-key',
          maxRetries: 0,
        },
      },
    });
  });

  afterEach(async () => {
    for (const release of releases.splice(0)) {
      release();
    }
    await Promise.allSettled(publications.splice(0));
    await provider.cleanup?.();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await cacheModule.getCache().disconnect();
    restoreEnvironment();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function holdPublication() {
    const cache = cacheModule.getCache();
    const set = cache.set.bind(cache);
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    const observation = {
      started: started.promise,
      response: undefined as unknown,
      release: () => release.resolve(),
    };
    releases.push(observation.release);
    vi.spyOn(cache, 'set').mockImplementationOnce((key, value, ttl) => {
      observation.response = JSON.parse(value as string);
      // Hold only store publication, then perform the real disk write. This
      // establishes the cancellation boundary without a timer race in CI.
      const publication = release.promise.then(() => set(key, value, ttl));
      publications.push(publication);
      started.resolve();
      return publication;
    });
    return observation;
  }

  describe.each(refusals)('$name', ({ choice, output }) => {
    it.each([false, true])('preserves the logical cost on replay (BYOK=%s)', async (byok) => {
      const prompt = randomUUID();
      const payload = { choices: [choice], usage: { ...usage, is_byok: byok } };
      vi.mocked(globalThis.fetch).mockResolvedValueOnce(Response.json(payload, { headers }));
      const first = await provider.callApi(prompt);
      const replay = await provider.callApi(prompt);
      expect(first.cost).toBe(byok ? undefined : usage.cost);
      expect(replay.cost).toBe(first.cost);
      expect(replay).toMatchObject({
        isRefusal: true,
        cached: true,
        tokenUsage: { numRequests: 0 },
      });
      expect(globalThis.fetch).toHaveBeenCalledOnce();
    });

    it.each([false, true])(
      'retains the completed envelope with cancellation=%s',
      async (cancel) => {
        const payload = { choices: [choice], usage };
        const response = Response.json(payload, { headers });
        vi.mocked(globalThis.fetch).mockResolvedValueOnce(response);
        const publication = holdPublication();
        const prepared = createDeferred<void>();
        const controller = new AbortController();
        const outcome = provider.callApi(randomUUID(), undefined, {
          abortSignal: controller.signal,
          onResponseHeaders: () => prepared.resolve(),
        });
        await Promise.all([publication.started, prepared.promise]);
        expect(response.bodyUsed).toBe(true);
        expect(publication.response).toMatchObject({ data: payload, status: 200 });
        if (cancel) {
          controller.abort(
            new DOMException('caller cancelled after response completion', 'AbortError'),
          );
        } else {
          publication.release();
        }
        expect(await outcome).toMatchObject({
          output,
          cached: false,
          isRefusal: true,
          guardrails: { flagged: true },
          tokenUsage: { total: 5, prompt: 2, completion: 3, numRequests: 1 },
          cost: 0.05,
          raw: payload,
        });
        expect(globalThis.fetch).toHaveBeenCalledOnce();
      },
    );
  });

  it.each([
    { cancel: false, byok: false },
    { cancel: true, byok: false },
    { cancel: true, byok: true },
  ])('charges a coalesced refusal once (cancel=$cancel, BYOK=$byok)', async ({ cancel, byok }) => {
    const prompt = randomUUID();
    const controller = new AbortController();
    const abortSignal = controller.signal;
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      Response.json(
        { choices: [refusals[0].choice], usage: { ...usage, is_byok: byok } },
        { headers },
      ),
    );
    const publication = holdPublication();
    const first = provider.callApi(prompt, undefined, { abortSignal });
    await publication.started;
    const prepared = createDeferred<void>();
    const second = provider.callApi(prompt, undefined, {
      abortSignal,
      onResponseHeaders: () => prepared.resolve(),
    });
    await prepared.promise;
    if (cancel) {
      controller.abort();
    } else {
      publication.release();
    }
    const [origin, joined] = await Promise.all([first, second]);
    expect(origin).toMatchObject({
      isRefusal: true,
      cached: false,
      cost: byok ? undefined : usage.cost,
      tokenUsage: { numRequests: 1 },
    });
    expect(joined).toMatchObject({
      isRefusal: true,
      cached: true,
      cost: origin.cost,
      tokenUsage: { cached: 5, numRequests: 0 },
    });
    expect(globalThis.fetch).toHaveBeenCalledOnce();
  });

  it('keeps a cache publication error distinct from caller cancellation', async () => {
    const controller = new AbortController();
    const storageError = new DOMException('storage write failed', 'AbortError');
    vi.spyOn(cacheModule, 'fetchWithCache').mockImplementationOnce(
      async (_url, _options, _timeout, _format, _cache, _retries, onPrepared) => {
        onPrepared?.({
          cached: false,
          data: { choices: [refusals[0].choice], usage },
          status: 200,
          statusText: 'OK',
          headers,
          latencyMs: 0,
        });
        // The write rejection can win the wait even if the caller has aborted
        // by the time the provider handles that rejection.
        queueMicrotask(() => controller.abort('caller cancelled'));
        throw storageError;
      },
    );
    const result = await provider.callApi(randomUUID(), undefined, {
      abortSignal: controller.signal,
    });
    expect(result).toMatchObject({ error: expect.stringContaining('storage write failed') });
    expect(result.isRefusal).toBeUndefined();
  });

  it('evicts a refusal in an object-shaped choices field', async () => {
    const prompt = randomUUID();
    const choice = refusals[0].choice;
    for (const choices of [{ 0: choice }, [choice]]) {
      vi.mocked(globalThis.fetch).mockResolvedValueOnce(
        Response.json({ choices, usage }, { headers }),
      );
    }
    expect((await provider.callApi(prompt)).error).toContain('Malformed response');
    expect(await provider.callApi(prompt)).toMatchObject({ isRefusal: true, cached: false });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('still cancels ordinary output while cache publication is pending', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [
            { message: { role: 'assistant', content: 'Ordinary output' }, finish_reason: 'stop' },
          ],
          usage,
        }),
        { status: 200, headers },
      ),
    );
    const publication = holdPublication();
    const prepared = createDeferred<void>();
    const controller = new AbortController();
    const outcome = provider.callApi(randomUUID(), undefined, {
      abortSignal: controller.signal,
      onResponseHeaders: () => prepared.resolve(),
    });
    const rejected = expect(outcome).rejects.toMatchObject({
      name: 'AbortError',
      message: 'cancel ordinary output',
    });
    await Promise.all([publication.started, prepared.promise]);
    controller.abort(new DOMException('cancel ordinary output', 'AbortError'));
    await rejected;
    expect(globalThis.fetch).toHaveBeenCalledOnce();
  });

  it.each(['shared', 'direct abort', 'scheduled abort'])(
    'preserves observer errors and billing for %s',
    async (mode) => {
      const cancel = mode !== 'shared';
      vi.mocked(globalThis.fetch).mockResolvedValueOnce(
        Response.json({ choices: [refusals[0].choice], usage }, { headers }),
      );
      const publication = holdPublication();
      const controller = new AbortController();
      const reason = new DOMException('synthetic observer failure', 'AbortError');
      const onHeaders = () => {
        if (cancel) {
          controller.abort(reason);
        }
        throw reason;
      };
      const observer =
        mode === 'direct abort'
          ? onHeaders
          : observers.composeResponseHeadersObservers(
              observers.createResponseHeadersObserver({}, () => true),
              onHeaders,
            );
      const prompt = randomUUID();
      const origin = provider.callApi(prompt, undefined, {
        abortSignal: controller.signal,
        onResponseHeaders: observer,
      });
      const joined = cancel
        ? undefined
        : provider.callApi(prompt, undefined, { abortSignal: controller.signal });
      const result = await origin;
      expect(result).toMatchObject({
        cached: false,
        cost: usage.cost,
        tokenUsage: { numRequests: 1 },
      });
      expect(result.error).toContain('synthetic observer failure');
      expect(result.isRefusal).toBeUndefined();
      expect(observers.isResponseHeadersObserverErrorResponse(result)).toBe(true);
      expect(globalThis.fetch).toHaveBeenCalledOnce();
      publication.release();
      if (joined) {
        expect(await joined).toMatchObject({
          cached: true,
          isRefusal: true,
          tokenUsage: { numRequests: 0 },
        });
      }
    },
  );
});

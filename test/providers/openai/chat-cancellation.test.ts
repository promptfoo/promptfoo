import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCache } from '../../../src/cache';
import logger from '../../../src/logger';
import { loadApiProvider } from '../../../src/providers';
import { OpenAiChatCompletionProvider } from '../../../src/providers/openai/chat';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import { withCompletedCache, withoutCache } from './shared';
import type { MockInstance } from 'vitest';

const native = 'openai:chat:gpt-4o';
const xai = 'xai:grok-4';
const response = () => Response.json({ choices: [{ message: { content: 'Ready' } }] });

function provider(maxRetries = 0) {
  return new OpenAiChatCompletionProvider('fixture', { config: { apiKey: 'key', maxRetries } });
}

function load(id: string) {
  return loadApiProvider(id, { options: { config: { apiKey: 'key', maxRetries: 0 } } });
}

function withEffort(reasoning_effort: () => string) {
  return { vars: {}, prompt: { raw: 'fixture', label: 'fixture', config: { reasoning_effort } } };
}

let fetch: MockInstance<typeof globalThis.fetch>;

function holdFetch() {
  const started = createDeferred<AbortSignal>();
  const result = createDeferred<Response>();
  fetch.mockImplementationOnce((_url, request) => {
    const signal = request!.signal!;
    signal.addEventListener('abort', () => result.reject(signal.reason), { once: true });
    started.resolve(signal);
    return result.promise;
  });
  return { started: started.promise, resolve: result.resolve };
}

aroundEach(withoutCache);
beforeEach(() => {
  fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
  vi.spyOn(logger, 'error').mockImplementation(() => logger);
  return mockProcessEnv();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('OpenAI-compatible Chat transport cancellation', () => {
  it('rejects a pre-aborted caller before preparation or dispatch', async () => {
    const signal = AbortSignal.abort();
    const target = await load('openai:chat:o3');
    const prepare = vi.fn(() => 'low');
    await expect(
      target.callApi('fixture', withEffort(prepare), { abortSignal: signal }),
    ).rejects.toBe(signal.reason);
    expect(prepare).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [native, new Error('Stop fetch')],
    [xai, new Error('Stop fetch')],
    [xai, new DOMException('Stop fetch', 'AbortError')],
    [xai, 'Stop fetch'],
  ] as const)('%s cancels the live fetch and preserves reason %s', async (id, reason) => {
    const held = holdFetch();
    const target = await load(id);
    const controller = new AbortController();
    const pending = target.callApi('fixture', undefined, { abortSignal: controller.signal });
    const signal = await held.started;
    controller.abort(reason);
    expect(signal.aborted).toBe(true);
    if (reason instanceof DOMException) {
      await expect(pending).rejects.toBe(reason);
    } else {
      await expect(pending).rejects.toMatchObject({
        name: 'AbortError',
        message: 'Stop fetch',
        cause: reason,
      });
    }
    expect(fetch).toHaveBeenCalledOnce();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('cancels an Envoy request sent to the normalized URL with its own model and key', async () => {
    mockProcessEnv({
      ENVOY_API_BASE_URL: 'https://gateway.fixture.test',
      CHAT_FIXTURE_KEY: 'named-key',
      OPENAI_API_KEY: 'unrelated-key',
    });
    const held = holdFetch();
    const target = await loadApiProvider('envoy:team/served-model:revision-1', {
      options: { config: { apiKeyEnvar: 'CHAT_FIXTURE_KEY', maxRetries: 0 } },
    });
    const controller = new AbortController();
    const pending = target.callApi('fixture', undefined, { abortSignal: controller.signal });
    const signal = await held.started;
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    const [url, options] = fetch.mock.calls[0];
    expect(String(url)).toBe('https://gateway.fixture.test/v1/chat/completions');
    expect(new Headers(options!.headers).get('authorization')).toBe('Bearer named-key');
    expect(JSON.parse(options!.body as string).model).toBe('team/served-model:revision-1');
    expect(signal.aborted).toBe(true);
  });

  it('cancels a body read and does not retry the POST', async () => {
    const reading = createDeferred<void>();
    const cause = 'Stop body read';
    fetch.mockImplementationOnce(async (_url, options) => {
      const signal = options!.signal!;
      return new Response(
        new ReadableStream(
          {
            start(stream) {
              signal.addEventListener('abort', () => stream.error(signal.reason), { once: true });
            },
            pull() {
              reading.resolve();
            },
          },
          { highWaterMark: 0 },
        ),
      );
    });
    const controller = new AbortController();
    const pending = provider(2).callApi('fixture', undefined, { abortSignal: controller.signal });
    await reading.promise;
    controller.abort(cause);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError', cause });
    expect(fetch).toHaveBeenCalledOnce();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('reports an independent body error even when cancellation has the same message', async () => {
    const controller = new AbortController();
    fetch.mockResolvedValueOnce(
      new Response(
        new ReadableStream(
          {
            pull(stream) {
              controller.abort(new Error('Body failed'));
              stream.error(new Error('Body failed'));
            },
          },
          { highWaterMark: 0 },
        ),
      ),
    );
    const result = await provider().callApi('fixture', undefined, {
      abortSignal: controller.signal,
    });
    expect(result.error).toContain('Body failed');
    expect(result.metadata?.http).toMatchObject({ status: 0, statusText: 'Error' });
    expect(logger.error).toHaveBeenCalled();
  });

  it.each(['network', 'retry-after'])('stops during %s backoff', async (kind) => {
    vi.useFakeTimers();
    if (kind === 'network') {
      fetch.mockRejectedValueOnce(new Error('Temporary failure'));
    } else {
      fetch.mockResolvedValueOnce(
        Response.json({}, { status: 429, headers: { 'retry-after': '60' } }),
      );
    }
    const controller = new AbortController();
    const pending = provider(2).callApi('fixture', undefined, { abortSignal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledOnce();
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('returns a network failure to an uncancelled caller', async () => {
    fetch.mockRejectedValueOnce(new Error('Offline'));
    const result = await provider().callApi('fixture');
    expect(result.error).toContain('Offline');
    expect(result.metadata?.http).toMatchObject({ status: 0, statusText: 'Error' });
    expect(logger.error).toHaveBeenCalled();
  });

  it.each([
    ['AbortError', false],
    ['AbortException', false],
    ['Error', true],
  ] as const)(
    'preserves an independent xAI effort callback %s (cancelled=%s)',
    async (name, cancelled) => {
      const target = await load(xai);
      const controller = new AbortController();
      const context = withEffort(() => {
        if (cancelled) {
          controller.abort(new Error('Preparation failed'));
        }
        throw Object.assign(new Error('Preparation failed'), { name });
      });
      const options = cancelled ? { abortSignal: controller.signal } : undefined;
      const result = await target.callApi('fixture', context, options);
      expect(result.error).toContain('x.ai API error: Preparation failed');
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});

describe('Chat cache cancellation', () => {
  it.each(['AbortError', 'AbortException'])(
    'returns a cache-local %s without caller cancellation',
    async (name) => {
      vi.spyOn(getCache(), 'get').mockRejectedValueOnce(
        Object.assign(new Error('Cache failed'), { name }),
      );
      await withCompletedCache(async () => {
        const result = await provider().callApi('fixture');
        expect(result).toMatchObject({
          error: 'API call error: ' + name + ': Cache failed',
          metadata: { http: { status: 0, statusText: 'Error' } },
        });
        expect(fetch).not.toHaveBeenCalled();
      });
    },
  );

  it('preserves the cached answer across cancellation before and during retrieval', async () => {
    const backing = getCache();
    await withCompletedCache(async () => {
      const target = provider();
      fetch.mockResolvedValueOnce(response());
      expect(await target.callApi('same')).toMatchObject({ output: 'Ready', cached: false });
      const cancelled = AbortSignal.abort();
      await expect(target.callApi('same', undefined, { abortSignal: cancelled })).rejects.toBe(
        cancelled.reason,
      );

      const controller = new AbortController();
      const get = backing.get.bind(backing);
      vi.spyOn(backing, 'get').mockImplementationOnce(async (key) => {
        const value = await get(key);
        expect(value).toBeDefined();
        controller.abort();
        return value;
      });
      const pending = target.callApi('same', undefined, { abortSignal: controller.signal });
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(await target.callApi('same')).toMatchObject({ output: 'Ready', cached: true });
      expect(fetch).toHaveBeenCalledOnce();
      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  it.each([true, false])(
    'isolates in-flight cancellation from a survivor (signaled: %s)',
    async (signaled) =>
      withCompletedCache(async () => {
        const first = holdFetch();
        const second = holdFetch();
        const controller = new AbortController();
        const target = provider();
        const cancelled = target.callApi('same', undefined, { abortSignal: controller.signal });
        const firstSignal = await first.started;
        const signal = signaled ? new AbortController().signal : undefined;
        const survivor = target.callApi('same', undefined, { abortSignal: signal });
        const secondSignal = await second.started;
        controller.abort();
        second.resolve(response());
        await expect(cancelled).rejects.toBe(controller.signal.reason);
        expect(await survivor).toMatchObject({ output: 'Ready', cached: false });
        expect(firstSignal.aborted).toBe(true);
        expect(secondSignal.aborted).toBe(false);
        expect(await target.callApi('same')).toMatchObject({ output: 'Ready', cached: true });
        expect(fetch).toHaveBeenCalledTimes(2);
      }),
  );
});

describe('Chat quota handling in the real transport', () => {
  it.each([native, 'openrouter:fixture/model'])(
    'suppresses scheduling headers on a 200 quota error from %s',
    async (id) => {
      const target = await load(id);
      const headers = {
        'x-ratelimit-remaining-requests': '1',
        'x-ratelimit-reset-requests': '60s',
      };
      const onResponseHeaders = vi.fn();
      fetch.mockResolvedValueOnce(
        Response.json(
          { error: { code: 'billing_hard_limit_reached', message: 'Quota' } },
          { headers },
        ),
      );
      expect((await target.callApi('fixture', undefined, { onResponseHeaders })).error).toContain(
        'Quota',
      );
      expect(onResponseHeaders).not.toHaveBeenCalled();
      fetch.mockResolvedValueOnce(
        Response.json({ choices: [{ message: { content: 'Ready' } }] }, { headers }),
      );
      await target.callApi('live', undefined, { onResponseHeaders });
      expect(onResponseHeaders).toHaveBeenCalledWith(expect.objectContaining(headers));
    },
  );

  it('reports a 429 quota error without retrying', async () => {
    fetch.mockResolvedValueOnce(
      Response.json(
        { error: { code: 'insufficient_quota', message: 'Exhausted' } },
        { status: 429 },
      ),
    );
    const result = await provider(3).callApi('fixture');
    expect(result.error).toContain('Quota exceeded');
    expect(result.error).toContain('insufficient_quota');
    expect(result.error).toContain('Retries will not help');
    expect(result.metadata).toMatchObject({ rateLimitKind: 'quota', http: { status: 429 } });
    expect(fetch).toHaveBeenCalledOnce();
  });
});

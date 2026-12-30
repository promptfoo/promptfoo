import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import logger from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { createDeferred, mockProcessEnv } from '../util/utils';
import { withCompletedCache, withoutCache } from './openai/shared';

import type { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';

const payload = {
  choices: [{ message: { role: 'assistant', content: 'fixture output' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5, cost: 0.125, is_byok: true },
};

describe.each([
  ['openrouter', 'fixture/model', 'https://openrouter.ai/api/v1/chat/completions'],
  [
    'snowflake',
    'fixture-model',
    'https://account.snowflakecomputing.com/api/v2/cortex/inference:complete',
  ],
])('%s direct calls', (vendor, model, url) => {
  let target: OpenAiChatCompletionProvider;
  let controller: AbortController;
  const call = () => target.callApi('fixture', undefined, { abortSignal: controller.signal });

  aroundEach(withoutCache);
  beforeEach(async () => {
    const restore = mockProcessEnv({
      OPENROUTER_API_KEY: 'openrouter-key',
      SNOWFLAKE_ACCOUNT_IDENTIFIER: 'account',
      SNOWFLAKE_API_KEY: 'snowflake-key',
    });
    controller = new AbortController();
    target = (await loadApiProvider(vendor + ':' + model)) as OpenAiChatCompletionProvider;
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'));
    return restore;
  });
  afterEach(async () => {
    await target.cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('rejects a pre-aborted caller before preparing a request', async () => {
    const prepare = vi.spyOn(target, 'getOpenAiBody');
    controller.abort('cancelled');
    await expect(call()).rejects.toMatchObject({ name: 'AbortError', cause: 'cancelled' });
    expect(prepare).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects cancellation after body preparation before dispatch', async () => {
    const body = await target.getOpenAiBody('fixture');
    const preparation = createDeferred<typeof body>();
    vi.spyOn(target, 'getOpenAiBody').mockReturnValueOnce(preparation.promise);
    const pending = call();
    const abort = preparation.promise.then(() => controller.abort());
    preparation.resolve(body);
    await abort;
    await expect(pending).rejects.toBe(controller.signal.reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([new Error('cancel fetch'), 'cancel fetch'])(
    'aborts the transport and preserves a custom reason %s',
    async (reason) => {
      let transport: AbortSignal | null | undefined;
      vi.mocked(fetch).mockImplementationOnce(async (_url, options) => {
        transport = options?.signal;
        controller.abort(reason);
        throw transport?.reason;
      });
      const error = vi.spyOn(logger, 'error');
      await expect(call()).rejects.toMatchObject({ name: 'AbortError', cause: reason });
      expect(transport?.aborted).toBe(true);
      expect(fetch).toHaveBeenCalledOnce();
      expect(error).not.toHaveBeenCalled();
    },
  );

  it('honors cancellation from the successful response header observer', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(payload));
    const reason = new DOMException('stop after preparation', 'AbortError');
    await expect(
      target.callApi('fixture', undefined, {
        abortSignal: controller.signal,
        onResponseHeaders: () => controller.abort(reason),
      }),
    ).rejects.toBe(reason);
  });

  it('leaves the completed response reusable after a cancelled cache read', async () => {
    const backing = await cache.withCacheEnabled(true, async () => cache.getCache());
    await withCompletedCache(async () => {
      const ask = (abortSignal?: AbortSignal) =>
        target.callApi('fixture', undefined, { includeLogProbs: true, abortSignal });
      vi.mocked(fetch).mockResolvedValueOnce(Response.json(payload));
      const result = await ask();
      expect(result).toMatchObject({
        output: 'fixture output',
        tokenUsage: { total: 5 },
        finishReason: 'stop',
        cached: false,
      });
      const [endpoint, options] = vi.mocked(fetch).mock.calls[0];
      expect(String(endpoint)).toBe(url);
      expect(new Headers(options!.headers).get('authorization')).toBe('Bearer ' + vendor + '-key');
      expect(JSON.parse(options!.body as string)).toMatchObject({ model, logprobs: true });
      if (vendor === 'openrouter') {
        expect(result.cost).toBeUndefined();
        expect(result.metadata).toMatchObject({
          openrouter: { accountCharge: 0.125, isByok: true },
        });
      }

      const get = backing.get.bind(backing);
      vi.spyOn(backing, 'get').mockImplementationOnce(async (key) => {
        const value = await get(key);
        expect(value).toBeDefined();
        controller.abort();
        return value;
      });
      await expect(ask(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
      await expect(ask()).resolves.toMatchObject({ cached: true, output: 'fixture output' });
      expect(fetch).toHaveBeenCalledOnce();
    });
  });

  it.each(['network', 'retry-after'])('stops during %s backoff', async (kind) => {
    vi.useFakeTimers();
    if (kind === 'network') {
      vi.mocked(fetch).mockRejectedValueOnce(new Error('temporary failure'));
    } else {
      vi.mocked(fetch).mockResolvedValueOnce(
        Response.json({}, { status: 429, headers: { 'retry-after': '60' } }),
      );
    }
    const pending = call();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledOnce();
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(['Error', 'AbortError', 'AbortException'])(
    'returns an independent transport %s without a caller signal',
    async (name) => {
      const failure = Object.assign(new Error('unrelated failure'), { name });
      vi.mocked(fetch).mockRejectedValueOnce(failure);
      const result = await withFetchRetryContext(0, () => target.callApi('fixture'));
      expect(result.error).toContain(String(failure));
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it('preserves an independent failure despite an identically worded cancellation', async () => {
    vi.spyOn(cache, 'fetchWithCache').mockImplementationOnce(async () => {
      controller.abort(new Error('same message'));
      throw new Error('same message');
    });
    await expect(call()).resolves.toEqual({ error: 'API call error: Error: same message' });
  });
});

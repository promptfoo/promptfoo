import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache, withCacheEnabled, withCacheNamespace } from '../../src/cache';
import { loadApiProvider } from '../../src/providers';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { getRateLimitKey } from '../../src/scheduler/rateLimitKey';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { createDeferred } from '../util/utils';

import type { ApiProvider } from '../../src/types/providers';

const gateway = 'https://shared.fixture.test';
const generation = {
  seed: 1,
  max_tokens: 32,
  temperature: 0,
  top_p: 1,
  presence_penalty: 0,
  frequency_penalty: 0,
};
const config = { apiBaseUrl: gateway, apiKey: 'fixture', maxRetries: 0, ...generation };
const reason = Object.freeze(new DOMException('stop after companion response', 'AbortError'));
const headers = {
  'content-type': 'application/json',
  'x-request-id': 'shared',
  'ratelimit-limit': '100',
  'ratelimit-remaining': '1',
};
const failure = { error: { message: 'failed', type: 'upstream', code: 'E_FIXTURE' } };
const emptyChoices = { ...failure, choices: [] };
const diagnostic = `API error: failed, Type: upstream, Code: E_FIXTURE\n\n${JSON.stringify(emptyChoices, null, 2)}`;
const success = {
  choices: [{ message: { role: 'assistant', content: 'live' } }],
  usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
};

function json(payload: unknown, status = 200) {
  return Response.json(payload, {
    status,
    statusText: status === 200 ? 'OK' : 'Service Unavailable',
    headers,
  });
}

// An ordinary cache consumer starts the identical POST before the Snowflake provider joins.
function cortexRequest(signal: AbortSignal, ready: () => void) {
  return fetchWithCache(
    `${gateway}/api/v2/cortex/inference:complete`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fixture' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        messages: [{ role: 'user', content: 'hello' }],
        ...generation,
      }),
      signal,
    },
    undefined,
    'json',
    false,
    0,
    ready,
  );
}

describe.each(['openrouter:gpt-4o-mini', 'snowflake:claude-sonnet-4-6'])(
  '%s joining an in-flight request',
  (id) => {
    const router = id.startsWith('openrouter');
    const providers: ApiProvider[] = [];
    let provider: ApiProvider;
    let companion: (ready: () => void) => Promise<unknown>;
    let caller: AbortController;
    let registry: RateLimitRegistry;
    let namespace: string;
    const warning = vi.fn();

    async function load(name: string) {
      const raw = await loadApiProvider(name, { options: { config } });
      providers.push(raw);
      return wrapProviderWithRateLimiting(raw, registry);
    }

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.stubEnv('OPENAI_ORGANIZATION', undefined);
      vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
      vi.stubEnv('PROMPTFOO_RETRY_5XX', 'false');
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
      caller = new AbortController();
      registry = new RateLimitRegistry({ maxConcurrency: 1 });
      registry.on('ratelimit:warning', warning);
      namespace = randomUUID();
      provider = await load(id);
      if (router) {
        const chat = await load('openai:chat:gpt-4o-mini');
        const key = getRateLimitKey(chat);
        companion = (ready) => {
          registry.on('ratelimit:warning', (event) => {
            if (event.rateLimitKey === key) {
              ready();
            }
          });
          return chat.callApi('hello', undefined, { abortSignal: caller.signal });
        };
      } else {
        companion = (ready) => cortexRequest(caller.signal, ready);
      }
    });

    afterEach(async () => {
      registry.dispose();
      for (const raw of providers.splice(0)) {
        await raw.cleanup?.();
      }
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    function cached<T>(run: () => Promise<T>) {
      return withCacheNamespace(namespace, () => withCacheEnabled(true, run));
    }

    function call(signal?: AbortSignal) {
      return cached(() => provider.callApi('hello', undefined, { abortSignal: signal }));
    }

    function abortOnReady() {
      queueMicrotask(() => caller.abort(reason));
    }

    async function share(response: Response, ready = abortOnReady) {
      const transport = createDeferred<Response>();
      vi.mocked(fetch).mockReturnValueOnce(transport.promise);
      const leader = cached(() => companion(ready));
      await setImmediate();
      expect(fetch).toHaveBeenCalledOnce();
      const joined = call(caller.signal);
      const finished = Promise.allSettled([leader, joined]);
      await setImmediate();
      transport.resolve(response);
      await finished;
      expect(fetch).toHaveBeenCalledOnce();
      const pools = Object.values(registry.getMetrics());
      expect(pools).toHaveLength(router ? 2 : 1);
      for (const pool of pools) {
        expect(pool).toMatchObject({
          activeRequests: 0,
          queueDepth: 0,
          totalRequests: 1,
          retriedRequests: 0,
          rateLimitHits: 0,
        });
      }
      expect(vi.getTimerCount()).toBe(0);
      return { leader, joined };
    }

    it.each([false, true])(
      'preserves both diagnostics and refetches the same prompt (cancel after preparation=%s)',
      async (cancel) => {
        const { leader, joined } = await share(json(emptyChoices), cancel ? abortOnReady : vi.fn());
        expect(caller.signal.aborted).toBe(cancel);
        await expect(joined).resolves.toEqual({ error: diagnostic });
        await expect(leader).resolves.toMatchObject(
          router
            ? { error: diagnostic, metadata: { http: { status: 200, statusText: 'OK', headers } } }
            : { data: emptyChoices, cached: false, headers, status: 200 },
        );
        expect(warning).toHaveBeenCalledTimes(router ? 2 : 1);
        for (const key of Object.keys(registry.getMetrics())) {
          expect(warning).toHaveBeenCalledWith(expect.objectContaining({ rateLimitKey: key }));
        }

        vi.mocked(fetch).mockResolvedValueOnce(json(success));
        const signal = cancel ? undefined : caller.signal;
        await expect(call(signal)).resolves.toMatchObject({ output: 'live', cached: false });
        expect(fetch).toHaveBeenCalledTimes(2);
      },
    );

    it('retains a completed HTTP failure after the companion triggers cancellation', async () => {
      const { joined, leader } = await share(json(failure, 503));
      const error = `API error: 503 Service Unavailable\n${JSON.stringify(failure)}`;
      const metadata = { http: { status: 503, statusText: 'Service Unavailable', headers } };
      expect(caller.signal.aborted).toBe(true);
      await expect(joined).resolves.toEqual(router ? { error, metadata } : { error });
      await expect(leader).resolves.toMatchObject(
        router ? { error, metadata } : { data: failure, status: 503, headers },
      );
    });

    it.each([
      { name: 'text with an incidental error', payload: { ...success, ...failure } },
      { name: 'a malformed diagnostic', payload: { error: { message: 42 } } },
    ])('honors the companion’s cancellation for $name', async ({ payload }) => {
      const { joined } = await share(json(payload));
      await expect(joined).rejects.toBe(reason);
    });

    it('cancels delivery of a shared success and leaves the stored output reusable', async () => {
      const { joined } = await share(json(success));
      await expect(joined).rejects.toBe(reason);
      await expect(call()).resolves.toMatchObject({
        output: 'live',
        cached: true,
      });
      expect(fetch).toHaveBeenCalledOnce();
    });

    if (!router) {
      it.each(['different prompt', 'disabled cache'])(
        'dispatches an independent POST (%s)',
        async (boundary) => {
          const transport = createDeferred<Response>();
          vi.mocked(fetch)
            .mockReturnValueOnce(transport.promise)
            .mockResolvedValueOnce(json(success));
          const first = cached(() => cortexRequest(caller.signal, vi.fn()));
          await setImmediate();
          expect(fetch).toHaveBeenCalledOnce();
          const prompt = boundary === 'different prompt' ? 'different' : 'hello';
          const second = withCacheNamespace(namespace, () =>
            withCacheEnabled(boundary !== 'disabled cache', () =>
              provider.callApi(prompt, undefined, { abortSignal: caller.signal }),
            ),
          );
          await setImmediate();
          transport.resolve(json(failure));
          await expect(first).resolves.toMatchObject({ data: failure });
          await expect(second).resolves.toMatchObject({ output: 'live' });
          expect(fetch).toHaveBeenCalledTimes(2);
          const body = JSON.parse(String(vi.mocked(fetch).mock.calls[1][1]?.body));
          expect(body.messages).toEqual([{ role: 'user', content: prompt }]);
        },
      );

      it('cancels a Snowflake refusal with an incidental error', async () => {
        const choices = [{ message: { role: 'assistant', content: null, refusal: 'declined' } }];
        const { joined } = await share(json({ ...failure, choices }));
        await expect(joined).rejects.toBe(reason);
      });
    }

    it('cancels both callers before a shared body is complete', async () => {
      const reading = createDeferred<void>();
      const body = new ReadableStream(
        {
          start(stream) {
            stream.enqueue(Buffer.from('{"error":'));
          },
          pull(stream) {
            const signal = vi.mocked(fetch).mock.calls[0][1]!.signal!;
            signal.addEventListener('abort', () => stream.error(signal.reason), { once: true });
            reading.resolve();
          },
        },
        { highWaterMark: 0 },
      );
      const ready = vi.fn();
      const outcomes = share(new Response(body, { headers }), ready);
      await reading.promise;
      caller.abort(reason);
      const { leader, joined } = await outcomes;
      await expect(leader).rejects.toBe(reason);
      await expect(joined).rejects.toBe(reason);
      expect(ready).not.toHaveBeenCalled();
      expect(warning).not.toHaveBeenCalled();
    });
  },
);

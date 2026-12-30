import { randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { fetchWithCache, withCacheEnabled, withCacheNamespace } from '../../src/cache';
import { matchesLlmRubric } from '../../src/matchers/llmGrading';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { fetchWithRetries } from '../../src/util/fetch/index';
import { loadChat } from '../providers/chatFixture';
import { mockHttp } from '../providers/mockHttp';
import { createDeferred } from '../util/utils';

import type { ApiProvider } from '../../src/types/providers';

const apiBaseUrl = 'https://chat.fixture.test/v1';
const headers = {
  'content-type': 'application/json',
  'retry-after': '2',
  'ratelimit-limit': '10',
  'ratelimit-remaining': '0',
};
const reason = Object.freeze(new DOMException('cancel A', 'AbortError'));
const stopped = Object.freeze(Object.assign(new Error('caller stopped'), { name: 'AbortError' }));
const start = Date.UTC(2025, 0, 1);
const http = mockHttp('OPENAI_');
type Dispatch = [ms: number, prompt: string];
let sent: Dispatch[];
let responses: Array<Response | Promise<Response>>;
let owner: AbortController;
let namespace: string;

function success(output: string, headers?: Record<string, string>) {
  return Response.json(
    { choices: [{ message: { role: 'assistant', content: output } }] },
    { headers },
  );
}

function limited(responseHeaders: Record<string, string> = headers, code = 'rate_limit_exceeded') {
  return Response.json(
    { error: { code, message: 'throttled' } },
    { status: 429, statusText: 'Too Many Requests', headers: responseHeaders },
  );
}

const exhausted = {
  'x-ratelimit-remaining-requests': '0',
  'x-ratelimit-reset-requests': '2s',
};

function headerLimit() {
  return Response.json({ error: { message: 'throttled' } }, { status: 403, headers: exhausted });
}

beforeEach(() => {
  vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
  vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
  owner = new AbortController();
  namespace = randomUUID();
  vi.useFakeTimers({ now: start });
  // Make the fetch retry's jitter 500ms longer than the pool's hold.
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  sent = [];
  responses = [];
  http.mockImplementation(async (request) => {
    const at = Date.now() - start;
    const response = responses.shift();
    const prompt =
      request.method === 'GET' ? request.url : (await request.json()).messages[0].content;
    sent.push([at, prompt]);
    return response ?? success('answer ' + prompt);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function createRegistry(maxConcurrency = 1) {
  const registry = new RateLimitRegistry({ maxConcurrency });
  onTestFinished(() => registry.dispose());
  return registry;
}

function load(config: Record<string, unknown> = {}) {
  return loadChat({ apiBaseUrl, apiKey: 'fixture', maxRetries: 1, ...config });
}

function bypass(provider: ApiProvider, registry = createRegistry()) {
  const wrapped = wrapProviderWithRateLimiting(provider, registry);
  const call = (prompt: string, abortSignal?: AbortSignal) =>
    withCacheEnabled(false, () => wrapped.callApi(prompt, undefined, { abortSignal }));
  return { call, registry };
}

function consumer(provider: ApiProvider, { maxConcurrency = 1, cache = true } = {}) {
  const registry = createRegistry(maxConcurrency);
  const wrapped = wrapProviderWithRateLimiting(provider, registry);
  const observed = vi.fn();
  const learned = vi.fn();
  registry.on('ratelimit:learned', learned);
  const call = (prompt: string, abortSignal?: AbortSignal) =>
    withCacheNamespace(namespace, () =>
      withCacheEnabled(cache, () =>
        wrapped.callApi(prompt, undefined, { abortSignal, onResponseHeaders: observed }),
      ),
    );
  return { call, registry, observed, learned };
}

function expectSent(...expected: Dispatch[]) {
  expect(sent).toEqual(expected);
}

function advanceTo(ms: number) {
  return vi.advanceTimersByTimeAsync(start + ms - Date.now());
}

async function cancel(reason: Error, ...pending: Promise<unknown>[]) {
  owner.abort(reason);
  await Promise.all(pending.map((call) => expect(call).rejects.toBe(reason)));
  expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0);
}

function expectPool(registry: RateLimitRegistry, metrics: object) {
  expect(Object.values(registry.getMetrics())).toMatchObject([metrics]);
}

function expectIdle(registry: RateLimitRegistry, completed: number, failed: number) {
  expectPool(registry, {
    activeRequests: 0,
    queueDepth: 0,
    totalRequests: completed + failed,
    retriedRequests: 0,
    completedRequests: completed,
    failedRequests: failed,
  });
  expect(vi.getTimerCount()).toBe(0);
}

describe('Chat fetch backoff and queued requests', () => {
  it.each([
    { provider: 'openai:chat:gpt-4o-mini', kind: 'choice' },
    { provider: 'openai:chat:gpt-4o-mini', kind: 'top-level' },
    { provider: 'openrouter:fixture', kind: 'choice' },
    { provider: 'openrouter:fixture', kind: 'top-level' },
    { provider: 'openrouter:fixture', kind: 'bare 429 choice' },
    { provider: 'openrouter:fixture', kind: 'numeric 429 top-level' },
    { provider: 'openai:chat:gpt-4o-mini', kind: 'string 429 top-level' },
    {
      provider: 'openai:chat:gpt-4o-mini',
      kind: 'named code top-level',
      error: { code: 'rate_limit_exceeded', message: 'Too many requests' },
    },
    {
      provider: 'openrouter:fixture',
      kind: 'named code choice',
      error: { code: 'rate_limit_error', message: 'Slow down' },
    },
    {
      provider: 'openrouter:fixture',
      kind: 'named error type top-level',
      error: { metadata: { error_type: 'too_many_requests' }, message: 'Slow down' },
    },
    {
      provider: 'openrouter:fixture',
      kind: 'named type top-level',
      error: { type: 'rate_limit_error', message: 'Slow down' },
    },
    {
      provider: 'openrouter:fixture',
      kind: 'named upstream code top-level',
      error: { metadata: { provider_code: 'too_many_requests' }, message: 'Slow down' },
    },
  ])(
    'waits for Retry-After before granting a slot on $provider ($kind error)',
    async ({ provider, kind, error: suppliedError }) => {
      const target = await loadChat({ apiBaseUrl, apiKey: 'fixture', maxRetries: 0 }, provider);
      const { call, registry } = bypass(target, createRegistry(2));
      const companion = createDeferred<Response>();
      responses.push(
        success('answer A', {
          'x-ratelimit-remaining-tokens': '0',
          'x-ratelimit-reset-tokens': '1h',
        }),
        companion.promise,
      );
      const observer = vi.fn();
      const first = call('A');
      const wrapped = wrapProviderWithRateLimiting(target, registry);
      const second = withCacheEnabled(false, () =>
        wrapped.callApi('B', undefined, { onResponseHeaders: observer }),
      );
      const queued = call('C');
      await first;
      await advanceTo(150);
      expectSent([0, 'A'], [0, 'B']);
      expectPool(registry, { activeRequests: 1, queueDepth: 1 });

      // The restored token balance must not wake C before B's error is classified.
      const error = suppliedError ?? {
        code: kind.startsWith('string') ? '429' : 429,
        message: 'Slow down',
        ...(kind.includes('429') ? {} : { metadata: { error_type: 'rate_limit_exceeded' } }),
      };
      const body = kind.endsWith('top-level')
        ? { error }
        : { choices: [{ finish_reason: 'error', error }] };
      companion.resolve(
        Response.json(body, {
          headers: {
            'x-ratelimit-remaining-tokens': '20',
            'retry-after': '60',
            'set-cookie': 'session=private',
          },
        }),
      );
      const result = await second;
      expect(result.metadata?.rateLimitKind).toBe('rate_limit');
      if (provider.startsWith('openrouter:') && kind.endsWith('top-level')) {
        expect(JSON.stringify(result)).not.toContain('session=private');
      }
      expect(observer).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ 'retry-after': '60' }),
      );
      await advanceTo(60_149);
      expectSent([0, 'A'], [0, 'B']);
      expectPool(registry, { queueDepth: 1, rateLimitHits: 1 });
      await advanceTo(60_150);
      expectSent([0, 'A'], [0, 'B'], [60_150, 'C']);
      await expect(queued).resolves.toMatchObject({ output: 'answer C' });
    },
  );

  it.each(['openrouter:fixture', 'openai:chat:gpt-4o-mini'])(
    'does not retry competing choices or permanent errors with a throttle code on %s',
    async (id) => {
      const target = await loadChat({ apiBaseUrl, apiKey: 'fixture', maxRetries: 1 }, id);
      const { call } = bypass(target);
      const error = { code: 'rate_limit_exceeded', message: 'Slow down' };
      responses.push(
        Response.json({
          choices: [{ message: { role: 'assistant', content: 'answer' } }],
          error,
        }),
        Response.json({
          error: { ...error, metadata: { error_type: 'authentication' } },
        }),
        Response.json({
          error: { ...error, type: 'billing_hard_limit_reached' },
        }),
      );
      expect((await call('A')).metadata?.rateLimitKind).toBeUndefined();
      expect((await call('B')).metadata?.rateLimitKind).toBeUndefined();
      expect((await call('C')).metadata?.rateLimitKind).toBe('quota');
      expect(sent.map(([, prompt]) => prompt)).toEqual(['A', 'B', 'C']);
    },
  );

  it.each(['openrouter:fixture', 'openai:chat:gpt-4o-mini'])(
    'never retries a billing refusal disguised as a transient throttle on %s',
    async (id) => {
      const target = await loadChat({ apiBaseUrl, apiKey: 'fixture', maxRetries: 1 }, id);
      const { call } = bypass(target);
      responses.push(
        Response.json({
          error: {
            type: 'billing_hard_limit_reached',
            code: 429,
            message: 'Quota exceeded: billing limit',
            metadata: { error_type: 'rate_limit_exceeded' },
          },
        }),
        Response.json({
          error: {
            code: 'credit_balance_exhausted',
            message: 'Rate limit exceeded',
            metadata: { provider_code: '429', error_type: 'rate_limit_exceeded' },
          },
        }),
      );
      for (const prompt of ['A', 'B']) {
        const pending = call(prompt);
        await vi.advanceTimersByTimeAsync(65_000);
        expect((await pending).metadata?.rateLimitKind).toBe('quota');
      }
      expect(sent.map(([, prompt]) => prompt)).toEqual(['A', 'B']);
    },
  );

  const variants = [
    { name: '429 Retry-After', response: () => limited({ 'retry-after': '2' }) },
    { name: '403 exhausted requests', response: headerLimit },
  ];

  it.each(variants)(
    'dispatches B at the server deadline when A cancels during $name',
    async ({ response }) => {
      const { call, registry } = bypass(await load());
      responses.push(response());
      const first = call('A', owner.signal);
      await advanceTo(500);
      const second = call('B');
      expectPool(registry, { activeRequests: 1, queueDepth: 1 });
      await cancel(reason, first);
      expectPool(registry, { activeRequests: 0, queueDepth: 1 });
      await advanceTo(2000);
      expectSent([0, 'A'], [2000, 'B']);
      await expect(second).resolves.toMatchObject({ output: 'answer B' });
      expectIdle(registry, 1, 1);
    },
  );

  it.each(variants)('keeps A in its slot through a live $name retry', async ({ response }) => {
    const { call, registry } = bypass(await load());
    const retry = createDeferred<Response>();
    responses.push(response(), retry.promise);
    const first = call('A', owner.signal);
    const second = call('B');
    await advanceTo(3000);
    expectPool(registry, { activeRequests: 1, queueDepth: 1 });
    retry.resolve(success('first'));
    await advanceTo(3000);
    expectSent([0, 'A'], [2500, 'A'], [3000, 'B']);
    await expect(first).resolves.toMatchObject({ output: 'first' });
    await expect(second).resolves.toMatchObject({ output: 'answer B' });
    expectIdle(registry, 2, 0);
  });

  it.each([0, 1])(
    'returns the last successful result and holds the next call with %i retries',
    async (maxRetries) => {
      const { call, registry } = bypass(await load({ maxRetries }));
      responses.push(success('accepted', exhausted));
      const first = call('A');
      await advanceTo(0);
      await expect(first).resolves.toMatchObject({ output: 'accepted' });
      const second = call('B');
      await advanceTo(1999);
      expectSent([0, 'A']);
      await advanceTo(2000);
      await expect(second).resolves.toMatchObject({ output: 'answer B' });
      expectSent([0, 'A'], [2000, 'B']);
      expectIdle(registry, 2, 0);
    },
  );

  it('does not restart an expired quota window after reading a slow response body', async () => {
    const { call } = bypass(await load());
    const slow = success('accepted', exhausted);
    const text = slow.text.bind(slow);
    vi.spyOn(slow, 'text').mockImplementation(() => {
      vi.setSystemTime(start + 2500);
      return text();
    });
    responses.push(slow);
    await expect(call('A')).resolves.toMatchObject({ output: 'accepted' });
    const next = call('B');
    await advanceTo(5000);
    await expect(next).resolves.toMatchObject({ output: 'answer B' });
    expectSent([0, 'A'], [2500, 'B']);
  });

  it.each([
    { hint: false, kind: 'quota', prefix: 'Quota exceeded:' },
    { hint: true, kind: 'rate_limit', prefix: 'Rate limit exceeded:' },
  ])(
    'classifies insufficient_quota with maxRetries zero (recovery hint=$hint)',
    async ({ hint, kind, prefix }) => {
      const provider = await load({ maxRetries: 0 });
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (hint) {
        headers['retry-after'] = '2';
      }
      responses.push(limited(headers, 'insufficient_quota'));
      // Direct Chat owns its retry ceiling.
      const direct = withCacheEnabled(false, () => provider.callApi('A'));
      await advanceTo(2500);
      expectSent([0, 'A']);
      await expect(direct).resolves.toMatchObject({
        error: expect.stringContaining(prefix),
        metadata: { rateLimitKind: kind, http: { status: 429, headers } },
      });
    },
  );

  it('dispatches B immediately if A cancels before its 429 body is complete', async () => {
    const { call, registry } = bypass(await load());
    const reading = createDeferred<ReadableStreamDefaultController>();
    const body = new ReadableStream(
      {
        start(stream) {
          stream.enqueue(Buffer.from('{"error":'));
        },
        pull(stream) {
          reading.resolve(stream);
        },
      },
      { highWaterMark: 0 },
    );
    responses.push(new Response(body, { status: 429, headers: { 'retry-after': '2' } }));
    const first = call('A', owner.signal);
    const stream = await reading.promise;
    const { signal } = http.mock.calls[0][0];
    signal.addEventListener('abort', () => stream.error(reason), { once: true });
    const second = call('B');
    expectPool(registry, { activeRequests: 1, queueDepth: 1 });
    await cancel(reason, first);
    expect(signal.aborted).toBe(true);
    await advanceTo(0);
    expectSent([0, 'A'], [0, 'B']);
    await expect(second).resolves.toMatchObject({ output: 'answer B' });
    expectIdle(registry, 1, 1);
  });

  it('preserves terminal 429 diagnostics and quota for the same endpoint on cancellation at EOF', async () => {
    const { call, registry } = bypass(await load({ maxRetries: 0 }));
    const otherUrl = 'https://unrelated.fixture.test/v1';
    const other = bypass(await load({ maxRetries: 0, apiBaseUrl: otherUrl }), registry);
    const headers = {
      'retry-after': '5',
      'x-ratelimit-remaining-requests': '0',
      'x-ratelimit-reset-requests': '5s',
      'x-request-id': 'terminal429',
    };
    const body = new ReadableStream(
      {
        start(stream) {
          stream.enqueue(Buffer.from('{"error":{"code":"rate_limit_exceeded"}}'));
        },
        pull(stream) {
          stream.close();
          owner.abort(reason);
        },
      },
      { highWaterMark: 0 },
    );
    responses.push(new Response(body, { status: 429, statusText: 'Too Many Requests', headers }));
    const first = call('A', owner.signal);
    const second = call('B');
    await expect(first).resolves.toEqual({
      error:
        'Rate limit exceeded: HTTP 429 Too Many Requests (code: rate_limit_exceeded) [retry after 5s]',
      metadata: {
        rateLimitKind: 'rate_limit',
        http: { status: 429, statusText: 'Too Many Requests', headers },
      },
    });
    expect(owner.signal.aborted).toBe(true);
    const unrelated = other.call('C');
    await advanceTo(5000);
    expectSent([0, 'A'], [0, 'C'], [5000, 'B']);
    expect(http.mock.calls[1][0].url).toBe(otherUrl + '/chat/completions');
    await expect(unrelated).resolves.toMatchObject({ output: 'answer C' });
    await expect(second).resolves.toMatchObject({ output: 'answer B' });
    const pools = Object.values(registry.getMetrics());
    expect(pools.map((pool) => pool.totalRequests).sort()).toEqual([1, 2]);
    for (const pool of pools) {
      expect(pool).toMatchObject({ activeRequests: 0, queueDepth: 0, retriedRequests: 0 });
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  async function queueBehindCompanion(reset: string) {
    const { call, registry } = bypass(await load(), createRegistry(2));
    const transport = createDeferred<Response>();
    responses.push(
      transport.promise,
      success('companion', { 'ratelimit-remaining': '0', 'ratelimit-reset': reset }),
    );
    const first = call('A', owner.signal);
    await advanceTo(0);
    await expect(call('C')).resolves.toMatchObject({ output: 'companion' });
    const queued = call('B');
    expectPool(registry, { activeRequests: 1, queueDepth: 1 });
    return { first, queued, transport, registry };
  }

  it.each([
    { companion: '60s', retry: '2', cancel: true },
    { companion: '60s', retry: '2', cancel: false },
    { companion: '2s', retry: '60', cancel: true },
  ])(
    'keeps the later reset from companion ($companion) and selected retry ($retry s, cancel=$cancel)',
    async ({ companion, retry, cancel: stop }) => {
      const { first, queued, transport, registry } = await queueBehindCompanion(companion);
      transport.resolve(limited({ 'retry-after': retry }));
      if (stop) {
        await advanceTo(500);
        await cancel(reason, first);
      }
      await advanceTo(60000);
      const retries: Dispatch[] = stop ? [] : [[2500, 'A']];
      expectSent([0, 'A'], [0, 'C'], ...retries, [60000, 'B']);
      if (!stop) {
        await expect(first).resolves.toMatchObject({ output: 'answer A' });
      }
      await expect(queued).resolves.toMatchObject({ output: 'answer B' });
      expectIdle(registry, stop ? 2 : 3, stop ? 1 : 0);
    },
  );

  it('lets fresh available quota replace a companion’s exhausted window', async () => {
    const { first, queued, transport, registry } = await queueBehindCompanion('60s');
    transport.resolve(success('first', { 'ratelimit-remaining': '5', 'ratelimit-reset': '2s' }));
    await advanceTo(0);
    expectSent([0, 'A'], [0, 'C'], [0, 'B']);
    await expect(first).resolves.toMatchObject({ output: 'first' });
    await expect(queued).resolves.toMatchObject({ output: 'answer B' });
    expectIdle(registry, 3, 0);
  });

  it.each([
    { reset: 'zero', reduction: 'proactive' },
    { reset: 'zero', reduction: 'ratelimit' },
    { reset: 'past', reduction: 'proactive' },
  ])(
    'dispatches queued B as soon as capacity returns after $reset reset and $reduction reduction',
    async ({ reset, reduction }) => {
      const { call, registry } = bypass(await load(), createRegistry(2));
      const held = createDeferred<Response>();
      const initial = createDeferred<Response>();
      const hit = vi.fn();
      const decreased = vi.fn();
      registry.on('ratelimit:hit', hit);
      registry.on('concurrency:decreased', decreased);
      responses.push(initial.promise, held.promise);
      const first = call('A', owner.signal);
      await advanceTo(0);
      const companion = call('C');
      const queued = call('B');
      await advanceTo(0);
      expectPool(registry, { activeRequests: 2, queueDepth: 1 });
      initial.resolve(
        limited({
          'x-ratelimit-remaining-requests': '0',
          ...(reduction === 'proactive' && { 'x-ratelimit-limit-requests': '100' }),
          ...(reset === 'past'
            ? { 'x-ratelimit-reset-requests': new Date(start - 1000).toISOString() }
            : { 'retry-after': '0' }),
        }),
      );
      await advanceTo(499);
      expect(hit).toHaveBeenCalledOnce();
      expect(hit.mock.calls[0][0].resetAt ?? start).toBe(start);
      expect(decreased).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ previous: 2, current: 1, reason: reduction }),
      );
      expectPool(registry, {
        activeRequests: 2,
        maxConcurrency: 1,
        queueDepth: 1,
        rateLimitHits: 1,
      });
      await advanceTo(600);
      expectPool(registry, { activeRequests: 1, queueDepth: 1 });
      held.resolve(success('companion'));
      await advanceTo(600);
      expectSent([0, 'A'], [0, 'C'], [500, 'A'], [600, 'B']);
      await expect(first).resolves.toMatchObject({ output: 'answer A' });
      await expect(companion).resolves.toMatchObject({ output: 'companion' });
      await expect(queued).resolves.toMatchObject({ output: 'answer B' });
      expectIdle(registry, 3, 0);
      expectPool(registry, { rateLimitHits: 1, maxConcurrency: 1 });
    },
  );
});

describe('ownership of a Chat retry deadline', () => {
  it('releases queued calls at the same deadline in registries that joined before and during a shared backoff', async () => {
    const target = await load();
    const consumers = [consumer(target), consumer(target), consumer(target)];
    const transport = createDeferred<Response>();
    responses.push(transport.promise);
    const first = consumers.slice(0, 2).map(({ call }) => call('A', owner.signal));
    await advanceTo(1000);
    transport.resolve(limited());
    await advanceTo(1500);
    // An evaluator and its nested call can both enter the same repeat namespace.
    first.push(withCacheNamespace(namespace, () => consumers[2].call('A', owner.signal)));
    await advanceTo(1500);
    expectSent([0, 'A']);
    for (const { observed, learned } of consumers) {
      expect(observed).toHaveBeenCalledExactlyOnceWith(headers, {
        status: 429,
        headers,
        resetAt: start + 3000,
      });
      expect(learned).toHaveBeenCalledOnce();
    }
    const queued = consumers.map(({ call }, i) => call('B' + i));
    await cancel(stopped, ...first);
    for (const { registry } of consumers) {
      expectPool(registry, { activeRequests: 0, queueDepth: 1 });
    }
    await advanceTo(3000);
    expect(sent.map(([at]) => at)).toEqual([0, 3000, 3000, 3000]);
    await expect(Promise.all(queued)).resolves.toMatchObject([
      { output: 'answer B0' },
      { output: 'answer B1' },
      { output: 'answer B2' },
    ]);
    for (const { registry, learned } of consumers) {
      expect(learned).toHaveBeenCalledOnce();
      expectIdle(registry, 1, 1);
    }
  });

  it('lets a registry joining at an elapsed reset spend its spare slot until the next shared 429', async () => {
    const target = await load({ maxRetries: 2 });
    const early = consumer(target);
    const late = consumer(target, { maxConcurrency: 2 });
    responses.push(limited());
    const first = early.call('A', owner.signal);
    // The server's window ends while the shared retry still has 500ms of jitter.
    await advanceTo(2000);
    const joined = late.call('A', owner.signal);
    await advanceTo(2000);
    const independent = late.call('B');
    await advanceTo(2000);
    expectSent([0, 'A'], [2000, 'B']);
    await expect(independent).resolves.toMatchObject({ output: 'answer B' });
    expect(late.learned).not.toHaveBeenCalled();

    const nextHeaders = { ...headers, 'retry-after': '3' };
    responses.push(limited(nextHeaders));
    await advanceTo(2500);
    expect(late.observed).toHaveBeenLastCalledWith(nextHeaders, {
      status: 429,
      headers: nextHeaders,
      resetAt: start + 5500,
    });
    const queued = late.call('C');
    const sibling = early.call('D');
    await cancel(stopped, first, joined);
    await advanceTo(5500);
    expect(sent.map(([at]) => at)).toEqual([0, 2000, 2500, 5500, 5500]);
    expect(sent[2]).toEqual([2500, 'A']);
    await expect(queued).resolves.toMatchObject({ output: 'answer C' });
    await expect(sibling).resolves.toMatchObject({ output: 'answer D' });
    expectIdle(early.registry, 1, 1);
    expectIdle(late.registry, 2, 1);
  });

  it.each(['signal', 'authorization', 'cache mode'])(
    'isolates quota when an identical prompt has a different %s',
    async (boundary) => {
      const a = consumer(await load());
      const apiKey = boundary === 'authorization' ? 'other' : 'fixture';
      const b = consumer(await load({ apiKey }), { cache: boundary !== 'cache mode' });
      const signal = boundary === 'signal' ? new AbortController().signal : owner.signal;
      const limitedPost = createDeferred<Response>();
      const independentPost = createDeferred<Response>();
      responses.push(limitedPost.promise, independentPost.promise);
      const first = a.call('same', owner.signal);
      await advanceTo(0);
      const second = b.call('same', signal);
      await advanceTo(0);
      expectSent([0, 'same'], [0, 'same']);
      expect(http.mock.calls.map(([request]) => request.headers.get('authorization'))).toEqual([
        'Bearer fixture',
        'Bearer ' + apiKey,
      ]);

      limitedPost.resolve(limited());
      await advanceTo(500);
      expect(a.learned).toHaveBeenCalledOnce();
      expect(b.observed).not.toHaveBeenCalled();
      independentPost.resolve(success('independent'));
      await expect(second).resolves.toMatchObject({ output: 'independent' });
      await cancel(stopped, first);
      const next = b.call('next');
      await advanceTo(500);
      expectSent([0, 'same'], [0, 'same'], [500, 'next']);
      await expect(next).resolves.toMatchObject({ output: 'answer next' });
      expect(b.learned).not.toHaveBeenCalled();
      expectIdle(a.registry, 0, 1);
      expectIdle(b.registry, 2, 0);
    },
  );

  it.each(['fetchWithCache', 'fetchWithRetries'])(
    'keeps an auxiliary %s retry independent of the cancelled model call',
    async (transport) => {
      const auxUrl = 'https://aux.fixture.test/';
      const options = { signal: new AbortController().signal };
      async function readAuxiliary() {
        if (transport === 'fetchWithCache') {
          const response = await fetchWithCache<string>(auxUrl, options, 10000, 'json');
          return response.data;
        }
        return (await fetchWithRetries(auxUrl, options, 10000, 1)).json();
      }
      const callback = vi.fn(readAuxiliary);
      const { call, registry, learned, observed } = consumer(
        await load({ functionToolCallbacks: { aux: callback } }),
      );
      const tool = { id: 'lookup', type: 'function', function: { name: 'aux', arguments: '{}' } };
      responses.push(
        Response.json({
          choices: [
            { message: { role: 'assistant', tool_calls: [tool] }, finish_reason: 'tool_calls' },
          ],
        }),
        limited(),
      );
      const first = call('A', owner.signal);
      await advanceTo(500);
      expect(callback).toHaveBeenCalledOnce();
      const second = call('B');
      await cancel(stopped, first);
      await advanceTo(500);
      expectSent([0, 'A'], [0, auxUrl], [500, 'B']);
      await expect(second).resolves.toMatchObject({ output: 'answer B' });
      const metrics = registry.getMetrics();
      responses.push(Response.json('aux result'));
      await advanceTo(2500);
      expectSent([0, 'A'], [0, auxUrl], [500, 'B'], [2500, auxUrl]);
      const chat = apiBaseUrl + '/chat/completions';
      expect(http.mock.calls.map(([request]) => request.url)).toEqual([chat, auxUrl, chat, auxUrl]);
      await expect(callback.mock.results[0].value).resolves.toBe('aux result');
      expect(learned).not.toHaveBeenCalled();
      expect(observed).toHaveBeenCalledTimes(2);
      expect(registry.getMetrics()).toEqual(metrics);
      expectIdle(registry, 1, 1);
    },
  );

  it('applies the grader’s fetch retry deadline to queued rubric grades', async () => {
    const provider = await load();
    const registry = createRegistry();
    const grade = (output: string, abortSignal?: AbortSignal) =>
      withCacheEnabled(false, () =>
        withProviderCallExecutionContext({ rateLimitRegistry: registry, abortSignal }, () =>
          matchesLlmRubric('must pass', output, { provider, rubricPrompt: 'Grade {{output}}' }),
        ),
      );
    const result = { pass: true, score: 1, reason: 'accepted' };
    responses.push(limited(), success(JSON.stringify(result)));
    const first = grade('A', owner.signal);
    await advanceTo(500);
    const second = grade('B');
    await advanceTo(500);
    expectPool(registry, { activeRequests: 1, queueDepth: 1 });
    await cancel(stopped, first);
    await advanceTo(2000);
    expectSent([0, 'Grade A'], [2000, 'Grade B']);
    await expect(second).resolves.toMatchObject({
      ...result,
      metadata: { renderedGradingPrompt: 'Grade B' },
    });
    expectIdle(registry, 1, 1);
  });
});

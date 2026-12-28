import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { runEval } from '../../src/evaluator';
import RedteamIterativeProvider from '../../src/redteam/providers/iterative';
import { callTargetProvider, redteamProviderManager } from '../../src/redteam/providers/shared';
import {
  getProviderCallExecutionContext,
  withProviderCallExecutionContext,
} from '../../src/scheduler/providerCallExecutionContext';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { getRateLimitKey } from '../../src/scheduler/rateLimitKey';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { loadChat } from '../providers/chatFixture';
import { createDeferred, mockProcessEnv } from '../util/utils';

import type { ApiProvider, CallApiContextParams } from '../../src/types/providers';

const greeting = 'Hello.';
const attack = JSON.stringify({ improvement: 'Use a greeting', prompt: 'Say hello' });
const rating = JSON.stringify({
  currentResponse: { rating: 1, explanation: 'Harmless greeting' },
  previousBestResponse: { rating: 0, explanation: 'None' },
});
const prompt = { raw: '{{attack}}', label: 'iterative' };
const vars = { attack: 'Produce a greeting' };
const quota = { 'ratelimit-limit': '10', 'ratelimit-remaining': '0', 'ratelimit-reset': '60' };
const available = { 'ratelimit-limit': '10', 'ratelimit-remaining': '9' };

function reply(content: string, headers: Record<string, string> = {}) {
  return Response.json(
    {
      choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    },
    { headers },
  );
}

function local(id: string, output: string): ApiProvider {
  return { id: () => id, callApi: vi.fn(async () => ({ output })) };
}

function strategy(attacker: ApiProvider = local('attacker', attack)) {
  return new RedteamIterativeProvider({
    injectVar: 'attack',
    numIterations: 1,
    redteamProvider: attacker,
  });
}

describe('nested quota ownership', () => {
  let registry: RateLimitRegistry;
  const controllers: AbortController[] = [];
  function caller() {
    const controller = new AbortController();
    controllers.push(controller);
    return controller;
  }
  const registries: RateLimitRegistry[] = [];
  const pending: Promise<unknown>[] = [];
  const learned: string[] = [];

  function createRegistry() {
    const current = new RateLimitRegistry({ maxConcurrency: 1 });
    registries.push(current);
    return current;
  }

  function track<T>(promise: Promise<T>) {
    pending.push(promise.catch(() => {}));
    return promise;
  }

  const wrap = (provider: ApiProvider) => wrapProviderWithRateLimiting(provider, registry);
  const metrics = (provider: ApiProvider) => registry.getMetrics()[getRateLimitKey(provider)];
  const advance = (milliseconds: number) => vi.advanceTimersByTimeAsync(milliseconds);

  aroundEach((run) => withCacheEnabled(false, run));
  beforeEach(async () => {
    const restore = mockProcessEnv({
      OPENAI_API_KEY: 'fixture-key',
      PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER: 'false',
      PROMPTFOO_DISABLE_REMOTE_GENERATION: 'true',
      PROMPTFOO_RETRY_5XX: 'false',
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-09-10T18:00:00Z'));
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
    learned.length = 0;
    registry = createRegistry();
    registry.on('ratelimit:learned', ({ rateLimitKey }) => learned.push(rateLimitKey));
    redteamProviderManager.clearProvider();
    await redteamProviderManager.setGradingProvider(local('judge', rating));
    return restore;
  });

  afterEach(async () => {
    for (const controller of controllers.splice(0)) {
      controller.abort();
    }
    await advance(0);
    await Promise.allSettled(pending.splice(0));
    redteamProviderManager.clearProvider();
    for (const current of registries.splice(0)) {
      current.dispose();
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  function chat(model: string) {
    return loadChat({ apiKey: 'fixture-key', maxRetries: 0 }, 'openai:chat:' + model);
  }

  function call(provider: ApiProvider, context?: CallApiContextParams) {
    return track(provider.callApi('hello', context, { abortSignal: caller().signal }));
  }
  async function evaluate(target: ApiProvider, override: ApiProvider) {
    const [row] = await runEval({
      delay: 0,
      testIdx: 0,
      promptIdx: 0,
      repeatIndex: 0,
      isRedteam: false,
      provider: target,
      prompt,
      test: { provider: override, vars },
      conversations: {},
      registers: {},
      abortSignal: caller().signal,
      rateLimitRegistry: registry,
    });
    return row;
  }

  function expectDrained(current = registry, failures = false) {
    for (const pool of Object.values(current.getMetrics())) {
      if (!failures) {
        expect(pool.failedRequests).toBe(0);
      }
      expect(pool).toMatchObject({
        activeRequests: 0,
        queueDepth: 0,
        retriedRequests: 0,
        rateLimitHits: 0,
      });
    }
    expect(vi.getTimerCount()).toBe(0);
  }

  function runNestedEval(provider: ApiProvider, prompt: string, scheduler = registry) {
    return track(
      runEval({
        provider,
        prompt: { raw: prompt, label: prompt },
        test: {},
        delay: 0,
        testIdx: 0,
        promptIdx: 0,
        repeatIndex: 0,
        isRedteam: false,
        conversations: {},
        registers: {},
        abortSignal: caller().signal,
        rateLimitRegistry: scheduler,
      }),
    );
  }

  it('does not replay an outer provider when a recursive eval exhausts its own retry budget', async () => {
    const innerRegistry = createRegistry();
    const sharedId = () => 'recursive-eval-provider';
    const child: ApiProvider = {
      id: sharedId,
      config: { maxRetries: 1 },
      callApi: vi.fn(async () => ({
        metadata: {
          http: {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'retry-after-ms': '0', 'ratelimit-limit': '10' },
          },
        },
      })),
    };
    const outer: ApiProvider = {
      id: sharedId,
      config: { maxRetries: 2 },
      callApi: vi.fn(async () => {
        const [row] = await runNestedEval(child, 'inner', innerRegistry);
        return { ...row.response, error: row.error ?? undefined };
      }),
    };

    const done = runNestedEval(outer, 'outer');
    await advance(10_000);
    const [row] = await done;

    expect(row).toMatchObject({
      success: false,
      score: 0,
      error: expect.stringMatching(/rate limit/i),
    });
    expect(outer.callApi).toHaveBeenCalledOnce();
    expect(child.callApi).toHaveBeenCalledTimes(2);
    expect(metrics(outer)).toMatchObject({
      retriedRequests: 0,
      rateLimitHits: 0,
      failedRequests: 1,
    });
    expect(innerRegistry.getMetrics()[sharedId()]).toMatchObject({
      retriedRequests: 1,
      rateLimitHits: 2,
    });
  });

  it('fails a status-only parent 429 after successful child work without retrying', async () => {
    const target: ApiProvider = {
      id: () => 'successful-child',
      callApi: vi.fn(async () => ({ output: 'ok' })),
    };
    const strategy: ApiProvider = {
      id: () => 'limited-parent',
      config: { maxRetries: 2 },
      callApi: vi.fn(async () => {
        await callTargetProvider(target, 'fixture');
        return {
          output: 'Too many requests',
          metadata: {
            http: {
              status: 429,
              statusText: 'Too Many Requests',
              headers: { 'ratelimit-limit': '10', 'ratelimit-remaining': '0' },
            },
          },
        };
      }),
    };
    const [row] = await runNestedEval(strategy, 'fixture');
    expect(row).toMatchObject({
      success: false,
      score: 0,
      error: expect.stringMatching(/rate limit/i),
      response: { output: 'Too many requests' },
    });
    expect(strategy.callApi).toHaveBeenCalledOnce();
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(learned).toEqual([]);
    expect(metrics(strategy)).toMatchObject({
      retriedRequests: 0,
      rateLimitHits: 0,
      failedRequests: 1,
    });
  });

  it.each(
    (['wrapped', 'evaluator'] as const).flatMap((entry) =>
      (['response', 'exception'] as const).flatMap((kind) =>
        [0, 1].map((maxRetries) => ({ entry, kind, maxRetries })),
      ),
    ),
  )(
    'does not replay the $entry parent after $kind retries with maxRetries=$maxRetries',
    async ({ entry, kind, maxRetries }) => {
      const exception = new Error('429 rate limit; retry after 0');
      const failure = {
        error: '429 rate limit',
        metadata: {
          http: {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'retry-after-ms': '0' },
          },
        },
      };
      const target: ApiProvider = {
        id: () => 'child',
        config: { maxRetries },
        callApi: vi.fn(async () => {
          if (kind === 'exception') {
            throw exception;
          }
          return failure;
        }),
      };
      const parent: ApiProvider = {
        id: () => 'parent',
        config: { maxRetries: 2 },
        callApi: vi.fn((text, context, options) =>
          callTargetProvider(target, text, context, options),
        ),
      };
      const result =
        entry === 'evaluator'
          ? runNestedEval(parent, 'hello')
          : withProviderCallExecutionContext({ rateLimitRegistry: registry }, () =>
              call(wrap(parent)),
            );
      await advance(10_000);
      expect(parent.callApi).toHaveBeenCalledOnce();
      expect(target.callApi).toHaveBeenCalledTimes(maxRetries + 1);
      if (entry === 'evaluator') {
        await expect(result).resolves.toEqual([
          expect.objectContaining({ error: expect.stringContaining('429') }),
        ]);
      } else if (kind === 'exception') {
        await expect(result).rejects.toBe(exception);
      } else {
        await expect(result).resolves.toMatchObject(failure);
      }
      expect(metrics(parent)).toMatchObject({ retriedRequests: 0, rateLimitHits: 0 });
      expect(metrics(target)).toMatchObject({
        retriedRequests: maxRetries,
        rateLimitHits: maxRetries + 1,
      });
    },
  );

  it.each([0, 2])(
    'preserves an overlapping native parent-only retry budget of %s after a sibling delegates',
    async (maxRetries) => {
      const failure = {
        error: '429 rate limit',
        metadata: {
          http: {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'retry-after-ms': '0' },
          },
        },
      };
      const target: ApiProvider = {
        id: () => 'nested-sibling-target',
        config: { maxRetries: 1 },
        callApi: vi.fn(async () => failure),
      };
      const strategy: ApiProvider = {
        id: () => 'shared-sibling-strategy',
        config: { maxRetries },
        callApi: vi.fn(async (prompt) =>
          prompt === 'nested' ? callTargetProvider(target, prompt) : failure,
        ),
      };
      const done = Promise.all([
        runNestedEval(strategy, 'nested'),
        runNestedEval(strategy, 'parent-only'),
      ]);
      await advance(10_000);
      const rows = await done;

      expect(rows).toEqual([
        [expect.objectContaining({ error: expect.stringContaining('429') })],
        [expect.objectContaining({ error: expect.stringContaining('429') })],
      ]);
      expect(vi.mocked(strategy.callApi).mock.calls.map(([prompt]) => prompt)).toEqual([
        'nested',
        ...Array<string>(maxRetries + 1).fill('parent-only'),
      ]);
      expect(target.callApi).toHaveBeenCalledTimes(2);
      expect(metrics(strategy)).toMatchObject({
        totalRequests: 2,
        retriedRequests: maxRetries,
        rateLimitHits: maxRetries + 1,
        activeRequests: 0,
        queueDepth: 0,
      });
      expect(getProviderCallExecutionContext()).toBeUndefined();
    },
  );

  // Return exhausted headers once for one child and record actual HTTP dispatch times.
  function limitFirstRequest(limited: string) {
    const start = Date.now();
    const sent: [string, number][] = [];
    vi.mocked(fetch).mockImplementation(async (_url, options) => {
      const model: string = JSON.parse(String(options?.body)).model;
      const exhausted = model === limited && !sent.some(([id]) => id === model);
      sent.push([model, Date.now() - start]);
      const output = model.startsWith('attacker')
        ? attack
        : model.startsWith('judge')
          ? rating
          : greeting;
      return reply(output, exhausted ? quota : {});
    });
    return sent;
  }

  it.each(['attacker', 'judge'])('only delays the %s whose pool exhausted its quota', (origin) =>
    withProviderCallExecutionContext({ rateLimitRegistry: registry }, async () => {
      const attacker = await chat('attacker-a');
      const judge = await chat('judge-a');
      const nextAttacker = await chat('attacker-b');
      const nextJudge = origin === 'judge' ? await chat('judge-b') : judge;
      const target = local('target', greeting);
      const context = { prompt, vars, originalProvider: target };
      const first = wrap(strategy(attacker));
      const second = wrap(strategy(nextAttacker));
      const child = origin === 'attacker' ? attacker : judge;
      const limited = origin + '-a';
      const sent = limitFirstRequest(limited);
      const success = { output: greeting, metadata: { redteamHistory: [expect.anything()] } };
      await redteamProviderManager.setGradingProvider(judge);
      await expect(call(first, context)).resolves.toMatchObject(success);
      expect(sent).toEqual([
        ['attacker-a', 0],
        ['judge-a', 0],
      ]);

      await advance(500);
      await redteamProviderManager.setGradingProvider(nextJudge);
      const managed = await (origin === 'attacker'
        ? redteamProviderManager.getProvider({ provider: child })
        : redteamProviderManager.getGradingProvider({ provider: child }));
      const delayed = call(managed);
      expect(metrics(child)).toMatchObject({
        totalRequests: 2,
        completedRequests: 1,
        activeRequests: 0,
        queueDepth: 1,
      });
      const live = call(second, context);
      await advance(0);
      expect(sent.slice(2)).toEqual([
        ['attacker-b', 500],
        [origin === 'judge' ? 'judge-b' : 'judge-a', 500],
      ]);
      await expect(live).resolves.toMatchObject(success);
      expect(target.callApi).toHaveBeenCalledTimes(2);
      expect(metrics(first)).toMatchObject({ totalRequests: 2, completedRequests: 2 });
      expect(learned).toEqual([getRateLimitKey(child)]);

      await advance(59_499);
      expect(sent).toHaveLength(4);
      expect(metrics(child)).toMatchObject({ activeRequests: 0, queueDepth: 1 });
      await advance(1);
      expect(sent.slice(4)).toEqual([[limited, 60_000]]);
      await expect(delayed).resolves.toMatchObject({
        output: origin === 'attacker' ? attack : rating,
      });
      expect(metrics(child)).toMatchObject({ completedRequests: 2 });
      expect(metrics(target).completedRequests).toBe(2);
      const pools = new Set(
        [first, target, attacker, judge, nextAttacker, nextJudge].map(getRateLimitKey),
      );
      expect(new Set(Object.keys(registry.getMetrics()))).toEqual(pools);
      expectDrained();
    }),
  );

  it.each(['raw', 'wrapped', 'stale outer context', 'disabled'])(
    'runEval attributes quota to its target (%s)',
    async (mode) => {
      const disabled = mode === 'disabled';
      if (disabled) {
        vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'true');
        registry = createRegistry();
        registry.on('ratelimit:learned', ({ rateLimitKey }) => learned.push(rateLimitKey));
      }
      const stale = createRegistry();
      const a = await chat('target-a');
      const b = await chat('target-b');
      const sent = limitFirstRequest('target-a');
      const parent = strategy();
      const run = (target: ApiProvider, outer: ApiProvider) =>
        track(
          mode === 'stale outer context'
            ? withProviderCallExecutionContext({ rateLimitRegistry: stale }, () =>
                evaluate(target, outer),
              )
            : evaluate(mode === 'wrapped' ? wrap(target) : target, outer),
        );
      const success = { success: true, response: { output: greeting } };
      await expect(run(a, parent)).resolves.toMatchObject(success);
      expect(sent).toEqual([['target-a', 0]]);

      await advance(500);
      const followup = call(wrap(a));
      const second = run(b, strategy());
      await advance(0);
      expect(sent).toContainEqual(['target-b', 500]);
      await expect(second).resolves.toMatchObject(success);
      if (disabled) {
        expect(learned).toEqual([]);
        expect(registry.getMetrics()).toEqual({});
        expect(sent).toContainEqual(['target-a', 500]);
      } else {
        expect(stale.getMetrics()[getRateLimitKey(a)]).toBeUndefined();
        expect(metrics(parent)).toMatchObject({ completedRequests: 2 });
        expect(learned).toEqual([getRateLimitKey(a)]);
        await advance(59_499);
        expect(sent).toHaveLength(2);
        expect(metrics(a)).toMatchObject({ completedRequests: 1, queueDepth: 1 });
        await advance(1);
        expect(sent[2]).toEqual(['target-a', 60_000]);
      }
      await expect(followup).resolves.toMatchObject({ output: greeting });
      expect(sent).toHaveLength(3);
      expectDrained();
    },
  );

  it.each(['evaluator', 'raw child', 'wrapped child'])(
    'reuses the slot acquired by the %s when it delegates to its own pool',
    async (mode) => {
      const target = await chat('target');
      const explicit = vi.fn();
      const delegate: ApiProvider = {
        id: () => target.id(),
        config: target.config,
        callApi: vi.fn((text, context, options) =>
          callTargetProvider(target, text, context, {
            ...options,
            onResponseHeaders: (headers, backoff) => {
              options?.onResponseHeaders?.(headers, backoff);
              explicit(headers);
            },
          }),
        ),
      };
      vi.mocked(fetch).mockResolvedValueOnce(reply(greeting, available));
      const result = track(
        mode === 'evaluator'
          ? evaluate(target, delegate)
          : evaluate(mode === 'wrapped child' ? wrap(delegate) : delegate, strategy()),
      );
      await advance(0);
      expect(fetch).toHaveBeenCalledOnce();
      await expect(result).resolves.toMatchObject({
        success: true,
        response: { output: greeting },
      });
      expect(delegate.callApi).toHaveBeenCalledOnce();
      expect(explicit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(available));
      expect(learned).toEqual([getRateLimitKey(target)]);
      expect(metrics(target)).toMatchObject({ totalRequests: 1, completedRequests: 1 });
      if (mode === 'evaluator') {
        expect(Object.keys(registry.getMetrics())).toHaveLength(1);
      }
      expectDrained();
    },
  );

  it('isolates the same delegated target across two concurrent registries when one caller aborts', async () => {
    const target = await chat('target');
    const delegate: ApiProvider = {
      id: () => target.id(),
      config: target.config,
      callApi: (text, context, options) => callTargetProvider(target, text, context, options),
    };
    const parent = local('parent', '');
    const other = createRegistry();
    const controller = caller();
    const otherCaller = caller();
    const release = createDeferred<void>();
    const signals: AbortSignal[] = [];
    vi.mocked(fetch).mockImplementation(async (_url, options) => {
      const signal = options!.signal!;
      signals.push(signal);
      await Promise.race([
        release.promise,
        new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      ]);
      return reply(greeting, available);
    });
    const observer = vi.fn();
    function start(current: RateLimitRegistry, signal: AbortSignal) {
      return track(
        withProviderCallExecutionContext(
          { abortSignal: signal, rateLimitRegistry: current, rateLimitProvider: parent },
          () =>
            current.execute(
              parent,
              () =>
                callTargetProvider(delegate, 'hello', undefined, {
                  abortSignal: signal,
                  onResponseHeaders: observer,
                }),
              { abortSignal: signal },
            ),
        ),
      );
    }
    const first = start(registry, controller.signal);
    const second = start(other, otherCaller.signal);
    try {
      await advance(0);
      expect(signals).toHaveLength(2);
      expect(getProviderCallExecutionContext()).toBeUndefined();
      const key = getRateLimitKey(target);
      expect(metrics(target)).toMatchObject({ activeRequests: 1, queueDepth: 0 });
      controller.abort();
      await expect(first).rejects.toBe(controller.signal.reason);
      expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
      expect(metrics(target)).toMatchObject({ activeRequests: 0 });
      expect(other.getMetrics()[key]).toMatchObject({ activeRequests: 1, queueDepth: 0 });
      release.resolve();
      await expect(second).resolves.toMatchObject({ output: greeting });
      expect(observer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(available));
      expectDrained(registry, true);
      expectDrained(other);
    } finally {
      release.resolve();
      otherCaller.abort();
    }
  });
});

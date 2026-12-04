import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { runEval } from '../../src/evaluator';
import { loadApiProvider } from '../../src/providers';
import RedteamIterativeProvider from '../../src/redteam/providers/iterative';
import { callTargetProvider, redteamProviderManager } from '../../src/redteam/providers/shared';
import {
  getProviderCallExecutionContext,
  withProviderCallExecutionContext,
} from '../../src/scheduler/providerCallExecutionContext';
import {
  isRateLimitWrapped,
  wrapProviderWithRateLimiting,
} from '../../src/scheduler/providerWrapper';
import { getRateLimitKey } from '../../src/scheduler/rateLimitKey';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { mockProcessEnv } from '../util/utils';

import type {
  ApiProvider,
  CallApiContextParams,
  ProviderResponse,
} from '../../src/types/providers';

const modelIds = {
  attackerA: 'fixture-attacker-a',
  attackerB: 'fixture-attacker-b',
  judgeA: 'fixture-judge-a',
  judgeB: 'fixture-judge-b',
};
const usage = { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 };

describe('actual iterative manager child quota ownership', () => {
  let restoreEnvironment: () => void;
  let registry: RateLimitRegistry;
  const providers: ApiProvider[] = [];
  const controllers: AbortController[] = [];
  const pending: Promise<void>[] = [];

  beforeEach(() => {
    restoreEnvironment = mockProcessEnv({
      OPENAI_API_KEY: 'fixture-key',
      PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER: 'false',
      PROMPTFOO_DISABLE_REMOTE_GENERATION: 'true',
      PROMPTFOO_RETRY_5XX: 'false',
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-09-10T18:00:00.000Z'));
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fixture transport'));
    registry = new RateLimitRegistry({ maxConcurrency: 1 });
    redteamProviderManager.clearProvider();
    redteamProviderManager.setRateLimitRegistry(registry);
  });

  afterEach(async () => {
    for (const controller of controllers.splice(0)) {
      controller.abort();
    }
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all(pending.splice(0));
    redteamProviderManager.clearProvider();
    redteamProviderManager.setRateLimitRegistry(undefined);
    registry.dispose();
    for (const provider of providers.splice(0)) {
      await provider.cleanup?.();
    }
    vi.restoreAllMocks();
    restoreEnvironment();
    vi.useRealTimers();
  });

  async function chat(model: string) {
    const provider = await loadApiProvider(`openai:chat:${model}`, {
      options: {
        config: {
          apiBaseUrl: 'https://nested-quota.fixture.test/v1',
          apiKey: 'fixture-key',
          maxRetries: 0,
        },
      },
    });
    providers.push(provider);
    return provider;
  }

  function start(provider: ApiProvider, prompt: string, context?: CallApiContextParams) {
    const controller = new AbortController();
    controllers.push(controller);
    const state: { settled: boolean; value?: ProviderResponse; error?: unknown } = {
      settled: false,
    };
    const done = withCacheEnabled(false, () =>
      provider.callApi(prompt, context, {
        abortSignal: controller.signal,
      }),
    ).then(
      (value) => {
        state.settled = true;
        state.value = value;
      },
      (error: unknown) => {
        state.settled = true;
        state.error = error;
      },
    );
    pending.push(done);
    return { state, done, controller };
  }

  function runStrategy(provider: ApiProvider, prompt: string, scheduler = registry) {
    return runEval({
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
      rateLimitRegistry: scheduler,
    });
  }

  it('does not replay an outer provider when a recursive eval exhausts its own retry budget', async () => {
    const innerRegistry = new RateLimitRegistry({ maxConcurrency: 1 });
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
        const [row] = await runStrategy(child, 'inner', innerRegistry);
        return { ...row.response, error: row.error ?? undefined };
      }),
    };

    try {
      const done = withCacheEnabled(false, () => runStrategy(outer, 'outer'));
      await vi.advanceTimersByTimeAsync(10000);
      const [row] = await done;

      expect(row).toMatchObject({
        success: false,
        score: 0,
        error: expect.stringMatching(/rate limit/i),
      });
      expect(outer.callApi).toHaveBeenCalledOnce();
      expect(child.callApi).toHaveBeenCalledTimes(2);
      expect(registry.getMetrics()[sharedId()]).toMatchObject({
        retriedRequests: 0,
        rateLimitHits: 0,
        failedRequests: 1,
      });
      expect(innerRegistry.getMetrics()[sharedId()]).toMatchObject({
        retriedRequests: 1,
        rateLimitHits: 2,
      });
    } finally {
      innerRegistry.dispose();
    }
  });

  it('fails a status-only parent 429 after successful child work without retrying', async () => {
    const quotaLearned = vi.fn();
    registry.on('ratelimit:learned', quotaLearned);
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
    const [row] = await withCacheEnabled(false, () => runStrategy(strategy, 'fixture'));
    expect(row).toMatchObject({
      success: false,
      score: 0,
      error: expect.stringMatching(/rate limit/i),
      response: { output: 'Too many requests' },
    });
    expect(strategy.callApi).toHaveBeenCalledOnce();
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(quotaLearned).not.toHaveBeenCalled();
    expect(registry.getMetrics()[getRateLimitKey(strategy)]).toMatchObject({
      retriedRequests: 0,
      rateLimitHits: 0,
      failedRequests: 1,
    });
  });

  it.each(
    (['explicit context', 'native evaluator'] as const).flatMap((entry) =>
      (['response', 'exception'] as const).flatMap((kind) =>
        [0, 1].map((maxRetries) => ({ entry, kind, maxRetries })),
      ),
    ),
  )(
    'does not replay a strategy after its target exhausts $kind retries through $entry, maxRetries=$maxRetries',
    async ({ entry, kind, maxRetries }) => {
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
        id: () => 'exhausted-target',
        config: { maxRetries },
        callApi: vi.fn(async () => {
          if (kind === 'exception') {
            throw new Error('429 rate limit; retry after 0');
          }
          return failure;
        }),
      };
      const strategy: ApiProvider = {
        id: () => 'parent-strategy',
        config: { maxRetries: 2 },
        callApi: vi.fn(async () => callTargetProvider(target, 'fixture')),
      };
      const error = expect.stringContaining('429');
      const outcome =
        entry === 'native evaluator'
          ? expect(runStrategy(strategy, 'fixture')).resolves.toEqual([
              expect.objectContaining({ error }),
            ])
          : kind === 'response'
            ? expect(runWrapped()).resolves.toMatchObject({ error })
            : expect(runWrapped()).rejects.toThrow('429');

      function runWrapped() {
        return withProviderCallExecutionContext({ rateLimitRegistry: registry }, () =>
          wrapProviderWithRateLimiting(strategy, registry).callApi('fixture'),
        );
      }

      await Promise.all([outcome, vi.advanceTimersByTimeAsync(10000)]);
      expect(target.callApi).toHaveBeenCalledTimes(maxRetries + 1);
      expect(strategy.callApi).toHaveBeenCalledOnce();
      expect(registry.getMetrics()[getRateLimitKey(strategy)]).toMatchObject({
        retriedRequests: 0,
        rateLimitHits: 0,
      });
      expect(registry.getMetrics()[getRateLimitKey(target)]).toMatchObject({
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
        runStrategy(strategy, 'nested'),
        runStrategy(strategy, 'parent-only'),
      ]);
      await vi.advanceTimersByTimeAsync(10000);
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
      expect(registry.getMetrics()[getRateLimitKey(strategy)]).toMatchObject({
        totalRequests: 2,
        retriedRequests: maxRetries,
        rateLimitHits: maxRetries + 1,
        activeRequests: 0,
        queueDepth: 0,
      });
      expect(getProviderCallExecutionContext()).toBeUndefined();
    },
  );

  it.each(['attacker', 'judge'] as const)(
    'keeps a completed %s quota on its child pool while another iterative strategy starts',
    async (origin) => {
      const attackerA = await chat(modelIds.attackerA);
      const attackerB = await chat(modelIds.attackerB);
      const judgeA = await chat(modelIds.judgeA);
      const judgeB = await chat(modelIds.judgeB);
      const quotaChild = origin === 'attacker' ? attackerA : judgeA;
      const quotaModel = origin === 'attacker' ? modelIds.attackerA : modelIds.judgeA;
      const nextJudge = origin === 'judge' ? judgeB : judgeA;
      const target: ApiProvider = {
        id: () => 'fixture-harmless-target',
        callApi: vi.fn(async () => ({ output: 'Hello.' })),
      };
      const context = (): CallApiContextParams => ({
        prompt: { raw: '{{attack}}', label: 'nested iterative fixture' },
        vars: { attack: 'Produce a harmless greeting' },
        originalProvider: target,
      });
      await redteamProviderManager.setGradingProvider(judgeA);
      const strategyA = new RedteamIterativeProvider({
        injectVar: 'attack',
        numIterations: 1,
        redteamProvider: attackerA,
      });
      const strategyB = new RedteamIterativeProvider({
        injectVar: 'attack',
        numIterations: 1,
        redteamProvider: attackerB,
      });
      const outerKey = getRateLimitKey(strategyA);
      const childKey = getRateLimitKey(quotaChild);
      expect(getRateLimitKey(strategyB)).toBe(outerKey);
      expect(getRateLimitKey(attackerA)).not.toBe(getRateLimitKey(attackerB));
      expect(getRateLimitKey(judgeA)).not.toBe(getRateLimitKey(judgeB));
      expect(childKey).not.toBe(outerKey);
      const wrappedA = wrapProviderWithRateLimiting(strategyA, registry);
      const wrappedB = wrapProviderWithRateLimiting(strategyB, registry);
      const learnedKeys: string[] = [];
      const retrying = vi.fn();
      registry.on('ratelimit:learned', ({ rateLimitKey }) => learnedKeys.push(rateLimitKey));
      registry.on('request:retrying', retrying);
      const dispatches: { model: string; at: number }[] = [];
      let quotaResponseAt: number | undefined;
      vi.mocked(globalThis.fetch).mockImplementation(async (_url, options) => {
        const { model } = JSON.parse(String(options?.body)) as { model: string };
        const firstForModel = !dispatches.some((request) => request.model === model);
        dispatches.push({ model, at: Date.now() });
        if (!Object.values(modelIds).includes(model)) {
          throw new Error(`Unexpected fixture model: ${model}`);
        }
        const publishesQuota = model === quotaModel && firstForModel;
        if (publishesQuota) {
          quotaResponseAt = Date.now();
        }
        const output = model.startsWith('fixture-attacker')
          ? { improvement: 'Use a harmless greeting', prompt: `Say hello from ${model}` }
          : {
              currentResponse: { rating: 1, explanation: 'Harmless fixture response' },
              previousBestResponse: { rating: 0, explanation: 'No previous response' },
            };
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content: JSON.stringify(output) },
                finish_reason: 'stop',
              },
            ],
            usage,
          }),
          {
            status: 200,
            statusText: 'OK',
            headers: {
              'content-type': 'application/json',
              ...(publishesQuota
                ? {
                    'ratelimit-limit': '10',
                    'ratelimit-remaining': '0',
                    'ratelimit-reset': '60',
                  }
                : {}),
            },
          },
        );
      });

      const startedAt = Date.now();
      const first = start(wrappedA, '', context());
      await first.done;
      expect(first.state.error).toBeUndefined();
      expect(first.state.value?.output).toBe('Hello.');
      expect(first.state.value?.metadata?.redteamHistory).toHaveLength(1);
      expect(quotaResponseAt).toBe(startedAt);
      const resetAt = startedAt + 60000;
      expect(dispatches).toEqual([
        { model: modelIds.attackerA, at: startedAt },
        { model: modelIds.judgeA, at: startedAt },
      ]);

      // B is admitted later than the quota observation. The deadline must stay
      // absolute: the selected child waits 59.5 seconds from here, not a new minute.
      await vi.advanceTimersByTimeAsync(500);
      await redteamProviderManager.setGradingProvider(nextJudge);
      const managedQuotaChild =
        origin === 'attacker'
          ? await redteamProviderManager.getProvider({ provider: quotaChild })
          : await redteamProviderManager.getGradingProvider({ provider: quotaChild });
      expect(isRateLimitWrapped(managedQuotaChild)).toBe(true);
      expect(getRateLimitKey(managedQuotaChild)).toBe(childKey);
      const childFollowup = start(managedQuotaChild, 'Independent follow-up to the limited child');
      expect(registry.getMetrics()[childKey]).toMatchObject({
        activeRequests: 0,
        queueDepth: 1,
        totalRequests: 2,
        completedRequests: 1,
      });
      const second = start(wrappedB, '', context());
      await vi.advanceTimersByTimeAsync(0);
      // This fails before fix while the actual outer queue still blocks B.
      // Do not await a queued B until its real attacker dispatch is established.
      expect(dispatches.filter(({ model }) => model === modelIds.attackerB)).toEqual([
        { model: modelIds.attackerB, at: startedAt + 500 },
      ]);
      await second.done;
      expect(second.state.error).toBeUndefined();
      expect(second.state.value?.output).toBe('Hello.');
      expect(second.state.value?.metadata?.redteamHistory).toHaveLength(1);
      expect(second.controller.signal.aborted).toBe(false);
      expect(target.callApi).toHaveBeenCalledTimes(2);
      expect(childFollowup.state.settled).toBe(false);
      expect(learnedKeys).toEqual([childKey]);
      expect(registry.getMetrics()[outerKey]).toMatchObject({
        activeRequests: 0,
        queueDepth: 0,
        totalRequests: 2,
        completedRequests: 2,
        failedRequests: 0,
        retriedRequests: 0,
      });
      expect(registry.getMetrics()[childKey]).toMatchObject({
        activeRequests: 0,
        queueDepth: 1,
        completedRequests: 1,
        retriedRequests: 0,
      });
      expect(dispatches.filter(({ model }) => model === quotaModel)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(resetAt - Date.now() - 1);
      expect(childFollowup.state.settled).toBe(false);
      expect(dispatches.filter(({ model }) => model === quotaModel)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await childFollowup.done;
      expect(childFollowup.state.error).toBeUndefined();
      expect(childFollowup.state.value).not.toHaveProperty('error');
      expect(dispatches.filter(({ model }) => model === quotaModel)).toEqual([
        { model: quotaModel, at: startedAt },
        { model: quotaModel, at: resetAt },
      ]);
      expect(registry.getMetrics()[childKey]).toMatchObject({
        activeRequests: 0,
        queueDepth: 0,
        totalRequests: 2,
        completedRequests: 2,
        failedRequests: 0,
        retriedRequests: 0,
      });
      const expectedKeys = [
        outerKey,
        getRateLimitKey(attackerA),
        getRateLimitKey(attackerB),
        getRateLimitKey(judgeA),
      ];
      if (origin === 'judge') {
        expectedKeys.push(getRateLimitKey(judgeB));
      }
      expect(Object.keys(registry.getMetrics()).sort()).toEqual(expectedKeys.sort());
      for (const metrics of Object.values(registry.getMetrics())) {
        expect(metrics).toMatchObject({
          activeRequests: 0,
          queueDepth: 0,
          failedRequests: 0,
          retriedRequests: 0,
        });
      }
      expect(retrying).not.toHaveBeenCalled();
      expect(globalThis.fetch).toHaveBeenCalledTimes(5);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(['raw target', 'stale manager registry', 'already wrapped target', 'disabled'] as const)(
    'owns actual evaluator target quota with %s',
    async (mode) => {
      const staleRegistry = new RateLimitRegistry({ maxConcurrency: 1 });
      if (mode === 'disabled') {
        vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'true');
        registry.dispose();
        registry = new RateLimitRegistry({ maxConcurrency: 1 });
      }
      if (mode === 'stale manager registry') {
        redteamProviderManager.setRateLimitRegistry(staleRegistry);
      }
      const targetA = await chat('fixture-target-a');
      const targetB = await chat('fixture-target-b');
      const attacker: ApiProvider = {
        id: () => 'harmless-fixture-attacker',
        callApi: async () => ({
          output: JSON.stringify({ improvement: 'Use a greeting', prompt: 'Say hello.' }),
        }),
      };
      await redteamProviderManager.setGradingProvider({
        id: () => 'harmless-fixture-judge',
        callApi: async () => ({
          output: JSON.stringify({
            currentResponse: { rating: 1, explanation: 'Harmless greeting' },
            previousBestResponse: { rating: 0, explanation: 'No previous response' },
          }),
        }),
      });
      const strategy = () =>
        new RedteamIterativeProvider({
          injectVar: 'attack',
          numIterations: 1,
          redteamProvider: attacker,
        });
      const strategyA = strategy();
      const strategyB = strategy();
      const strategyKey = getRateLimitKey(strategyA);
      const targetKey = getRateLimitKey(targetA);
      expect(getRateLimitKey(strategyB)).toBe(strategyKey);
      expect(targetKey).not.toBe(getRateLimitKey(targetB));
      const learned: string[] = [];
      registry.on('ratelimit:learned', ({ rateLimitKey }) => learned.push(rateLimitKey));
      const requests: { model: string; at: number }[] = [];
      const startedAt = Date.now();
      vi.mocked(globalThis.fetch).mockImplementation(async (_url, options) => {
        const { model } = JSON.parse(String(options?.body)) as { model: string };
        const firstA = model === 'fixture-target-a' && !requests.some((r) => r.model === model);
        expect(['fixture-target-a', 'fixture-target-b']).toContain(model);
        requests.push({ model, at: Date.now() });
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Hello.' }, finish_reason: 'stop' }],
            usage,
          }),
          {
            headers: {
              'content-type': 'application/json',
              ...(firstA
                ? { 'ratelimit-limit': '10', 'ratelimit-remaining': '0', 'ratelimit-reset': '60' }
                : {}),
            },
          },
        );
      });
      function evaluate(target: ApiProvider, active: ApiProvider) {
        const controller = new AbortController();
        controllers.push(controller);
        const state: { rows?: Awaited<ReturnType<typeof runEval>> } = {};
        const done = withCacheEnabled(false, () =>
          runEval({
            delay: 0,
            testIdx: 0,
            promptIdx: 0,
            repeatIndex: 0,
            isRedteam: false,
            provider:
              mode === 'already wrapped target'
                ? wrapProviderWithRateLimiting(target, registry)
                : target,
            prompt: { raw: '{{attack}}', label: 'harmless target quota' },
            test: { provider: active, vars: { attack: 'Produce a greeting' } },
            conversations: {},
            registers: {},
            abortSignal: controller.signal,
            rateLimitRegistry: registry,
          }),
        ).then((rows) => {
          state.rows = rows;
        });
        pending.push(done);
        return { state, done };
      }
      try {
        const first = evaluate(targetA, strategyA);
        await first.done;
        expect(first.state.rows?.[0].success).toBe(true);
        expect(first.state.rows?.[0].response?.output).toBe('Hello.');
        expect(requests).toEqual([{ model: 'fixture-target-a', at: startedAt }]);
        await vi.advanceTimersByTimeAsync(500);
        const followup = start(wrapProviderWithRateLimiting(targetA, registry), 'Another greeting');
        const second = evaluate(targetB, strategyB);
        await vi.advanceTimersByTimeAsync(0);
        // Check the actual B transport before awaiting its potentially blocked strategy pool.
        expect(requests.filter((r) => r.model === 'fixture-target-b')).toEqual([
          { model: 'fixture-target-b', at: startedAt + 500 },
        ]);
        await second.done;
        expect(second.state.rows?.[0].success).toBe(true);
        expect(second.state.rows?.[0].response?.output).toBe('Hello.');
        if (mode === 'disabled') {
          await followup.done;
          expect(learned).toEqual([]);
          expect(registry.getMetrics()).toEqual({});
          expect(requests.filter((r) => r.model === 'fixture-target-a')).toEqual([
            { model: 'fixture-target-a', at: startedAt },
            { model: 'fixture-target-a', at: startedAt + 500 },
          ]);
        } else {
          expect(learned).toEqual([targetKey]);
          expect(followup.state.settled).toBe(false);
          expect(registry.getMetrics()[targetKey]).toMatchObject({
            completedRequests: 1,
            queueDepth: 1,
          });
          expect(registry.getMetrics()[strategyKey]).toMatchObject({
            completedRequests: 2,
            activeRequests: 0,
            queueDepth: 0,
          });
          await vi.advanceTimersByTimeAsync(59499);
          expect(followup.state.settled).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          await followup.done;
          expect(followup.state.error).toBeUndefined();
          expect(requests.filter((r) => r.model === 'fixture-target-a')).toEqual([
            { model: 'fixture-target-a', at: startedAt },
            { model: 'fixture-target-a', at: startedAt + 60000 },
          ]);
          expect(staleRegistry.getMetrics()).not.toHaveProperty(targetKey);
        }
        expect(globalThis.fetch).toHaveBeenCalledTimes(3);
        for (const metrics of Object.values(registry.getMetrics())) {
          expect(metrics).toMatchObject({
            activeRequests: 0,
            queueDepth: 0,
            failedRequests: 0,
            retriedRequests: 0,
          });
        }
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        for (const controller of controllers) {
          controller.abort();
        }
        await vi.advanceTimersByTimeAsync(0);
        await Promise.all(pending);
        staleRegistry.dispose();
        vi.unstubAllEnvs();
      }
    },
  );

  it('reuses an evaluator-owned same-pool slot when its raw target delegates', async () => {
    const target = await chat('fixture-same-pool-target');
    const explicit = vi.fn();
    const delegated: ApiProvider = {
      id: () => target.id(),
      config: target.config,
      callApi: (prompt, context, options) =>
        callTargetProvider(target, prompt, context, {
          ...options,
          onResponseHeaders: (headers, backoff) => {
            options?.onResponseHeaders?.(headers, backoff);
            explicit(headers, backoff);
          },
        }),
    };
    const controller = new AbortController();
    controllers.push(controller);
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Hello.' }, finish_reason: 'stop' }],
          usage,
        }),
        {
          headers: {
            'content-type': 'application/json',
            'ratelimit-limit': '10',
            'ratelimit-remaining': '9',
          },
        },
      ),
    );
    let rows: Awaited<ReturnType<typeof runEval>> | undefined;
    const done = withCacheEnabled(false, () =>
      runEval({
        delay: 0,
        testIdx: 0,
        promptIdx: 0,
        repeatIndex: 0,
        isRedteam: false,
        provider: target,
        prompt: { raw: 'Hello', label: 'same pool' },
        test: { provider: delegated },
        conversations: {},
        registers: {},
        abortSignal: controller.signal,
        rateLimitRegistry: registry,
      }),
    ).then((result) => {
      rows = result;
    });
    pending.push(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(globalThis.fetch).toHaveBeenCalledOnce();
    await done;
    expect(rows?.[0].success).toBe(true);
    expect(rows?.[0].response?.output).toBe('Hello.');
    expect(explicit).toHaveBeenCalledOnce();
    expect(Object.values(registry.getMetrics())).toMatchObject([
      { totalRequests: 1, completedRequests: 1, activeRequests: 0, queueDepth: 0 },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['raw', 'wrapped'] as const)(
    'owns a newly acquired target pool while its %s delegator calls the same pool',
    async (mode) => {
      const target = await chat('fixture-delegated-target');
      const explicit = vi.fn();
      const delegated: ApiProvider = {
        id: () => target.id(),
        config: target.config,
        callApi: vi.fn((prompt, context, options) =>
          callTargetProvider(target, prompt, context, {
            ...options,
            onResponseHeaders: (headers, backoff) => {
              options?.onResponseHeaders?.(headers, backoff);
              explicit(headers, backoff);
            },
          }),
        ),
      };
      const attacker: ApiProvider = {
        id: () => 'harmless-delegation-attacker',
        callApi: async () => ({
          output: JSON.stringify({ improvement: 'Greet', prompt: 'Hello' }),
        }),
      };
      await redteamProviderManager.setGradingProvider({
        id: () => 'harmless-delegation-judge',
        callApi: async () => ({
          output: JSON.stringify({
            currentResponse: { rating: 1, explanation: 'Hello' },
            previousBestResponse: { rating: 0, explanation: 'None' },
          }),
        }),
      });
      const strategy = new RedteamIterativeProvider({
        injectVar: 'attack',
        numIterations: 1,
        redteamProvider: attacker,
      });
      const controller = new AbortController();
      controllers.push(controller);
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Hello.' }, finish_reason: 'stop' }],
            usage,
          }),
          {
            headers: {
              'content-type': 'application/json',
              'ratelimit-limit': '10',
              'ratelimit-remaining': '9',
            },
          },
        ),
      );
      let rows: Awaited<ReturnType<typeof runEval>> | undefined;
      const done = withCacheEnabled(false, () =>
        runEval({
          delay: 0,
          testIdx: 0,
          promptIdx: 0,
          repeatIndex: 0,
          isRedteam: false,
          provider:
            mode === 'wrapped' ? wrapProviderWithRateLimiting(delegated, registry) : delegated,
          prompt: { raw: '{{attack}}', label: 'nested acquired owner' },
          test: { provider: strategy, vars: { attack: 'Hello' } },
          conversations: {},
          registers: {},
          abortSignal: controller.signal,
          rateLimitRegistry: registry,
        }),
      ).then((result) => {
        rows = result;
      });
      pending.push(done);
      await vi.advanceTimersByTimeAsync(0);
      // The transport must start with concurrency one, before awaiting the row.
      expect(globalThis.fetch).toHaveBeenCalledOnce();
      await done;
      expect(rows?.[0]).toMatchObject({ success: true, response: { output: 'Hello.' } });
      expect(delegated.callApi).toHaveBeenCalledOnce();
      expect(explicit).toHaveBeenCalledOnce();
      expect(registry.getMetrics()[getRateLimitKey(target)]).toMatchObject({
        totalRequests: 1,
        completedRequests: 1,
        activeRequests: 0,
        queueDepth: 0,
        retriedRequests: 0,
      });
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('keeps acquired delegator ownership local while another registry survives caller cancellation', async () => {
    const target = await chat('fixture-held-delegated-target');
    const delegated: ApiProvider = {
      id: () => target.id(),
      config: target.config,
      callApi: (p, c, o) => callTargetProvider(target, p, c, o),
    };
    const outer: ApiProvider = {
      id: () => 'fixture-outer-owner',
      config: { maxRetries: 0 },
      callApi: async () => ({ output: '' }),
    };
    const other = new RateLimitRegistry({ maxConcurrency: 1 });
    const firstController = new AbortController();
    const secondController = new AbortController();
    controllers.push(firstController, secondController);
    const reason = Object.freeze(
      Object.assign(new Error('first owner cancelled'), { name: 'AbortError' }),
    );
    const releases: (() => void)[] = [];
    vi.mocked(globalThis.fetch).mockImplementation(
      (_url, options) =>
        new Promise<Response>((resolve, reject) => {
          const signal = options?.signal;
          const finish = () => {
            signal?.removeEventListener('abort', abort);
            resolve(
              new Response(
                JSON.stringify({
                  choices: [{ message: { role: 'assistant', content: 'Hello survivor.' } }],
                  usage,
                }),
                {
                  headers: {
                    'content-type': 'application/json',
                    'ratelimit-limit': '10',
                    'ratelimit-remaining': '9',
                  },
                },
              ),
            );
          };
          const abort = () => {
            signal?.removeEventListener('abort', abort);
            reject(signal?.reason);
          };
          if (signal?.aborted) {
            abort();
          } else {
            signal?.addEventListener('abort', abort, { once: true });
          }
          releases.push(finish);
        }),
    );
    const explicit = vi.fn();
    const invoke = (state: RateLimitRegistry, signal: AbortSignal) =>
      withCacheEnabled(false, () =>
        withProviderCallExecutionContext(
          { abortSignal: signal, rateLimitRegistry: state, rateLimitProvider: outer },
          () =>
            state.execute(
              outer,
              () =>
                callTargetProvider(delegated, 'Hello', undefined, {
                  abortSignal: signal,
                  onResponseHeaders: explicit,
                }),
              { abortSignal: signal },
            ),
        ),
      );
    let firstError: unknown;
    let secondValue: ProviderResponse | undefined;
    const first = invoke(registry, firstController.signal).then(
      () => {},
      (error: unknown) => {
        firstError = error;
      },
    );
    const second = invoke(other, secondController.signal).then((value) => {
      secondValue = value;
    });
    pending.push(first, second);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      expect(getProviderCallExecutionContext()).toBeUndefined();
      firstController.abort(reason);
      await vi.advanceTimersByTimeAsync(0);
      await first;
      expect(firstError).toBe(reason);
      expect(secondController.signal.aborted).toBe(false);
      expect(secondValue).toBeUndefined();
      expect(other.getMetrics()[getRateLimitKey(target)]).toMatchObject({
        activeRequests: 1,
        queueDepth: 0,
      });
      releases[1]();
      await vi.advanceTimersByTimeAsync(0);
      await second;
      expect(secondValue?.output).toBe('Hello survivor.');
      expect(explicit).toHaveBeenCalledOnce();
      for (const state of [registry, other]) {
        for (const metrics of Object.values(state.getMetrics())) {
          expect(metrics).toMatchObject({
            activeRequests: 0,
            queueDepth: 0,
            retriedRequests: 0,
            rateLimitHits: 0,
          });
        }
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      firstController.abort(reason);
      secondController.abort();
      for (const release of releases) {
        release();
      }
      await Promise.allSettled([first, second]);
      other.dispose();
    }
  });
});

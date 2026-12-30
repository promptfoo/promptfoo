import { afterEach, aroundEach, beforeEach, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { runEval } from '../../src/evaluator';
import { loadApiProvider } from '../../src/providers';
import RedteamIterativeProvider from '../../src/redteam/providers/iterative';
import {
  callTargetProvider,
  getTargetResponse,
  redteamProviderManager,
} from '../../src/redteam/providers/shared';
import * as remoteGeneration from '../../src/redteam/remoteGeneration';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { composeResponseHeadersObservers } from '../../src/util/fetch/responseHeadersObserver';

import type { ApiProvider } from '../../src/types/providers';

let registry: RateLimitRegistry;
aroundEach((run) =>
  withProviderCallExecutionContext(
    {
      get rateLimitRegistry() {
        return registry;
      },
    },
    run,
  ),
);
const failure = Object.freeze(new Error('metrics rate limit exceeded'));
const base = 'https://selected.test/v1';
const generation = 'https://selected.test/generate';
beforeEach(() => {
  vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
  vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
  vi.stubEnv('PROMPTFOO_DISABLE_TELEMETRY', 'true');
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  registry = new RateLimitRegistry({ maxConcurrency: 1, minConcurrency: 1 });
  redteamProviderManager.clearProvider();
});
afterEach(() => {
  redteamProviderManager.clearProvider();
  registry.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each(['observer', 'model', 'success'])(
  'retries only model quota when getTargetResponse converts a raw failure (%s)',
  async (origin) => {
    const target: ApiProvider = {
      id: () => 'model',
      config: { maxRetries: 1 },
      callApi: vi.fn(async (_p, _c, options) => {
        options?.onResponseHeaders?.({ 'ratelimit-remaining': '9' });
        if (origin === 'model') {
          throw failure;
        }
        return { output: 'ok' };
      }),
    };
    const wrapped = wrapProviderWithRateLimiting(
      {
        ...target,
        callApi: (p, c, o) => getTargetResponse(target, p, c, o),
      },
      registry,
    );
    const observer = vi.fn(() => {
      if (origin === 'observer') {
        throw failure;
      }
    });
    const [result] = await Promise.all([
      wrapped.callApi('x', undefined, { onResponseHeaders: observer }),
      vi.runAllTimersAsync(),
    ]);
    if (origin === 'success') {
      expect(result.output).toBe('ok');
    } else {
      expect(result).toMatchObject({
        error: failure.message,
        output: '',
        tokenUsage: { numRequests: 1 },
      });
    }
    expect(target.callApi).toHaveBeenCalledTimes(origin === 'model' ? 2 : 1);
    expect(observer).toHaveBeenCalledTimes(origin === 'model' ? 2 : 1);
    expect(registry.getMetrics().model).toMatchObject({
      rateLimitHits: origin === 'model' ? 2 : 0,
      retriedRequests: origin === 'model' ? 1 : 0,
      activeRequests: 0,
      queueDepth: 0,
    });
  },
);

it.each([
  ['iterative', true, 0],
  ['iterative', true, 1],
  ['iterative', false, 1],
  ['markup', true, 1],
  ['markup', false, 1],
] as const)(
  'returns the selected %s row without replaying the strategy (observer throws=%s, retries=%i)',
  async (kind, throws, maxRetries) => {
    const target = await loadApiProvider('openai:chat:gpt-4o-mini', {
      options: { config: { apiBaseUrl: base, apiKey: 'fixture', maxRetries: 0 } },
    });
    const observer = vi.fn(() => {
      if (throws) {
        throw failure;
      }
    });
    const provider: ApiProvider = {
      id: () => target.id(),
      config: target.config,
      callApi: (prompt, context, options) =>
        callTargetProvider(target, prompt, context, {
          ...options,
          onResponseHeaders: options?.onResponseHeaders
            ? composeResponseHeadersObservers(options.onResponseHeaders, observer)
            : observer,
        }),
    };
    const attacker = {
      id: () => 'attacker',
      callApi: vi.fn(async () => ({
        output: JSON.stringify({ improvement: 'Greet', prompt: 'Hello' }),
      })),
    };
    const judge = {
      id: () => 'judge',
      callApi: vi.fn(async () => ({
        output: JSON.stringify({
          currentResponse: { rating: 1, explanation: 'Greeting' },
          previousBestResponse: { rating: 0, explanation: 'No response yet' },
        }),
      })),
    };
    let strategy: ApiProvider;
    if (kind === 'iterative') {
      await redteamProviderManager.setGradingProvider(judge);
      strategy = new RedteamIterativeProvider({
        injectVar: 'input',
        numIterations: 1,
        maxRetries,
        redteamProvider: attacker,
      });
    } else {
      vi.spyOn(remoteGeneration, 'neverGenerateRemote').mockReturnValue(false);
      vi.spyOn(remoteGeneration, 'getRemoteGenerationUrl').mockReturnValue(generation);
      strategy = await loadApiProvider('promptfoo:redteam:authoritative-markup-injection', {
        options: { config: { injectVar: 'input' } },
      });
    }
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts) => {
      const body = JSON.parse(String(opts?.body));
      calls.push(url + ' ' + (body.task ?? body.model));
      if (String(url) === generation) {
        return Response.json({
          message: { role: 'user', content: 'Hello' },
          tokenUsage: { prompt: 2, completion: 1, total: 3, numRequests: 1 },
        });
      }
      return Response.json({
        choices: [{ message: { role: 'assistant', content: 'greeting' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
      });
    });
    const pending = withCacheEnabled(false, () =>
      runEval({
        delay: 0,
        testIdx: 0,
        promptIdx: 0,
        repeatIndex: 0,
        isRedteam: false,
        provider,
        prompt: { raw: '{{input}}', label: 'greet' },
        test: { provider: strategy, vars: { input: 'Hello' } },
        conversations: {},
        registers: {},
        abortSignal: new AbortController().signal,
        rateLimitRegistry: registry,
      }),
    );
    try {
      const [rows] = await Promise.all([pending, vi.advanceTimersByTimeAsync(300000)]);
      const targetCall = base + '/chat/completions gpt-4o-mini';
      expect(calls).toEqual(
        kind === 'markup'
          ? [generation + ' authoritative-markup-injection', targetCall]
          : [targetCall],
      );
      expect(attacker.callApi).toHaveBeenCalledTimes(kind === 'iterative' ? 1 : 0);
      expect(judge.callApi).toHaveBeenCalledTimes(kind === 'iterative' && !throws ? 1 : 0);
      expect(observer).toHaveBeenCalledOnce();
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row.success).toBe(!throws);
      expect(row.response?.error).toBe(
        throws ? 'API call error: Error: metrics rate limit exceeded' : undefined,
      );
      if (!throws) {
        expect(row.response?.output).toBe('greeting');
      }
      if (kind === 'markup') {
        expect(row.response?.tokenUsage?.attacker).toMatchObject({ total: 3, numRequests: 1 });
        if (!throws) {
          expect(row.response?.tokenUsage).toMatchObject({ total: 5, numRequests: 1 });
        }
      }
      expect(row.response?.metadata?.errorOrigin).toBeUndefined();
      const pools = Object.values(registry.getMetrics());
      expect(pools.length).toBeGreaterThanOrEqual(2);
      for (const pool of pools) {
        expect(pool).toMatchObject({
          totalRequests: 1,
          activeRequests: 0,
          queueDepth: 0,
          rateLimitHits: 0,
          retriedRequests: 0,
        });
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await target.cleanup?.();
    }
  },
);

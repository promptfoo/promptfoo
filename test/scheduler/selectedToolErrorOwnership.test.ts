import { getEventListeners } from 'node:events';

import { context, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { loadApiProvider } from '../../src/providers';
import RedteamIterativeProvider from '../../src/redteam/providers/iterative';
import { redteamProviderManager } from '../../src/redteam/providers/shared';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { getRateLimitKey } from '../../src/scheduler/rateLimitKey';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { registerTracerProvider } from '../../src/tracing/tracerProvider';
import { withCompletedCache } from '../providers/openai/shared';
import { createDeferred, mockProcessEnv } from '../util/utils';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';

import type { FunctionCallbackConfig } from '../../src/providers/functionCallbackTypes';
import type { ApiProvider } from '../../src/types/providers';

const failure = Object.freeze(new Error('Downstream tool returned 429 rate limit'));
const reason = Object.freeze(
  Object.assign(new Error('caller observed tool completion'), { name: 'AbortError' }),
);
const prompt = { raw: '{{attack}}', label: 'iterative' };
const attack = JSON.stringify({ improvement: 'Use a greeting', prompt: 'Say hello' });
const rating = JSON.stringify({
  currentResponse: { rating: 1, explanation: 'Harmless greeting' },
  previousBestResponse: { rating: 0, explanation: 'None' },
});
function reply(content: string | null, ...names: string[]) {
  const tools = names.map((name) => ({
    id: 'id-' + name,
    type: 'function',
    function: { name, arguments: '{}' },
  }));
  return Response.json(
    {
      choices: [
        {
          message: { role: 'assistant', content, ...(tools.length ? { tool_calls: tools } : {}) },
          finish_reason: tools.length ? 'tool_calls' : 'stop',
        },
      ],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    },
    { headers: { 'x-request-id': 'model-response' } },
  );
}

describe('selected tool failure through the scheduler', () => {
  const providers: ApiProvider[] = [];
  let controller: AbortController;
  let registry: RateLimitRegistry;
  let tracerProvider: TracerProvider;
  let errors: ReadableSpan[];

  beforeEach(() => {
    const restore = mockProcessEnv({
      OPENAI_API_KEY: 'fixture',
      OPENAI_ORGANIZATION: undefined,
      PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER: 'false',
      PROMPTFOO_DISABLE_REMOTE_GENERATION: 'true',
      PROMPTFOO_DISABLE_TELEMETRY: 'true',
      PROMPTFOO_RETRY_5XX: 'false',
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    registry = new RateLimitRegistry({ maxConcurrency: 1, minConcurrency: 1 });
    redteamProviderManager.clearProvider();
    redteamProviderManager.setRateLimitRegistry(registry);

    controller = new AbortController();
    errors = [];
    tracerProvider = new TracerProvider({
      spanProcessors: [
        {
          onStart() {},
          onEnd(span) {
            if (span.name === 'execute_tool lookup' && span.status.code === SpanStatusCode.ERROR) {
              errors.push(span);
              // The application cancels in a continuation after the failed tool span ends.
              queueMicrotask(() => controller.abort(reason));
            }
          },
          async forceFlush() {},
          async shutdown() {},
        },
      ],
    });
    registerTracerProvider(tracerProvider);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
    return restore;
  });

  afterEach(async () => {
    redteamProviderManager.clearProvider();
    redteamProviderManager.setRateLimitRegistry(undefined);
    registry.dispose();
    for (const provider of providers.splice(0)) {
      await provider.cleanup?.();
    }
    await tracerProvider.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function traced<T>(fn: () => Promise<T>) {
    return trace.getTracer('caller').startActiveSpan('application', async (span) => {
      try {
        return await fn();
      } finally {
        span.end();
      }
    });
  }
  async function chat(model: string, functionToolCallbacks?: FunctionCallbackConfig) {
    const provider = await loadApiProvider('openai:chat:' + model, {
      options: { config: { apiKey: 'fixture', maxRetries: 0, functionToolCallbacks } },
    });
    providers.push(provider);
    return provider;
  }
  const wrap = (provider: ApiProvider) => wrapProviderWithRateLimiting(provider, registry);
  const metrics = (provider: ApiProvider) => registry.getMetrics()[getRateLimitKey(provider)];
  const iterative = (attacker: ApiProvider, numIterations = 1) =>
    wrap(
      new RedteamIterativeProvider({
        injectVar: 'attack',
        numIterations,
        redteamProvider: attacker,
      }),
    );
  function call(strategy: ApiProvider, target: ApiProvider, signal: AbortSignal) {
    return withCacheEnabled(false, () =>
      strategy.callApi(
        '',
        { prompt, vars: { attack: 'Produce a greeting' }, originalProvider: wrap(target) },
        { abortSignal: signal },
      ),
    );
  }
  function expectToolFailure() {
    expect(controller.signal.reason).toBe(reason);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      status: { code: SpanStatusCode.ERROR, message: failure.message },
      attributes: { 'tool.is_error': true, 'error.type': 'Error' },
    });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    for (const pool of Object.values(registry.getMetrics())) {
      expect(pool).toMatchObject({
        activeRequests: 0,
        queueDepth: 0,
        rateLimitHits: 0,
        retriedRequests: 0,
      });
    }
    expect(vi.getTimerCount()).toBe(0);
  }

  it.each([1, 2])(
    'releases the next strategy when a tool reports a downstream 429 (%i iterations)',
    async (iterations) => {
      const release = createDeferred<void>();
      const finishB = createDeferred<void>();
      const hit = vi.fn();
      const retry = vi.fn();
      registry.on('ratelimit:hit', hit);
      registry.on('request:retrying', retry);
      const lookup = vi.fn(async () => {
        await release.promise;
        throw failure;
      });
      const later = vi.fn();
      const judge = { id: () => 'judge', callApi: vi.fn(async () => ({ output: rating })) };
      await redteamProviderManager.setGradingProvider(judge);
      const a = iterative(await chat('attacker-a'), iterations);
      const b = iterative(await chat('attacker-b'));
      const targetA = await chat('target-a', { lookup, later });
      const targetB = await chat('target-b');
      const raw = vi.spyOn(targetA, 'callApi');
      const secondCaller = new AbortController();
      const sent: string[] = [];
      vi.mocked(fetch).mockImplementation(async (_, options) => {
        const model = JSON.parse(String(options?.body)).model;
        sent.push(model);
        if (model === 'target-a') {
          return reply(null, 'lookup', 'later');
        }
        if (model === 'target-b') {
          await finishB.promise;
          return reply('Hello.');
        }
        return reply(attack);
      });

      const pending: Promise<unknown>[] = [];
      try {
        const first = traced(() => call(a, targetA, controller.signal));
        pending.push(first.catch(() => {}));
        await vi.advanceTimersByTimeAsync(0);
        expect(lookup).toHaveBeenCalledOnce();
        const second = call(b, targetB, secondCaller.signal);
        pending.push(second.catch(() => {}));
        expect(metrics(a)).toMatchObject({ activeRequests: 1, queueDepth: 1 });
        expect(sent).toEqual(['attacker-a', 'target-a']);

        release.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(sent).toEqual(['attacker-a', 'target-a', 'attacker-b', 'target-b']);
        const target = await raw.mock.results[0].value;
        expect(target.error).toContain(failure.message);
        expect(target.metadata).toMatchObject({ errorOrigin: 'tool', http: { status: 200 } });
        const selected = await first;
        expect(selected.error).toBe(target.error);
        expect(selected.metadata?.errorOrigin).toBe('tool');
        expect(selected.metadata).not.toHaveProperty('http');
        expect(selected.metadata).not.toHaveProperty('headers');
        // A must release its slot once. A second release would steal B's active slot.
        expect(metrics(b)).toMatchObject({ activeRequests: 1, queueDepth: 0 });
        finishB.resolve();
        const live = await second;
        expect(hit).not.toHaveBeenCalled();
        expect(retry).not.toHaveBeenCalled();
        expect(live.output).toBe('Hello.');
        expect(live.error).toBeUndefined();
        expect(live.metadata?.redteamHistory).toHaveLength(1);
        expect(live.metadata?.errorOrigin).toBeUndefined();
        expect(lookup).toHaveBeenCalledOnce();
        expect(later).not.toHaveBeenCalled();
        expect(judge.callApi).toHaveBeenCalledOnce();
        expect(secondCaller.signal.aborted).toBe(false);
        expect(getEventListeners(secondCaller.signal, 'abort')).toHaveLength(0);
        expect(Object.keys(registry.getMetrics())).toHaveLength(6);
        expect(metrics(a)).toMatchObject({
          totalRequests: 2,
          completedRequests: 1,
          failedRequests: 1,
        });
        expect(metrics(targetA)).toMatchObject({
          totalRequests: 1,
          completedRequests: 0,
          failedRequests: 1,
        });
        expectToolFailure();
      } finally {
        release.resolve();
        finishB.resolve();
        controller.abort();
        secondCaller.abort();
        await Promise.allSettled(pending);
      }
    },
  );

  it.each([false, true])(
    'preserves the model response for the next tool invocation (cached=%s)',
    async (cached) => {
      const lookup = vi.fn(async () => 'recovered');
      const target = wrap(await chat('target', { lookup }));
      vi.mocked(fetch).mockResolvedValueOnce(reply(null, 'lookup'));

      await withCompletedCache(async () => {
        if (cached) {
          await expect(target.callApi('hello')).resolves.toMatchObject({
            output: 'recovered',
            cached: false,
          });
        }
        lookup.mockRejectedValueOnce(failure);
        const selected = await traced(() =>
          target.callApi('hello', undefined, { abortSignal: controller.signal }),
        );
        expect(selected).toMatchObject({
          error: expect.stringContaining(failure.message),
          metadata: {
            errorOrigin: 'tool',
            http: { status: 200, headers: { 'x-request-id': 'model-response' } },
          },
          tokenUsage: { total: 5 },
          cached,
        });
        const next = await target.callApi('hello', undefined, {
          abortSignal: new AbortController().signal,
        });
        expect(next).toMatchObject({ output: 'recovered', cached: true });
        expect(next.error).toBeUndefined();
        expect(fetch).toHaveBeenCalledOnce();
        expect(lookup).toHaveBeenCalledTimes(cached ? 3 : 2);
        expectToolFailure();
      });
    },
  );
});

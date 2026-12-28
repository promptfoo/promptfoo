import { getEventListeners } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import { callEmbeddingProvider } from '../../src/matchers/providers';
import { matchesAnswerRelevance } from '../../src/matchers/rag';
import { matchesSimilarity } from '../../src/matchers/similarity';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import { ProviderGroupedCallQueue } from '../../src/scheduler/providerCallQueue';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { clearAgentCache } from '../../src/util/fetch';
import { createDeferred } from '../util/utils';

import type {
  ApiEmbeddingProvider,
  ApiProvider,
  CancellableEmbeddingProvider,
} from '../../src/types/providers';

describe('embedding graders receive evaluation cancellation', () => {
  const priorConfig = cliState.config;
  const embed = vi.fn<CancellableEmbeddingProvider['callEmbeddingApi']>();
  const response = () => ({
    embedding: [1, 0],
    tokenUsage: { prompt: 1, completion: 0, total: 1, numRequests: 1 },
  });
  let provider: ApiEmbeddingProvider;
  let text: ApiProvider;

  beforeEach(() => {
    embed.mockReset();
    embed.mockResolvedValue(response());
    cliState.config = {};
    provider = {
      id: () => 'test-embedding',
      callApi: vi.fn<ApiProvider['callApi']>().mockRejectedValue(new Error('Unexpected text call')),
      callEmbeddingApi: embed,
      supportsEmbeddingCancellation: true,
    } satisfies CancellableEmbeddingProvider;
    text = {
      id: () => 'test-question-generator',
      callApi: vi.fn(async () => ({
        output: 'question',
        tokenUsage: { prompt: 1, completion: 1, total: 2 },
      })),
    };
  });

  afterEach(() => {
    cliState.config = priorConfig;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    clearAgentCache();
  });

  const run = (kind: 'similarity' | 'answer relevance') =>
    kind === 'similarity'
      ? matchesSimilarity('input', 'output', 0.5, false, { provider: { embedding: provider } })
      : matchesAnswerRelevance('input', 'output', 0.5, { provider: { embedding: provider, text } });
  const runWithSignal = (kind: 'similarity' | 'answer relevance', abortSignal: AbortSignal) =>
    withProviderCallExecutionContext({ abortSignal }, () => run(kind));

  it.each(['similarity', 'answer relevance'] as const)(
    'passes the grading signal only to opted-in %s embedding providers',
    async (kind) => {
      const calls = kind === 'similarity' ? 2 : 4;
      const controller = new AbortController();
      const initial = await run(kind);
      expect(initial).toMatchObject({ pass: true, score: 1 });
      expect(initial.tokensUsed).toMatchObject(
        kind === 'similarity' ? { total: 2, prompt: 2 } : { total: 10, prompt: 7 },
      );

      await expect(runWithSignal(kind, controller.signal)).resolves.toEqual(initial);
      expect(embed.mock.calls.slice(0, calls)).toEqual(
        Array.from({ length: calls }, () => [expect.any(String)]),
      );
      expect(embed.mock.calls.slice(calls)).toEqual(
        Array.from({ length: calls }, () => [
          expect.any(String),
          undefined,
          { abortSignal: controller.signal },
        ]),
      );
      expect(embed.mock.contexts.every((receiver) => receiver === provider)).toBe(true);

      // Custom providers that did not opt in may give extra parameters another meaning.
      const legacy = vi.fn(async (_input: string, _timeoutMs?: number) => response());
      provider = {
        id: () => 'custom-embedding',
        callApi: text.callApi,
        callEmbeddingApi: legacy,
      } satisfies ApiEmbeddingProvider;
      await expect(runWithSignal(kind, controller.signal)).resolves.toEqual(initial);
      expect(legacy.mock.calls).toEqual(Array.from({ length: calls }, () => [expect.any(String)]));
    },
  );

  it.each([true, false])(
    'passes cache context only to opted-in embedding providers: %s',
    async (optedIn) => {
      const context = { prompt: { raw: 'input', label: 'fixture' }, vars: {}, bustCache: true };
      provider.supportsEmbeddingCancellation = optedIn;
      const signal = new AbortController().signal;
      await withProviderCallExecutionContext({ abortSignal: signal }, () =>
        callEmbeddingProvider(provider, 'input', context),
      );
      expect(embed.mock.calls).toEqual(
        optedIn ? [['input', context, { abortSignal: signal }]] : [['input']],
      );
      expect(embed.mock.contexts).toEqual([provider]);
    },
  );

  it.each([
    ['an error response reports the cancellation', true],
    ['a finished embedding is kept', false],
  ])('when grading is cancelled during an embedding call, %s', async (_name, isError) => {
    provider.supportsEmbeddingCancellation = false;
    const controller = new AbortController();
    const reason = new Error('eval paused');
    const result = isError ? { error: 'Provider returned an ordinary error' } : response();
    embed.mockImplementation(async () => {
      controller.abort(reason);
      return result;
    });
    const call = withProviderCallExecutionContext({ abortSignal: controller.signal }, () =>
      callEmbeddingProvider(provider, 'input'),
    );

    await (isError ? expect(call).rejects.toBe(reason) : expect(call).resolves.toEqual(result));
  });

  it('preserves an unrelated exception thrown by a running embedding provider during cancellation', async () => {
    const controller = new AbortController();
    const failure = new SyntaxError('malformed embedding response');
    embed.mockImplementation(async () => {
      controller.abort(new Error('evaluation stopped'));
      throw failure;
    });
    await expect(
      withProviderCallExecutionContext({ abortSignal: controller.signal }, () =>
        callEmbeddingProvider(provider, 'input'),
      ),
    ).rejects.toBe(failure);
  });

  it('does not call an embedding provider when grading is already cancelled', async () => {
    const reason = new Error('evaluation cancelled');
    await expect(runWithSignal('similarity', AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(embed).not.toHaveBeenCalled();
  });

  it('removes embedding grading from a real exhausted rate-limit registry on cancellation', async () => {
    const registry = new RateLimitRegistry({ maxConcurrency: 1 });
    const controller = new AbortController();
    const reason = new Error('cancel waiting for quota');
    await registry.execute(provider, async () => 'seed', {
      getHeaders: () => ({
        'x-ratelimit-limit-requests': '1',
        'x-ratelimit-remaining-requests': '0',
        'x-ratelimit-reset-requests': '60s',
      }),
    });
    const grading = withProviderCallExecutionContext(
      { abortSignal: controller.signal, rateLimitRegistry: registry },
      () => run('similarity'),
    );
    void grading.catch(() => {});
    try {
      await vi.waitFor(() => expect(Object.values(registry.getMetrics())[0]?.queueDepth).toBe(2));
      controller.abort(reason);
      await expect(grading).rejects.toBe(reason);
      expect(Object.values(registry.getMetrics())[0]?.queueDepth).toBe(0);
      expect(embed).not.toHaveBeenCalled();
    } finally {
      controller.abort(reason);
      registry.dispose();
      await Promise.allSettled([grading]);
    }
  });

  it('aborts both in-flight default OpenAI embeddings with the grading signal', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'fixture-key');
    const started = createDeferred<void>();
    const response = createDeferred<Response>();
    const signals: AbortSignal[] = [];
    const inputs: string[] = [];
    vi.stubGlobal('fetch', (_url: string, options: RequestInit) => {
      inputs.push(JSON.parse(String(options.body)).input);
      if (options.signal) {
        const signal = options.signal;
        signals.push(signal);
        signal.addEventListener('abort', () => response.reject(signal.reason), { once: true });
      }
      if (inputs.length === 2) {
        started.resolve();
      }
      return response.promise;
    });
    const controller = new AbortController();
    const reason = new Error('grading cancelled');
    const grade = withCacheEnabled(false, () =>
      withProviderCallExecutionContext({ abortSignal: controller.signal }, () =>
        matchesSimilarity('input', 'output', 0.5),
      ),
    );
    try {
      await Promise.race([started.promise, grade]);
      expect(inputs.sort()).toEqual(['input', 'output']);
      controller.abort(reason);
      expect(signals.map((s) => s.aborted)).toEqual([true, true]);
      await expect(grade).rejects.toBe(reason);
    } finally {
      response.resolve(Response.json({}));
      await grade.catch(() => {});
    }
  });

  it.each([false, true])(
    'stops waiting for ungrouped embedding grading when the adaptive scheduler is disabled: %s',
    async (disabled) => {
      vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', String(disabled));
      const registry = new RateLimitRegistry({ maxConcurrency: 2 });
      const controller = new AbortController();
      const reason = new Error('cancel ungrouped embeddings');
      const { promise: started, resolve: markStarted } = createDeferred<void>();
      const { promise: held, resolve: release } = createDeferred<void>();
      embed.mockImplementation(async () => {
        if (embed.mock.calls.length === 2) {
          markStarted();
        }
        await held;
        return { error: 'transport swallowed cancellation' };
      });
      const grading = withProviderCallExecutionContext(
        { abortSignal: controller.signal, rateLimitRegistry: registry },
        () => run('similarity'),
      );
      void grading.catch(() => {});
      try {
        await started;
        controller.abort(reason);
        await expect(grading).rejects.toBe(reason);
      } finally {
        release();
        await Promise.allSettled([grading]);
        registry.dispose();
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(['resolves', 'rejects'] as const)(
    'holds a live grading slot after caller cancellation until the provider %s',
    async (outcome) => {
      const registry = new RateLimitRegistry({ maxConcurrency: 1, minConcurrency: 1 });
      const controller = new AbortController();
      const reason = new Error('caller stopped grading');
      const { promise: started, resolve: markStarted } = createDeferred<void>();
      const {
        promise: underlying,
        resolve: resolvePhysical,
        reject: rejectPhysical,
      } = createDeferred<void>();
      const first = registry.execute(
        provider,
        () => {
          markStarted();
          return underlying;
        },
        {
          abortSignal: controller.signal,
        },
      );
      void first.catch(() => {});
      let second: Promise<string> | undefined;
      const secondProviderCall = vi.fn(async () => 'second');
      try {
        await started;
        second = registry.execute(provider, secondProviderCall);
        await vi.waitFor(() =>
          expect(Object.values(registry.getMetrics())[0]).toMatchObject({
            activeRequests: 1,
            queueDepth: 1,
          }),
        );
        controller.abort(reason);
        await expect(first).rejects.toBe(reason);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(secondProviderCall).not.toHaveBeenCalled();
        expect(Object.values(registry.getMetrics())[0]).toMatchObject({
          activeRequests: 1,
          queueDepth: 1,
        });

        if (outcome === 'resolves') {
          resolvePhysical();
        } else {
          rejectPhysical(new Error('late provider failure'));
        }
        await expect(second).resolves.toBe('second');
        expect(secondProviderCall).toHaveBeenCalledOnce();
        expect(Object.values(registry.getMetrics())[0]).toMatchObject({
          activeRequests: 0,
          queueDepth: 0,
        });
      } finally {
        resolvePhysical();
        await Promise.allSettled([first, ...(second ? [second] : [])]);
        registry.dispose();
      }
    },
  );

  it.each([false, true])(
    'cancels only its own queued similarity grade (group selected=%s)',
    async (selected) => {
      const queue = new ProviderGroupedCallQueue();
      const registry = new RateLimitRegistry({ maxConcurrency: 1 });
      const controller = new AbortController();
      const reason = new Error('cancel grouped grading');
      const signal = new AbortController().signal;
      const grade = (text: string, abortSignal: AbortSignal) =>
        withProviderCallExecutionContext(
          { abortSignal, providerCallQueue: queue, rateLimitRegistry: registry },
          () => matchesSimilarity(text, 'output', 0.5, false, { provider }),
        );
      const cancelled = grade('cancelled', controller.signal);
      const survivor = grade('survivor', signal);
      try {
        await vi.waitFor(() => expect(queue.hasJobs()).toBe(true));
        expect(embed).not.toHaveBeenCalled();
        const group = selected ? queue.takeNextGroup() : undefined;
        controller.abort(reason);
        await expect(cancelled).rejects.toBe(reason);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

        const jobs = group ?? queue.takeNextGroup();
        expect(jobs).toHaveLength(selected ? 4 : 2);
        await Promise.all(jobs.map((job) => queue.run(job)));
        await expect(survivor).resolves.toMatchObject({
          pass: true,
          score: 1,
          tokensUsed: { total: 2 },
        });
        expect(embed.mock.calls.map(([input]) => input).sort()).toEqual(['output', 'survivor']);
        for (const [, , options] of embed.mock.calls) {
          expect(options?.abortSignal).toBe(signal);
        }
        expect(getEventListeners(signal, 'abort')).toHaveLength(0);
        expect(Object.values(registry.getMetrics())).toMatchObject([
          { totalRequests: 2, activeRequests: 0 },
        ]);
        expect(queue.hasJobs()).toBe(false);
      } finally {
        registry.dispose();
      }
    },
  );
});

it('rejects an excluded embedding operation before generating questions', async () => {
  const text = { id: () => 'fixture', callApi: vi.fn() };
  const callEmbeddingApi = vi.fn().mockRejectedValue(new Error('excluded embedding stub'));
  const provider = {
    id: () => 'similarity-only',
    promptfooCapabilities: ['callSimilarityApi'] as const,
    callApi: vi.fn(),
    callSimilarityApi: vi.fn().mockResolvedValue({ similarity: 1 }),
    callEmbeddingApi,
  };

  await expect(
    matchesAnswerRelevance('Input text', 'Sample output', 0.5, {
      provider: { embedding: provider, text: text },
    }),
  ).rejects.toThrow('must implement callEmbeddingApi');
  expect(callEmbeddingApi).not.toHaveBeenCalled();
  expect(text.callApi).not.toHaveBeenCalled();
});

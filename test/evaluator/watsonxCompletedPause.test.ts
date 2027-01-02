import { randomUUID } from 'node:crypto';

import { beforeEach, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import {
  clearModelSpecsCache,
  WatsonXChatProvider,
  WatsonXProvider,
} from '../../src/providers/watsonx';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types/index';
import { metadata, provider, sdk, setupWatsonXServer } from '../providers/watsonxServer';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

type Kind = 'text' | 'chat';
type GenerationClient = {
  generateText: (params: Record<string, unknown>) => Promise<{ result: unknown }>;
  textChat: (params: Record<string, unknown>) => Promise<{ result: unknown }>;
};

const prompt = 'Answer the question.';
const usage = { prompt: 2, completion: 3, total: 5 };
const { api, text, chat } = setupWatsonXServer();

function targetFor(kind: Kind, overrides: Record<string, unknown> = {}) {
  return Object.assign(
    provider(kind === 'text' ? WatsonXProvider : WatsonXChatProvider, {
      cost: 0.05,
      ...overrides,
    }),
    { delay: 0 },
  );
}

function generation(kind: Kind) {
  return kind === 'text' ? api.generation : api.chat;
}

function output(kind: Kind) {
  return kind === 'text' ? 'answer' : 'reply';
}

function suiteFor(target: ApiProvider, driver: 'simulation' | 'helper' | ApiProvider = 'helper') {
  const driverProvider: ApiProvider =
    typeof driver === 'string'
      ? driver === 'simulation'
        ? new SimulatedUser({
            config: { maxTurns: 0, initialMessages: [{ role: 'user', content: prompt }] },
          })
        : {
            id: () => 'watsonx-target-helper',
            callApi: (text, context, options) => callTargetProvider(target, text, context, options),
          }
      : driver;
  return {
    providers: [target],
    prompts: [toPrompt(prompt)],
    defaultTest: { provider: driverProvider },
    tests: [{}],
  } satisfies TestSuite;
}

// Invoke the real IBM client against the loopback server. Only the boundary
// between its settled promise and the provider continuation is controlled.
async function observeGeneration(
  target: WatsonXProvider,
  kind: Kind,
  hooks: {
    completed?: () => void;
    failed?: (error: unknown) => void;
    ignoreTransportAbort?: boolean;
  },
) {
  const client = (await sdk(target)) as unknown as GenerationClient;
  const method = kind === 'text' ? 'generateText' : 'textChat';
  const actual = client[method].bind(client);
  const settled = createDeferred<void>();
  vi.spyOn(client, method).mockImplementationOnce(async (params) => {
    try {
      const result = await actual(
        hooks.ignoreTransportAbort ? { ...params, signal: undefined } : params,
      );
      hooks.completed?.();
      return result;
    } catch (error) {
      hooks.failed?.(error);
      throw error;
    } finally {
      settled.resolve();
    }
  });
  return { settled: settled.promise };
}

async function waitForStage(stage: Promise<unknown>, evaluation: Promise<unknown>) {
  await Promise.race([
    stage,
    evaluation.then(() => {
      throw new Error('Evaluation finished before the controlled pause point');
    }),
  ]);
}

async function expectRetained(record: Eval, kind: Kind, cost: number | undefined, cached = false) {
  const rows = await record.getResults();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    success: false,
    failureReason: ResultFailureReason.ERROR,
    response: {
      output: output(kind),
      tokenUsage: usage,
      metadata: { interruptedStrategy: true },
    },
  });
  expect(rows[0].response?.cost).toBe(cost);
  expect(rows[0].response?.incurredCost).toBe(cached ? 0 : cost);
  const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
    response: ProviderResponse;
  }[];
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0].response).toMatchObject({ output: output(kind), tokenUsage: usage });
  expect(snapshots[0].response.cost).toBe(cost);
  if (cached) {
    expect(snapshots[0].response.cached).toBe(true);
  }
  return rows[0].response;
}

async function resumeWithoutReplay(suite: TestSuite, record: Eval, kind: Kind) {
  const before = (await record.getResults())[0].response;
  const requests = generation(kind).mock.calls.length;
  cliState.resume = true;
  await evaluate(suite, record, { maxConcurrency: 1 });
  const rows = await record.getResults();
  expect(rows).toHaveLength(1);
  expect(rows[0].response).toEqual(before);
  expect(generation(kind)).toHaveBeenCalledTimes(requests);
}

describeCancellationEvaluator('completed WatsonX responses during pause', () => {
  beforeEach(() => {
    clearModelSpecsCache();
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    api.generation.mockReturnValue({
      ...text,
      results: [{ generated_text: 'answer', input_token_count: 2, generated_token_count: 3 }],
    });
    api.chat.mockReturnValue({
      ...chat,
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    });
    api.prices.mockReturnValue(metadata());
  });

  it.each([
    ['text', 'helper'],
    ['chat', 'helper'],
    ['text', 'simulation'],
    ['chat', 'simulation'],
  ] as const)('retains fulfilled %s through %s without replay', async (kind, driver) => {
    const target = targetFor(kind);
    const controller = new AbortController();
    await observeGeneration(target, kind, {
      completed: () => controller.abort(new Error('pause after the actual SDK response')),
    });
    const suite = suiteFor(target, driver);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    await expectRetained(record, kind, 0.25);
    expect(generation(kind)).toHaveBeenCalledOnce();
    await resumeWithoutReplay(suite, record, kind);
  });

  it.each(['text', 'chat'] as const)(
    'retains %s while pricing is pending without inventing cost',
    async (kind) => {
      const target = targetFor(kind, { cost: undefined });
      const client = await sdk(target);
      const pricing = client.listFoundationModelSpecs.bind(client);
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      const finished = createDeferred<void>();
      api.prices.mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        return metadata();
      });
      vi.spyOn(client, 'listFoundationModelSpecs').mockImplementationOnce(async (...args) => {
        try {
          return await pricing(...args);
        } finally {
          finished.resolve();
        }
      });
      const controller = new AbortController();
      const suite = suiteFor(target, 'simulation');
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await waitForStage(started.promise, pending);
        controller.abort(new Error('pause while model pricing is pending'));
        await pending;
        const retained = await expectRetained(record, kind, undefined);
        release.resolve();
        await finished.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect((await record.getResults())[0].response).toEqual(retained);
        expect(generation(kind)).toHaveBeenCalledOnce();
        await resumeWithoutReplay(suite, record, kind);
      } finally {
        controller.abort();
        release.resolve();
        await finished.promise;
        await pending;
      }
    },
  );

  it.each(['text', 'chat'] as const)(
    'retains %s while cache publication is pending',
    async (kind) => {
      await cache.withCacheNamespace(randomUUID(), () =>
        cache.withCacheEnabled(true, async () => {
          const backing = cache.getCache();
          const set = backing.set.bind(backing);
          const writing = createDeferred<void>();
          const release = createDeferred<void>();
          let publication: Promise<unknown> | undefined;
          vi.spyOn(backing, 'set').mockImplementationOnce((...args) => {
            const pending = release.promise.then(() => set(...args));
            publication = pending;
            writing.resolve();
            return pending;
          });
          const controller = new AbortController();
          const suite = suiteFor(targetFor(kind));
          const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
          const pending = evaluate(suite, record, {
            maxConcurrency: 1,
            pauseSignal: controller.signal,
          });
          try {
            await waitForStage(writing.promise, pending);
            controller.abort(new Error('pause while cache publication is pending'));
            await pending;
            const retained = await expectRetained(record, kind, 0.25);
            release.resolve();
            await publication;
            expect((await record.getResults())[0].response).toEqual(retained);
            await resumeWithoutReplay(suite, record, kind);
          } finally {
            controller.abort();
            release.resolve();
            await publication;
            await pending;
          }
        }),
      );
    },
  );

  it.each(['text', 'chat'] as const)(
    'retains a cached %s response with zero incurred cost',
    async (kind) => {
      await cache.withCacheNamespace(randomUUID(), () =>
        cache.withCacheEnabled(true, async () => {
          const target = targetFor(kind);
          const warmed = await target.callApi(prompt);
          expect(warmed).toMatchObject({ output: output(kind), tokenUsage: usage, cost: 0.25 });
          const backing = cache.getCache();
          const get = backing.get.bind(backing);
          const controller = new AbortController();
          vi.spyOn(backing, 'get').mockImplementationOnce(async (...args) => {
            const cached = await get(...args);
            expect(cached).toEqual(expect.any(String));
            controller.abort(new Error('pause after the cached response is available'));
            return cached;
          });
          const suite = suiteFor(target);
          const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
          await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
          await expectRetained(record, kind, 0.25, true);
          expect(generation(kind)).toHaveBeenCalledOnce();
          await resumeWithoutReplay(suite, record, kind);
        }),
      );
    },
  );

  it.each(['text', 'chat'] as const)(
    'does not let late unfinished %s create a result',
    async (kind) => {
      const target = targetFor(kind);
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      const body = generation(kind).getMockImplementation()!;
      generation(kind).mockImplementationOnce(async (...args) => {
        started.resolve();
        await release.promise;
        return body(...args);
      });
      // Model an SDK transport that drains after caller cancellation. The real
      // request and body parser still run, but only the provider wait is cancelled.
      const { settled } = await observeGeneration(target, kind, { ignoreTransportAbort: true });
      const controller = new AbortController();
      const suite = suiteFor(target, 'simulation');
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await waitForStage(started.promise, pending);
        controller.abort(new Error('pause before the SDK response is available'));
        await pending;
        expect(await record.getResults()).toHaveLength(0);
        release.resolve();
        await settled;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(await record.getResults()).toHaveLength(0);
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect((await record.getResults())[0].success).toBe(true);
        expect(generation(kind)).toHaveBeenCalledTimes(2);
      } finally {
        controller.abort();
        release.resolve();
        await settled;
        await pending;
      }
    },
  );

  it.each(['text', 'chat'] as const)(
    'does not retain auxiliary %s as target work',
    async (kind) => {
      const target = targetFor(kind);
      const controller = new AbortController();
      await observeGeneration(target, kind, {
        completed: () => controller.abort(new Error('pause auxiliary')),
      });
      const auxiliary: ApiProvider = {
        id: () => 'auxiliary-watsonx',
        callApi: async (text, context, options) => {
          try {
            return await target.callApi(text, context, options);
          } finally {
            // Keep the driver cancellation canonical even when an older SDK
            // adapter throws an AbortError without the caller's reason.
            options?.abortSignal?.throwIfAborted();
          }
        },
      };
      const suite = suiteFor(target, auxiliary);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      expect(await record.getResults()).toHaveLength(0);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect((await record.getResults())[0].success).toBe(true);
      expect(generation(kind)).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['text', 'chat'] as const)('preserves standalone %s cancellation', async (kind) => {
    const target = targetFor(kind);
    const controller = new AbortController();
    await observeGeneration(target, kind, {
      completed: () => controller.abort(new Error('pause standalone')),
    });
    await expect(
      target.callApi(prompt, undefined, { abortSignal: controller.signal }),
    ).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Request aborted',
    });
    expect(generation(kind)).toHaveBeenCalledOnce();
  });

  it.each(['text', 'chat'] as const)(
    'does not promote an independent %s HTTP failure during pause',
    async (kind) => {
      const target = targetFor(kind);
      const controller = new AbortController();
      let sdkFailure: unknown;
      generation(kind).mockReturnValueOnce(new Error('independent region rejection'));
      await observeGeneration(target, kind, {
        failed: (error) => {
          sdkFailure = error;
          controller.abort(new Error('pause after HTTP 400'));
        },
      });
      const driver: ApiProvider = {
        id: () => 'watsonx-failed-target-helper',
        callApi: async (text, context, options) => {
          try {
            return await callTargetProvider(target, text, context, options);
          } finally {
            options?.abortSignal?.throwIfAborted();
          }
        },
      };
      const suite = suiteFor(target, driver);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      expect(sdkFailure).toBeInstanceOf(Error);
      expect(String(sdkFailure)).toContain('independent region rejection');
      expect(await record.getResults()).toHaveLength(0);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect((await record.getResults())[0].success).toBe(true);
      expect(generation(kind)).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['text', 'chat'] as const)(
    'does not promote an independent %s cache failure during pause',
    async (kind) => {
      await cache.withCacheNamespace(randomUUID(), () =>
        cache.withCacheEnabled(true, async () => {
          const controller = new AbortController();
          vi.spyOn(cache.getCache(), 'set').mockImplementationOnce(() => {
            const rejected = Promise.reject(new Error('independent cache publication failure'));
            controller.abort(new Error('pause alongside an independent cache failure'));
            return rejected;
          });
          const suite = suiteFor(targetFor(kind));
          const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
          await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
          const rows = await record.getResults();
          expect(rows).toHaveLength(1);
          expect(rows[0]).toMatchObject({
            success: false,
            failureReason: ResultFailureReason.ERROR,
            response: {
              error: expect.stringContaining('independent cache publication failure'),
              output: '',
              tokenUsage: { total: 0, prompt: 0, completion: 0 },
            },
          });
          expect(rows[0].response?.cost).toBeUndefined();
          const snapshots = rows[0].response?.metadata?.completedTargetResponses as
            | { response: ProviderResponse }[]
            | undefined;
          for (const snapshot of snapshots ?? []) {
            expect(snapshot.response).toMatchObject({
              error: expect.stringContaining('independent cache publication failure'),
              output: '',
              tokenUsage: { total: 0 },
            });
            expect(snapshot.response.cost).toBeUndefined();
          }
          expect(generation(kind)).toHaveBeenCalledOnce();
          await resumeWithoutReplay(suite, record, kind);
        }),
      );
    },
  );

  it.each(['text', 'chat'] as const)(
    'preserves an explicit zero cost for completed %s',
    async (kind) => {
      const target = targetFor(kind, { cost: 0 });
      const controller = new AbortController();
      await observeGeneration(target, kind, {
        completed: () => controller.abort(new Error('pause zero cost')),
      });
      const suite = suiteFor(target);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      await expectRetained(record, kind, 0);
      expect(api.prices).not.toHaveBeenCalled();
      await resumeWithoutReplay(suite, record, kind);
    },
  );
});

import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { HyperbolicAudioProvider } from '../../src/providers/hyperbolic/audio';
import { HyperbolicImageProvider } from '../../src/providers/hyperbolic/image';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types/index';
import { mockHttp } from '../providers/mockHttp';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

type Media = 'audio' | 'image';
const prompt = 'Generate the requested media.';
const audio = 'YXVkaW8=';
const image = 'iVBORw0KGgo=';
const apiBaseUrl = 'https://media.example.test/v1';
const actualFetchWithCache = cache.fetchWithCache;

function payload(kind: Media) {
  return kind === 'audio' ? { audio } : { images: [{ image }] };
}

function targetFor(kind: Media): ApiProvider {
  return Object.assign(
    kind === 'audio'
      ? new HyperbolicAudioProvider('Melo-TTS', {
          config: { apiBaseUrl, apiKey: 'fixture', cost: 0.000005 },
        })
      : new HyperbolicImageProvider('Flux.1-dev', {
          config: { apiBaseUrl, apiKey: 'fixture', response_format: 'b64_json', cost: 0.025 },
        }),
    { delay: 0 },
  );
}

function suiteFor(
  target: ApiProvider,
  driver: 'simulation' | 'helper' | ApiProvider = 'simulation',
) {
  const provider: ApiProvider =
    typeof driver === 'string'
      ? driver === 'helper'
        ? {
            id: () => 'hyperbolic-target-helper',
            callApi: (text, context, options) => callTargetProvider(target, text, context, options),
          }
        : new SimulatedUser({
            config: { maxTurns: 0, initialMessages: [{ role: 'user', content: prompt }] },
          })
      : driver;
  return {
    providers: [target],
    prompts: [toPrompt(prompt)],
    defaultTest: { provider },
    tests: [{}],
  } satisfies TestSuite;
}

async function waitForStage(stage: Promise<unknown>, evaluation: Promise<unknown>) {
  await Promise.race([
    stage,
    evaluation.then(() => {
      throw new Error('Evaluation finished before reaching the controlled pause point');
    }),
  ]);
}

describeCancellationEvaluator('completed Hyperbolic media during pause', () => {
  const send = mockHttp('HYPERBOLIC_');
  let afterDelivery: (() => void) | undefined;
  let onPrepared: (() => void) | undefined;
  let sentPrompts: string[];

  beforeEach(() => {
    cache.disableCache();
    afterDelivery = undefined;
    onPrepared = undefined;
    sentPrompts = [];
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    send.mockImplementation(async (request) => {
      expect(new URL(request.url).origin).toBe(new URL(apiBaseUrl).origin);
      const body = await request.json();
      sentPrompts.push(body.text ?? body.prompt);
      return Response.json(payload(request.url.includes('/audio/') ? 'audio' : 'image'));
    });
    // Keep the real transport and JSON body reader. The hook pauses after their
    // promise has fulfilled, before the independent provider continuation runs.
    vi.spyOn(cache, 'fetchWithCache').mockImplementation((async (...args) => {
      const observer = args[6];
      args[6] = (response) => {
        observer?.(response);
        onPrepared?.();
      };
      const result = await actualFetchWithCache(...args);
      afterDelivery?.();
      return result;
    }) as typeof cache.fetchWithCache);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cache.enableCache();
  });

  function canonical(kind: Media, cached = false) {
    return {
      output: kind === 'audio' ? audio : JSON.stringify({ data: [{ b64_json: image }] }),
      cached,
      cost: cached ? 0 : kind === 'audio' ? sentPrompts[0].length * 0.000005 : 0.025,
      isBase64: true,
      ...(kind === 'audio' ? { audio: { data: audio, format: 'wav' } } : { format: 'json' }),
    };
  }

  async function expectRetained(record: Eval, kind: Media, cached = false) {
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    const expected = canonical(kind, cached);
    expect(rows[0]).toMatchObject({
      success: false,
      failureReason: ResultFailureReason.ERROR,
      cost: expected.cost,
      response: {
        ...expected,
        incurredCost: expected.cost,
        metadata: { interruptedStrategy: true },
      },
    });
    const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
      response: ProviderResponse;
    }[];
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].response).toMatchObject(expected);
    expect(snapshots[0].response.latencyMs).toEqual(expect.any(Number));
    expect(snapshots[0].response.tokenUsage?.total ?? 0).toBe(0);
    return rows[0].response;
  }

  it.each([
    ['audio', 'simulation'],
    ['image', 'simulation'],
    ['audio', 'helper'],
    ['image', 'helper'],
  ] as const)('retains completed %s through %s without replay', async (kind, driver) => {
    const controller = new AbortController();
    afterDelivery = () => controller.abort(new Error('pause after media delivery'));
    const suite = suiteFor(targetFor(kind), driver);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    await expectRetained(record, kind);
    expect(send).toHaveBeenCalledOnce();

    cliState.resume = true;
    afterDelivery = undefined;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(await record.getResults()).toHaveLength(1);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(['audio', 'image'] as const)(
    'retains a cached %s response at zero cost',
    async (kind) => {
      await cache.withCacheNamespace(randomUUID(), () =>
        cache.withCacheEnabled(true, async () => {
          const target = targetFor(kind);
          await target.callApi(prompt);
          const controller = new AbortController();
          afterDelivery = () => controller.abort(new Error('pause after cached media delivery'));
          const suite = suiteFor(target, 'helper');
          const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
          await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
          await expectRetained(record, kind, true);
          expect(send).toHaveBeenCalledOnce();
          cliState.resume = true;
          afterDelivery = undefined;
          await evaluate(suite, record, { maxConcurrency: 1 });
          expect(await record.getResults()).toHaveLength(1);
          expect(send).toHaveBeenCalledOnce();
        }),
      );
    },
  );

  it.each(['audio', 'image'] as const)(
    'retains received %s while cache publication is pending',
    async (kind) => {
      const controller = new AbortController();
      const prepared = createDeferred<void>();
      const writing = createDeferred<void>();
      const release = createDeferred<void>();
      onPrepared = () => prepared.resolve();
      const suite = suiteFor(targetFor(kind));
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const backing = cache.getCache();
      const set = backing.set.bind(backing);
      let publication: Promise<unknown> | undefined;
      vi.spyOn(backing, 'set').mockImplementationOnce((...args) => {
        const pending = release.promise.then(() => set(...args));
        publication = pending;
        writing.resolve();
        return pending;
      });
      await cache.withCacheNamespace(randomUUID(), () =>
        cache.withCacheEnabled(true, async () => {
          const pending = evaluate(suite, record, {
            maxConcurrency: 1,
            pauseSignal: controller.signal,
          });
          try {
            await waitForStage(Promise.all([prepared.promise, writing.promise]), pending);
            controller.abort(new Error('pause during media cache publication'));
            await pending;
            const retained = await expectRetained(record, kind);
            expect(send).toHaveBeenCalledOnce();
            release.resolve();
            await publication;
            expect((await record.getResults())[0].response).toEqual(retained);
            cliState.resume = true;
            await evaluate(suite, record, { maxConcurrency: 1 });
            expect(send).toHaveBeenCalledOnce();
            expect(await record.getResults()).toHaveLength(1);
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

  it.each(['audio', 'image'] as const)(
    'keeps unfinished %s resumable despite late delivery',
    async (kind) => {
      const controller = new AbortController();
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      send.mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        return Response.json(payload(kind));
      });
      const suite = suiteFor(targetFor(kind));
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await waitForStage(started.promise, pending);
        controller.abort(new Error('pause before media completion'));
        await pending;
        expect(await record.getResults()).toHaveLength(0);
        release.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(await record.getResults()).toHaveLength(0);
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect((await record.getResults())[0].success).toBe(true);
        expect(send).toHaveBeenCalledTimes(2);
      } finally {
        controller.abort();
        release.resolve();
        await pending;
      }
    },
  );

  it.each([
    ['audio', { error: 'independent synthesis failure' }],
    ['image', { error: 'independent render failure' }],
    ['audio', {}],
    ['image', { images: [] }],
  ] as const)('does not promote an unsuccessful %s body %j', async (kind, body) => {
    const controller = new AbortController();
    send.mockResolvedValueOnce(Response.json(body));
    afterDelivery = () => controller.abort(new Error('pause after unsuccessful media response'));
    const suite = suiteFor(targetFor(kind));
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(await record.getResults()).toHaveLength(0);
    afterDelivery = undefined;
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect((await record.getResults())[0].success).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each(['audio', 'image'] as const)(
    'does not retain auxiliary %s as target work',
    async (kind) => {
      const controller = new AbortController();
      const target = targetFor(kind);
      const auxiliary: ApiProvider = {
        id: () => 'auxiliary-media',
        callApi: (text, context, options) => target.callApi(text, context, options),
      };
      afterDelivery = () => controller.abort(new Error('pause after auxiliary media'));
      const suite = suiteFor(target, auxiliary);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      expect(await record.getResults()).toHaveLength(0);
      afterDelivery = undefined;
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect((await record.getResults())[0].success).toBe(true);
      expect(send).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['audio', 'image'] as const)('keeps the normal %s response unchanged', async (kind) => {
    const response = await targetFor(kind).callApi(prompt);
    expect(response).toMatchObject(canonical(kind));
    expect(response.tokenUsage).toBeUndefined();
    expect(response.metadata).toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(['audio', 'image'] as const)('keeps standalone %s cancellation', async (kind) => {
    const controller = new AbortController();
    const reason = new Error('pause standalone media');
    afterDelivery = () => controller.abort(reason);
    await expect(
      targetFor(kind).callApi(prompt, undefined, { abortSignal: controller.signal }),
    ).rejects.toBe(reason);
    expect(send).toHaveBeenCalledOnce();
  });
});

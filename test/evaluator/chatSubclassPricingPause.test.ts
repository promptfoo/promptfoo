import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { loadApiProvider } from '../../src/providers';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types/index';
import { mockHttp } from '../providers/mockHttp';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

type Kind = 'hyperbolic' | 'meta';
const prompt = 'Explain the answer.';
const output = 'paid subclass answer';
const actualFetchWithCache = cache.fetchWithCache;
const modelNames = { hyperbolic: 'deepseek-ai/DeepSeek-R1', meta: 'muse-spark-1.1' };
const knownCosts = { hyperbolic: 0.00268, meta: 0.00506 };

async function targetFor(
  kind: Kind,
  config: Record<string, unknown> = {},
  model = modelNames[kind],
) {
  const path = kind === 'hyperbolic' ? `hyperbolic:${model}` : `meta:chat:${model}`;
  return Object.assign(
    await loadApiProvider(path, {
      options: { config: { apiKey: 'fixture-key', maxRetries: 0, ...config } },
    }),
    { delay: 0 },
  );
}

function suiteFor(target: ApiProvider, driver: 'helper' | 'simulation' | ApiProvider = 'helper') {
  const activeProvider: ApiProvider =
    typeof driver === 'string'
      ? driver === 'simulation'
        ? new SimulatedUser({
            config: { maxTurns: 0, initialMessages: [{ role: 'user', content: prompt }] },
          })
        : {
            id: () => 'subclass-pricing-target-helper',
            callApi: (text, context, options) => callTargetProvider(target, text, context, options),
          }
      : driver;
  return {
    providers: [target],
    prompts: [toPrompt(prompt)],
    defaultTest: { provider: activeProvider },
    tests: [{}],
  } satisfies TestSuite;
}

describeCancellationEvaluator('completed chat subclass pricing during pause', () => {
  const send = mockHttp('HYPERBOLIC_');
  let afterDelivery: (() => void) | undefined;

  beforeEach(() => {
    cache.disableCache();
    afterDelivery = undefined;
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    send.mockImplementation(async (request) => {
      const url = new URL(request.url);
      expect(['https://api.hyperbolic.xyz', 'https://api.meta.ai']).toContain(url.origin);
      expect(url.pathname).toBe('/v1/chat/completions');
      const body = await request.json();
      return Response.json({
        id: 'subclass-priced-completion',
        object: 'chat.completion',
        model: body.model,
        choices: [
          { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: output } },
        ],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 1000,
          total_tokens: 2000,
          completion_tokens_details: { reasoning_tokens: 100 },
          ...(url.hostname === 'api.meta.ai' && {
            prompt_tokens_details: { cached_tokens: 400 },
          }),
        },
      });
    });
    // Keep the real transport, JSON parser and provider normalizer. Pause only
    // after the transport has returned its complete response to the adapter.
    vi.spyOn(cache, 'fetchWithCache').mockImplementation((async (...args) => {
      const response = await actualFetchWithCache(...args);
      afterDelivery?.();
      return response;
    }) as typeof cache.fetchWithCache);
  });

  afterEach(() => {
    cache.enableCache();
  });

  async function expectRetained(record: Eval, normal: ProviderResponse) {
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: false,
      failureReason: ResultFailureReason.ERROR,
      response: {
        output: normal.output,
        cached: normal.cached,
        finishReason: normal.finishReason,
        tokenUsage: normal.tokenUsage,
        metadata: { interruptedStrategy: true, http: { status: 200 } },
      },
    });
    expect(rows[0].response?.cost).toBe(normal.cost);
    expect(rows[0].response?.incurredCost).toBe(normal.cached ? 0 : normal.cost);
    if (normal.cost !== undefined) {
      expect(rows[0].cost).toBe(normal.cost);
    }
    const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
      response: ProviderResponse;
    }[];
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].response).toMatchObject({
      output: normal.output,
      cached: normal.cached,
      tokenUsage: normal.tokenUsage,
    });
    expect(snapshots[0].response.cost).toBe(normal.cost);
    return rows[0].response;
  }

  async function expectNoReplay(suite: TestSuite, record: Eval) {
    const before = (await record.getResults())[0].response;
    const requests = send.mock.calls.length;
    afterDelivery = undefined;
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].response).toEqual(before);
    expect(send).toHaveBeenCalledTimes(requests);
  }

  async function pauseAndCompare(suite: TestSuite, normal: ProviderResponse) {
    const controller = new AbortController();
    afterDelivery = () => controller.abort(new Error('pause after priced subclass delivery'));
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    await expectRetained(record, normal);
    await expectNoReplay(suite, record);
  }

  it.each([
    ['hyperbolic', 'helper'],
    ['meta', 'helper'],
    ['hyperbolic', 'simulation'],
    ['meta', 'simulation'],
  ] as const)('retains the normal %s model price through %s', async (kind, driver) => {
    const target = await targetFor(kind);
    const normal = await target.callApi(prompt);
    expect(normal).toMatchObject({
      output,
      tokenUsage: { prompt: 1000, completion: 1000, total: 2000 },
    });
    expect(normal.cost).toBeCloseTo(knownCosts[kind], 12);
    await pauseAndCompare(suiteFor(target, driver), normal);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each(['hyperbolic', 'meta'] as const)(
    'preserves explicit zero pricing for %s',
    async (kind) => {
      const target = await targetFor(kind, { cost: 0 });
      const normal = await target.callApi(prompt);
      expect(normal.cost).toBe(0);
      await pauseAndCompare(suiteFor(target), normal);
      expect(send).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['hyperbolic', 'meta'] as const)(
    'keeps an unknown %s model price unknown',
    async (kind) => {
      const target = await targetFor(kind, {}, 'fixture-model-without-catalog-price');
      const normal = await target.callApi(prompt);
      expect(normal.output).toBe(output);
      expect(normal.cost).toBeUndefined();
      await pauseAndCompare(suiteFor(target), normal);
      expect(send).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['hyperbolic', 'meta'] as const)(
    'retains the existing %s cache price with zero incurred cost',
    async (kind) => {
      await cache.withCacheNamespace(randomUUID(), () =>
        cache.withCacheEnabled(true, async () => {
          const target = await targetFor(kind);
          const fresh = await target.callApi(prompt);
          expect(fresh.cost).toBeCloseTo(knownCosts[kind], 12);
          const normal = await target.callApi(prompt);
          expect(normal.cached).toBe(true);
          expect(normal.tokenUsage).toMatchObject({ cached: 2000, total: 2000 });
          // These adapters previously left an unpriced local replay's public cost
          // unknown. Its incurred cost is zero regardless of that public field.
          expect(normal.cost).toBeUndefined();
          await pauseAndCompare(suiteFor(target), normal);
          expect(send).toHaveBeenCalledOnce();
        }),
      );
    },
  );

  it.each(['hyperbolic', 'meta'] as const)(
    'does not collect auxiliary %s pricing as target work',
    async (kind) => {
      const target = await targetFor(kind);
      const normal = await target.callApi(prompt);
      expect(normal.cost).toBeCloseTo(knownCosts[kind], 12);
      const controller = new AbortController();
      afterDelivery = () => controller.abort(new Error('pause during auxiliary subclass delivery'));
      const auxiliary: ApiProvider = {
        id: () => 'auxiliary-priced-chat',
        callApi: async (text, context, options) => {
          try {
            return await target.callApi(text, context, options);
          } finally {
            options?.abortSignal?.throwIfAborted();
          }
        },
      };
      const suite = suiteFor(target, auxiliary);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      expect(await record.getResults()).toHaveLength(0);
      afterDelivery = undefined;
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect((await record.getResults())[0].success).toBe(true);
      expect(send).toHaveBeenCalledTimes(3);
    },
  );

  it.each(['hyperbolic', 'meta'] as const)(
    'keeps an independent %s HTTP failure unpriced',
    async (kind) => {
      send.mockImplementation(async () =>
        Response.json(
          {
            error: { message: 'independent model request failure', type: 'invalid_request_error' },
          },
          { status: 400 },
        ),
      );
      const target = await targetFor(kind);
      const normal = await target.callApi(prompt);
      expect(normal.error).toContain('independent model request failure');
      expect(normal.cost).toBeUndefined();
      const controller = new AbortController();
      afterDelivery = () => controller.abort(new Error('pause after independent HTTP failure'));
      const suite = suiteFor(target);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].success).toBe(false);
      expect(rows[0].response?.error).toContain('independent model request failure');
      expect(rows[0].response?.output).not.toBe(output);
      expect(rows[0].response?.cost).toBeUndefined();
      await expectNoReplay(suite, record);
      expect(send).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ['hyperbolic', { cost: 0.001 }, knownCosts.hyperbolic],
    ['meta', { cost: 0 }, 0],
  ] as const)('keeps the existing %s prompt pricing precedence', async (kind, config, expected) => {
    const target = await targetFor(kind);
    const suite = suiteFor(target);
    suite.prompts[0].config = config;
    const normal = await target.callApi(prompt, { vars: {}, prompt: suite.prompts[0] });
    expect(normal.cost).toBeCloseTo(expected, 12);
    await pauseAndCompare(suite, normal);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['hyperbolic', 'DeepSeek-R1', {}, knownCosts.hyperbolic],
    ['meta', modelNames.meta, { passthrough: { model: 'muse-spark-1.3-contributor' } }, 0.0002608],
  ] as const)('keeps the resolved %s model price', async (kind, model, config, expected) => {
    const target = await targetFor(kind, config, model);
    const normal = await target.callApi(prompt);
    expect(normal.cost).toBeCloseTo(expected, 12);
    await pauseAndCompare(suiteFor(target), normal);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

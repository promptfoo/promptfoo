import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { OpenRouterProvider } from '../../src/providers/openrouter';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { SnowflakeCortexProvider } from '../../src/providers/snowflake';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types/index';
import {
  composeResponseHeadersObservers,
  createResponseHeadersObserver,
} from '../../src/util/fetch/responseHeadersObserver';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

type Transport = 'OpenRouter' | 'Snowflake';

function completedChat(
  message: Record<string, unknown> = { role: 'assistant', content: 'paid compatible answer' },
  usage: Record<string, unknown> = {
    prompt_tokens: 2,
    completion_tokens: 3,
    total_tokens: 5,
    cost: 0.25,
    cost_details: { upstream_inference_cost: 0.2, server_tool_cost: 0.05 },
  },
  finishReason = 'stop',
) {
  return {
    id: 'compatible-completed-pause',
    object: 'chat.completion',
    model: 'fixture-model',
    choices: [{ index: 0, finish_reason: finishReason, message }],
    usage,
  };
}

describeCancellationEvaluator('OpenRouter and Snowflake completed transport pause', () => {
  let requests = 0;

  beforeEach(() => {
    cache.disableCache();
    requests = 0;
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    respondWith(completedChat());
  });

  afterEach(() => {
    cache.enableCache();
  });

  function respondWith(data: ReturnType<typeof completedChat>) {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      expect([
        'https://completed-openrouter.fixture.test/v1/chat/completions',
        'https://completed-snowflake.fixture.test/api/v2/cortex/inference:complete',
        'https://openrouter.ai/api/v1/chat/completions',
      ]).toContain(url);
      requests++;
      return Response.json(data);
    });
  }

  function targetFor(kind: Transport) {
    return kind === 'OpenRouter'
      ? new OpenRouterProvider('fixture-model', {
          config: {
            apiBaseUrl: 'https://completed-openrouter.fixture.test/v1',
            apiKey: 'fixture-key',
            maxRetries: 0,
          },
        })
      : new SnowflakeCortexProvider('fixture-model', {
          config: {
            apiBaseUrl: 'https://completed-snowflake.fixture.test',
            apiKey: 'fixture-key',
            cost: 0.05,
            maxRetries: 0,
          },
        });
  }

  function suiteFor(target: ApiProvider, provider: ApiProvider = target): TestSuite {
    return {
      providers: [target],
      prompts: [toPrompt('compatible pause fixture')],
      defaultTest: { provider },
      tests: [{}],
    };
  }

  function simulation() {
    return new SimulatedUser({
      config: { maxTurns: 0, initialMessages: [{ role: 'user', content: 'compatible question' }] },
    });
  }

  // Preserve the actual HTTP/body/cache path, then pause just before its caller continues.
  function pauseAfterTransport(controller: AbortController) {
    const original = cache.fetchWithCache;
    return vi.spyOn(cache, 'fetchWithCache').mockImplementation(async (...args) => {
      const response = await original(...args);
      controller.abort(new Error('pause after compatible response delivery'));
      return response;
    });
  }

  async function expectRetained(record: Eval, expected: Partial<ProviderResponse> = {}) {
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: false,
      failureReason: ResultFailureReason.ERROR,
      response: {
        output: 'paid compatible answer',
        cached: false,
        cost: 0.25,
        incurredCost: 0.25,
        tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
        metadata: { interruptedStrategy: true },
        ...expected,
      },
    });
    expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
    return rows;
  }

  async function expectRetainedError(
    record: Eval,
    kind: Transport,
    cost: number | undefined,
    tokenUsage: Record<string, number> = { prompt: 2, completion: 3, total: 5, numRequests: 1 },
  ) {
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    const error = `API error: ${kind} provider returned a generation error`;
    expect(rows[0]).toMatchObject({
      success: false,
      failureReason: ResultFailureReason.ERROR,
      response: {
        error,
        finishReason: 'error',
        cached: false,
        tokenUsage,
        metadata: { interruptedStrategy: true },
      },
    });
    const response = rows[0].response;
    expect(response?.output).toBeUndefined();
    expect(response?.raw).toBeUndefined();
    expect(response?.cost).toBe(cost);
    expect(response?.incurredCost).toBe(cost);
    const snapshots = response?.metadata?.completedTargetResponses as {
      response: ProviderResponse;
    }[];
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].response).toMatchObject({
      error,
      finishReason: 'error',
      cached: false,
      tokenUsage,
    });
    expect(snapshots[0].response.output).toBeUndefined();
    expect(snapshots[0].response.raw).toBeUndefined();
    expect(snapshots[0].response.cost).toBe(cost);
    if (kind === 'Snowflake') {
      expect(snapshots[0].response.latencyMs).toEqual(expect.any(Number));
    }
    return { rows, snapshots };
  }

  async function resumeWithoutReplay(suite: TestSuite, record: Eval, expectedRequests: number) {
    const rows = await record.getResults();
    const resumed = await Eval.findById(record.id);
    expect(resumed).not.toBeNull();
    cliState.resume = true;
    await cache.withCacheEnabled(false, () => evaluate(suite, resumed!, { maxConcurrency: 1 }));
    expect(await resumed!.getResults()).toEqual(rows);
    expect(requests).toBe(expectedRequests);
  }

  for (const kind of ['OpenRouter', 'Snowflake'] as const) {
    it.each(['simulation', 'helper'] as const)(
      `retains a paid ${kind} generation error through %s without replay`,
      async (driver) => {
        respondWith(
          completedChat({ role: 'assistant', content: 'ungraded partial' }, undefined, 'error'),
        );
        const target = targetFor(kind);
        const canonical = await target.callApi('compatible question');
        expect(canonical).toMatchObject({
          error: `API error: ${kind} provider returned a generation error`,
          cost: 0.25,
          tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
        });
        expect(canonical.output).toBeUndefined();
        const controller = new AbortController();
        const spy = pauseAfterTransport(controller);
        const strategy: ApiProvider =
          driver === 'simulation'
            ? simulation()
            : {
                id: () => 'compatible-error-target-helper',
                callApi: (prompt, context, options) =>
                  callTargetProvider(target, prompt, context, options),
              };
        const suite = suiteFor(target, strategy);
        const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
        await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
        const { snapshots } = await expectRetainedError(record, kind, 0.25);
        expect(snapshots[0].response.metadata).toEqual(canonical.metadata);
        expect(requests).toBe(2);
        spy.mockRestore();
        await resumeWithoutReplay(suite, record, 2);
      },
    );

    it.each([0, undefined])(
      `retains ${kind} error tokens with cost %s without inventing spending`,
      async (cost) => {
        respondWith(
          completedChat(
            { role: 'assistant', content: null },
            { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5, cost },
            'error',
          ),
        );
        const target = targetFor(kind);
        target.config.cost = cost;
        const controller = new AbortController();
        const spy = pauseAfterTransport(controller);
        const suite = suiteFor(target, simulation());
        const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
        await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
        await expectRetainedError(record, kind, cost);
        expect(requests).toBe(1);
        spy.mockRestore();
        await resumeWithoutReplay(suite, record, 1);
      },
    );

    it(`does not retain a request-only ${kind} generation error as completed work`, async () => {
      respondWith(
        completedChat(
          { role: 'assistant', content: null },
          { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          'error',
        ),
      );
      const target = targetFor(kind);
      target.config.cost = undefined;
      const canonical = await target.callApi('compatible question');
      expect(canonical).toMatchObject({
        error: `API error: ${kind} provider returned a generation error`,
        tokenUsage: { prompt: 0, completion: 0, total: 0, numRequests: 1 },
      });
      expect(canonical.cost).toBeUndefined();
      expect(canonical.output).toBeUndefined();
      const controller = new AbortController();
      const spy = pauseAfterTransport(controller);
      const suite = suiteFor(target, simulation());
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      expect(await record.getResults()).toHaveLength(0);
      expect(requests).toBe(2);
      spy.mockRestore();
      respondWith(completedChat());
      const resumed = await Eval.findById(record.id);
      expect(resumed).not.toBeNull();
      cliState.resume = true;
      await evaluate(suite, resumed!, { maxConcurrency: 1 });
      const rows = await resumed!.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].response?.output).toContain('paid compatible answer');
      expect(requests).toBe(3);
    });

    it.each(['direct', 'simulation'] as const)(
      `retains ${kind} delivery exactly once through %s and does not replay`,
      async (driver) => {
        const controller = new AbortController();
        const spy = pauseAfterTransport(controller);
        const target = targetFor(kind);
        const suite = suiteFor(target, driver === 'direct' ? target : simulation());
        const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
        await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
        const rows = await expectRetained(record);
        if (kind === 'OpenRouter') {
          expect(rows[0].response?.metadata?.openrouter).toEqual({
            accountCharge: 0.25,
            reportedUpstreamInferenceCost: 0.2,
            reportedServerToolCost: 0.05,
          });
        } else {
          expect(rows[0].response?.latencyMs).toEqual(expect.any(Number));
        }
        expect(requests).toBe(1);
        spy.mockRestore();
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toEqual(rows);
        expect(requests).toBe(1);
      },
    );

    it(`retains ${kind} while cache publication is pending and ignores its late finish`, async () => {
      const controller = new AbortController();
      const prepared = createDeferred<void>();
      const writing = createDeferred<void>();
      const release = createDeferred<void>();
      const original = cache.fetchWithCache;
      vi.spyOn(cache, 'fetchWithCache').mockImplementation((...args) => {
        const observe = args[6];
        args[6] = (response) => {
          observe?.(response);
          prepared.resolve();
        };
        return original(...args);
      });
      const backing = cache.getCache();
      const set = backing.set.bind(backing);
      let publication: Promise<unknown> | undefined;
      vi.spyOn(backing, 'set').mockImplementationOnce((...args) => {
        publication = release.promise.then(() => set(...args));
        writing.resolve();
        return publication;
      });
      const target = targetFor(kind);
      const suite = suiteFor(target, simulation());
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await cache.withCacheNamespace(randomUUID(), () =>
        cache.withCacheEnabled(true, async () => {
          const pending = evaluate(suite, record, {
            maxConcurrency: 1,
            pauseSignal: controller.signal,
          });
          try {
            await Promise.race([
              Promise.all([prepared.promise, writing.promise]),
              pending.then(() => {
                throw new Error('Evaluation ended before cache publication was held');
              }),
            ]);
            controller.abort(new Error('pause during completed response publication'));
            await pending;
            const rows = await expectRetained(record);
            release.resolve();
            await publication;
            expect(await record.getResults()).toEqual(rows);
            cliState.resume = true;
            await cache.withCacheEnabled(false, () =>
              evaluate(suite, record, { maxConcurrency: 1 }),
            );
            expect(await record.getResults()).toEqual(rows);
            expect(requests).toBe(1);
          } finally {
            release.resolve();
            controller.abort();
            await pending;
            await publication;
          }
        }),
      );
    });

    it(`preserves ${kind} cached logical cost without a new paid request`, async () => {
      await cache.withCacheNamespace(randomUUID(), () =>
        cache.withCacheEnabled(true, async () => {
          const target = targetFor(kind);
          await target.callApi('compatible pause fixture');
          const controller = new AbortController();
          pauseAfterTransport(controller);
          const suite = suiteFor(target);
          const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
          await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
          const rows = await expectRetained(record, {
            cached: true,
            incurredCost: 0,
            tokenUsage: {
              total: 5,
              cached: 5,
              numRequests: 1,
              incurredTokenUsage: { numRequests: 0 },
            },
          });
          expect(rows[0].response?.metadata?.completedTargetResponses).toEqual([
            expect.objectContaining({
              response: expect.objectContaining({
                tokenUsage: expect.objectContaining({ cached: 5, numRequests: 0 }),
              }),
            }),
          ]);
          expect(requests).toBe(1);
          cliState.resume = true;
          await evaluate(suite, record, { maxConcurrency: 1 });
          expect(requests).toBe(1);
        }),
      );
    });

    it(`does not turn an unfinished ${kind} body or its late delivery into a completed row`, async () => {
      const controller = new AbortController();
      const reading = createDeferred<void>();
      const release = createDeferred<string>();
      const response = Response.json(completedChat());
      vi.spyOn(response, 'text').mockImplementation(() => {
        reading.resolve();
        return release.promise;
      });
      vi.mocked(globalThis.fetch).mockImplementationOnce(async () => {
        requests++;
        return response;
      });
      const target = targetFor(kind);
      const suite = suiteFor(target, simulation());
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await reading.promise;
        controller.abort(new Error('pause before body completion'));
        await pending;
        expect(await record.getResults()).toHaveLength(0);
        release.resolve(JSON.stringify(completedChat()));
        await Promise.resolve();
        expect(await record.getResults()).toHaveLength(0);
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toHaveLength(1);
        expect(requests).toBe(2);
      } finally {
        release.resolve(JSON.stringify(completedChat()));
        controller.abort();
        await pending;
      }
    });

    it(`does not promote an auxiliary ${kind} call to target work`, async () => {
      const controller = new AbortController();
      const spy = pauseAfterTransport(controller);
      const target = targetFor(kind);
      const auxiliary: ApiProvider = {
        id: () => 'auxiliary-compatible-transport',
        callApi: (prompt, context, options) => target.callApi(prompt, context, options),
      };
      const suite = suiteFor(target, auxiliary);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      expect(await record.getResults()).toHaveLength(0);
      spy.mockRestore();
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toHaveLength(1);
      expect(requests).toBe(2);
    });

    it(`keeps normal ${kind} completion unchanged and bills once`, async () => {
      const target = targetFor(kind);
      const suite = suiteFor(target);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1 });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        success: true,
        cost: 0.25,
        response: { output: 'paid compatible answer', tokenUsage: { total: 5, numRequests: 1 } },
      });
      expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
      expect(requests).toBe(1);
    });

    it(`keeps standalone ${kind} cancellation linked to its caller`, async () => {
      const controller = new AbortController();
      const reason = new Error('standalone compatible call stopped');
      const original = cache.fetchWithCache;
      vi.spyOn(cache, 'fetchWithCache').mockImplementation(async (...args) => {
        const result = await original(...args);
        controller.abort(reason);
        return result;
      });
      await expect(
        targetFor(kind).callApi('question', undefined, { abortSignal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError', cause: reason });
      expect(requests).toBe(1);
    });

    it(`preserves an independently completed ${kind} error during pause`, async () => {
      respondWith(
        Object.assign(completedChat(), {
          choices: [],
          error: { message: 'independent compatible error', type: 'invalid_request_error' },
        }),
      );
      const controller = new AbortController();
      pauseAfterTransport(controller);
      const target = targetFor(kind);
      const suite = suiteFor(target);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].response?.error).toContain('independent compatible error');
      expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
      expect(rows[0].response?.metadata?.completedTargetResponses).toBeUndefined();
      expect(requests).toBe(1);
    });

    it(`keeps a ${kind} header observer failure independent of caller pause`, async () => {
      const controller = new AbortController();
      const failure = new Error('compatible header observer failed');
      const target = targetFor(kind);
      const original = target.callApi.bind(target);
      vi.spyOn(target, 'callApi').mockImplementation((prompt, context, options) =>
        original(prompt, context, {
          ...options,
          onResponseHeaders: composeResponseHeadersObservers(
            createResponseHeadersObserver({}, () => false),
            (...args) => {
              options?.onResponseHeaders?.(...args);
              controller.abort(new Error('observer caller paused'));
              throw failure;
            },
          ),
        }),
      );
      const suite = suiteFor(target);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].response?.error).toContain(failure.message);
      expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
      expect(rows[0].response?.metadata?.completedTargetResponses).toBeUndefined();
      expect(requests).toBe(1);
    });
  }

  it('retains an OpenRouter error charge when token counts are absent', async () => {
    respondWith(completedChat({ role: 'assistant', content: null }, { cost: 0.25 }, 'error'));
    const target = targetFor('OpenRouter');
    const controller = new AbortController();
    const spy = pauseAfterTransport(controller);
    const suite = suiteFor(target, simulation());
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    const { snapshots } = await expectRetainedError(record, 'OpenRouter', 0.25, { numRequests: 1 });
    expect(snapshots[0].response.tokenUsage).toEqual({ numRequests: 1, prompt: 0, completion: 0 });
    expect(snapshots[0].response.metadata).toEqual({ openrouter: { accountCharge: 0.25 } });
    spy.mockRestore();
    await resumeWithoutReplay(suite, record, 1);
  });

  it.each([
    { kind: 'OpenRouter', paid: true },
    { kind: 'OpenRouter', paid: false },
    { kind: 'OpenAI', paid: true },
    { kind: 'OpenAI', paid: false },
  ] as const)(
    'handles $kind typed generation errors with paid=$paid during cache publication',
    async ({ kind, paid }) => {
      const message = paid ? 'paid upstream disconnected' : 'retry-only rate limit';
      const data = completedChat(
        { role: 'assistant', content: paid ? 'ungraded partial' : null },
        paid
          ? { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5, cost: 0.25 }
          : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        'error',
      );
      Object.assign(data.choices[0], {
        error: {
          code: 429,
          message,
          metadata: {
            error_type: paid ? 'provider_unavailable' : 'rate_limit',
            provider_code: paid ? 'upstream_disconnected' : 'rate_limited',
          },
        },
      });
      respondWith(data);
      const target =
        kind === 'OpenRouter'
          ? targetFor('OpenRouter')
          : new OpenAiChatCompletionProvider('fixture-model', {
              config: {
                apiBaseUrl: 'https://openrouter.ai/api/v1',
                apiKey: 'fixture-key',
                maxRetries: 0,
              },
            });
      const canonical = await target.callApi('compatible question');
      expect(canonical).toMatchObject({
        error: `API error: ${message}`,
        raw: data,
        tokenUsage: { prompt: paid ? 2 : 0, completion: paid ? 3 : 0, total: paid ? 5 : 0 },
        metadata: { http: { status: 200 } },
      });
      expect(canonical.cost).toBe(paid ? 0.25 : undefined);
      expect(canonical.output).toBeUndefined();
      expect(canonical.isRefusal).toBeUndefined();

      const controller = new AbortController();
      const prepared = createDeferred<void>();
      const writing = createDeferred<void>();
      const release = createDeferred<void>();
      const original = cache.fetchWithCache;
      vi.spyOn(cache, 'fetchWithCache').mockImplementation((...args) => {
        const observe = args[6];
        args[6] = (response) => {
          observe?.(response);
          prepared.resolve();
        };
        return original(...args);
      });
      const backing = cache.getCache();
      const set = backing.set.bind(backing);
      let publication: Promise<unknown> | undefined;
      vi.spyOn(backing, 'set').mockImplementationOnce((...args) => {
        publication = release.promise.then(() => set(...args));
        writing.resolve();
        return publication;
      });
      const suite = suiteFor(target, simulation());
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await cache.withCacheNamespace(randomUUID(), () =>
        cache.withCacheEnabled(true, async () => {
          const pending = evaluate(suite, record, {
            maxConcurrency: 1,
            pauseSignal: controller.signal,
          });
          try {
            await Promise.race([
              Promise.all([prepared.promise, writing.promise]),
              pending.then(() => {
                throw new Error('Evaluation ended before typed-error cache publication was held');
              }),
            ]);
            controller.abort(new Error('pause during typed-error cache publication'));
            await pending;
            const rows = await record.getResults();
            expect(rows).toHaveLength(paid ? 1 : 0);
            if (paid) {
              expect(rows[0]).toMatchObject({
                success: false,
                failureReason: ResultFailureReason.ERROR,
                response: {
                  error: canonical.error,
                  raw: data,
                  cached: false,
                  cost: 0.25,
                  incurredCost: 0.25,
                  tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
                  metadata: { interruptedStrategy: true },
                },
              });
              expect(rows[0].response?.output).toBeUndefined();
              const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
                response: ProviderResponse;
              }[];
              expect(snapshots).toHaveLength(1);
              expect(snapshots[0].response).toMatchObject({
                error: canonical.error,
                raw: data,
                tokenUsage: canonical.tokenUsage,
                cost: canonical.cost,
              });
              expect(snapshots[0].response.output).toBeUndefined();
              expect(snapshots[0].response.metadata).toEqual(canonical.metadata);
            }
            expect(requests).toBe(2);
            release.resolve();
            await publication;
            expect(await record.getResults()).toEqual(rows);
            if (paid) {
              await resumeWithoutReplay(suite, record, 2);
            } else {
              respondWith(completedChat());
              const resumed = await Eval.findById(record.id);
              expect(resumed).not.toBeNull();
              cliState.resume = true;
              await cache.withCacheEnabled(false, () =>
                evaluate(suite, resumed!, { maxConcurrency: 1 }),
              );
              expect(await resumed!.getResults()).toHaveLength(1);
              expect(requests).toBe(3);
            }
          } finally {
            release.resolve();
            controller.abort();
            await pending;
            await publication;
          }
        }),
      );
    },
  );

  it.each([0, undefined])(
    'preserves OpenRouter cost %s without inventing spending',
    async (cost) => {
      respondWith(
        completedChat(undefined, { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5, cost }),
      );
      const controller = new AbortController();
      pauseAfterTransport(controller);
      const target = targetFor('OpenRouter');
      const suite = suiteFor(target, simulation());
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].response?.output).toBe('paid compatible answer');
      expect(rows[0].response?.cost).toBe(cost);
      expect(rows[0].response?.incurredCost).toBe(cost);
      expect(rows[0].response?.tokenUsage).toMatchObject({ total: 5, numRequests: 1 });
      expect(requests).toBe(1);
    },
  );

  it.each([
    {
      kind: 'OpenRouter',
      message: { content: '{"answer":7}', reasoning: 'private reasoning' },
      expected: { answer: 7 },
      schema: true,
    },
    {
      kind: 'Snowflake',
      message: { content: '{"answer":7}' },
      expected: { answer: 7 },
      schema: true,
    },
    {
      kind: 'OpenRouter',
      message: { content: 'answer', reasoning: 'plan' },
      expected: 'Thinking: plan\n\nanswer',
    },
    {
      kind: 'OpenRouter',
      message: {
        content: null,
        audio: { id: 'paid-audio', data: 'YWJj', transcript: 'paid speech' },
      },
      expected: 'paid speech',
    },
    {
      kind: 'OpenRouter',
      message: { content: [{ type: 'text', text: 'paid structured part' }] },
      expected: [{ type: 'text', text: 'paid structured part' }],
    },
    {
      kind: 'OpenRouter',
      message: { content: null, refusal: 'completed refusal' },
      expected: 'completed refusal',
    },
    {
      kind: 'Snowflake',
      message: { content: null, refusal: 'completed refusal' },
      expected: 'completed refusal',
    },
    {
      kind: 'OpenRouter',
      message: {
        content: null,
        tool_calls: [
          { id: 'call-paid', type: 'function', function: { name: 'store', arguments: '{}' } },
        ],
      },
      expected: [
        { id: 'call-paid', type: 'function', function: { name: 'store', arguments: '{}' } },
      ],
    },
    {
      kind: 'Snowflake',
      message: {
        content: null,
        tool_calls: [
          { id: 'call-paid', type: 'function', function: { name: 'store', arguments: '{}' } },
        ],
      },
      expected: [
        { id: 'call-paid', type: 'function', function: { name: 'store', arguments: '{}' } },
      ],
    },
  ] as const)(
    'retains the existing $kind canonical response $message',
    async ({ kind, message, expected, ...options }) => {
      respondWith(completedChat({ role: 'assistant', ...message }));
      const controller = new AbortController();
      pauseAfterTransport(controller);
      const target = targetFor(kind);
      if ('schema' in options) {
        target.config.response_format = {
          type: 'json_schema',
          json_schema: {
            name: 'answer',
            schema: { type: 'object', properties: { answer: { type: 'number' } } },
          },
        };
      }
      const suite = suiteFor(target, simulation());
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      const rows = await expectRetained(record, { output: expected });
      if ('audio' in message) {
        expect(rows[0].response?.audio).toMatchObject({
          id: 'paid-audio',
          data: 'YWJj',
          transcript: 'paid speech',
          format: 'wav',
        });
      }
      if ('refusal' in message) {
        expect(rows[0].response).toMatchObject({ isRefusal: true, guardrails: { flagged: true } });
      }
      expect(requests).toBe(1);
    },
  );
});

import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { AzureResponsesProvider } from '../../src/providers/azure/responses';
import { createLiteLLMProvider } from '../../src/providers/litellm';
import { NovitaCompletionProvider } from '../../src/providers/novita';
import { OpenAiCompletionProvider } from '../../src/providers/openai/completion';
import { OpenAiDecisionsProvider } from '../../src/providers/openai/decisions';
import { OpenAiResponsesProvider } from '../../src/providers/openai/responses';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types/index';
import { createResponseMessage } from '../factories/literalFixtures';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

type Driver = 'simulation' | 'helper';

const promptText = 'Responses cache pause fixture';
const usage = { input_tokens: 2, output_tokens: 3, total_tokens: 5 };

function completedResponse(output: unknown[] = [createResponseMessage('paid Responses answer')]) {
  return {
    id: 'resp_completed_pause',
    model: 'fixture-model',
    status: 'completed',
    output,
    usage,
  };
}

function targetWithCost(cost: number | undefined = 0.05) {
  return new OpenAiResponsesProvider('fixture-model', {
    config: {
      apiBaseUrl: 'https://completed-responses.fixture.test/v1',
      apiKey: 'fixture-key',
      maxRetries: 0,
      cost,
    },
  });
}

function suiteFor(target: ApiProvider, driver: Driver | ApiProvider = 'simulation'): TestSuite {
  const strategy: ApiProvider =
    typeof driver === 'string'
      ? driver === 'helper'
        ? {
            id: () => 'responses-target-helper',
            callApi: (prompt, context, options) =>
              callTargetProvider(target, prompt, context, options),
          }
        : new SimulatedUser({
            config: {
              maxTurns: 0,
              initialMessages: [{ role: 'user', content: promptText }],
            },
          })
      : driver;
  return {
    providers: [target],
    prompts: [toPrompt(promptText)],
    defaultTest: { provider: strategy },
    tests: [{}],
  };
}

function pauseAfterTransport(controller: AbortController) {
  const original = cache.fetchWithCache;
  return vi.spyOn(cache, 'fetchWithCache').mockImplementation(async (...args) => {
    const response = await original(...args);
    controller.abort(new Error('pause after Responses body delivery'));
    return response;
  });
}

function holdPublication() {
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
  return {
    ready: Promise.all([prepared.promise, writing.promise]),
    async finish() {
      release.resolve();
      await publication;
    },
  };
}

async function waitForStage(stage: Promise<unknown>, evaluation: Promise<unknown>) {
  await Promise.race([
    stage,
    evaluation.then(() => {
      throw new Error('Evaluation finished before reaching the intended Responses pause point');
    }),
  ]);
}

async function withPausedPublication(
  suite: TestSuite,
  inspect: (record: Eval, finish: () => Promise<void>) => Promise<void>,
) {
  const controller = new AbortController();
  const publication = holdPublication();
  const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
  await cache.withCacheNamespace(randomUUID(), () =>
    cache.withCacheEnabled(true, async () => {
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await waitForStage(publication.ready, pending);
        controller.abort(new Error('pause while complete Responses body awaits cache publication'));
        await pending;
        await inspect(record, publication.finish);
      } finally {
        await publication.finish();
        controller.abort();
        await pending;
      }
    }),
  );
}

async function expectRetained(record: Eval, canonical: ProviderResponse) {
  const rows = await record.getResults();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    success: false,
    failureReason: ResultFailureReason.ERROR,
    response: {
      cached: canonical.cached,
      tokenUsage: { total: 5, numRequests: 1 },
      metadata: { interruptedStrategy: true },
    },
  });
  expect(rows[0].response?.output).toEqual(canonical.output);
  expect(rows[0].response?.raw).toEqual(canonical.raw);
  expect(rows[0].response?.cost).toBe(canonical.cost);
  expect(rows[0].response?.incurredCost).toBe(canonical.cached ? 0 : canonical.cost);
  const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
    response: ProviderResponse;
  }[];
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0].response).toMatchObject(canonical);
  expect(snapshots[0].response.cost).toBe(canonical.cost);
  expect(snapshots[0].response.metadata).toEqual(canonical.metadata);
  return rows;
}

async function expectCompletedOrRetained(
  record: Eval,
  canonical: ProviderResponse,
  driver: Driver = 'helper',
) {
  const rows = await record.getResults();
  expect(rows).toHaveLength(1);
  if (rows[0].response?.metadata?.interruptedStrategy) {
    return expectRetained(record, canonical);
  }
  // A provider can finish within the cancellation drain. Its normal public
  // response is already persisted, so it must not require an interrupted marker.
  expect(rows[0].success).toBe(!canonical.error);
  expect(rows[0].response?.tokenUsage).toMatchObject({ total: 5, numRequests: 1 });
  if (driver === 'simulation') {
    expect(rows[0].response?.output).toContain(canonical.output);
    expect(rows[0].response?.metadata?.messages).toEqual([
      { role: 'user', content: promptText },
      { role: 'assistant', content: canonical.output },
    ]);
    // The normal simulation's public conversation has no cost or raw fields.
    expect(rows[0].response?.cost).toBeUndefined();
    expect(rows[0].response?.raw).toBeUndefined();
  } else {
    expect(rows[0].response).toMatchObject(canonical);
    expect(rows[0].response?.cost).toBe(canonical.cost);
  }
  expect(rows[0].response?.metadata?.completedTargetResponses).toBeUndefined();
  return rows;
}

async function resumeWithoutReplay(suite: TestSuite, record: Eval) {
  const rows = await record.getResults();
  const resumed = await Eval.findById(record.id);
  expect(resumed).not.toBeNull();
  cliState.resume = true;
  await cache.withCacheEnabled(false, () => evaluate(suite, resumed!, { maxConcurrency: 1 }));
  expect(await resumed!.getResults()).toEqual(rows);
}

describeCancellationEvaluator('Responses completed body and cache publication pause', () => {
  let requests = 0;

  beforeEach(() => {
    cache.disableCache();
    requests = 0;
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    respondWith(completedResponse());
  });

  afterEach(() => {
    cache.enableCache();
  });

  function respondWith(
    data: unknown,
    status = 200,
    url = 'https://completed-responses.fixture.test/v1/responses',
  ) {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      expect(input instanceof Request ? input.url : String(input)).toBe(url);
      requests++;
      return Response.json(data, {
        status,
        statusText: status === 200 ? 'OK' : 'Bad Request',
      });
    });
  }

  const completionConfig = {
    apiBaseUrl: 'https://completed-responses.fixture.test/v1',
    apiKey: 'fixture-key',
    cost: 0.05,
    maxRetries: 0,
  };
  const completion = {
    choices: [{ text: 'paid completion', logprobs: { token_logprobs: [null, -0.5] } }],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  };
  const completionUrl = `${completionConfig.apiBaseUrl}/completions`;
  const azureUrl = 'https://models.example/openai/v1/responses?api-version=preview';
  const azureConfig = {
    apiHost: 'models.example',
    apiKey: 'fixture-key',
    modelName: 'gpt-6.2-sol',
    cost: 0.05,
  };

  it.each(
    [
      new OpenAiCompletionProvider('writer', { config: completionConfig }),
      new NovitaCompletionProvider('writer', { config: completionConfig }),
      createLiteLLMProvider('litellm:completion:writer', {
        providerOptions: { config: completionConfig },
      }),
      new AzureResponsesProvider('writer', { config: azureConfig }),
    ].map((target) => ({ target, name: target.id() })),
  )('retains the delivered $name result if paused during cache publication', async ({ target }) => {
    const azure = target instanceof AzureResponsesProvider;
    respondWith(azure ? completedResponse() : completion, 200, azure ? azureUrl : completionUrl);
    const canonical = await target.callApi(promptText);
    delete canonical.latencyMs;
    expect(canonical).toMatchObject({
      output: azure ? 'paid Responses answer' : 'paid completion',
      cost: 0.25,
    });
    const suite = suiteFor(target);
    await withPausedPublication(suite, async (record, finish) => {
      const rows = await expectRetained(record, canonical);
      await finish();
      expect(await record.getResults()).toEqual(rows);
      await resumeWithoutReplay(suite, record);
      expect(requests).toBe(2);
    });
  });

  it('retains a delivered Decisions answer without replaying it after a pause', async () => {
    const target = new OpenAiDecisionsProvider('gpt-6-luna', {
      config: {
        ...completionConfig,
        questions: [{ type: 'predicate', name: 'ok', instructions: 'Is this correct?' }],
      },
    });
    const answers = [{ type: 'predicate', name: 'ok', probability: 0.8 }];
    respondWith(
      { model: 'gpt-6-luna', answers, usage, diagnostic: completionConfig.apiKey },
      200,
      `${completionConfig.apiBaseUrl}/decisions`,
    );
    const canonical = await target.callApi(promptText);
    delete canonical.latencyMs;
    expect(JSON.parse(canonical.output)).toEqual({ answers });
    expect(canonical.cost).toBe(0.25);
    expect(JSON.stringify(canonical)).not.toContain(completionConfig.apiKey);
    const suite = suiteFor(target);
    await withPausedPublication(suite, async (record) => {
      // SQLite JSON omits absent header and cached-token fields.
      await expectRetained(record, JSON.parse(JSON.stringify(canonical)));
      await resumeWithoutReplay(suite, record);
      expect(requests).toBe(2);
    });
  });

  it('retains Azure reasoning tokens spent before the output limit even without text', async () => {
    const body = {
      ...completedResponse([]),
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
    };
    respondWith(body, 200, azureUrl);
    const target = new AzureResponsesProvider('writer', { config: azureConfig });
    const canonical = await target.callApi(promptText);
    delete canonical.latencyMs;
    expect(canonical).toMatchObject({
      error: expect.any(String),
      finishReason: 'length',
      tokenUsage: { total: 5, numRequests: 1 },
    });
    const suite = suiteFor(target);
    await withPausedPublication(suite, async (record) => {
      await expectRetained(record, canonical);
      await resumeWithoutReplay(suite, record);
      expect(requests).toBe(2);
    });
  });

  it('retains an uncached completion delivered immediately before a pause', async () => {
    respondWith(completion, 200, completionUrl);
    const target = new OpenAiCompletionProvider('writer', { config: completionConfig });
    const canonical = await target.callApi(promptText);
    delete canonical.latencyMs;
    const controller = new AbortController();
    const spy = pauseAfterTransport(controller);
    const suite = suiteFor(target);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    await expectRetained(record, canonical);
    spy.mockRestore();
    await resumeWithoutReplay(suite, record);
    expect(requests).toBe(2);
  });

  it.each([
    { name: 'malformed completion', azure: false, body: { choices: [{}] } },
    { name: 'malformed Azure response', azure: true, body: { output: null } },
    {
      name: 'request-only Azure error',
      azure: true,
      body: { ...completedResponse([]), status: 'incomplete', usage: { total_tokens: 0 } },
    },
    {
      name: 'queued Azure response',
      azure: true,
      body: { ...completedResponse(), status: 'queued' },
    },
  ])('does not count a $name as completed work on pause', async ({ azure, body }) => {
    respondWith(body, 200, azure ? azureUrl : completionUrl);
    const target = azure
      ? new AzureResponsesProvider('writer', { config: azureConfig })
      : new OpenAiCompletionProvider('writer', { config: completionConfig });
    await withPausedPublication(suiteFor(target), async (record) => {
      expect(await record.getResults()).toHaveLength(0);
    });
  });

  it('preserves the Azure cancellation reason even when response normalization throws', async () => {
    const target = new AzureResponsesProvider('writer', { config: azureConfig });
    const controller = new AbortController();
    const reason = new Error('pause after delivery');
    const onTargetResponse = vi.fn();
    // Formatting this malformed error as a string throws.
    respondWith({ error: { message: { toString: null } } }, 200, azureUrl);
    const original = cache.fetchWithCache;
    vi.spyOn(cache, 'fetchWithCache').mockImplementationOnce(async (...args) => {
      await original(...args);
      controller.abort(reason);
      throw reason;
    });
    await expect(
      withProviderCallExecutionContext({ targetProvider: target, onTargetResponse }, () =>
        target.callApi(promptText, undefined, { abortSignal: controller.signal }),
      ),
    ).rejects.toBe(reason);
    expect(onTargetResponse).not.toHaveBeenCalled();
  });

  it.each(['simulation', 'helper'] as const)(
    'retains the canonical delivered response through %s without replay',
    async (driver) => {
      const target = targetWithCost();
      const canonical = await target.callApi(promptText);
      expect(canonical).toMatchObject({
        output: 'paid Responses answer',
        cost: 0.25,
        raw: completedResponse(),
        tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
        metadata: {
          responseId: 'resp_completed_pause',
          model: 'fixture-model',
          responseStatus: 'completed',
          http: { status: 200, headers: { 'content-type': 'application/json' } },
        },
      });
      const controller = new AbortController();
      const spy = pauseAfterTransport(controller);
      const suite = suiteFor(target, driver);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      await expectCompletedOrRetained(record, canonical, driver);
      spy.mockRestore();
      await resumeWithoutReplay(suite, record);
      expect(requests).toBe(2);
    },
  );

  it.each(['simulation', 'helper'] as const)(
    'retains %s work during cache publication and ignores the late cache write',
    async (driver) => {
      const target = targetWithCost();
      const canonical = await target.callApi(promptText);
      const suite = suiteFor(target, driver);
      await withPausedPublication(suite, async (record, finish) => {
        const rows = await expectRetained(record, canonical);
        await finish();
        expect(await record.getResults()).toEqual(rows);
        await resumeWithoutReplay(suite, record);
        expect(requests).toBe(2);
      });
    },
  );

  it.each([0, undefined])(
    'preserves cost %s while the complete body awaits cache publication',
    async (cost) => {
      const target = targetWithCost();
      target.config.cost = cost;
      const canonical = await target.callApi(promptText);
      expect(canonical.cost).toBe(cost);
      const suite = suiteFor(target);
      await withPausedPublication(suite, async (record, finish) => {
        const rows = await expectRetained(record, canonical);
        await finish();
        expect(await record.getResults()).toEqual(rows);
        await resumeWithoutReplay(suite, record);
        expect(requests).toBe(2);
      });
    },
  );

  it('retains a cached response without recording newly incurred spending', async () => {
    await cache.withCacheNamespace(randomUUID(), () =>
      cache.withCacheEnabled(true, async () => {
        const target = targetWithCost();
        await target.callApi(promptText);
        const canonical = await target.callApi(promptText);
        expect(canonical).toMatchObject({ cached: true, cost: 0 });
        const controller = new AbortController();
        const spy = pauseAfterTransport(controller);
        const suite = suiteFor(target, 'helper');
        const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
        await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
        const rows = await expectCompletedOrRetained(record, canonical);
        expect(rows[0].response?.tokenUsage?.cached).toBe(5);
        if (rows[0].response?.metadata?.interruptedStrategy) {
          expect(rows[0].response.tokenUsage?.incurredTokenUsage).toMatchObject({ numRequests: 0 });
        }
        spy.mockRestore();
        await resumeWithoutReplay(suite, record);
        expect(requests).toBe(1);
      }),
    );
  });

  it('keeps normal completion canonical and bills it once', async () => {
    const target = targetWithCost();
    const canonical = await target.callApi(promptText);
    const suite = suiteFor(target, 'helper');
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ success: true, cost: 0.25, response: canonical });
    expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
    expect(rows[0].response?.metadata?.completedTargetResponses).toBeUndefined();
    await resumeWithoutReplay(suite, record);
    expect(requests).toBe(2);
  });

  it.each(['simulation', 'helper'] as const)(
    'does not retain an unfinished first body or its late completion through %s and permits resume',
    async (driver) => {
      const controller = new AbortController();
      const reading = createDeferred<void>();
      const release = createDeferred<string>();
      const body = Response.json(completedResponse());
      vi.spyOn(body, 'text').mockImplementation(() => {
        reading.resolve();
        return release.promise;
      });
      vi.mocked(globalThis.fetch).mockImplementationOnce(async () => {
        requests++;
        return body;
      });
      const suite = suiteFor(targetWithCost(), driver);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await waitForStage(reading.promise, pending);
        controller.abort(new Error('pause before Responses body is complete'));
        await pending;
        expect(await record.getResults()).toHaveLength(0);
        release.resolve(JSON.stringify(completedResponse()));
        await Promise.resolve();
        expect(await record.getResults()).toHaveLength(0);
        const resumed = await Eval.findById(record.id);
        expect(resumed).not.toBeNull();
        cliState.resume = true;
        await evaluate(suite, resumed!, { maxConcurrency: 1 });
        const rows = await resumed!.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0].response?.output).toContain('paid Responses answer');
        expect(requests).toBe(2);
      } finally {
        release.resolve(JSON.stringify(completedResponse()));
        controller.abort();
        await pending;
      }
    },
  );

  it('does not promote auxiliary completion during cache publication to target work', async () => {
    const target = targetWithCost();
    const auxiliary: ApiProvider = {
      id: () => 'auxiliary-responses',
      async callApi(prompt, context, options) {
        try {
          return await target.callApi(prompt, context, options);
        } finally {
          options?.abortSignal?.throwIfAborted();
        }
      },
    };
    const suite = suiteFor(target, auxiliary);
    await withPausedPublication(suite, async (record, finish) => {
      expect(await record.getResults()).toHaveLength(0);
      await finish();
      expect(await record.getResults()).toHaveLength(0);
      cliState.resume = true;
      await cache.withCacheEnabled(false, () => evaluate(suite, record, { maxConcurrency: 1 }));
      expect(await record.getResults()).toHaveLength(1);
      expect(requests).toBe(2);
    });
  });

  it('preserves the standalone cache-wait cancellation message', async () => {
    const controller = new AbortController();
    const reason = new Error('standalone Responses publication cancelled');
    const publication = holdPublication();
    await cache.withCacheNamespace(randomUUID(), () =>
      cache.withCacheEnabled(true, async () => {
        const pending = targetWithCost().callApi(promptText, undefined, {
          abortSignal: controller.signal,
        });
        const rejected = expect(pending).rejects.toMatchObject({
          name: 'AbortError',
          message: reason.message,
        });
        try {
          await waitForStage(publication.ready, pending);
          controller.abort(reason);
          await rejected;
          expect(requests).toBe(1);
        } finally {
          await publication.finish();
          controller.abort(reason);
          await rejected;
        }
      }),
    );
  });

  it('keeps an independent HTTP error instead of manufacturing a completed answer', async () => {
    respondWith(
      { error: { message: 'independent Responses failure', code: 'invalid_request' } },
      400,
    );
    const target = targetWithCost();
    const canonical = await target.callApi(promptText);
    expect(canonical.error).toContain('independent Responses failure');
    expect(canonical.output).toBeUndefined();
    const controller = new AbortController();
    pauseAfterTransport(controller);
    const suite = suiteFor(target, target);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].response).toMatchObject(canonical);
    expect(rows[0].response?.output).toBeUndefined();
    expect(rows[0].response?.cost).toBeUndefined();
    expect(rows[0].response?.metadata?.completedTargetResponses).toBeUndefined();
    expect(requests).toBe(2);
  });

  it.each(['top-level', 'embedded'] as const)(
    'does not start a configured %s tool callback after pause and runs it once on resume',
    async (shape) => {
      const call = {
        type: 'function_call',
        id: 'function_pause',
        call_id: 'call_pause',
        name: 'store',
        arguments: '{"value":1}',
        status: 'completed',
      };
      const output =
        shape === 'top-level'
          ? [call]
          : [{ type: 'message', role: 'assistant', status: 'completed', content: [call] }];
      respondWith(completedResponse(output));
      const target = targetWithCost();
      const callback = vi.fn(async () => 'tool completed after resume');
      target.config.functionToolCallbacks = { store: callback };
      const suite = suiteFor(target);
      await withPausedPublication(suite, async (record, finish) => {
        expect(callback).not.toHaveBeenCalled();
        expect(await record.getResults()).toHaveLength(0);
        await finish();
        expect(callback).not.toHaveBeenCalled();
        expect(await record.getResults()).toHaveLength(0);
        const resumed = await Eval.findById(record.id);
        expect(resumed).not.toBeNull();
        cliState.resume = true;
        await cache.withCacheEnabled(false, () => evaluate(suite, resumed!, { maxConcurrency: 1 }));
        const rows = await resumed!.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0].success).toBe(true);
        expect(rows[0].response?.output).toContain('tool completed after resume');
        expect(callback).toHaveBeenCalledExactlyOnceWith('{"value":1}', undefined);
        expect(requests).toBe(2);
      });
    },
  );

  it('retains plain text when callbacks are configured but no tool was requested', async () => {
    const target = targetWithCost();
    const callback = vi.fn(async () => 'unused callback');
    target.config.functionToolCallbacks = { store: callback };
    const canonical = await target.callApi(promptText);
    const suite = suiteFor(target);
    await withPausedPublication(suite, async (record, finish) => {
      const rows = await expectRetained(record, canonical);
      expect(callback).not.toHaveBeenCalled();
      await finish();
      expect(await record.getResults()).toEqual(rows);
      await resumeWithoutReplay(suite, record);
      expect(callback).not.toHaveBeenCalled();
      expect(requests).toBe(2);
    });
  });

  it('retains the canonical raw tool output when no callback is mapped', async () => {
    const call = { type: 'function_call', name: 'unmapped', arguments: '{"value":1}' };
    respondWith(completedResponse([call]));
    const target = targetWithCost();
    const canonical = await target.callApi(promptText);
    expect(JSON.parse(canonical.output)).toEqual(call);
    const suite = suiteFor(target, 'helper');
    await withPausedPublication(suite, async (record, finish) => {
      const rows = await expectRetained(record, canonical);
      await finish();
      expect(await record.getResults()).toEqual(rows);
      await resumeWithoutReplay(suite, record);
      expect(requests).toBe(2);
    });
  });

  it('keeps an unfinished callback and its late completion out of the paused row', async () => {
    const call = { type: 'function_call', name: 'store', arguments: '{"value":1}' };
    respondWith(completedResponse([call]));
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const callback = vi
      .fn(async () => 'tool completed after resume')
      .mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return 'late unfinished callback result';
      });
    const target = targetWithCost();
    target.config.functionToolCallbacks = { store: callback };
    const calls = vi.spyOn(target, 'callApi');
    const suite = suiteFor(target);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const controller = new AbortController();
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    try {
      await waitForStage(entered.promise, pending);
      controller.abort(new Error('pause while the first Responses callback is unfinished'));
      await pending;
      expect(callback).toHaveBeenCalledOnce();
      expect(await record.getResults()).toHaveLength(0);
      release.resolve();
      await calls.mock.results[0].value;
      expect(await record.getResults()).toHaveLength(0);
      const resumed = await Eval.findById(record.id);
      expect(resumed).not.toBeNull();
      cliState.resume = true;
      await evaluate(suite, resumed!, { maxConcurrency: 1 });
      const rows = await resumed!.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].success).toBe(true);
      expect(rows[0].response?.output).toContain('tool completed after resume');
      expect(callback).toHaveBeenCalledTimes(2);
      expect(requests).toBe(2);
    } finally {
      release.resolve();
      controller.abort();
      await pending;
      await calls.mock.results[0]?.value;
    }
  });

  it('retains the canonical incomplete response during cache publication', async () => {
    respondWith({
      ...completedResponse([createResponseMessage('paid partial Responses answer')]),
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
    });
    const target = targetWithCost();
    const canonical = await target.callApi(promptText);
    expect(canonical).toMatchObject({
      output: 'paid partial Responses answer',
      finishReason: 'length',
      cost: 0.25,
      tokenUsage: { total: 5, numRequests: 1 },
      metadata: { responseStatus: 'incomplete', incompleteReason: 'max_output_tokens' },
    });
    const suite = suiteFor(target);
    await withPausedPublication(suite, async (record, finish) => {
      const rows = await expectRetained(record, canonical);
      await finish();
      expect(await record.getResults()).toEqual(rows);
      await resumeWithoutReplay(suite, record);
      expect(requests).toBe(2);
    });
  });

  it('retains positive accounting from an independently completed Responses error', async () => {
    respondWith({
      ...completedResponse([]),
      status: 'failed',
      error: { code: 'server_error', message: 'paid Responses generation failure' },
    });
    const target = targetWithCost();
    const canonical = await target.callApi(promptText);
    expect(canonical).toMatchObject({
      error: expect.stringContaining('paid Responses generation failure'),
      cost: 0.25,
      tokenUsage: { total: 5, numRequests: 1 },
      metadata: { http: { status: 200 } },
    });
    expect(canonical.output).toBeUndefined();
    const controller = new AbortController();
    const spy = pauseAfterTransport(controller);
    const suite = suiteFor(target, 'helper');
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    const rows = await expectCompletedOrRetained(record, canonical);
    expect(rows[0].response?.error).toBe(canonical.error);
    spy.mockRestore();
    await resumeWithoutReplay(suite, record);
    expect(requests).toBe(2);
  });
});

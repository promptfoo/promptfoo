import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { HttpProvider } from '../../src/providers/http';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types/index';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

type Mode = 'structured' | 'raw';
type Driver = 'simulation' | 'helper';

const modes = ['structured', 'raw'] as const;
const promptText = 'HTTP completed response fixture';
const endpoint = 'https://completed-http.fixture.test/api';
const usage = { prompt: 2, completion: 3, total: 5, numRequests: 1 };

function completedBody(cost: number | undefined = 0.25) {
  return {
    answer: 'paid HTTP answer',
    tokenUsage: usage,
    cost,
    sessionId: 'session-completed-http',
  };
}

function targetFor(mode: Mode, config: Record<string, unknown> = {}) {
  return new HttpProvider(endpoint, {
    config: {
      ...(mode === 'raw'
        ? {
            request:
              'POST /api HTTP/1.1\nHost: completed-http.fixture.test\nContent-Type: application/json\n\n{"prompt":"{{prompt}}"}',
          }
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: { prompt: '{{prompt}}' },
          }),
      maxRetries: 0,
      tokenEstimation: { enabled: false },
      sessionParser: 'data.body.sessionId',
      transformResponse: '({ output: json.answer, tokenUsage: json.tokenUsage, cost: json.cost })',
      ...config,
    },
  });
}

function suiteFor(target: ApiProvider, driver: Driver | ApiProvider = 'simulation'): TestSuite {
  const strategy: ApiProvider =
    typeof driver === 'string'
      ? driver === 'helper'
        ? {
            id: () => 'http-completed-target-helper',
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
    const result = await original(...args);
    controller.abort(new Error('pause after HTTP body delivery'));
    return result;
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
      throw new Error('Evaluation finished before the intended HTTP pause point');
    }),
  ]);
}

async function withPausedPublication(
  suite: TestSuite,
  inspect: (record: Eval, finish: () => Promise<void>) => Promise<void>,
  beforePause?: () => void,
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
        beforePause?.();
        controller.abort(new Error('pause while complete HTTP body awaits cache publication'));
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

function expectCanonical(response: ProviderResponse | undefined, canonical: ProviderResponse) {
  // A second real request has its own measured latency; all canonical payload,
  // session, accounting and HTTP metadata must still agree with a normal call.
  expect(response?.output).toEqual(canonical.output);
  expect(response?.raw).toEqual(canonical.raw);
  expect(response?.cost).toBe(canonical.cost);
  expect(response?.cached).toBe(canonical.cached);
  expect(response?.sessionId).toBe(canonical.sessionId);
  expect(response?.tokenUsage).toMatchObject(usage);
  expect(response?.metadata?.http).toEqual(canonical.metadata?.http);
  expect(response?.latencyMs).toEqual(expect.any(Number));
}

async function expectRetained(record: Eval, canonical: ProviderResponse) {
  const rows = await record.getResults();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    success: false,
    failureReason: ResultFailureReason.ERROR,
    response: {
      tokenUsage: usage,
      metadata: { interruptedStrategy: true },
    },
  });
  expect(rows[0].response?.output).toEqual(canonical.output);
  expect(rows[0].response?.raw).toEqual(canonical.raw);
  expect(rows[0].response?.cost).toBe(canonical.cost);
  expect(rows[0].response?.incurredCost).toBe(canonical.cached ? 0 : canonical.cost);
  const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
    response: ProviderResponse;
    accountingOnly?: boolean;
  }[];
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0].accountingOnly).toBeUndefined();
  expectCanonical(snapshots[0].response, canonical);
  return rows;
}

async function expectCompletedOrRetained(record: Eval, canonical: ProviderResponse) {
  const rows = await record.getResults();
  expect(rows).toHaveLength(1);
  if (rows[0].response?.metadata?.interruptedStrategy) {
    return expectRetained(record, canonical);
  }
  // A target that finishes within the drain keeps its ordinary result contract.
  expect(rows[0].success).toBe(true);
  expectCanonical(rows[0].response, canonical);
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

describeCancellationEvaluator('HTTP completed response and cache publication pause', () => {
  let requests = 0;

  function respondWith(data: unknown, status = 200) {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      const url = input instanceof Request ? input.url : String(input);
      expect(url).toBe(endpoint);
      expect(options?.method).toBe('POST');
      requests++;
      return Response.json(data, {
        status,
        statusText: status === 200 ? 'OK' : 'Bad Request',
        headers: { 'x-fixture-id': 'completed-http' },
      });
    });
  }

  beforeEach(() => {
    cache.disableCache();
    requests = 0;
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    respondWith(completedBody());
  });

  afterEach(() => {
    cache.enableCache();
  });

  it.each(modes)(
    'runs %s canonical parsers once before pause and never on late publication',
    async (mode) => {
      let paused = false;
      const validateStatus = vi.fn((status: number) => {
        expect(paused).toBe(false);
        return status === 200;
      });
      const sessionParser = vi.fn((response: { body: ReturnType<typeof completedBody> }) => {
        expect(paused).toBe(false);
        return response.body.sessionId;
      });
      const transformResponse = vi.fn((data: ReturnType<typeof completedBody>) => {
        expect(paused).toBe(false);
        return { output: data.answer, tokenUsage: data.tokenUsage, cost: data.cost };
      });
      const target = targetFor(mode, { validateStatus, sessionParser, transformResponse });
      const canonical = await target.callApi(promptText);
      for (const parser of [validateStatus, sessionParser, transformResponse]) {
        expect(parser).toHaveBeenCalledTimes(1);
        parser.mockClear();
      }
      const expectParsedOnce = () => {
        for (const parser of [validateStatus, sessionParser, transformResponse]) {
          expect(parser).toHaveBeenCalledTimes(1);
        }
      };
      const suite = suiteFor(target, 'helper');
      await withPausedPublication(
        suite,
        async (record, finish) => {
          const rows = await expectRetained(record, canonical);
          expectParsedOnce();
          await finish();
          expect(await record.getResults()).toEqual(rows);
          await resumeWithoutReplay(suite, record);
          expectParsedOnce();
          expect(requests).toBe(2);
        },
        () => {
          expectParsedOnce();
          paused = true;
        },
      );
    },
  );

  it.each(
    modes.flatMap((mode) =>
      (['simulation', 'helper'] as const).map((driver) => ({ mode, driver })),
    ),
  )(
    'retains $mode HTTP work during cache publication through $driver',
    async ({ mode, driver }) => {
      const target = targetFor(mode);
      const canonical = await target.callApi(promptText);
      expect(canonical).toMatchObject({
        output: 'paid HTTP answer',
        tokenUsage: usage,
        cost: 0.25,
        cached: false,
        sessionId: 'session-completed-http',
        metadata: { http: { status: 200, statusText: 'OK' } },
      });
      expect(canonical.raw).toBe(
        mode === 'structured' ? JSON.stringify(completedBody()) : undefined,
      );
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

  it.each(modes.flatMap((mode) => [0, undefined].map((cost) => ({ mode, cost }))))(
    'preserves $mode explicit or unknown cost $cost during publication',
    async ({ mode, cost }) => {
      respondWith({ ...completedBody(), cost });
      const target = targetFor(mode);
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

  it.each(modes.flatMap((mode) => [false, true].map((paid) => ({ mode, paid }))))(
    'requires completed work for a $mode transformed error during publication (paid: $paid)',
    async ({ mode, paid }) => {
      const diagnostic = paid ? 'Completed HTTP diagnostic' : '429 retry-only HTTP limit';
      const tokenUsage = paid ? usage : { prompt: 0, completion: 0, total: 0, numRequests: 1 };
      respondWith({
        sessionId: 'session-completed-http',
        response: { error: diagnostic, tokenUsage, cost: paid ? 0.25 : 0 },
      });
      const target = targetFor(mode, { transformResponse: 'json.response' });
      const canonical = await target.callApi(promptText);
      expect(canonical).toMatchObject({
        error: diagnostic,
        tokenUsage,
        cost: paid ? 0.25 : 0,
        metadata: { http: { status: 200 } },
      });
      expect(canonical.output).toBeUndefined();
      const suite = suiteFor(target, 'helper');
      await withPausedPublication(suite, async (record, finish) => {
        if (paid) {
          const rows = await expectRetained(record, canonical);
          expect(rows[0].response?.error).toBe(diagnostic);
          await finish();
          expect(await record.getResults()).toEqual(rows);
          await resumeWithoutReplay(suite, record);
          expect(requests).toBe(2);
          return;
        }
        expect(await record.getResults()).toHaveLength(0);
        await finish();
        expect(await record.getResults()).toHaveLength(0);
        respondWith({
          sessionId: 'session-completed-http',
          response: { output: 'HTTP target completed on resume', tokenUsage: usage, cost: 0.25 },
        });
        const resumed = await Eval.findById(record.id);
        expect(resumed).not.toBeNull();
        cliState.resume = true;
        await cache.withCacheEnabled(false, () => evaluate(suite, resumed!, { maxConcurrency: 1 }));
        const rows = await resumed!.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: true,
          response: { output: 'HTTP target completed on resume', tokenUsage: usage, cost: 0.25 },
        });
        expect(requests).toBe(3);
      });
    },
  );

  it.each(modes)('retains a %s cache hit without newly incurred spending', async (mode) => {
    await cache.withCacheNamespace(randomUUID(), () =>
      cache.withCacheEnabled(true, async () => {
        const target = targetFor(mode);
        await target.callApi(promptText);
        const canonical = await target.callApi(promptText);
        expect(canonical).toMatchObject({ cached: true, cost: 0.25, tokenUsage: usage });
        const controller = new AbortController();
        const spy = pauseAfterTransport(controller);
        const suite = suiteFor(target, 'helper');
        const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
        await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
        const rows = await expectCompletedOrRetained(record, canonical);
        if (rows[0].response?.metadata?.interruptedStrategy) {
          expect(rows[0].response.incurredCost).toBe(0);
          expect(rows[0].response.tokenUsage?.incurredTokenUsage?.numRequests).toBe(0);
        }
        spy.mockRestore();
        await resumeWithoutReplay(suite, record);
        expect(requests).toBe(1);
      }),
    );
  });

  it.each(modes)('keeps a %s result delivered with caching disabled', async (mode) => {
    const target = targetFor(mode);
    const canonical = await target.callApi(promptText);
    const controller = new AbortController();
    const spy = pauseAfterTransport(controller);
    const suite = suiteFor(target, 'helper');
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    await expectCompletedOrRetained(record, canonical);
    spy.mockRestore();
    await resumeWithoutReplay(suite, record);
    expect(requests).toBe(2);
  });

  it.each(modes)('keeps normal %s completion canonical and bills it once', async (mode) => {
    const target = targetFor(mode);
    const canonical = await target.callApi(promptText);
    const suite = suiteFor(target, 'helper');
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await expectCompletedOrRetained(record, canonical);
    expect(rows[0]).toMatchObject({ success: true, cost: 0.25 });
    expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
    await resumeWithoutReplay(suite, record);
    expect(requests).toBe(2);
  });

  it.each([
    { cached: false, bodyFirst: true },
    { cached: true, bodyFirst: true },
    { cached: false, bodyFirst: false },
    { cached: true, bodyFirst: false },
  ])(
    'orders body and pause in one turn (cache $cached, body first $bodyFirst)',
    async ({ cached, bodyFirst }) => {
      const controller = new AbortController();
      const reading = createDeferred<void>();
      const release = createDeferred<string>();
      const body = Response.json(completedBody());
      vi.spyOn(body, 'text').mockImplementation(() => {
        reading.resolve();
        return release.promise;
      });
      vi.mocked(globalThis.fetch).mockImplementationOnce(async () => {
        requests++;
        return body;
      });
      const suite = suiteFor(targetFor('structured'));
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = cache.withCacheNamespace(randomUUID(), () =>
        cache.withCacheEnabled(cached, () =>
          evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal }),
        ),
      );
      await waitForStage(reading.promise, pending);
      const complete = () => release.resolve(JSON.stringify(completedBody()));
      const pause = () => controller.abort(new Error('pause around HTTP body receipt'));
      for (const step of bodyFirst ? [complete, pause] : [pause, complete]) {
        step();
      }
      await pending;
      const rows = await record.getResults();
      expect(rows).toHaveLength(bodyFirst ? 1 : 0);
      if (bodyFirst) {
        expect(rows[0].response).toMatchObject({
          output: 'paid HTTP answer',
          cost: 0.25,
          tokenUsage: usage,
        });
        await resumeWithoutReplay(suite, record);
      }
      expect(requests).toBe(1);
    },
  );

  it.each(modes)('does not save an unfinished %s body or its late completion', async (mode) => {
    const controller = new AbortController();
    const reading = createDeferred<void>();
    const release = createDeferred<string>();
    const body = Response.json(completedBody());
    vi.spyOn(body, 'text').mockImplementation(() => {
      reading.resolve();
      return release.promise;
    });
    vi.mocked(globalThis.fetch).mockImplementationOnce(async () => {
      requests++;
      return body;
    });
    const transformResponse = vi.fn((data: ReturnType<typeof completedBody>) => ({
      output: data.answer,
      tokenUsage: data.tokenUsage,
      cost: data.cost,
    }));
    const suite = suiteFor(targetFor(mode, { transformResponse }), 'helper');
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    try {
      await waitForStage(reading.promise, pending);
      controller.abort(new Error('pause before HTTP body completion'));
      await pending;
      expect(await record.getResults()).toHaveLength(0);
      expect(transformResponse).not.toHaveBeenCalled();
      release.resolve(JSON.stringify(completedBody()));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await record.getResults()).toHaveLength(0);
      expect(transformResponse).not.toHaveBeenCalled();
      const resumed = await Eval.findById(record.id);
      expect(resumed).not.toBeNull();
      cliState.resume = true;
      await evaluate(suite, resumed!, { maxConcurrency: 1 });
      const rows = await resumed!.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].response).toMatchObject({ output: 'paid HTTP answer', cost: 0.25 });
      expect(transformResponse).toHaveBeenCalledTimes(1);
      expect(requests).toBe(2);
    } finally {
      release.resolve(JSON.stringify(completedBody()));
      controller.abort();
      await pending;
    }
  });

  it.each(modes)('does not upgrade auxiliary %s completion into target work', async (mode) => {
    const target = targetFor(mode);
    const auxiliary: ApiProvider = {
      id: () => 'auxiliary-http-completion',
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

  it.each(modes)('preserves standalone %s cache-wait cancellation', async (mode) => {
    const controller = new AbortController();
    const reason = new Error('standalone HTTP publication cancellation');
    const publication = holdPublication();
    await cache.withCacheNamespace(randomUUID(), () =>
      cache.withCacheEnabled(true, async () => {
        const pending = targetFor(mode).callApi(promptText, undefined, {
          abortSignal: controller.signal,
        });
        const rejected = expect(pending).rejects.toMatchObject({
          name: 'AbortError',
          message: reason.message,
          cause: reason,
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

  it.each([
    { mode: 'structured' as const, failure: 'status' },
    { mode: 'raw' as const, failure: 'parser' },
  ])(
    'preserves an independent $mode $failure failure racing with pause',
    async ({ mode, failure }) => {
      const message =
        failure === 'status'
          ? 'HTTP call failed with status 400'
          : 'independent HTTP parser failure';
      const controller = new AbortController();
      let pauseAfterFailure = false;
      const pause = () => {
        if (pauseAfterFailure) {
          queueMicrotask(() => controller.abort(new Error('pause after independent HTTP failure')));
        }
      };
      const target = targetFor(
        mode,
        failure === 'status'
          ? {
              validateStatus: (status: number) => {
                pause();
                return status < 400;
              },
            }
          : {
              transformResponse: () => {
                pause();
                throw new Error(message);
              },
            },
      );
      respondWith(completedBody(), failure === 'status' ? 400 : 200);
      await expect(target.callApi(promptText)).rejects.toThrow(message);
      pauseAfterFailure = true;
      const suite = suiteFor(target, 'helper');
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      const rows = await record.getResults();
      expect(controller.signal.aborted).toBe(true);
      expect(rows).toHaveLength(1);
      expect(rows[0].success).toBe(false);
      expect(rows[0].error).toContain(message);
      expect(rows[0].response?.output).toBeUndefined();
      expect(rows[0].response?.cost).toBeUndefined();
      expect(rows[0].response?.metadata?.completedTargetResponses).toBeUndefined();
      expect(requests).toBe(2);
    },
  );
});

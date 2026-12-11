import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { ResponsesProcessor } from '../../src/providers/responses/processor';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types/index';
import { createResponseMessage } from '../factories/literalFixtures';
import {
  agent,
  createProvider,
  mockFoundry,
  projectUrl,
  reply,
} from '../providers/azure/foundry-agent-transport';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

type Driver = 'simulation' | 'helper';
type PausePoint = 'completed' | 'mid-normalization';

const modelUsage = { input_tokens: 2, output_tokens: 3, total_tokens: 5 };
const processOutput = ResponsesProcessor.prototype.processResponseOutput;

function plainResponse(output = 'paid plain answer', model = 'gpt-6.2-astra', multiple = false) {
  return reply(
    'response-plain',
    [
      createResponseMessage(output),
      ...(multiple
        ? [
            { type: 'reasoning', summary: [{ type: 'summary_text', text: 'local reasoning' }] },
            createResponseMessage('final detail'),
          ]
        : []),
    ],
    { usage: modelUsage, model },
  );
}

function targetWithCost(pricing: { cost?: number } = { cost: 0.05 }) {
  return Object.assign(
    createProvider(
      { cost: pricing.cost, retryOptions: { maxRetries: 0 } },
      `plain-response-${randomUUID()}`,
    ),
    { delay: 0 },
  );
}

function suiteFor(target: ApiProvider, driver: Driver = 'simulation'): TestSuite {
  const strategy: ApiProvider =
    driver === 'helper'
      ? {
          id: () => 'foundry-plain-target-helper',
          callApi: (prompt, context, options) =>
            callTargetProvider(target, prompt, context, options),
        }
      : new SimulatedUser({
          config: {
            maxTurns: 0,
            initialMessages: [{ role: 'user', content: 'Answer the question.' }],
          },
        });
  return {
    providers: [target],
    prompts: [toPrompt('Foundry completed plain response pause')],
    defaultTest: { provider: strategy },
    tests: [{}],
  };
}

function pauseProcessing(controller: AbortController, point: PausePoint = 'completed') {
  let pendingAtPause = false;
  const reason = new Error(`Pause at Foundry response normalization: ${point}`);
  const observation = vi
    .spyOn(ResponsesProcessor.prototype, 'processResponseOutput')
    .mockImplementationOnce(function (this: ResponsesProcessor, ...args) {
      const pending = processOutput.apply(this, args);
      if (point === 'completed') {
        return pending.then((response) => {
          controller.abort(reason);
          return response;
        });
      }
      let fulfilled = false;
      const observed = pending.then((response) => {
        fulfilled = true;
        return response;
      });
      queueMicrotask(() => {
        pendingAtPause = !fulfilled;
        controller.abort(reason);
      });
      return observed;
    });
  return { observation, reason, wasPendingAtPause: () => pendingAtPause };
}

async function waitForStage(stage: Promise<void>, evaluation: Promise<unknown>) {
  await Promise.race([
    stage,
    evaluation.then(() => {
      throw new Error('Evaluation finished before reaching the intended pause point');
    }),
  ]);
}

async function expectRetained(
  record: Eval,
  output: string,
  cost: number | undefined,
  model = 'gpt-6.2-astra',
) {
  const rows = await record.getResults();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    success: false,
    failureReason: ResultFailureReason.ERROR,
    response: {
      output,
      cached: false,
      tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
      metadata: { interruptedStrategy: true },
    },
  });
  expect(rows[0].response?.cost).toBe(cost);
  expect(rows[0].response?.incurredCost).toBe(cost);
  const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
    response: ProviderResponse;
  }[];
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0].response).toMatchObject({
    output,
    cached: false,
    tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
    metadata: { responseId: 'response-plain', model, responseStatus: 'completed' },
    raw: { id: 'response-plain', model, usage: modelUsage, status: 'completed' },
  });
  expect(snapshots[0].response.cost).toBe(cost);
  expect(snapshots[0].response.metadata?.toolCalls).toBeUndefined();
  if (cost === undefined) {
    expect(snapshots[0].response.metadata).toMatchObject({ costIncomplete: true, knownCost: 0 });
  }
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

describeCancellationEvaluator('Foundry plain response pause accounting', () => {
  const { respond } = mockFoundry();

  beforeEach(() => {
    cache.disableCache();
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    respond.mockImplementation(async (_body, request) => {
      expect(new URL(request.url).origin).toBe(new URL(projectUrl).origin);
      return plainResponse();
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cache.enableCache();
  });

  it.each([
    { name: 'a completed response through SimulatedUser', driver: 'simulation', cost: 0.05 },
    { name: 'a completed response through the target helper', driver: 'helper', cost: 0.05 },
    {
      name: 'multi-item normalization in progress through SimulatedUser',
      driver: 'simulation',
      cost: 0.05,
      point: 'mid-normalization',
    },
    {
      name: 'multi-item normalization in progress through the target helper',
      driver: 'helper',
      cost: 0.05,
      point: 'mid-normalization',
    },
    { name: 'an empty completed response', driver: 'simulation', cost: 0.05, output: '' },
    { name: 'a completed response with zero cost', driver: 'simulation', cost: 0 },
    { name: 'a completed response with unknown cost', driver: 'simulation', cost: undefined },
  ] as const)('retains $name once without replay', async (fixture) => {
    const controller = new AbortController();
    const point = 'point' in fixture ? fixture.point : 'completed';
    const multiple = point === 'mid-normalization';
    const output = ('output' in fixture ? fixture.output : undefined) ?? 'paid plain answer';
    const model = fixture.cost === undefined ? 'unpriced-foundry-fixture' : 'gpt-6.2-astra';
    respond.mockResolvedValueOnce(plainResponse(output, model, multiple));
    const { observation, wasPendingAtPause } = pauseProcessing(controller, point);
    const suite = suiteFor(targetWithCost({ cost: fixture.cost }), fixture.driver);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(observation).toHaveBeenCalledOnce();
    if (multiple) {
      expect(wasPendingAtPause()).toBe(true);
    }
    await expectRetained(
      record,
      multiple ? `${output}\nReasoning: local reasoning\nfinal detail` : output,
      fixture.cost === undefined ? undefined : fixture.cost * 5,
      model,
    );
    expect(respond).toHaveBeenCalledOnce();
    await resumeWithoutReplay(suite, record);
    expect(respond).toHaveBeenCalledOnce();
  });

  it.each([
    {
      status: 'incomplete',
      output: 'paid partial answer',
      error: null,
      incomplete_details: { reason: 'max_output_tokens' },
      diagnostic: 'Azure Foundry agent response status: incomplete (max_output_tokens)',
    },
    {
      status: 'failed',
      output: undefined,
      error: { code: 'server_error', message: 'Model failed after consuming paid tokens' },
      incomplete_details: null,
      diagnostic: 'Model failed after consuming paid tokens',
    },
  ] as const)('retains a paid $status response and its error without replay', async (fixture) => {
    const controller = new AbortController();
    const data = {
      ...plainResponse(),
      output: fixture.output === undefined ? [] : [createResponseMessage(fixture.output)],
      status: fixture.status,
      error: fixture.error,
      incomplete_details: fixture.incomplete_details,
    };
    respond.mockResolvedValueOnce(data);
    const { observation, wasPendingAtPause } = pauseProcessing(controller, 'mid-normalization');
    const suite = suiteFor(targetWithCost());
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(observation).toHaveBeenCalledOnce();
    expect(wasPendingAtPause()).toBe(true);
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: false,
      failureReason: ResultFailureReason.ERROR,
      response: {
        error: fixture.diagnostic,
        cached: false,
        cost: 0.25,
        incurredCost: 0.25,
        tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
        raw: data,
        metadata: { responseStatus: fixture.status, interruptedStrategy: true },
      },
    });
    expect(rows[0].response?.output).toBe(fixture.output);
    const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
      response: ProviderResponse;
    }[];
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].response).toMatchObject({
      error: fixture.diagnostic,
      cost: 0.25,
      tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
      raw: data,
      metadata: { responseStatus: fixture.status },
    });
    expect(snapshots[0].response.output).toBe(fixture.output);
    if (fixture.status === 'incomplete') {
      expect(snapshots[0].response.metadata).toMatchObject({
        responseId: 'response-plain',
        model: 'gpt-6.2-astra',
        incompleteReason: 'max_output_tokens',
      });
    } else {
      // Parsing an empty output keeps identity in raw rather than normalizer metadata.
      expect(snapshots[0].response.metadata?.responseId).toBeUndefined();
      expect(snapshots[0].response.metadata?.model).toBeUndefined();
    }
    expect(respond).toHaveBeenCalledOnce();
    await resumeWithoutReplay(suite, record);
    expect(respond).toHaveBeenCalledOnce();
  });

  it('keeps an in-band retry-only failure with no completed output or usage resumable', async () => {
    const controller = new AbortController();
    respond.mockResolvedValueOnce(
      reply('response-retry', [], {
        model: 'gpt-6.2-astra',
        status: 'failed',
        error: { code: 'rate_limit_exceeded', message: '429 retry without completed work' },
        usage: null,
      }),
    );
    const { observation } = pauseProcessing(controller, 'mid-normalization');
    const suite = suiteFor(targetWithCost());
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(observation).toHaveBeenCalledOnce();
    expect(await record.getResults()).toHaveLength(0);
    expect(respond).toHaveBeenCalledOnce();
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].success).toBe(true);
    expect(rows[0].response?.output).toContain('paid plain answer');
    expect(rows[0].response?.tokenUsage).toMatchObject({ total: 5, numRequests: 1 });
    expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it('retains completed callbacks when a later retry-only response has no new work', async () => {
    const controller = new AbortController();
    const writes: string[] = [];
    const callback = vi.fn(async (args: string) => {
      writes.push(JSON.parse(args).value);
      return 'record stored';
    });
    const target = Object.assign(
      createProvider({
        cost: 0.05,
        retryOptions: { maxRetries: 0 },
        functionToolCallbacks: { write_record: callback },
      }),
      { delay: 0 },
    );
    respond
      .mockResolvedValueOnce(
        reply(
          'response-write',
          [
            {
              type: 'function_call',
              id: 'function-write',
              call_id: 'call-write',
              name: 'write_record',
              arguments: '{"value":"stored"}',
            },
          ],
          { usage: modelUsage, model: 'gpt-6.2-astra' },
        ),
      )
      .mockResolvedValueOnce(
        reply('response-retry', [], {
          model: 'gpt-6.2-astra',
          status: 'failed',
          error: { code: 'rate_limit_exceeded', message: '429 retry without new completed work' },
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        }),
      );
    pauseProcessing(controller, 'mid-normalization');
    const suite = suiteFor(target);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: false,
      failureReason: ResultFailureReason.ERROR,
      response: {
        output: 'record stored',
        cost: 0.25,
        incurredCost: 0.25,
        tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 2 },
        metadata: { interruptedStrategy: true },
      },
    });
    const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
      response: ProviderResponse;
    }[];
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].response.error).toBeUndefined();
    expect(snapshots[0].response.metadata?.toolCalls).toEqual([
      {
        id: 'call-write',
        name: 'write_record',
        input: '{"value":"stored"}',
        output: 'record stored',
        threadId: 'response-write',
        runId: 'response-write',
        assistantId: agent.id,
      },
    ]);
    expect(writes).toEqual(['stored']);
    expect(callback).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledTimes(2);
    await resumeWithoutReplay(suite, record);
    expect(writes).toEqual(['stored']);
    expect(callback).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it.each(['simulation', 'helper'] as const)(
    'retains the canonical response through %s before pending cache publication completes',
    async (driver) => {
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
          const suite = suiteFor(targetWithCost(), driver);
          const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
          const pending = evaluate(suite, record, {
            maxConcurrency: 1,
            pauseSignal: controller.signal,
          });
          try {
            await waitForStage(writing.promise, pending);
            controller.abort(new Error('Pause during completed Foundry response cache write'));
            await pending;
            const rows = await expectRetained(record, 'paid plain answer', 0.25);
            expect(respond).toHaveBeenCalledOnce();
            release.resolve();
            await publication;
            expect(await record.getResults()).toEqual(rows);
            await resumeWithoutReplay(suite, record);
            expect(respond).toHaveBeenCalledOnce();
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

  it('keeps ordinary response normalization, usage, and cost unchanged', async () => {
    const suite = suiteFor(targetWithCost(), 'helper');
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: true,
      response: {
        output: 'paid plain answer',
        cached: false,
        cost: 0.25,
        tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
        metadata: {
          responseId: 'response-plain',
          model: 'gpt-6.2-astra',
          responseStatus: 'completed',
        },
        raw: { id: 'response-plain', usage: modelUsage },
      },
    });
    expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
    expect(respond).toHaveBeenCalledOnce();
  });

  it('keeps the first unfinished SDK response resumable and ignores its late result', async () => {
    const started = createDeferred<void>();
    const release = createDeferred<ReturnType<typeof plainResponse>>();
    respond.mockImplementationOnce(() => {
      started.resolve();
      return release.promise;
    });
    const controller = new AbortController();
    const suite = suiteFor(targetWithCost());
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    try {
      await waitForStage(started.promise, pending);
      controller.abort(new Error('Pause before the first Foundry SDK response arrives'));
      await pending;
      expect(await record.getResults()).toHaveLength(0);
      release.resolve(plainResponse('late answer'));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await record.getResults()).toHaveLength(0);

      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].success).toBe(true);
      expect(rows[0].response?.output).toContain('paid plain answer');
      expect(rows[0].response?.tokenUsage).toMatchObject({ total: 5, numRequests: 1 });
      expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
      expect(respond).toHaveBeenCalledTimes(2);
    } finally {
      controller.abort();
      release.resolve(plainResponse('late answer'));
      await pending;
    }
  });

  it('preserves an independent HTTP failure without claiming a completed answer', async () => {
    respond.mockResolvedValueOnce(
      Response.json(
        {
          error: { message: 'independent Foundry request failure', code: 'invalid_request_error' },
        },
        { status: 400 },
      ),
    );
    const suite = suiteFor(targetWithCost(), 'helper');
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].success).toBe(false);
    expect(rows[0].response?.error).toContain('independent Foundry request failure');
    expect(rows[0].response?.output).toBeUndefined();
    expect(rows[0].response?.cost).toBeUndefined();
    expect(rows[0].response?.metadata?.completedTargetResponses).toBeUndefined();
    expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
    expect(respond).toHaveBeenCalledOnce();
  });

  it('does not promote auxiliary response normalization into completed target work', async () => {
    const controller = new AbortController();
    pauseProcessing(controller);
    const target = targetWithCost();
    const auxiliary: ApiProvider = {
      id: () => 'auxiliary-foundry-plain-response',
      async callApi(prompt, context, options) {
        try {
          return await target.callApi(prompt, context, options);
        } finally {
          options?.abortSignal?.throwIfAborted();
        }
      },
    };
    const suite = suiteFor(target);
    suite.defaultTest = { provider: auxiliary };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(await record.getResults()).toHaveLength(0);
    expect(respond).toHaveBeenCalledOnce();
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect((await record.getResults())[0].success).toBe(true);
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it('preserves standalone cancellation without an evaluator target observer', async () => {
    const controller = new AbortController();
    const { reason } = pauseProcessing(controller);
    await expect(
      targetWithCost().callApi('Answer the question.', undefined, {
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({
      name: 'AbortError',
      cause: reason,
    });
    expect(controller.signal.aborted).toBe(true);
    expect(respond).toHaveBeenCalledOnce();
  });
});

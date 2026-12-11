import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types/index';
import {
  agent,
  createProvider,
  message,
  mockFoundry,
  projectUrl,
  reply,
} from '../providers/azure/foundry-agent-transport';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { AssistantFunctionCallback } from '../../src/providers/openai/types';
import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

const modelUsage = { input_tokens: 2, output_tokens: 3, total_tokens: 5 };

function toolTurn(calls = 1, model = 'gpt-6.2-astra') {
  return reply(
    'response-write',
    Array.from({ length: calls }, (_, index) => ({
      type: 'function_call',
      id: `function-write-${index}`,
      call_id: `call-write-${index}`,
      name: 'write_record',
      arguments: JSON.stringify({ value: `stored-${index}` }),
    })),
    { usage: modelUsage, model },
  );
}

function finalAnswer() {
  return { ...message('The records were stored.'), usage: modelUsage, model: 'gpt-6.2-astra' };
}

function targetWithCallback(
  callback: (args: string) => unknown,
  pricing: { cost?: number } = { cost: 0.05 },
) {
  return Object.assign(
    createProvider({
      cost: pricing.cost,
      retryOptions: { maxRetries: 0 },
      // Foundry also accepts synchronous callback implementations at runtime.
      functionToolCallbacks: { write_record: callback as AssistantFunctionCallback },
    }),
    { delay: 0 },
  );
}

function suiteFor(target: ApiProvider, strategy?: ApiProvider): TestSuite {
  return {
    providers: [target],
    prompts: [toPrompt('Foundry completed callback pause')],
    defaultTest: {
      provider:
        strategy ??
        new SimulatedUser({
          config: {
            maxTurns: 0,
            initialMessages: [{ role: 'user', content: 'Store the record.' }],
          },
        }),
    },
    tests: [{}],
  };
}

async function waitForStage(stage: Promise<void>, evaluation: Promise<unknown>) {
  await Promise.race([
    stage,
    evaluation.then(() => {
      throw new Error('Evaluation finished before reaching the intended pause point');
    }),
  ]);
}

describeCancellationEvaluator('Foundry callback pause accounting', () => {
  const { respond, respondWith } = mockFoundry();

  beforeEach(() => {
    disableCache();
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    respond.mockImplementation(async (body, request) => {
      expect(new URL(request.url).origin).toBe(new URL(projectUrl).origin);
      expect(body.agent_reference).toEqual({ name: agent.name, type: 'agent_reference' });
      return body.input[0].type === 'function_call_output' ? finalAnswer() : toolTurn();
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    enableCache();
  });

  it.each([
    { name: 'a synchronous simulated-user callback', calls: 1, cost: 0.05 },
    { name: 'an asynchronous simulated-user callback', calls: 1, cost: 0.05, async: true },
    { name: 'a callback through the target helper', calls: 1, cost: 0.05, direct: true },
    { name: 'two completed parallel callbacks', calls: 2, cost: 0.05 },
    { name: 'a completed callback with an empty output', calls: 1, cost: 0.05, output: '' },
    { name: 'a completed callback with zero model cost', calls: 1, cost: 0 },
    { name: 'a completed callback with unknown model cost', calls: 1, cost: undefined },
  ])('retains $name once without replay', async (fixture) => {
    const controller = new AbortController();
    const writes: string[] = [];
    const output = fixture.output ?? 'record stored';
    const complete = (args: string) => {
      writes.push(JSON.parse(args).value);
      if (writes.length === fixture.calls) {
        controller.abort(new Error('Pause as the Foundry callback completes'));
      }
      return output;
    };
    const callback = vi.fn(fixture.async ? async (args: string) => complete(args) : complete);
    const target = targetWithCallback(callback, { cost: fixture.cost });
    respondWith(
      toolTurn(
        fixture.calls,
        fixture.cost === undefined ? 'unpriced-foundry-fixture' : 'gpt-6.2-astra',
      ),
    );
    const strategy: ApiProvider | undefined = fixture.direct
      ? {
          id: () => 'foundry-target-helper',
          callApi: (prompt, context, options) =>
            callTargetProvider(target, prompt, context, options),
        }
      : undefined;
    const suite = suiteFor(target, strategy);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(writes).toEqual(Array.from({ length: fixture.calls }, (_, index) => `stored-${index}`));
    expect(callback).toHaveBeenCalledTimes(fixture.calls);
    expect(respond).toHaveBeenCalledOnce();
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: false,
      failureReason: ResultFailureReason.ERROR,
      response: {
        output: Array(fixture.calls).fill(output).join('\n'),
        tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
        metadata: { interruptedStrategy: true },
      },
    });
    const expectedCost = fixture.cost === undefined ? undefined : fixture.cost * 5;
    expect(rows[0].response?.cost).toBe(expectedCost);
    expect(rows[0].response?.incurredCost).toBe(expectedCost);
    const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
      response: ProviderResponse;
    }[];
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].response).toMatchObject({
      sessionId: 'response-write',
      metadata: { responseId: 'response-write' },
    });
    expect(snapshots[0].response.metadata?.toolCalls).toEqual(
      Array.from({ length: fixture.calls }, (_, index) => ({
        id: `call-write-${index}`,
        name: 'write_record',
        input: JSON.stringify({ value: `stored-${index}` }),
        output,
        threadId: 'response-write',
        runId: 'response-write',
        assistantId: agent.id,
      })),
    );
    if (fixture.cost === undefined) {
      expect(snapshots[0].response.metadata).toMatchObject({ costIncomplete: true, knownCost: 0 });
    }

    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(await record.getResults()).toHaveLength(1);
    expect(callback).toHaveBeenCalledTimes(fixture.calls);
    expect(respond).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'retains a fulfilled write whose result cannot be serialized (pause during continuation: %s)',
    async (duringContinuation) => {
      const controller = new AbortController();
      const started = createDeferred<void>();
      const release = createDeferred<ReturnType<typeof finalAnswer>>();
      const writes: string[] = [];
      const callback = vi.fn((args: string) => {
        writes.push(JSON.parse(args).value);
        if (!duringContinuation) {
          controller.abort(
            new Error('Pause after a fulfilled write with an unserializable result'),
          );
        }
        return { storedId: 1n };
      });
      if (duringContinuation) {
        respond.mockResolvedValueOnce(toolTurn()).mockImplementationOnce(() => {
          started.resolve();
          return release.promise;
        });
      }
      const suite = suiteFor(targetWithCallback(callback));
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        if (duringContinuation) {
          await waitForStage(started.promise, pending);
          controller.abort(
            new Error('Pause the continuation after the write result failed serialization'),
          );
        }
        await pending;
        const rows = await record.getResults();
        expect(writes).toEqual(['stored-0']);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: false,
          cost: 0.25,
          response: {
            cost: 0.25,
            incurredCost: 0.25,
            tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
            metadata: { interruptedStrategy: true },
          },
        });
        expect(JSON.parse(rows[0].response?.output as string).error).toContain(
          'Error in write_record:',
        );
        expect(JSON.parse(rows[0].response?.output as string).error).toContain('BigInt');
        expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
        release.resolve(finalAnswer());
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect((await record.getResults())[0].response).toEqual(rows[0].response);
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toHaveLength(1);
        expect(writes).toEqual(['stored-0']);
        expect(callback).toHaveBeenCalledOnce();
        expect(respond).toHaveBeenCalledTimes(duringContinuation ? 2 : 1);
      } finally {
        controller.abort();
        release.resolve(finalAnswer());
        await pending;
      }
    },
  );

  it.each([false, true])(
    'does not count a rejected callback as completed (earlier fulfilled write: %s)',
    async (hasPrefix) => {
      const controller = new AbortController();
      const writes: string[] = [];
      const callback = vi.fn((args: string) => {
        const value = JSON.parse(args).value;
        if (hasPrefix && value === 'stored-0') {
          writes.push(value);
          return 'record stored';
        }
        controller.abort(new Error('Pause alongside an independent callback rejection'));
        throw new Error('independent rejected callback');
      });
      respondWith(toolTurn(hasPrefix ? 2 : 1));
      const suite = suiteFor(targetWithCallback(callback));
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      const rows = await record.getResults();
      expect(writes).toEqual(hasPrefix ? ['stored-0'] : []);
      expect(rows).toHaveLength(hasPrefix ? 1 : 0);
      if (hasPrefix) {
        expect(rows[0].response).toMatchObject({
          output: 'record stored',
          cost: 0.25,
          incurredCost: 0.25,
          tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
          metadata: { interruptedStrategy: true },
        });
        const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
          response: ProviderResponse;
        }[];
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0].response.metadata?.toolCalls).toHaveLength(1);
      }
      expect(callback).toHaveBeenCalledTimes(hasPrefix ? 2 : 1);
      expect(respond).toHaveBeenCalledOnce();
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toHaveLength(1);
      expect(writes).toEqual(hasPrefix ? ['stored-0'] : []);
      expect(callback).toHaveBeenCalledTimes(2);
      expect(respond).toHaveBeenCalledTimes(hasPrefix ? 1 : 3);
    },
  );

  it.each(['model request', 'callback'] as const)(
    'keeps an unfinished first %s resumable and ignores its late completion',
    async (stage) => {
      const controller = new AbortController();
      const started = createDeferred<void>();
      const releaseModel = createDeferred<ReturnType<typeof toolTurn>>();
      const releaseCallback = createDeferred<string>();
      let resuming = false;
      if (stage === 'model request') {
        respond.mockImplementationOnce(() => {
          started.resolve();
          return releaseModel.promise;
        });
      }
      const callback = vi.fn(() => {
        if (stage === 'callback' && !resuming) {
          started.resolve();
          return releaseCallback.promise;
        }
        return 'record stored';
      });
      const suite = suiteFor(targetWithCallback(callback));
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await waitForStage(started.promise, pending);
        controller.abort(new Error(`Pause unfinished Foundry ${stage}`));
        await pending;
        expect(await record.getResults()).toHaveLength(0);
        expect(callback).toHaveBeenCalledTimes(stage === 'callback' ? 1 : 0);
        releaseModel.resolve(toolTurn());
        releaseCallback.resolve('late callback result');
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(await record.getResults()).toHaveLength(0);

        resuming = true;
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0].success).toBe(true);
        expect(rows[0].response?.output).toContain('The records were stored.');
        expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
        expect(callback).toHaveBeenCalledTimes(stage === 'callback' ? 2 : 1);
        expect(respond).toHaveBeenCalledTimes(3);
      } finally {
        controller.abort();
        releaseModel.resolve(toolTurn());
        releaseCallback.resolve('late callback result');
        await pending;
      }
    },
  );

  it.each(['parallel callback', 'model continuation'] as const)(
    'retains a completed action while a later %s is unfinished',
    async (stage) => {
      const controller = new AbortController();
      const started = createDeferred<void>();
      const releaseCallback = createDeferred<string>();
      const releaseModel = createDeferred<ReturnType<typeof finalAnswer>>();
      const writes: string[] = [];
      const callback = vi.fn((args: string) => {
        const value = JSON.parse(args).value;
        if (stage === 'parallel callback' && value === 'stored-1') {
          started.resolve();
          return releaseCallback.promise;
        }
        writes.push(value);
        return 'record stored';
      });
      if (stage === 'parallel callback') {
        respondWith(toolTurn(2));
      } else {
        respond.mockResolvedValueOnce(toolTurn()).mockImplementationOnce(() => {
          started.resolve();
          return releaseModel.promise;
        });
      }
      const suite = suiteFor(targetWithCallback(callback));
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await waitForStage(started.promise, pending);
        controller.abort(new Error(`Pause unfinished Foundry ${stage}`));
        await pending;
        const rows = await record.getResults();
        expect(writes).toEqual(['stored-0']);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: false,
          cost: 0.25,
          response: {
            output: 'record stored',
            cost: 0.25,
            incurredCost: 0.25,
            tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
            metadata: { interruptedStrategy: true },
          },
        });
        const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
          response: ProviderResponse;
        }[];
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0].response.metadata?.toolCalls).toHaveLength(1);
        releaseCallback.resolve('late callback result');
        releaseModel.resolve(finalAnswer());
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect((await record.getResults())[0].response).toEqual(rows[0].response);

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toHaveLength(1);
        expect(writes).toEqual(['stored-0']);
        expect(callback).toHaveBeenCalledTimes(stage === 'parallel callback' ? 2 : 1);
        expect(respond).toHaveBeenCalledTimes(stage === 'parallel callback' ? 1 : 2);
      } finally {
        controller.abort();
        releaseCallback.resolve('late callback result');
        releaseModel.resolve(finalAnswer());
        await pending;
      }
    },
  );

  it.each(['Error', 'TimeoutError'])('preserves an independent callback %s', async (name) => {
    const callback = vi.fn(() => {
      throw Object.assign(new Error('independent callback failure'), { name });
    });
    const suite = suiteFor(targetWithCallback(callback));
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(callback).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledTimes(2);
    expect(JSON.parse(respond.mock.calls[1][0].input[0].output)).toEqual({
      error: 'Error in write_record: independent callback failure',
    });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].success).toBe(true);
    expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
    expect(rows[0].response?.tokenUsage).toMatchObject({ total: 10, numRequests: 2 });
  });

  it('does not promote a completed auxiliary callback to target work', async () => {
    const controller = new AbortController();
    const callback = vi.fn(() => {
      if (!controller.signal.aborted) {
        controller.abort(new Error('Pause an auxiliary Foundry callback'));
      }
      return 'auxiliary result';
    });
    const target = targetWithCallback(callback);
    const auxiliary: ApiProvider = {
      id: () => 'auxiliary-foundry-operation',
      async callApi(prompt, context, options) {
        try {
          return await target.callApi(prompt, context, options);
        } finally {
          options?.abortSignal?.throwIfAborted();
        }
      },
    };
    const suite = suiteFor(target, auxiliary);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(await record.getResults()).toHaveLength(0);
    expect(callback).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledOnce();
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect((await record.getResults())[0].success).toBe(true);
    expect(callback).toHaveBeenCalledTimes(2);
    expect(respond).toHaveBeenCalledTimes(3);
  });

  it('keeps normal callback completion and aggregate billing unchanged', async () => {
    const callback = vi.fn(() => 'record stored');
    const target = targetWithCallback(callback);
    const call = vi.spyOn(target, 'callApi');
    const suite = suiteFor(target);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: true,
      response: { tokenUsage: { prompt: 4, completion: 6, total: 10, numRequests: 2 } },
    });
    expect(await call.mock.results[0].value).toMatchObject({
      cost: 0.5,
      tokenUsage: { prompt: 4, completion: 6, total: 10, numRequests: 2 },
    });
    expect(rows[0].response?.output).toContain('The records were stored.');
    expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
    expect(callback).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledTimes(2);
  });
});

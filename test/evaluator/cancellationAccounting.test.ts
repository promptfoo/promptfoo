import { randomUUID } from 'crypto';

import { APIUserAbortError } from '@anthropic-ai/sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { AnthropicMessagesProvider } from '../../src/providers/anthropic/messages';
import { PromptfooSimulatedUserProvider } from '../../src/providers/promptfoo';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import { getProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import telemetry from '../../src/telemetry';
import { getCallerAbortError } from '../../src/util/fetch/requestSignal';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';
import type Anthropic from '@anthropic-ai/sdk';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

const completedResponse: ProviderResponse = {
  output: 'completed actual target',
  cost: 0.25,
  tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
};

function createSuite(provider: ApiProvider): TestSuite {
  return { providers: [provider], prompts: [toPrompt('Cancellation accounting')], tests: [{}] };
}

function expectRetainedAccounting(
  row: Awaited<ReturnType<Eval['getResults']>>[number],
  simulated: boolean,
  auxiliary: boolean,
) {
  expect(row).toMatchObject({
    success: false,
    response: {
      output: auxiliary ? 'completed actual target' : 'paid partial output',
      tokenUsage: {
        prompt: auxiliary ? 2 : simulated ? 12 : 10,
        completion: auxiliary ? 3 : simulated ? 8 : 5,
        total: auxiliary ? 5 : simulated ? 20 : 15,
        numRequests: simulated ? 3 : 1,
      },
      metadata: { interruptedStrategy: true },
    },
  });
  const expectedCost = auxiliary ? 0.25 : simulated ? 0.000156 : 0.000105;
  expect(row.cost).toBeCloseTo(expectedCost, 8);
  expect(row.response?.cost).toBeCloseTo(expectedCost, 8);
  expect(row.response?.incurredCost).toBeCloseTo(expectedCost, 8);
  const snapshots = row.response?.metadata?.completedTargetResponses as {
    response: ProviderResponse;
    accountingOnly?: true;
  }[];
  const targets = snapshots.filter((snapshot) => !snapshot.accountingOnly);
  expect(targets).toHaveLength(simulated ? 2 : 1);
  if (simulated) {
    expect(targets[0].response).toMatchObject({
      output: 'completed first target',
      tokenUsage: { total: 5 },
    });
    expect(targets[0].response.cost).toBeCloseTo(0.000051, 8);
  }
  expect(targets.at(-1)?.response.cost).toBeCloseTo(auxiliary ? 0.25 : 0.000105, 8);
  expect(
    snapshots.filter((snapshot) => snapshot.accountingOnly).map(({ response }) => response),
  ).toEqual(
    simulated
      ? [
          {
            cached: false,
            tokenUsage: expect.objectContaining({
              prompt: 0,
              completion: 0,
              total: 0,
              numRequests: 1,
            }),
          },
        ]
      : [],
  );
}

describeCancellationEvaluator('caller cancellation target accounting', () => {
  beforeEach(() => {
    disableCache();
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
  });

  afterEach(() => {
    enableCache();
    vi.mocked(telemetry.record).mockRestore();
  });

  it.each(['direct abort', 'simulated-user abort', 'auxiliary abort', 'CLI pause'] as const)(
    'retains only paid target responses during an Anthropic continuation: %s',
    async (mode) => {
      const controller = new AbortController();
      const reason = new Error('stop the paid continuation');
      const started = createDeferred<void>();
      const simulated = mode === 'simulated-user abort';
      const auxiliary = mode === 'auxiliary abort';
      const anthropic = new AnthropicMessagesProvider('claude-sonnet-4-6', {
        config: { apiKey: 'test-api-key', stream: false },
      });
      const completed = {
        id: 'completed',
        model: 'claude-sonnet-4-6',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'completed first target', citations: null }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 2, output_tokens: 3 },
      } as Anthropic.Messages.Message;
      const partial = {
        ...completed,
        id: 'partial',
        content: [{ type: 'text', text: 'paid partial output', citations: null }],
        stop_reason: 'pause_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      } as Anthropic.Messages.Message;
      const create = vi.spyOn(anthropic.anthropic.messages, 'create');
      if (simulated) {
        create.mockResolvedValueOnce(completed);
      }
      create.mockResolvedValueOnce(partial).mockImplementationOnce((_params, options) => {
        const signal = options?.signal;
        if (!signal) {
          throw new Error('Expected continuation cancellation signal');
        }
        return new Promise<Anthropic.Messages.Message>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new APIUserAbortError()), { once: true });
          started.resolve();
        }) as ReturnType<typeof anthropic.anthropic.messages.create>;
      });
      const simulation = new SimulatedUser({
        config: {
          maxTurns: 1,
          initialMessages: [{ role: 'user', content: 'seeded question' }],
        },
      });
      const target: ApiProvider = {
        id: () => 'actual-target',
        callApi: vi.fn<ApiProvider['callApi']>().mockResolvedValue(completedResponse),
      };
      const strategy: ApiProvider = {
        id: () => 'continuation-strategy',
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockImplementation(async (prompt, context, options) => {
            if (!context) {
              throw new Error('Expected evaluation context');
            }
            if (auxiliary) {
              await callTargetProvider(target, prompt, context, options);
              return anthropic.callApi(prompt, context, options);
            }
            return simulation.callApi(prompt, { ...context, originalProvider: anthropic }, options);
          }),
      };
      const userCall = vi
        .spyOn(PromptfooSimulatedUserProvider.prototype, 'callApi')
        .mockResolvedValue({ output: 'follow-up question' });
      const suite = createSuite(simulated || auxiliary ? strategy : anthropic);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        ...(mode === 'CLI pause'
          ? { pauseSignal: controller.signal }
          : { abortSignal: controller.signal }),
      });
      try {
        await Promise.race([
          started.promise,
          pending.then(() => {
            throw new Error('Evaluation ended before the continuation started');
          }),
        ]);
        controller.abort(reason);
        await pending;
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expectRetainedAccounting(rows[0], simulated, auxiliary);
        if (mode !== 'CLI pause') {
          expect(rows[0].error).not.toContain('paused');
          expect(rows[0].error).not.toContain('--retry-errors');
        }

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toEqual(rows);
        expect(create).toHaveBeenCalledTimes(simulated ? 3 : 2);
        expect(strategy.callApi).toHaveBeenCalledTimes(simulated || auxiliary ? 1 : 0);
        expect(target.callApi).toHaveBeenCalledTimes(auxiliary ? 1 : 0);
        expect(userCall).toHaveBeenCalledTimes(simulated ? 1 : 0);
      } finally {
        controller.abort(reason);
        await pending;
        create.mockRestore();
        userCall.mockRestore();
      }
    },
  );

  it('reports ordinary cancellation without pause or retry instructions', async () => {
    const controller = new AbortController();
    const reason = new Error('caller stopped this operation');
    const provider: ApiProvider = {
      id: () => 'completed-target-cancellation',
      callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(async (prompt) => {
        getProviderCallExecutionContext()?.onTargetResponse?.(prompt, completedResponse);
        controller.abort(reason);
        throw getCallerAbortError(controller.signal);
      }),
    };
    const suite = createSuite(provider);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, abortSignal: controller.signal });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].response?.output).toBe(completedResponse.output);
    expect(rows[0].error).toContain('cancelled');
    expect(rows[0].error).toContain(reason.message);
    expect(rows[0].error).not.toContain('paused');
    expect(rows[0].error).not.toContain('--retry-errors');
  });

  it.each(['Error', 'TimeoutError', 'AbortError'])(
    'does not treat an unlinked %s as cancellation after target completion',
    async (name) => {
      const controller = new AbortController();
      const failure = Object.assign(new Error('independent provider failure'), { name });
      const provider: ApiProvider = {
        id: () => 'independent-provider-failure',
        callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(async (prompt) => {
          getProviderCallExecutionContext()?.onTargetResponse?.(prompt, completedResponse);
          controller.abort(new Error('concurrent caller cancellation'));
          throw failure;
        }),
      };
      const suite = createSuite(provider);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, abortSignal: controller.signal });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].error).toContain(failure.message);
      expect(rows[0].response).toBeUndefined();
      expect(rows[0].cost).toBe(0);
    },
  );

  it.each([false, true])(
    'keeps cancellation without snapshots unchanged (CLI pause: %s)',
    async (pause) => {
      const controller = new AbortController();
      const provider: ApiProvider = {
        id: () => 'unfinished-target',
        callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(async () => {
          controller.abort(new Error('stop unfinished work'));
          throw getCallerAbortError(controller.signal);
        }),
      };
      const suite = createSuite(provider);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, {
        maxConcurrency: 1,
        ...(pause ? { pauseSignal: controller.signal } : { abortSignal: controller.signal }),
      });
      const rows = await record.getResults();
      expect(rows).toHaveLength(pause ? 0 : 1);
      if (!pause) {
        expect(rows[0].response).toBeUndefined();
        expect(rows[0].error).toContain('stop unfinished work');
      }
    },
  );
});

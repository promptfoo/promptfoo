import { randomUUID } from 'node:crypto';

import { APIUserAbortError } from '@anthropic-ai/sdk';
import { beforeEach, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import { callGradingProvider as callMatcherGradingProvider } from '../../src/matchers/providers';
import Eval from '../../src/models/eval';
import { AnthropicMessagesProvider } from '../../src/providers/anthropic/messages';
import { PromptfooSimulatedUserProvider } from '../../src/providers/promptfoo';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callGradingProvider, callTargetProvider } from '../../src/redteam/providers/shared';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import telemetry from '../../src/telemetry';
import {
  type ApiProvider,
  type ProviderResponse,
  ResultFailureReason,
  type TestSuite,
} from '../../src/types/index';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';
import type Anthropic from '@anthropic-ai/sdk';

type TargetSnapshot = { response: ProviderResponse; accountingOnly?: true };

function expectUnknownUserUsage(snapshots: TargetSnapshot[], completed: boolean) {
  expect(
    snapshots.filter((snapshot) => snapshot.accountingOnly).map(({ response }) => response),
  ).toEqual(
    completed
      ? [
          {
            tokenUsage: expect.objectContaining({ total: 0, numRequests: 1 }),
            cached: false,
          },
        ]
      : [],
  );
}

describeCancellationEvaluator('evaluator execution cancellation accounting', () => {
  beforeEach(() => {
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
  });

  it('retains a simulated-user target and does not replay it after a CLI pause', async () => {
    const controller = new AbortController();
    const target: ApiProvider = {
      id: () => 'simulated-user-target',
      delay: 10000,
      callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(async () => {
        queueMicrotask(() => controller.abort());
        return {
          output: 'completed conversation target',
          cost: 0.25,
          tokenUsage: { total: 5, prompt: 2, completion: 3, numRequests: 1 },
        };
      }),
    };
    const simulation = new SimulatedUser({
      config: {
        maxTurns: 0,
        initialMessages: [{ role: 'user', content: 'seeded question' }],
      },
    });
    const strategy: ApiProvider = {
      id: () => 'simulated-user-pause-fixture',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          if (!context) {
            throw new Error('Expected evaluation context');
          }
          return simulation.callApi(prompt, { ...context, originalProvider: target }, options);
        }),
    };
    const suite: TestSuite = {
      providers: [strategy],
      prompts: [toPrompt('simulation fixture')],
      tests: [{}],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });

    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      cost: 0.25,
      success: false,
      failureReason: ResultFailureReason.ERROR,
      response: {
        output: 'completed conversation target',
        tokenUsage: { total: 5, numRequests: 1 },
        metadata: { interruptedStrategy: true },
      },
    });
    expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(strategy.callApi).toHaveBeenCalledOnce();
  });

  it('retains earlier simulated-user targets when pausing an in-flight target request', async () => {
    const controller = new AbortController();
    const reason = new Error('pause during the next target request');
    const targetStarted = createDeferred<void>();
    const target: ApiProvider = {
      id: () => 'simulated-user-in-flight-target',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockResolvedValueOnce({
          output: 'completed first target',
          cost: 0.25,
          tokenUsage: { total: 5, prompt: 2, completion: 3, numRequests: 1 },
        })
        .mockImplementationOnce(async (_prompt, _context, options) => {
          const signal = options?.abortSignal;
          if (!signal) {
            throw new Error('Expected target cancellation signal');
          }
          targetStarted.resolve();
          return new Promise<ProviderResponse>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => reject(new DOMException('target invocation aborted', 'AbortError')),
              { once: true },
            );
          });
        }),
    };
    const simulation = new SimulatedUser({
      config: {
        maxTurns: 1,
        initialMessages: [{ role: 'user', content: 'seeded question' }],
      },
    });
    const strategy: ApiProvider = {
      id: () => 'simulated-user-in-flight-pause-fixture',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          if (!context) {
            throw new Error('Expected evaluation context');
          }
          return simulation.callApi(prompt, { ...context, originalProvider: target }, options);
        }),
    };
    const suite: TestSuite = {
      providers: [strategy],
      prompts: [toPrompt('simulation fixture')],
      tests: [{}],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const userCall = vi
      .spyOn(PromptfooSimulatedUserProvider.prototype, 'callApi')
      .mockResolvedValue({ output: 'follow-up question' });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });

    try {
      await targetStarted.promise;
      expect(target.callApi).toHaveBeenCalledTimes(2);
      controller.abort(reason);
      await pending;

      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        cost: 0.25,
        success: false,
        failureReason: ResultFailureReason.ERROR,
        response: {
          output: 'completed first target',
          tokenUsage: { total: 5, numRequests: 2 },
          metadata: { interruptedStrategy: true },
        },
      });
      const snapshots = rows[0].response?.metadata?.completedTargetResponses as TargetSnapshot[];
      expect(
        snapshots.filter((snapshot) => !snapshot.accountingOnly).map(({ response }) => response),
      ).toEqual([
        {
          output: 'completed first target',
          cost: 0.25,
          tokenUsage: { total: 5, prompt: 2, completion: 3, numRequests: 1 },
        },
      ]);
      expectUnknownUserUsage(snapshots, true);
      expect(userCall).toHaveBeenCalledOnce();

      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toEqual(rows);
      expect(target.callApi).toHaveBeenCalledTimes(2);
      expect(strategy.callApi).toHaveBeenCalledOnce();
      expect(userCall).toHaveBeenCalledOnce();
    } finally {
      controller.abort(reason);
      userCall.mockRestore();
      await pending;
    }
  });

  it.each([
    { name: 'SDK cancellation', cancelled: true },
    { name: 'independent failure', cancelled: false },
  ])('handles an Anthropic $name during caller pause', async ({ cancelled }) => {
    const controller = new AbortController();
    const reason = new Error('pause the first Anthropic target');
    const targetStarted = createDeferred<void>();
    const failure = cancelled ? new APIUserAbortError() : new Error('independent target failure');
    const target = new AnthropicMessagesProvider('claude-3-5-sonnet-20241022', {
      config: { apiKey: 'test-api-key', stream: false },
    });
    const completed = {
      id: 'msg_resumed',
      model: 'claude-3-5-sonnet-20241022',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'resumed target output', citations: null }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 2, output_tokens: 3 },
    } as Anthropic.Messages.Message;
    const create = vi
      .spyOn(target.anthropic.messages, 'create')
      .mockImplementationOnce((_params, options) => {
        const signal = options?.signal;
        if (!signal) {
          throw new Error('Expected SDK cancellation signal');
        }
        targetStarted.resolve();
        return new Promise<Anthropic.Messages.Message>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(failure), { once: true });
        }) as ReturnType<typeof target.anthropic.messages.create>;
      })
      .mockResolvedValueOnce(completed);
    const simulation = new SimulatedUser({
      config: {
        maxTurns: 0,
        initialMessages: [{ role: 'user', content: 'seeded question' }],
      },
    });
    const strategy: ApiProvider = {
      id: () => 'simulated-user-anthropic-pause-fixture',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          if (!context) {
            throw new Error('Expected evaluation context');
          }
          return simulation.callApi(prompt, { ...context, originalProvider: target }, options);
        }),
    };
    const suite: TestSuite = {
      providers: [strategy],
      prompts: [toPrompt('Anthropic simulation fixture')],
      tests: [{}],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });

    try {
      await targetStarted.promise;
      controller.abort(reason);
      await pending;

      const pausedRows = await record.getResults();
      expect(pausedRows).toHaveLength(cancelled ? 0 : 1);
      if (!cancelled) {
        expect(pausedRows[0].response?.error).toContain('independent target failure');
      }

      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      const resumedRows = await record.getResults();
      expect(resumedRows).toHaveLength(1);
      if (cancelled) {
        expect(resumedRows[0].response?.output).toContain('resumed target output');
      } else {
        expect(resumedRows[0].response?.error).toContain('independent target failure');
      }
      expect(create).toHaveBeenCalledTimes(cancelled ? 2 : 1);
      expect(strategy.callApi).toHaveBeenCalledTimes(cancelled ? 2 : 1);
    } finally {
      controller.abort(reason);
      create.mockRestore();
      await pending;
    }
  });
  it.each([
    { mode: 'simulated-user target', simulated: true, wrapped: false, delegated: false },
    { mode: 'direct target', simulated: false, wrapped: false, delegated: false },
    { mode: 'wrapped simulated-user target', simulated: true, wrapped: true, delegated: false },
    { mode: 'wrapped direct target', simulated: false, wrapped: true, delegated: false },
    { mode: 'redteam target', simulated: false, wrapped: false, delegated: true },
    { mode: 'wrapped redteam target', simulated: false, wrapped: true, delegated: true },
  ])(
    'retains paid Anthropic continuations for a $mode',
    async ({ simulated, wrapped, delegated }) => {
      const controller = new AbortController();
      const reason = new Error('pause a paid Anthropic continuation');
      const continuationStarted = createDeferred<void>();
      const target = new AnthropicMessagesProvider('claude-sonnet-4-6', {
        config: { apiKey: 'test-api-key', stream: false },
      });
      const completed = {
        id: 'msg_first_target',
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
        id: 'msg_paid_partial',
        content: [{ type: 'text', text: 'paid partial target output', citations: null }],
        stop_reason: 'pause_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      } as Anthropic.Messages.Message;
      const create = vi.spyOn(target.anthropic.messages, 'create');
      if (simulated) {
        create.mockResolvedValueOnce(completed);
      }
      create.mockResolvedValueOnce(partial).mockImplementationOnce((_params, options) => {
        const signal = options?.signal;
        if (!signal) {
          throw new Error('Expected continuation cancellation signal');
        }
        continuationStarted.resolve();
        return new Promise<Anthropic.Messages.Message>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new APIUserAbortError()), { once: true });
        }) as ReturnType<typeof target.anthropic.messages.create>;
      });
      const targetCall = vi.spyOn(target, 'callApi');
      const invocationTarget = wrapped
        ? wrapProviderWithRateLimiting(target, new RateLimitRegistry({ maxConcurrency: 1 }))
        : target;
      const simulation = new SimulatedUser({
        config: {
          maxTurns: 1,
          initialMessages: [{ role: 'user', content: 'seeded question' }],
        },
      });
      const strategy: ApiProvider = {
        id: () => 'simulated-user-paid-continuation-fixture',
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockImplementation(async (prompt, context, options) => {
            if (!context) {
              throw new Error('Expected evaluation context');
            }
            return delegated
              ? callTargetProvider(invocationTarget, prompt, context, options)
              : simulation.callApi(
                  prompt,
                  { ...context, originalProvider: invocationTarget },
                  options,
                );
          }),
      };
      const userCall = vi
        .spyOn(PromptfooSimulatedUserProvider.prototype, 'callApi')
        .mockResolvedValue({ output: 'follow-up question' });
      const suite: TestSuite = {
        providers: [simulated || delegated ? strategy : invocationTarget],
        prompts: [toPrompt('Anthropic paid continuation fixture')],
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });

      try {
        await continuationStarted.promise;
        controller.abort(reason);
        await pending;

        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: false,
          failureReason: ResultFailureReason.ERROR,
          response: {
            output: 'paid partial target output',
            tokenUsage: {
              prompt: simulated ? 12 : 10,
              completion: simulated ? 8 : 5,
              total: simulated ? 20 : 15,
              numRequests: simulated ? 3 : 1,
            },
            metadata: { interruptedStrategy: true },
          },
        });
        const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
          prompt: string;
          response: ProviderResponse;
          accountingOnly?: true;
        }[];
        const targetSnapshots = snapshots.filter((snapshot) => !snapshot.accountingOnly);
        expect(targetSnapshots).toHaveLength(simulated ? 2 : 1);
        if (simulated) {
          expect(targetSnapshots[0].response.output).toBe('completed first target');
        }
        expect(targetSnapshots.at(-1)?.response.output).toBe('paid partial target output');
        expect(targetSnapshots.every(({ response }) => Number(response.cost) > 0)).toBe(true);
        expectUnknownUserUsage(snapshots, simulated);
        const totalCost = targetSnapshots.reduce(
          (total, { response }) => total + Number(response.cost),
          0,
        );
        expect(rows[0].cost).toBeCloseTo(totalCost, 8);
        expect(rows[0].response?.cost).toBeCloseTo(totalCost, 8);
        expect(rows[0].response?.incurredCost).toBeCloseTo(totalCost, 8);

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toEqual(rows);
        expect(targetCall).toHaveBeenCalledTimes(simulated ? 2 : 1);
        expect(create).toHaveBeenCalledTimes(simulated ? 3 : 2);
        expect(strategy.callApi).toHaveBeenCalledTimes(simulated || delegated ? 1 : 0);
        expect(userCall).toHaveBeenCalledTimes(simulated ? 1 : 0);
      } finally {
        controller.abort(reason);
        userCall.mockRestore();
        targetCall.mockRestore();
        create.mockRestore();
        await pending;
      }
    },
  );

  it.each([
    { mode: 'same-instance redteam judge', kind: 'redteam', separate: false, wrapped: false },
    { mode: 'different-instance redteam judge', kind: 'redteam', separate: true, wrapped: false },
    { mode: 'same-instance matcher judge', kind: 'matcher', separate: false, wrapped: false },
    { mode: 'same-instance generation', kind: 'generation', separate: false, wrapped: false },
    {
      mode: 'wrapped same-instance generation',
      kind: 'generation',
      separate: false,
      wrapped: true,
    },
  ])(
    'retains only target work when a paid $mode is paused',
    async ({ kind, separate, wrapped }) => {
      const controller = new AbortController();
      const reason = new Error('pause after target completion');
      const continuationStarted = createDeferred<void>();
      const target = new AnthropicMessagesProvider('claude-sonnet-4-6', {
        config: { apiKey: 'test-api-key', stream: false },
      });
      // The separate provider deliberately has the same ID: accounting uses invocation identity.
      const judge = separate
        ? new AnthropicMessagesProvider('claude-sonnet-4-6', {
            config: { apiKey: 'test-api-key', stream: false },
          })
        : target;
      const completed = {
        id: 'msg_actual_target',
        model: 'claude-sonnet-4-6',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'actual completed target output', citations: null }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 2, output_tokens: 3 },
      } as Anthropic.Messages.Message;
      const partial = {
        ...completed,
        id: 'msg_non_target_partial',
        content: [{ type: 'text', text: 'non-target grading or generation text', citations: null }],
        stop_reason: 'pause_turn',
        usage: { input_tokens: 100, output_tokens: 50 },
      } as Anthropic.Messages.Message;
      const targetCreate = vi
        .spyOn(target.anthropic.messages, 'create')
        .mockResolvedValueOnce(completed);
      const judgeCreate = separate ? vi.spyOn(judge.anthropic.messages, 'create') : targetCreate;
      judgeCreate.mockResolvedValueOnce(partial).mockImplementationOnce((_params, options) => {
        const signal = options?.signal;
        if (!signal) {
          throw new Error('Expected non-target continuation cancellation signal');
        }
        continuationStarted.resolve();
        return new Promise<Anthropic.Messages.Message>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new APIUserAbortError()), { once: true });
        }) as ReturnType<typeof judge.anthropic.messages.create>;
      });
      const auxiliaryProvider = wrapped
        ? wrapProviderWithRateLimiting(judge, new RateLimitRegistry({ maxConcurrency: 1 }))
        : judge;
      const strategy: ApiProvider = {
        id: () => 'target-before-auxiliary-pause-fixture',
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockImplementation(async (_prompt, context, options) => {
            await callTargetProvider(target, 'Actual target prompt', context, options);
            if (kind === 'redteam') {
              return callGradingProvider(auxiliaryProvider, 'Grade the target', context, options);
            }
            const invoke = () => auxiliaryProvider.callApi('Auxiliary prompt', context, options);
            return kind === 'matcher'
              ? callMatcherGradingProvider(auxiliaryProvider, 'judge', invoke)
              : invoke();
          }),
      };
      const suite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('Target scope fixture')],
        tests: [{ provider: strategy }],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });

      try {
        await continuationStarted.promise;
        controller.abort(reason);
        await pending;

        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        const targetCost = (2 * 3 + 3 * 15) / 1e6;
        expect(rows[0]).toMatchObject({
          success: false,
          failureReason: ResultFailureReason.ERROR,
          response: {
            output: 'actual completed target output',
            tokenUsage: { prompt: 2, completion: 3, total: 5 },
            metadata: { interruptedStrategy: true },
          },
        });
        expect(rows[0].cost).toBeCloseTo(targetCost, 8);
        expect(rows[0].response?.cost).toBeCloseTo(targetCost, 8);
        expect(rows[0].response?.incurredCost).toBeCloseTo(targetCost, 8);
        const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
          prompt: string;
          response: ProviderResponse;
        }[];
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]).toMatchObject({
          prompt: 'Actual target prompt',
          response: { output: 'actual completed target output' },
        });
        expect(rows[0].error).toContain('strategy completed');

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toHaveLength(1);
        expect(strategy.callApi).toHaveBeenCalledOnce();
        expect(targetCreate).toHaveBeenCalledTimes(separate ? 1 : 3);
        expect(judgeCreate).toHaveBeenCalledTimes(separate ? 2 : 3);
      } finally {
        controller.abort(reason);
        await pending;
        judgeCreate.mockRestore();
        if (separate) {
          targetCreate.mockRestore();
        }
      }
    },
  );
});

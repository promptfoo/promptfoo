import { randomUUID } from 'crypto';

import { APIUserAbortError } from '@anthropic-ai/sdk';
import { beforeEach, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { AnthropicMessagesProvider } from '../../src/providers/anthropic/messages';
import { SequenceProvider } from '../../src/providers/sequence';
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
import {
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../src/util/tokenUsageUtils';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';
import type Anthropic from '@anthropic-ai/sdk';

function createTarget() {
  return new AnthropicMessagesProvider('claude-sonnet-4-6', {
    config: { apiKey: 'test-api-key', stream: false },
  });
}

function message(
  text: string,
  prompt: number,
  completion: number,
  stopReason: 'end_turn' | 'pause_turn' = 'end_turn',
): Anthropic.Messages.Message {
  return {
    id: `msg_${text}`,
    model: 'claude-sonnet-4-6',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text, citations: null }],
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: prompt, output_tokens: completion },
  } as Anthropic.Messages.Message;
}

function mockMessagesBeforePause(
  provider: AnthropicMessagesProvider,
  messages: Anthropic.Messages.Message[],
) {
  const started = createDeferred<void>();
  const create = vi.spyOn(provider.anthropic.messages, 'create');
  for (const response of messages) {
    create.mockResolvedValueOnce(response);
  }
  create.mockImplementationOnce((_params, options) => {
    const signal = options?.signal;
    if (!signal) {
      throw new Error('Expected continuation cancellation signal');
    }
    started.resolve();
    return new Promise<Anthropic.Messages.Message>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new APIUserAbortError()), { once: true });
    }) as ReturnType<typeof provider.anthropic.messages.create>;
  });
  return { create, started };
}

describeCancellationEvaluator('sequence target pause accounting', () => {
  beforeEach(() => {
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
  });

  it.each([false, true])(
    'retains completed and partial defaultTest sequence steps (wrapped target: %s)',
    async (wrapped) => {
      const controller = new AbortController();
      const reason = new Error('pause the second sequence step');
      const target = createTarget();
      const { create, started } = mockMessagesBeforePause(target, [
        message('completed first sequence step', 2, 3),
        message('paid partial second sequence step', 10, 5, 'pause_turn'),
      ]);
      const sequenceCall = vi.spyOn(SequenceProvider.prototype, 'callApi');
      const invocationTarget = wrapped
        ? wrapProviderWithRateLimiting(target, new RateLimitRegistry({ maxConcurrency: 1 }))
        : target;
      const suite: TestSuite = {
        providers: [invocationTarget],
        prompts: [toPrompt('sequence topic')],
        defaultTest: {
          provider: {
            id: 'sequence',
            config: { inputs: ['First: {{prompt}}', 'Second: {{prompt}}'] },
          },
        },
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });

      try {
        await started.promise;
        controller.abort(reason);
        await pending;

        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: false,
          failureReason: ResultFailureReason.ERROR,
          response: {
            output: 'paid partial second sequence step',
            tokenUsage: { prompt: 12, completion: 8, total: 20 },
            metadata: { interruptedStrategy: true },
          },
        });
        const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
          prompt: string;
          response: ProviderResponse;
        }[];
        expect(snapshots).toHaveLength(2);
        expect(snapshots[0]).toMatchObject({
          prompt: 'First: sequence topic',
          response: {
            output: 'completed first sequence step',
            tokenUsage: { prompt: 2, completion: 3, total: 5 },
          },
        });
        expect(snapshots[1]).toMatchObject({
          prompt: 'Second: sequence topic',
          response: {
            output: 'paid partial second sequence step',
            tokenUsage: { prompt: 10, completion: 5, total: 15 },
          },
        });
        const totalCost = (12 * 3 + 8 * 15) / 1e6;
        expect(rows[0].cost).toBeCloseTo(totalCost, 8);
        expect(rows[0].response?.cost).toBeCloseTo(totalCost, 8);
        expect(rows[0].response?.incurredCost).toBeCloseTo(totalCost, 8);

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toHaveLength(1);
        expect(sequenceCall).toHaveBeenCalledOnce();
        expect(create).toHaveBeenCalledTimes(3);
      } finally {
        controller.abort(reason);
        await pending;
        sequenceCall.mockRestore();
        create.mockRestore();
      }
    },
  );

  it.each(['grader', 'generation'])(
    'does not collect a non-target sequence used for %s',
    async (mode) => {
      const controller = new AbortController();
      const reason = new Error('pause an auxiliary sequence');
      const target = createTarget();
      const { create, started } = mockMessagesBeforePause(target, [
        message('actual completed target', 2, 3),
        message('completed auxiliary sequence step', 100, 50),
        message('partial auxiliary sequence step', 200, 100, 'pause_turn'),
      ]);
      const sequence = new SequenceProvider({
        config: { inputs: ['First auxiliary prompt', 'Second auxiliary prompt'] },
      });
      const sequenceCall = vi.spyOn(sequence, 'callApi');
      const strategy: ApiProvider = {
        id: () => 'non-target-sequence-fixture',
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockImplementation(async (_prompt, context, options) => {
            if (!context) {
              throw new Error('Expected evaluation context');
            }
            await callTargetProvider(target, 'Actual target prompt', context, options);
            const sequenceContext = { ...context, originalProvider: target };
            return mode === 'grader'
              ? callGradingProvider(sequence, 'Grade the target', sequenceContext, options)
              : sequence.callApi('Generate the next prompt', sequenceContext, options);
          }),
      };
      const suite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('Auxiliary sequence fixture')],
        tests: [{ provider: strategy }],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });

      try {
        await started.promise;
        controller.abort(reason);
        await pending;

        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: false,
          failureReason: ResultFailureReason.ERROR,
          response: {
            output: 'actual completed target',
            tokenUsage: { prompt: 2, completion: 3, total: 5 },
            metadata: { interruptedStrategy: true },
          },
        });
        const targetCost = (2 * 3 + 3 * 15) / 1e6;
        expect(rows[0].cost).toBeCloseTo(targetCost, 8);
        expect(rows[0].response?.cost).toBeCloseTo(targetCost, 8);
        expect(rows[0].response?.incurredCost).toBeCloseTo(targetCost, 8);
        expect(rows[0].response?.metadata?.completedTargetResponses).toEqual([
          expect.objectContaining({
            prompt: 'Actual target prompt',
            response: expect.objectContaining({ output: 'actual completed target' }),
          }),
        ]);
        expect(rows[0].error).toContain('strategy completed');

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toHaveLength(1);
        expect(strategy.callApi).toHaveBeenCalledOnce();
        expect(sequenceCall).toHaveBeenCalledOnce();
        expect(create).toHaveBeenCalledTimes(4);
      } finally {
        controller.abort(reason);
        await pending;
        sequenceCall.mockRestore();
        create.mockRestore();
      }
    },
  );

  it('records a completed nested sequence only through its final aggregate', async () => {
    const controller = new AbortController();
    const reason = new Error('pause after the nested sequence completed');
    const target = createTarget();
    const create = vi
      .spyOn(target.anthropic.messages, 'create')
      .mockResolvedValueOnce(message('first completed step', 2, 3))
      .mockResolvedValueOnce(message('second completed step', 10, 5));
    const sequence = new SequenceProvider({ config: { inputs: ['First', 'Second'] } });
    const sequenceCall = vi.spyOn(sequence, 'callApi');
    const strategy: ApiProvider = {
      id: () => 'completed-nested-sequence-fixture',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (_prompt, context, options) => {
          if (!context) {
            throw new Error('Expected evaluation context');
          }
          await callTargetProvider(
            sequence,
            'Sequence prompt',
            {
              ...context,
              originalProvider: target,
            },
            options,
          );
          controller.abort(reason);
          throw reason;
        }),
    };
    const suite: TestSuite = {
      providers: [target],
      prompts: [toPrompt('Nested sequence fixture')],
      tests: [{ provider: strategy }],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });

    try {
      await pending;
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        success: false,
        failureReason: ResultFailureReason.ERROR,
        response: {
          output: 'first completed step\n---\nsecond completed step',
          tokenUsage: { prompt: 12, completion: 8, total: 20 },
          metadata: { interruptedStrategy: true },
        },
      });
      const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
        prompt: string;
        response: ProviderResponse;
      }[];
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]).toMatchObject({
        prompt: 'Sequence prompt',
        response: {
          output: 'first completed step\n---\nsecond completed step',
          tokenUsage: { prompt: 12, completion: 8, total: 20 },
        },
      });
      // The public aggregate stays costless; the interrupted strategy's ledger
      // retains the known billing from its completed children exactly once.
      const publicResponse = await sequenceCall.mock.results[0].value;
      expect(publicResponse.cost).toBeUndefined();
      const totalCost = (12 * 3 + 8 * 15) / 1e6;
      expect(snapshots[0].response.cost).toBeCloseTo(totalCost, 8);
      expect(rows[0].cost).toBeCloseTo(totalCost, 8);
      expect(rows[0].response?.cost).toBeCloseTo(totalCost, 8);
      expect(rows[0].response?.incurredCost).toBeCloseTo(totalCost, 8);

      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toHaveLength(1);
      expect(strategy.callApi).toHaveBeenCalledOnce();
      expect(sequenceCall).toHaveBeenCalledOnce();
      expect(create).toHaveBeenCalledTimes(2);
    } finally {
      controller.abort(reason);
      await pending;
      sequenceCall.mockRestore();
      create.mockRestore();
    }
  });

  it('keeps a completed composite step once when the next sequence step is paused', async () => {
    const controller = new AbortController();
    const reason = new Error('pause a composite sequence step');
    const target = createTarget();
    const { create, started } = mockMessagesBeforePause(target, [
      message('first composite fragment', 2, 3),
      message('second composite fragment', 4, 2),
      message('paid partial next step', 10, 5, 'pause_turn'),
    ]);
    const composite: ApiProvider = {
      id: () => 'composite-sequence-target',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          const first = await callTargetProvider(target, `${prompt} part 1`, context, options);
          const second = await callTargetProvider(target, `${prompt} part 2`, context, options);
          const tokenUsage = createEmptyTokenUsage();
          accumulateResponseTokenUsage(tokenUsage, first);
          accumulateResponseTokenUsage(tokenUsage, second);
          return {
            output: `${first.output} / ${second.output}`,
            tokenUsage,
            cost: Number(first.cost) + Number(second.cost),
          };
        }),
    };
    const suite: TestSuite = {
      providers: [composite],
      prompts: [toPrompt('Composite sequence fixture')],
      defaultTest: {
        provider: { id: 'sequence', config: { inputs: ['First', 'Second'] } },
      },
      tests: [{}],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });

    try {
      await started.promise;
      controller.abort(reason);
      await pending;
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        success: false,
        failureReason: ResultFailureReason.ERROR,
        response: {
          output: 'paid partial next step',
          tokenUsage: { prompt: 16, completion: 10, total: 26 },
          metadata: { interruptedStrategy: true },
        },
      });
      const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
        prompt: string;
        response: ProviderResponse;
      }[];
      expect(snapshots).toHaveLength(2);
      expect(snapshots[0]).toMatchObject({
        prompt: 'First',
        response: {
          output: 'first composite fragment / second composite fragment',
          tokenUsage: { prompt: 6, completion: 5, total: 11 },
        },
      });
      expect(snapshots[1]).toMatchObject({
        prompt: 'Second part 1',
        response: { output: 'paid partial next step' },
      });
      const totalCost = (16 * 3 + 10 * 15) / 1e6;
      expect(rows[0].cost).toBeCloseTo(totalCost, 8);
      expect(rows[0].response?.cost).toBeCloseTo(totalCost, 8);
      expect(rows[0].response?.incurredCost).toBeCloseTo(totalCost, 8);

      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toHaveLength(1);
      expect(composite.callApi).toHaveBeenCalledTimes(2);
      expect(create).toHaveBeenCalledTimes(4);
    } finally {
      controller.abort(reason);
      await pending;
      create.mockRestore();
    }
  });
});

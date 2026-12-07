import './setup';

import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { SequenceProvider } from '../../src/providers/sequence';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import {
  getProviderCallExecutionContext,
  withProviderCallExecutionContext,
} from '../../src/scheduler/providerCallExecutionContext';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types/index';
import { createDeferred } from '../util/utils';
import { toPrompt } from './helpers';
import { describeEvaluator } from './lifecycle';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
  TestSuite,
} from '../../src/types/index';

const firstResponse: ProviderResponse = {
  output: 'completed first step',
  cost: 0.25,
  tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
};
const secondResponse: ProviderResponse = {
  output: 'completed second step',
  cost: 0.5,
  tokenUsage: { prompt: 7, completion: 4, total: 11, numRequests: 1 },
};

// Supply the child's context just as a configured provider adapter would, while
// retaining the actual Sequence receiver and all of its cancellation behavior.
class BoundSequence extends SequenceProvider {
  constructor(private readonly child: ApiProvider) {
    super({ config: { inputs: ['First step', 'Second step'] } });
  }

  override callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    if (!context) {
      throw new Error('Expected the evaluator call context');
    }
    return super.callApi(prompt, { ...context, originalProvider: this.child }, options);
  }
}

function createComposite(completion: 'late-abort' | 'same-turn-success', partial = false) {
  const started = createDeferred<void>();
  const finished = createDeferred<void>();
  const events: string[] = [];
  const leaf: ApiProvider = {
    id: () => 'scheduled-sequence-leaf',
    callApi: vi
      .fn<ApiProvider['callApi']>()
      .mockResolvedValueOnce(firstResponse)
      .mockImplementationOnce(async (prompt, _context, options) => {
        const execution = getProviderCallExecutionContext();
        const signal = options?.abortSignal;
        if (!signal || !(execution?.rateLimitRegistry instanceof RateLimitRegistry)) {
          throw new Error('Expected the real evaluator rate-limit registry and signal');
        }
        expect(execution.rateLimitProvider).toBe(leaf);
        execution.rateLimitRegistry.on('request:failed', () => events.push('scheduler failed'));
        return new Promise<ProviderResponse>((resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              if (completion === 'same-turn-success') {
                events.push('native fulfilled');
                resolve(secondResponse);
                finished.resolve();
                return;
              }
              if (partial) {
                execution.onTargetResponse?.(prompt, secondResponse);
              }
              // The real scheduler aborts on its first immediate. Keep the actual
              // provider pending for another turn, as an asynchronously aborting SDK can.
              setImmediate(() => {
                setImmediate(() => {
                  events.push('native rejected');
                  reject(signal.reason);
                  finished.resolve();
                });
              });
            },
            { once: true },
          );
          started.resolve();
        });
      }),
  };
  const composite: ApiProvider = {
    id: () => 'scheduled-sequence-composite',
    callApi: vi
      .fn<ApiProvider['callApi']>()
      .mockImplementation((prompt, context, options) =>
        callTargetProvider(leaf, prompt, context, options),
      ),
  };
  return { composite, leaf, started, finished, events };
}

describeEvaluator('sequence snapshots before scheduler cancellation', () => {
  beforeEach(() => {
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { simulated: false, partial: false },
    { simulated: true, partial: false },
    { simulated: false, partial: true },
  ])(
    'retains completed work before the real scheduler stops waiting (SimulatedUser: $simulated, partial: $partial)',
    async ({ simulated, partial }) => {
      const fixture = createComposite('late-abort', partial);
      const sequence = new BoundSequence(fixture.composite);
      const sequenceCall = vi.spyOn(sequence, 'callApi');
      const simulation = new SimulatedUser({
        config: {
          maxTurns: 0,
          initialMessages: [{ role: 'user', content: 'seeded question' }],
        },
      });
      const simulationCall = vi.spyOn(simulation, 'callApi');
      const suite: TestSuite = {
        providers: [sequence],
        prompts: [toPrompt('Sequence scheduling fixture')],
        ...(simulated ? { defaultTest: { provider: simulation } } : {}),
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const controller = new AbortController();
      const reason = new Error('pause the late-aborting sequence target');
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await fixture.started.promise;
        controller.abort(reason);
        await pending;
        await fixture.finished.promise;

        expect(fixture.events.indexOf('scheduler failed')).toBeGreaterThanOrEqual(0);
        expect(fixture.events.indexOf('scheduler failed')).toBeLessThan(
          fixture.events.indexOf('native rejected'),
        );
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: false,
          failureReason: ResultFailureReason.ERROR,
          cost: partial ? 0.75 : 0.25,
          response: {
            output: partial ? secondResponse.output : firstResponse.output,
            cost: partial ? 0.75 : 0.25,
            incurredCost: partial ? 0.75 : 0.25,
            tokenUsage: partial
              ? { prompt: 9, completion: 7, total: 16, numRequests: 2 }
              : firstResponse.tokenUsage,
            metadata: { interruptedStrategy: true },
          },
        });
        expect(rows[0].response?.metadata?.completedTargetResponses).toEqual([
          { prompt: 'First step', response: firstResponse },
          ...(partial ? [{ prompt: 'Second step', response: secondResponse }] : []),
        ]);

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        const resumed = await record.getResults();
        expect(resumed).toHaveLength(1);
        expect(resumed[0].response).toEqual(rows[0].response);
        expect(sequenceCall).toHaveBeenCalledOnce();
        expect(simulationCall).toHaveBeenCalledTimes(simulated ? 1 : 0);
        expect(fixture.composite.callApi).toHaveBeenCalledTimes(2);
        expect(fixture.leaf.callApi).toHaveBeenCalledTimes(2);
      } finally {
        controller.abort(reason);
        await pending;
        await fixture.finished.promise;
      }
    },
  );

  it.each([false, true])(
    'preserves a normal same-turn completion without duplicated child usage (nested: %s)',
    async (nested) => {
      const fixture = createComposite('same-turn-success');
      const sequence = new BoundSequence(fixture.composite);
      const sequenceCall = vi.spyOn(sequence, 'callApi');
      const controller = new AbortController();
      const reason = new Error('pause while the last child is completing');
      const strategy: ApiProvider = {
        id: () => 'normally-completing-sequence-strategy',
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockImplementation(async (prompt, context, options) => {
            await callTargetProvider(sequence, prompt, context, options);
            throw reason;
          }),
      };
      const suite: TestSuite = {
        providers: [sequence],
        prompts: [toPrompt('Same-turn sequence fixture')],
        ...(nested ? { defaultTest: { provider: strategy } } : {}),
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await fixture.started.promise;
        controller.abort(reason);
        await pending;
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0].response).toMatchObject({
          output: 'completed first step\n---\ncompleted second step',
          tokenUsage: { prompt: 9, completion: 7, total: 16, numRequests: 2 },
        });
        expect(rows[0].response?.cost).toBeUndefined();
        if (nested) {
          expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
        } else {
          expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
        }
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(sequenceCall).toHaveBeenCalledOnce();
        expect(fixture.leaf.callApi).toHaveBeenCalledTimes(2);
      } finally {
        controller.abort(reason);
        await pending;
        await fixture.finished.promise;
      }
    },
  );

  it.each(['Error', 'TimeoutError'])(
    'preserves an independent %s while the caller also cancels',
    async (name) => {
      const controller = new AbortController();
      const failure = Object.assign(new Error('independent child failure'), { name });
      const child: ApiProvider = {
        id: () => 'independently-failing-sequence-child',
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockResolvedValueOnce(firstResponse)
          .mockImplementationOnce(async () => {
            controller.abort(new Error('concurrent cancellation'));
            throw failure;
          }),
      };
      const sequence = new BoundSequence(child);
      await expect(
        withProviderCallExecutionContext(
          { targetProvider: sequence, onTargetResponse: vi.fn(), abortSignal: controller.signal },
          () =>
            sequence.callApi(
              'prompt',
              { vars: {}, prompt: toPrompt('prompt') },
              { abortSignal: controller.signal },
            ),
        ),
      ).rejects.toBe(failure);
      expect(child.callApi).toHaveBeenCalledTimes(2);
    },
  );
});

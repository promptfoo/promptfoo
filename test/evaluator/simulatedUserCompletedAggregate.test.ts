import './setup';

import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { PromptfooSimulatedUserProvider } from '../../src/providers/promptfoo';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { SequenceProvider } from '../../src/providers/sequence';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import telemetry from '../../src/telemetry';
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

const paid: ProviderResponse = {
  output: 'paid target answer',
  tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
  cost: 0.25,
  incurredCost: 0.25,
};

interface Fixture {
  name: string;
  seeded?: boolean;
  maxTurns?: number;
  userTokens?: number;
  error?: boolean;
  independent?: boolean;
  wrapped?: boolean;
}

const fixtures: Fixture[] = [
  { name: 'one completed target' },
  { name: 'a generated first turn', seeded: false },
  { name: 'multiple turns with simulated-user usage', maxTurns: 1, userTokens: 7 },
  { name: 'a paid error aggregate', error: true },
  { name: 'a paid turn before an error aggregate', maxTurns: 1, error: true },
  { name: 'an independent invocation returning the same object', independent: true },
  { name: 'a delegating simulation driver', wrapped: true },
];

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

function createSimulation(fixture: Fixture = { name: 'default' }) {
  const seeded = fixture.seeded ?? true;
  const maxTurns = fixture.maxTurns ?? (seeded ? 0 : 1);
  return new SimulatedUser({
    config: seeded
      ? { maxTurns, initialMessages: [{ role: 'user', content: 'Seeded question' }] }
      : { maxTurns },
  });
}

function createSuite(target: ApiProvider, strategy: ApiProvider): TestSuite {
  return {
    providers: [target],
    prompts: [toPrompt('Completed simulation before a later strategy pause')],
    defaultTest: { provider: strategy },
    tests: [{}],
  };
}

describeEvaluator('completed simulated-user aggregate accounting', () => {
  beforeEach(() => {
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    vi.spyOn(PromptfooSimulatedUserProvider.prototype, 'callApi').mockResolvedValue({
      output: 'Next question',
      tokenUsage: { prompt: 0, total: 0, numRequests: 1 },
    });
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'true');
    disableCache();
  });

  afterEach(async () => {
    await providerRegistry.shutdownAll();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    enableCache();
  });

  it.each(fixtures)('counts $name once when a later strategy step is paused', async (fixture) => {
    const controller = new AbortController();
    const reason = new Error('Pause in a later strategy step');
    const seeded = fixture.seeded ?? true;
    const maxTurns = fixture.maxTurns ?? (seeded ? 0 : 1);
    const targetCalls = (seeded ? 1 : 0) + maxTurns;
    const userTokens = fixture.userTokens ?? 0;
    vi.mocked(PromptfooSimulatedUserProvider.prototype.callApi).mockResolvedValue({
      output: 'Next question',
      tokenUsage: { prompt: userTokens, total: userTokens, numRequests: 1 },
    });
    let calls = 0;
    const target: ApiProvider = {
      id: () => 'completed-simulation-target',
      callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(async () => {
        calls++;
        return fixture.error && calls === targetCalls
          ? { ...paid, error: 'Paid target error' }
          : paid;
      }),
    };
    const independent: ApiProvider = {
      id: () => 'independent-completed-target',
      callApi: vi.fn<ApiProvider['callApi']>().mockResolvedValue(paid),
    };
    const simulation = createSimulation(fixture);
    const wrapped: ApiProvider = {
      id: () => 'delegating-simulation-driver',
      callApi: (prompt, context, options) => simulation.callApi(prompt, context, options),
    };
    let aggregate: ProviderResponse | undefined;
    let completedWithLiveSignal = false;
    const strategy: ApiProvider = {
      id: () => 'later-step-strategy',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          if (fixture.independent) {
            await callTargetProvider(independent, prompt, context, options);
          }
          aggregate = await callTargetProvider(
            fixture.wrapped ? wrapped : simulation,
            prompt,
            context,
            options,
          );
          completedWithLiveSignal = !controller.signal.aborted;
          await new Promise<void>((resolve) => setImmediate(resolve));
          controller.abort(reason);
          throw reason;
        }),
    };
    const suite = createSuite(target, strategy);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });

    const aggregateTotal = targetCalls * 5 + maxTurns * userTokens;
    const aggregateRequests = targetCalls + maxTurns;
    const extra = fixture.independent ? 1 : 0;
    const retainedTotal = (fixture.error ? targetCalls * 5 : aggregateTotal) + extra * 5;
    const retainedRequests = (fixture.error ? targetCalls : aggregateRequests) + extra;
    expect(completedWithLiveSignal).toBe(true);
    expect(aggregate?.tokenUsage).toMatchObject({
      total: aggregateTotal,
      numRequests: aggregateRequests,
    });
    expect(aggregate?.cost).toBeUndefined();
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: false,
      cost: (targetCalls + extra) * 0.25,
      response: {
        cost: (targetCalls + extra) * 0.25,
        incurredCost: (targetCalls + extra) * 0.25,
        tokenUsage: { total: retainedTotal, numRequests: retainedRequests },
        metadata: { interruptedStrategy: true },
      },
    });
    const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
      response: ProviderResponse;
    }[];
    expect(snapshots).toHaveLength(extra + (fixture.error ? targetCalls : 1));
    if (fixture.error) {
      expect(aggregate?.error).toBe('Paid target error');
      expect(rows[0].response?.error).toBe('Paid target error');
      for (const snapshot of snapshots) {
        expect(snapshot.response).toMatchObject(paid);
      }
    } else {
      expect(rows[0].response?.output).toBe(aggregate?.output);
      expect(rows[0].response?.output).toContain('Assistant: paid target answer');
    }
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(await record.getResults()).toEqual(rows);
    expect(strategy.callApi).toHaveBeenCalledOnce();
    expect(target.callApi).toHaveBeenCalledTimes(targetCalls);
    expect(independent.callApi).toHaveBeenCalledTimes(extra);
    expect(PromptfooSimulatedUserProvider.prototype.callApi).toHaveBeenCalledTimes(maxTurns);
  });

  it('preserves the normal returned conversation without changing its public cost', async () => {
    const target: ApiProvider = {
      id: () => 'normally-completed-simulation-target',
      callApi: vi.fn<ApiProvider['callApi']>().mockResolvedValue(paid),
    };
    const simulation = createSimulation();
    let aggregate: ProviderResponse | undefined;
    const strategy: ApiProvider = {
      id: () => 'normally-completed-simulation-strategy',
      callApi: async (prompt, context, options) => {
        aggregate = await callTargetProvider(simulation, prompt, context, options);
        return aggregate;
      },
    };
    const suite = createSuite(target, strategy);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].success).toBe(true);
    expect(rows[0].response?.output).toBe(aggregate?.output);
    expect(rows[0].response?.tokenUsage).toMatchObject({ total: 5, numRequests: 1 });
    expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
    expect(aggregate?.cost).toBeUndefined();
    expect(target.callApi).toHaveBeenCalledOnce();
  });

  it('retains a paid prefix omitted by an interrupted Sequence error aggregate', async () => {
    const controller = new AbortController();
    const reason = new Error('Pause while the paid error completes');
    const started = createDeferred<void>();
    const failedResponse: ProviderResponse = {
      ...paid,
      output: 'Paid failed child',
      error: 'Paid child error',
    };
    const child: ApiProvider = {
      id: () => 'paid-prefix-sequence-child',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockResolvedValueOnce(paid)
        .mockImplementationOnce(async (_prompt, _context, options) => {
          const signal = options?.abortSignal;
          if (!signal) {
            throw new Error('Expected the caller cancellation signal');
          }
          return new Promise<ProviderResponse>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                queueMicrotask(() => process.nextTick(() => resolve(failedResponse)));
              },
              { once: true },
            );
            started.resolve();
          });
        }),
    };
    const sequence = new BoundSequence(child);
    const simulation = createSimulation();
    let aggregate: ProviderResponse | undefined;
    const strategy: ApiProvider = {
      id: () => 'retained-prefix-strategy',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          aggregate = await callTargetProvider(simulation, prompt, context, options);
          throw reason;
        }),
    };
    const suite = createSuite(sequence, strategy);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    try {
      await Promise.race([
        started.promise,
        pending.then(() => {
          throw new Error('Evaluation ended before the paid error reached the pause point');
        }),
      ]);
      controller.abort(reason);
      await pending;
      expect(aggregate).toMatchObject({
        error: failedResponse.error,
        tokenUsage: { total: 5, numRequests: 1 },
      });
      expect(aggregate?.cost).toBeUndefined();
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].response).toMatchObject({
        error: failedResponse.error,
        cost: 0.5,
        incurredCost: 0.5,
        tokenUsage: { total: 10, numRequests: 2 },
        metadata: { interruptedStrategy: true },
      });
      expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(2);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toEqual(rows);
      expect(strategy.callApi).toHaveBeenCalledOnce();
      expect(child.callApi).toHaveBeenCalledTimes(2);
    } finally {
      controller.abort(reason);
      await pending;
    }
  });

  it('records the outer Sequence error when its aggregate notification remains buffered', async () => {
    const controller = new AbortController();
    const reason = new Error('Pause after the outer Sequence returned');
    const target: ApiProvider = {
      id: () => 'buffered-simulation-error-target',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockResolvedValue({ ...paid, error: 'Buffered error' }),
    };
    const simulation = createSimulation();
    const boundSimulation: ApiProvider = {
      id: () => 'bound-error-simulation',
      callApi: (prompt, context, options) => {
        if (!context) {
          throw new Error('Expected the evaluator call context');
        }
        return simulation.callApi(prompt, { ...context, originalProvider: target }, options);
      },
    };
    const sequence = new BoundSequence(boundSimulation);
    let aggregate: ProviderResponse | undefined;
    let completedWithLiveSignal = false;
    const strategy: ApiProvider = {
      id: () => 'buffered-simulation-error-strategy',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          aggregate = await callTargetProvider(sequence, prompt, context, options);
          completedWithLiveSignal = !controller.signal.aborted;
          await new Promise<void>((resolve) => setImmediate(resolve));
          controller.abort(reason);
          throw reason;
        }),
    };
    const suite = createSuite(sequence, strategy);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(completedWithLiveSignal).toBe(true);
    expect(aggregate?.error).toBe('Buffered error');
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].response).toMatchObject({
      error: 'Buffered error',
      tokenUsage: { total: 5, numRequests: 1 },
      metadata: { interruptedStrategy: true },
    });
    expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(await record.getResults()).toEqual(rows);
    expect(strategy.callApi).toHaveBeenCalledOnce();
    expect(target.callApi).toHaveBeenCalledOnce();
  });
});

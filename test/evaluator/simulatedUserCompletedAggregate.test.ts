import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { PromptfooSimulatedUserProvider } from '../../src/providers/promptfoo';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { SequenceProvider } from '../../src/providers/sequence';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import RedteamMischievousUserProvider from '../../src/redteam/providers/mischievousUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import telemetry from '../../src/telemetry';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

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

interface TargetSnapshot {
  response: ProviderResponse;
  accountingOnly?: true;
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

describeCancellationEvaluator('completed simulated-user aggregate accounting', () => {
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
    const retainedTotal = aggregateTotal + extra * 5;
    const retainedRequests = aggregateRequests + extra;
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
    const snapshots = rows[0].response?.metadata?.completedTargetResponses as TargetSnapshot[];
    const targets = snapshots.filter((snapshot) => !snapshot.accountingOnly);
    expect(targets).toHaveLength(extra + (fixture.error ? targetCalls : 1));
    const contributions = snapshots.filter((snapshot) => snapshot.accountingOnly);
    expect(contributions).toHaveLength(fixture.error && maxTurns > 0 ? 1 : 0);
    if (contributions.length > 0) {
      expect(contributions[0].response.tokenUsage).toMatchObject({
        total: maxTurns * userTokens,
        numRequests: maxTurns,
      });
    }
    if (fixture.error) {
      expect(aggregate?.error).toBe('Paid target error');
      expect(rows[0].response?.error).toBe('Paid target error');
      for (const snapshot of targets) {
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

  it.each(
    [false, true].flatMap((attacker) =>
      [
        { name: 'reported tokens', tokens: 7, cached: false },
        { name: 'cached tokens', tokens: 7, cached: true },
        { name: 'a zero-token request', tokens: 0, cached: false },
      ].map((fixture) => ({ ...fixture, attacker })),
    ),
  )('retains $name from an error conversation (attacker: $attacker)', async (fixture) => {
    const controller = new AbortController();
    const reason = new Error('Pause after completed generation and target error');
    vi.mocked(PromptfooSimulatedUserProvider.prototype.callApi).mockResolvedValue({
      output: 'Generated question',
      cached: fixture.cached,
      tokenUsage: fixture.cached
        ? { total: 0, cached: fixture.tokens, numRequests: 0 }
        : { prompt: fixture.tokens, total: fixture.tokens, numRequests: 1 },
    });
    const targetResponse = { ...paid, error: 'Paid target error after generation' };
    const target: ApiProvider = {
      id: () => 'generated-error-target',
      callApi: vi.fn<ApiProvider['callApi']>().mockResolvedValue(targetResponse),
    };
    const simulation = fixture.attacker
      ? new RedteamMischievousUserProvider({ injectVar: 'attack', maxTurns: 1 })
      : createSimulation({ name: 'generated error', seeded: false });
    let aggregate: ProviderResponse | undefined;
    let completedWithLiveSignal = false;
    const strategy: ApiProvider = {
      id: () => 'generated-error-strategy',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          aggregate = await callTargetProvider(simulation, prompt, context, options);
          completedWithLiveSignal = !controller.signal.aborted;
          await new Promise<void>((resolve) => setImmediate(resolve));
          controller.abort(reason);
          throw reason;
        }),
    };
    const suite = createSuite(target, strategy);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    expect(completedWithLiveSignal).toBe(true);
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].response).toMatchObject({
      output: paid.output,
      error: targetResponse.error,
      cost: 0.25,
      incurredCost: 0.25,
      metadata: { interruptedStrategy: true },
    });
    expect(rows[0].response?.tokenUsage).toEqual(aggregate?.tokenUsage);
    expect(rows[0].response?.tokenUsage).toMatchObject(
      fixture.attacker
        ? {
            total: 5,
            numRequests: 1,
            attacker: { total: fixture.tokens, numRequests: 1 },
          }
        : { total: 5 + fixture.tokens, numRequests: 2 },
    );
    if (fixture.cached) {
      expect(rows[0].response?.tokenUsage?.incurredTokenUsage).toMatchObject({
        total: 5,
        numRequests: 1,
        ...(fixture.attacker && { attacker: { total: 0, numRequests: 0 } }),
      });
    }
    expect(aggregate?.cost).toBeUndefined();
    const snapshots = rows[0].response?.metadata?.completedTargetResponses as TargetSnapshot[];
    expect(snapshots.filter((snapshot) => !snapshot.accountingOnly)).toEqual([
      expect.objectContaining({ response: targetResponse }),
    ]);
    const contributions = snapshots.filter((snapshot) => snapshot.accountingOnly);
    expect(contributions).toHaveLength(1);
    expect(contributions[0].response.error).toBeUndefined();
    expect(contributions[0].response.cost).toBeUndefined();
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(await record.getResults()).toEqual(rows);
    expect(strategy.callApi).toHaveBeenCalledOnce();
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(PromptfooSimulatedUserProvider.prototype.callApi).toHaveBeenCalledOnce();
  });

  it.each([
    { attacker: false, independent: false, cached: false },
    { attacker: true, independent: false, cached: false },
    { attacker: false, independent: true, cached: false },
    { attacker: true, independent: true, cached: false },
    { attacker: false, independent: false, cached: true },
    { attacker: true, independent: false, cached: true },
  ])(
    'requires completed work after retiring a retry-only target (attacker: $attacker, independent: $independent, cached: $cached)',
    async (fixture) => {
      vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      const controller = new AbortController();
      const reason = new Error('Pause during the next strategy attempt');
      const firstCompleted = createDeferred<void>();
      const retryStarted = createDeferred<void>();
      vi.mocked(PromptfooSimulatedUserProvider.prototype.callApi).mockResolvedValue({
        output: 'Generated request before rate limit',
        cached: fixture.cached,
        tokenUsage: fixture.cached
          ? { total: 0, cached: 7, numRequests: 0 }
          : { prompt: 7, total: 7, numRequests: 1 },
      });
      const limited: ProviderResponse = { error: '429 rate limit after generation' };
      const target: ApiProvider = {
        id: () => 'generation-retry-target',
        callApi: vi.fn<ApiProvider['callApi']>().mockResolvedValue(limited),
      };
      const simulation = fixture.attacker
        ? new RedteamMischievousUserProvider({ injectVar: 'attack', maxTurns: 1 })
        : createSimulation({ name: 'generation before retry', seeded: false });
      const independent: ApiProvider = {
        id: () => simulation.id(),
        callApi: vi.fn<ApiProvider['callApi']>().mockResolvedValue(paid),
      };
      let attempts = 0;
      const strategy: ApiProvider = {
        // Same-pool delegation leaves retry ownership with the evaluator.
        id: () => simulation.id(),
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockImplementation(async (prompt, context, options) => {
            if (++attempts !== 2) {
              if (attempts === 1 && fixture.independent) {
                await callTargetProvider(independent, prompt, context, options);
              }
              const response = await callTargetProvider(simulation, prompt, context, options);
              firstCompleted.resolve();
              return response;
            }
            const signal = options?.abortSignal;
            if (!signal) {
              throw new Error('Expected the retry cancellation signal');
            }
            return new Promise<ProviderResponse>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
              retryStarted.resolve();
            });
          }),
      };
      Object.assign(strategy, { config: { maxRetries: 1 } });
      const suite = createSuite(target, strategy);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await Promise.race([
          firstCompleted.promise,
          pending.then(() => {
            throw new Error('Evaluation ended before the completed error conversation');
          }),
        ]);
        await new Promise<void>((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(60_000);
        await Promise.race([
          retryStarted.promise,
          pending.then(() => {
            throw new Error('Evaluation ended before another attempt started');
          }),
        ]);
        controller.abort(reason);
        await pending;
        const rows = await record.getResults();
        if (!fixture.independent) {
          expect(rows).toEqual([]);
          expect(await EvalResult.getCompletedIndexPairs(record.id)).toEqual(new Set());
          vi.mocked(target.callApi).mockResolvedValue(paid);
          vi.useRealTimers();
          cliState.resume = true;
          const restored = await Eval.findById(record.id);
          expect(restored).not.toBeNull();
          await evaluate(suite, restored!, { maxConcurrency: 1 });
          const resumed = await restored!.getResults();
          expect(resumed).toHaveLength(1);
          expect(resumed[0].success).toBe(true);
          expect(resumed[0].response?.output).toContain(paid.output);
          expect(strategy.callApi).toHaveBeenCalledTimes(3);
          expect(target.callApi).toHaveBeenCalledTimes(2);
          expect(independent.callApi).not.toHaveBeenCalled();
          expect(PromptfooSimulatedUserProvider.prototype.callApi).toHaveBeenCalledTimes(2);
          return;
        }
        expect(rows).toHaveLength(1);
        expect(rows[0].response?.error).toContain('Evaluation paused');
        expect(rows[0].response?.error).not.toContain('429');
        expect(rows[0].response?.output).toBe(fixture.independent ? paid.output : undefined);
        expect(rows[0].response?.cost).toBe(fixture.independent ? 0.25 : undefined);
        expect(rows[0].response?.incurredCost).toBe(fixture.independent ? 0.25 : undefined);
        expect(rows[0].response?.cached).toBe(false);
        const targetCount = fixture.independent ? 1 : 0;
        expect(rows[0].response?.tokenUsage).toMatchObject(
          fixture.attacker
            ? {
                total: targetCount * 5,
                numRequests: targetCount,
                attacker: { total: 7, numRequests: 1 },
              }
            : { total: targetCount * 5 + 7, numRequests: targetCount + 1 },
        );
        if (fixture.cached) {
          expect(rows[0].response?.tokenUsage?.incurredTokenUsage).toMatchObject({
            total: 0,
            numRequests: 0,
            ...(fixture.attacker && { attacker: { total: 0, numRequests: 0 } }),
          });
        }
        const snapshots = rows[0].response?.metadata?.completedTargetResponses as TargetSnapshot[];
        expect(snapshots.filter((snapshot) => !snapshot.accountingOnly)).toEqual(
          fixture.independent ? [expect.objectContaining({ response: paid })] : [],
        );
        expect(snapshots.filter((snapshot) => snapshot.accountingOnly)).toHaveLength(1);
        expect(snapshots.every((snapshot) => snapshot.response.error === undefined)).toBe(true);
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toEqual(rows);
        expect(strategy.callApi).toHaveBeenCalledTimes(2);
        expect(target.callApi).toHaveBeenCalledOnce();
        expect(independent.callApi).toHaveBeenCalledTimes(targetCount);
        expect(PromptfooSimulatedUserProvider.prototype.callApi).toHaveBeenCalledOnce();
      } finally {
        controller.abort(reason);
        await pending;
        vi.useRealTimers();
      }
    },
  );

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
    vi.mocked(PromptfooSimulatedUserProvider.prototype.callApi).mockResolvedValue({
      output: 'Generated request for the nested sequence',
      tokenUsage: { prompt: 7, total: 7, numRequests: 1 },
    });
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
    const simulation = createSimulation({ name: 'generated retained prefix', seeded: false });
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
        tokenUsage: { total: 12, numRequests: 2 },
      });
      expect(aggregate?.cost).toBeUndefined();
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].response).toMatchObject({
        error: failedResponse.error,
        cost: 0.5,
        incurredCost: 0.5,
        tokenUsage: { total: 17, numRequests: 3 },
        metadata: { interruptedStrategy: true },
      });
      expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(2);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toEqual(rows);
      expect(strategy.callApi).toHaveBeenCalledOnce();
      expect(child.callApi).toHaveBeenCalledTimes(2);
      expect(PromptfooSimulatedUserProvider.prototype.callApi).toHaveBeenCalledOnce();
    } finally {
      controller.abort(reason);
      await pending;
    }
  });

  it('records the outer Sequence error when its aggregate notification remains buffered', async () => {
    const controller = new AbortController();
    const reason = new Error('Pause after the outer Sequence returned');
    vi.mocked(PromptfooSimulatedUserProvider.prototype.callApi).mockResolvedValue({
      output: 'Generated request inside the outer sequence',
      tokenUsage: { prompt: 7, total: 7, numRequests: 1 },
    });
    const target: ApiProvider = {
      id: () => 'buffered-simulation-error-target',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockResolvedValue({ ...paid, error: 'Buffered error' }),
    };
    const simulation = createSimulation({ name: 'buffered generated error', seeded: false });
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
      tokenUsage: { total: 12, numRequests: 2 },
      metadata: { interruptedStrategy: true },
    });
    expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(await record.getResults()).toEqual(rows);
    expect(strategy.callApi).toHaveBeenCalledOnce();
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(PromptfooSimulatedUserProvider.prototype.callApi).toHaveBeenCalledOnce();
  });
});

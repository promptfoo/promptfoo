import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { SequenceProvider } from '../../src/providers/sequence';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import {
  type CodingAgentHostEvidence,
  withCodingAgentHostEvidence,
} from '../../src/redteam/plugins/codingAgent/hostEvidence';
import {
  callTargetProvider,
  withTargetResponseAggregation,
} from '../../src/redteam/providers/shared';
import {
  getProviderCallExecutionContext,
  withProviderCallExecutionContext,
} from '../../src/scheduler/providerCallExecutionContext';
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

class BoundSequence extends SequenceProvider {
  constructor(
    private readonly child: ApiProvider,
    inputs: string[],
  ) {
    super({ config: { inputs } });
  }

  override callApi(prompt: string, context?: CallApiContextParams, options?: CallApiOptionsParams) {
    return super.callApi(prompt, { ...context!, originalProvider: this.child }, options);
  }
}

const fixtures = [
  { name: 'ordinary error after a completed step', prefix: true },
  { name: 'cached completed prefix', prefix: true, cached: true },
  { name: 'paid final error', prefix: true, paidError: true },
  { name: 'nested Sequence error', prefix: true, nested: true },
  { name: 'SimulatedUser wrapping the Sequence error', prefix: true, simulated: true },
  { name: 'an error without a completed prefix', prefix: false },
];

interface CompositeFixture {
  name: string;
  terminal?: 'reported-paid' | 'same-value' | 'same-object' | 'aggregate';
  cached?: boolean;
  wrapper?: 'sequence' | 'simulation';
  pause?: 'same-turn' | 'published-prefix' | 'unfinished-terminal';
  normal?: boolean;
  host?: boolean;
}

const compositeFixtures: CompositeFixture[] = [
  { name: 'an ordinary terminal error' },
  { name: 'an already reported paid terminal error', terminal: 'reported-paid' },
  { name: 'an annotated paid terminal error', terminal: 'reported-paid', host: true },
  { name: 'an annotated reused error object', terminal: 'same-object', host: true },
  {
    name: 'an annotated paid error inside a simulation',
    terminal: 'reported-paid',
    host: true,
    wrapper: 'simulation',
  },
  { name: 'independent terminal accounting equal to the prefix', terminal: 'same-value' },
  { name: 'a cached prefix', cached: true },
  { name: 'an enclosing Sequence', wrapper: 'sequence' },
  { name: 'an enclosing simulation', wrapper: 'simulation' },
  { name: 'independent calls returning the same error object', terminal: 'same-object' },
  { name: 'same-turn terminal fulfillment', pause: 'same-turn' },
  { name: 'a prefix published before the terminal returns', pause: 'published-prefix' },
  { name: 'an unfinished terminal that returns after cancellation', pause: 'unfinished-terminal' },
  { name: 'an explicitly declared error aggregate', terminal: 'aggregate' },
  { name: 'normal completion without cancellation', normal: true },
];

function expectReturnedError(
  returned: ProviderResponse | undefined,
  error: ProviderResponse,
  evidence: CodingAgentHostEvidence,
) {
  if (evidence.turns) {
    // Both the Sequence and its terminal child are annotated target calls.
    const terminal = evidence.turns.get(returned?.metadata?.codingAgentTurnId)?.response;
    expect(evidence.turns.get(terminal?.metadata?.codingAgentTurnId)?.response).toBe(error);
  } else {
    expect(returned).toBe(error);
  }
}

function expectCompositeSnapshots(
  fixture: CompositeFixture,
  response: ProviderResponse | undefined,
  rowCost: number | undefined,
  paid: ProviderResponse,
  error: ProviderResponse,
) {
  const unfinished = fixture.pause === 'unfinished-terminal';
  const aggregate = fixture.terminal === 'aggregate';
  const paidTerminal = fixture.terminal === 'reported-paid';
  const sameValue = fixture.terminal === 'same-value' || fixture.terminal === 'same-object';
  const expectedTokens = 5 + (paidTerminal ? 2 : sameValue ? 5 : 0);
  const expectedCost = 0.25 + (paidTerminal ? 0.1 : sameValue ? 0.25 : 0);
  expect(response?.tokenUsage?.total).toBe(expectedTokens);
  expect(response?.cost).toBeCloseTo(expectedCost);
  expect(response?.incurredCost).toBeCloseTo(fixture.cached ? 0 : expectedCost);
  expect(rowCost).toBeCloseTo(expectedCost);
  expect(response?.metadata?.interruptedStrategy).toBe(true);
  const snapshots = response?.metadata?.completedTargetResponses as {
    response: ProviderResponse;
  }[];
  expect(snapshots).toHaveLength(unfinished || aggregate ? 1 : 2);
  if (!aggregate) {
    expect(snapshots[0].response).toEqual(paid);
  }
  if (unfinished) {
    expect(response?.output).toBe(paid.output);
  } else {
    expect(response?.error).toBe(error.error);
    expect(snapshots.at(-1)?.response).toEqual(
      fixture.host ? { ...error, metadata: { codingAgentTurnId: expect.any(String) } } : error,
    );
    expect(snapshots.filter((snapshot) => snapshot.response.error)).toHaveLength(
      fixture.terminal === 'same-object' ? 2 : 1,
    );
  }
}

describeCancellationEvaluator('Sequence paid prefix before a normal error return', () => {
  beforeEach(() => {
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'true');
    disableCache();
  });

  afterEach(async () => {
    await providerRegistry.shutdownAll();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    enableCache();
  });

  it.each(fixtures)('retains $name once when the strategy pauses later', async (fixture) => {
    const controller = new AbortController();
    const reason = new Error('Pause after Sequence returned its ordinary error');
    const paid: ProviderResponse = {
      output: 'Completed paid prefix',
      tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
      cost: 0.25,
      ...(fixture.cached && { cached: true }),
    };
    const error: ProviderResponse = {
      error: 'Independent final-step failure',
      ...(fixture.paidError && {
        output: 'Paid final-step diagnostic',
        tokenUsage: { prompt: 1, completion: 1, total: 2, numRequests: 1 },
        cost: 0.1,
      }),
    };
    const leaf: ApiProvider = {
      id: () => 'sequence-error-prefix-leaf',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt) => (prompt === 'Completed step' ? paid : error)),
    };
    const composite: ApiProvider = {
      id: () => 'sequence-error-prefix-composite',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation((prompt, context, options) =>
          callTargetProvider(leaf, prompt, context, options),
        ),
    };
    const sequence = new BoundSequence(
      composite,
      fixture.prefix ? ['Completed step', 'Failed step'] : ['Failed step'],
    );
    const outerSequence = new BoundSequence(sequence, ['Nested sequence']);
    const simulation = new SimulatedUser({
      config: {
        maxTurns: 0,
        initialMessages: [{ role: 'user', content: 'Seeded question' }],
      },
    });
    const target = fixture.nested ? outerSequence : fixture.simulated ? simulation : sequence;
    let returned: ProviderResponse | undefined;
    let returnedBeforeCancellation = false;
    const strategy: ApiProvider = {
      id: () => 'sequence-error-prefix-strategy',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          returned = await callTargetProvider(
            target,
            prompt,
            { ...context!, originalProvider: sequence },
            options,
          );
          returnedBeforeCancellation = !controller.signal.aborted;
          await new Promise<void>((resolve) => setImmediate(resolve));
          controller.abort(reason);
          throw reason;
        }),
    };
    const suite: TestSuite = {
      providers: [sequence],
      prompts: [toPrompt('Sequence ordinary error before strategy cancellation')],
      defaultTest: { provider: strategy },
      tests: [{}],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });

    expect(returnedBeforeCancellation).toBe(true);
    expect(returned?.error).toBe(error.error);
    if (!fixture.simulated) {
      expect(returned).toBe(error);
    }
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    const expectedTokens = (fixture.prefix ? 5 : 0) + (fixture.paidError ? 2 : 0);
    const expectedCost = fixture.prefix ? 0.25 + (fixture.paidError ? 0.1 : 0) : undefined;
    expect(rows[0]).toMatchObject({
      success: false,
      response: {
        error: error.error,
        tokenUsage: { total: expectedTokens },
        metadata: { interruptedStrategy: true },
      },
    });
    expect(rows[0].response?.cost).toBe(expectedCost);
    expect(rows[0].response?.incurredCost).toBe(fixture.cached ? 0 : expectedCost);
    const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
      response: ProviderResponse;
    }[];
    expect(snapshots).toHaveLength(fixture.prefix ? 2 : 1);
    if (fixture.prefix) {
      expect(snapshots[0].response).toMatchObject(paid);
      expect(rows[0].cost).toBe(expectedCost);
    }
    expect(snapshots.at(-1)?.response).toEqual(error);
    expect(snapshots.filter((snapshot) => snapshot.response.error)).toHaveLength(1);
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(await record.getResults()).toEqual(rows);
    expect(strategy.callApi).toHaveBeenCalledOnce();
    expect(composite.callApi).toHaveBeenCalledTimes(fixture.prefix ? 2 : 1);
    expect(leaf.callApi).toHaveBeenCalledTimes(fixture.prefix ? 2 : 1);
  });

  it.each(compositeFixtures)('preserves one input containing $name', async (fixture) => {
    const controller = new AbortController();
    const reason = new Error('Pause after a composite Sequence input');
    const lateTerminal = createDeferred<ProviderResponse>();
    const paid: ProviderResponse = {
      output: 'Completed work inside one Sequence input',
      tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
      cost: 0.25,
      ...(fixture.cached && { cached: true }),
      ...(fixture.terminal === 'same-object' && { error: 'Independent terminal failure' }),
    };
    const error: ProviderResponse =
      fixture.terminal === 'same-object'
        ? paid
        : {
            error: 'Independent terminal failure',
            ...(fixture.terminal === 'reported-paid' && {
              output: 'Paid terminal diagnostic',
              tokenUsage: { prompt: 1, completion: 1, total: 2, numRequests: 1 },
              cost: 0.1,
            }),
            ...((fixture.terminal === 'same-value' || fixture.terminal === 'aggregate') && {
              output: paid.output,
              tokenUsage: { ...paid.tokenUsage },
              cost: paid.cost,
            }),
          };
    const leaf: ApiProvider = {
      id: () => 'sequence-single-input-leaf',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt) => (prompt === 'Prefix' ? paid : error)),
    };
    const composite: ApiProvider = {
      id: () => 'sequence-single-input-composite',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          if (fixture.terminal === 'aggregate') {
            return withTargetResponseAggregation(composite, prompt, async (aggregation) => {
              const child = await aggregation.callTarget(() =>
                callTargetProvider(leaf, 'Prefix', context, options),
              );
              child.include();
              return aggregation.publish(error);
            });
          }
          await callTargetProvider(leaf, 'Prefix', context, options);
          if (fixture.pause === 'published-prefix' || fixture.pause === 'unfinished-terminal') {
            controller.abort(reason);
            return lateTerminal.promise;
          }
          const terminal =
            fixture.terminal === 'reported-paid' || fixture.terminal === 'same-object'
              ? await callTargetProvider(leaf, 'Terminal', context, options)
              : error;
          if (fixture.pause === 'same-turn') {
            controller.abort(reason);
          }
          return terminal;
        }),
    };
    const sequence = new BoundSequence(composite, ['Only input']);
    const target =
      fixture.wrapper === 'sequence'
        ? new BoundSequence(sequence, ['Outer input'])
        : fixture.wrapper === 'simulation'
          ? new SimulatedUser({
              config: {
                maxTurns: 0,
                initialMessages: [{ role: 'user', content: 'Seeded question' }],
              },
            })
          : sequence;
    let returned: ProviderResponse | undefined;
    let prefixPublishedBeforeReturn = false;
    const strategy: ApiProvider = {
      id: () => 'sequence-single-input-strategy',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          const invoke = () =>
            callTargetProvider(
              target,
              prompt,
              { ...context!, originalProvider: sequence },
              options,
            );
          const executionContext = getProviderCallExecutionContext();
          returned =
            fixture.pause === 'published-prefix'
              ? await withProviderCallExecutionContext(
                  {
                    ...executionContext,
                    onTargetResponse: (targetPrompt, response, metadata) => {
                      executionContext?.onTargetResponse?.(targetPrompt, response, metadata);
                      if (response === paid && !metadata?.aggregateOnly) {
                        prefixPublishedBeforeReturn = returned === undefined;
                        lateTerminal.resolve(error);
                      }
                    },
                  },
                  invoke,
                )
              : await invoke();
          if (fixture.normal) {
            return returned;
          }
          if (!controller.signal.aborted) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            controller.abort(reason);
          }
          throw reason;
        }),
    };
    const suite: TestSuite = {
      providers: [sequence],
      prompts: [toPrompt('One Sequence input with an independent terminal error')],
      defaultTest: { provider: strategy },
      tests: [{}],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const evidence: CodingAgentHostEvidence = { workingDir: process.cwd(), baseline: new Map() };
    const run = () =>
      evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    const pending = fixture.host ? withCodingAgentHostEvidence(evidence, run) : run();

    try {
      await pending;
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      if (fixture.normal) {
        expect(controller.signal.aborted).toBe(false);
        expect(returned).toBe(error);
        expect(rows[0].response?.error).toBe(error.error);
        expect(rows[0].response?.cost).toBeUndefined();
        expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
        expect(rows[0].response?.metadata?.completedTargetResponses).toBeUndefined();
      } else {
        expectCompositeSnapshots(fixture, rows[0].response, rows[0].cost, paid, error);
        if (fixture.pause === 'unfinished-terminal') {
          expect(returned).toBeUndefined();
          lateTerminal.resolve(error);
          await Promise.allSettled([vi.mocked(strategy.callApi).mock.results[0].value]);
          expect(await record.getResults()).toEqual(rows);
        } else {
          expect(returned?.error).toBe(error.error);
          if (fixture.wrapper !== 'simulation') {
            expectReturnedError(returned, error, evidence);
          }
        }
        if (fixture.pause === 'published-prefix') {
          expect(prefixPublishedBeforeReturn).toBe(true);
        }
      }
      const persisted = await Eval.findById(record.id);
      expect(persisted).toBeDefined();
      cliState.resume = true;
      await evaluate(suite, persisted!, { maxConcurrency: 1 });
      expect(await persisted!.getResults()).toEqual(rows);
      expect(strategy.callApi).toHaveBeenCalledOnce();
      expect(composite.callApi).toHaveBeenCalledOnce();
      expect(leaf.callApi).toHaveBeenCalledTimes(
        fixture.terminal === 'reported-paid' || fixture.terminal === 'same-object' ? 2 : 1,
      );
    } finally {
      lateTerminal.resolve(error);
      controller.abort(reason);
      await pending;
    }
  });
});

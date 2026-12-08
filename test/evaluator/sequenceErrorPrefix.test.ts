import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { SequenceProvider } from '../../src/providers/sequence';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import telemetry from '../../src/telemetry';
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
});

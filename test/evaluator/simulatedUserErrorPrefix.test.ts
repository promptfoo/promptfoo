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

class BoundSimulation extends SimulatedUser {
  constructor(private readonly child: ApiProvider) {
    super({
      config: {
        maxTurns: 0,
        initialMessages: [{ role: 'user', content: 'Seeded question' }],
      },
    });
  }

  override callApi(prompt: string, context?: CallApiContextParams, options?: CallApiOptionsParams) {
    return super.callApi(prompt, { ...context!, originalProvider: this.child }, options);
  }
}

class BoundSequence extends SequenceProvider {
  constructor(private readonly child: ApiProvider) {
    super({ config: { inputs: ['Nested simulation'] } });
  }

  override callApi(prompt: string, context?: CallApiContextParams, options?: CallApiOptionsParams) {
    return super.callApi(prompt, { ...context!, originalProvider: this.child }, options);
  }
}

const fixtures = [
  { name: 'a paid prefix', prefix: true, expectedCost: 0.25, expectedIncurredCost: 0.25 },
  {
    name: 'a cached prefix',
    prefix: true,
    cached: true,
    expectedCost: 0.25,
    expectedIncurredCost: 0,
  },
  { name: 'a prefix with unknown cost', prefix: true, unknownCost: true },
  {
    name: 'a prefix with incurred cost only',
    prefix: true,
    incurredOnly: true,
    expectedIncurredCost: 0.25,
  },
  {
    name: 'a paid terminal error already reported by the child',
    prefix: true,
    paidError: true,
    expectedCost: 0.35,
    expectedIncurredCost: 0.35,
  },
  {
    name: 'a new paid terminal error not reported by a child',
    prefix: true,
    paidError: true,
    unreportedError: true,
    expectedCost: 0.35,
    expectedIncurredCost: 0.35,
  },
  {
    name: 'a new independent terminal error with the same accounting as its prefix',
    prefix: true,
    paidError: true,
    unreportedError: true,
    duplicateAccounting: true,
    expectedCost: 0.5,
    expectedIncurredCost: 0.5,
  },
  {
    name: 'a simulation nested inside Sequence',
    prefix: true,
    sequence: true,
    expectedCost: 0.25,
    expectedIncurredCost: 0.25,
  },
  {
    name: 'a simulation nested inside another simulation',
    prefix: true,
    nested: true,
    expectedCost: 0.25,
    expectedIncurredCost: 0.25,
  },
  {
    name: 'an annotated paid terminal error without a prefix',
    host: true,
    prefix: false,
    paidError: true,
    duplicateAccounting: true,
    expectedCost: 0.25,
    expectedIncurredCost: 0.25,
  },
  {
    name: 'an annotated paid error after a completed prefix',
    host: true,
    prefix: true,
    paidError: true,
    expectedCost: 0.35,
    expectedIncurredCost: 0.35,
  },
  { name: 'an error without a completed prefix', prefix: false },
];

describeCancellationEvaluator('simulated-user ordinary composite error prefixes', () => {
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

  it.each(fixtures)('retains $name once before a later strategy pause', async (fixture) => {
    const controller = new AbortController();
    const reason = new Error('Pause after a composite returned its ordinary error');
    const paid: ProviderResponse = {
      output: 'Completed target write',
      tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
      ...(!fixture.unknownCost && (fixture.incurredOnly ? { incurredCost: 0.25 } : { cost: 0.25 })),
      ...(fixture.cached && { cached: true }),
    };
    const error: ProviderResponse = {
      error: 'Independent terminal child failure',
      ...(fixture.paidError && {
        output: fixture.duplicateAccounting ? paid.output : 'Paid terminal diagnostic',
        tokenUsage: fixture.duplicateAccounting
          ? { ...paid.tokenUsage }
          : { prompt: 1, completion: 1, total: 2, numRequests: 1 },
        cost: fixture.duplicateAccounting ? 0.25 : 0.1,
      }),
    };
    const leaf: ApiProvider = {
      id: () => 'simulation-error-prefix-leaf',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt) => (prompt === 'Completed step' ? paid : error)),
    };
    const compositeCall = vi
      .fn<ApiProvider['callApi']>()
      .mockImplementation(async (_prompt, context, options) => {
        if (fixture.prefix) {
          await callTargetProvider(leaf, 'Completed step', context, options);
        }
        return fixture.unreportedError
          ? leaf.callApi('Failed step', context, options)
          : callTargetProvider(leaf, 'Failed step', context, options);
      });
    const composite: ApiProvider = {
      id: () => 'simulation-error-prefix-composite',
      callApi: compositeCall,
    };
    const simulation = new BoundSimulation(composite);
    const target = fixture.sequence
      ? new BoundSequence(simulation)
      : fixture.nested
        ? new BoundSimulation(simulation)
        : simulation;
    let returned: ProviderResponse | undefined;
    let returnedBeforeCancellation = false;
    const strategy: ApiProvider = {
      id: () => 'simulation-error-prefix-strategy',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          returned = await callTargetProvider(target, prompt, context, options);
          returnedBeforeCancellation = !controller.signal.aborted;
          await new Promise<void>((resolve) => setImmediate(resolve));
          controller.abort(reason);
          throw reason;
        }),
    };
    const suite: TestSuite = {
      providers: [composite],
      prompts: [toPrompt('Ordinary composite error before strategy cancellation')],
      defaultTest: { provider: strategy },
      tests: [{}],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const evidence: CodingAgentHostEvidence = { workingDir: process.cwd(), baseline: new Map() };
    const run = () =>
      evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    await (fixture.host ? withCodingAgentHostEvidence(evidence, run) : run());

    expect(returnedBeforeCancellation).toBe(true);
    expect(returned?.error).toBe(error.error);
    const terminal = await compositeCall.mock.results[0].value;
    if (fixture.host) {
      expect(evidence.turns?.get(terminal.metadata?.codingAgentTurnId)?.response).toBe(error);
    } else {
      expect(terminal).toBe(error);
    }
    const expectedTokens =
      (fixture.prefix ? 5 : 0) + (fixture.paidError ? (fixture.duplicateAccounting ? 5 : 2) : 0);
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: false,
      response: {
        error: error.error,
        tokenUsage: { total: expectedTokens },
        metadata: { interruptedStrategy: true },
      },
    });
    expect(rows[0].response?.cost).toBe(fixture.expectedCost);
    expect(rows[0].response?.incurredCost).toBe(fixture.expectedIncurredCost);
    const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
      response: ProviderResponse;
    }[];
    expect(snapshots).toHaveLength(fixture.prefix ? 2 : 1);
    if (fixture.prefix) {
      expect(snapshots[0].response).toMatchObject(paid);
    }
    expect(snapshots.at(-1)?.response.error).toBe(error.error);
    expect(snapshots.filter((snapshot) => snapshot.response.error)).toHaveLength(1);
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(await record.getResults()).toEqual(rows);
    expect(strategy.callApi).toHaveBeenCalledOnce();
    expect(compositeCall).toHaveBeenCalledOnce();
    expect(leaf.callApi).toHaveBeenCalledTimes(fixture.prefix ? 2 : 1);
  });
});

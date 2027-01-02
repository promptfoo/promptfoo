import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { SequenceProvider } from '../../src/providers/sequence';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import telemetry from '../../src/telemetry';
import {
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../src/util/tokenUsageUtils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

interface Fixture {
  name: string;
  pauseAt: 'later-step' | 'same-turn' | 'next-input';
  cached?: 'all' | 'first';
  knownCosts?: 'first' | 'incurred-only' | 'none';
  pricing?: Pick<ProviderResponse, 'cost' | 'incurredCost'>;
  nested?: boolean;
  independent?: boolean;
  expectedCost?: number;
  expectedIncurredCost?: number;
}

const fixtures: Fixture[] = [
  {
    name: 'later strategy pause',
    pauseAt: 'later-step',
    expectedCost: 0.5,
    expectedIncurredCost: 0.5,
  },
  {
    name: 'same-turn fulfillment',
    pauseAt: 'same-turn',
    expectedCost: 0.5,
    expectedIncurredCost: 0.5,
  },
  {
    name: 'unfinished next Sequence input',
    pauseAt: 'next-input',
    expectedCost: 0.5,
    expectedIncurredCost: 0.5,
  },
  {
    name: 'cached children',
    pauseAt: 'later-step',
    cached: 'all',
    expectedCost: 0.5,
    expectedIncurredCost: 0,
  },
  {
    name: 'mixed cached children',
    pauseAt: 'later-step',
    cached: 'first',
    expectedCost: 0.5,
    expectedIncurredCost: 0.25,
  },
  {
    name: 'partially known costs',
    pauseAt: 'later-step',
    knownCosts: 'first',
    expectedCost: 0.25,
    expectedIncurredCost: 0.25,
  },
  {
    name: 'explicit child aggregate costs',
    pauseAt: 'later-step',
    pricing: { cost: 0.75, incurredCost: 0.125 },
    expectedCost: 0.75,
    expectedIncurredCost: 0.125,
  },
  {
    name: 'priced aggregate with mixed cached children',
    pauseAt: 'later-step',
    pricing: { cost: 0.5 },
    cached: 'first',
    expectedCost: 0.5,
    expectedIncurredCost: 0.25,
  },
  {
    name: 'priced aggregate with nested cached children',
    pauseAt: 'later-step',
    pricing: { cost: 0.75 },
    nested: true,
    cached: 'all',
    expectedCost: 0.75,
    expectedIncurredCost: 0,
  },
  {
    name: 'explicit zero incurred cost without a logical price',
    pauseAt: 'later-step',
    pricing: { incurredCost: 0 },
    expectedCost: 0.5,
    expectedIncurredCost: 0,
  },
  {
    name: 'priced aggregate without known child costs',
    pauseAt: 'later-step',
    pricing: { cost: 0.75 },
    knownCosts: 'none',
    expectedCost: 0.75,
    expectedIncurredCost: 0.75,
  },
  {
    name: 'only incurred child costs',
    pauseAt: 'later-step',
    knownCosts: 'incurred-only',
    expectedIncurredCost: 0.5,
  },
  { name: 'unknown child costs', pauseAt: 'later-step', knownCosts: 'none' },
  {
    name: 'nested Sequence replacements',
    pauseAt: 'later-step',
    nested: true,
    expectedCost: 0.5,
    expectedIncurredCost: 0.5,
  },
  {
    name: 'cached nested Sequence replacements',
    pauseAt: 'later-step',
    nested: true,
    cached: 'all',
    expectedCost: 0.5,
    expectedIncurredCost: 0,
  },
  {
    name: 'independent invocation sharing the same response object',
    pauseAt: 'later-step',
    independent: true,
    expectedCost: 0.75,
    expectedIncurredCost: 0.75,
  },
];

describeCancellationEvaluator('known costs from completed Sequence children', () => {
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

  it.each(fixtures)('retains costs once for $name without replay on resume', async (fixture) => {
    const controller = new AbortController();
    const reason = new Error('Pause after completed Sequence work');
    const childResponses: ProviderResponse[] = [];
    const sharedResponse: ProviderResponse = {
      output: 'Completed fragment 1',
      tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
      cost: 0.25,
    };
    const leaf: ApiProvider = {
      id: () => 'sequence-child-cost-leaf',
      callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(async () => {
        const index = childResponses.length;
        const cached = fixture.cached === 'all' || (fixture.cached === 'first' && index === 0);
        const known =
          fixture.knownCosts !== 'none' && (fixture.knownCosts !== 'first' || index === 0);
        const response: ProviderResponse =
          fixture.independent && index === 0
            ? sharedResponse
            : {
                output: `Completed fragment ${index + 1}`,
                tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
                ...(cached && { cached: true }),
                ...(known &&
                  (fixture.knownCosts === 'incurred-only'
                    ? { incurredCost: 0.25 }
                    : { cost: 0.25 })),
              };
        childResponses.push(response);
        return response;
      }),
    };
    const nestedSequence = new SequenceProvider({ config: { inputs: ['Leaf'] } });
    let compositeResponse: ProviderResponse | undefined;
    const composite: ApiProvider = {
      id: () => 'costless-sequence-composite',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          if (prompt === 'Unfinished next input') {
            controller.abort(reason);
            throw reason;
          }
          const tokenUsage = createEmptyTokenUsage();
          const outputs: string[] = [];
          for (let index = 0; index < 2; index++) {
            const response = fixture.nested
              ? await callTargetProvider(
                  nestedSequence,
                  prompt,
                  { ...context!, originalProvider: leaf },
                  options,
                )
              : await callTargetProvider(leaf, prompt, context, options);
            outputs.push(String(response.output));
            accumulateResponseTokenUsage(tokenUsage, response);
          }
          compositeResponse = {
            output: outputs.join(' / '),
            tokenUsage,
            ...fixture.pricing,
          };
          if (fixture.pauseAt === 'same-turn') {
            controller.abort(reason);
          }
          return compositeResponse;
        }),
    };
    const sequence = new SequenceProvider({
      config: {
        inputs:
          fixture.pauseAt === 'next-input'
            ? ['Completed input', 'Unfinished next input']
            : ['Completed input'],
      },
    });
    const independent: ApiProvider = {
      id: () => 'sequence-independent-cost-control',
      callApi: vi.fn<ApiProvider['callApi']>().mockResolvedValue(sharedResponse),
    };
    let sequenceResponse: ProviderResponse | undefined;
    const strategy: ApiProvider = {
      id: () => 'child-cost-sequence-strategy',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          if (fixture.independent) {
            await callTargetProvider(independent, prompt, context, options);
          }
          sequenceResponse = await callTargetProvider(sequence, prompt, context, options);
          if (fixture.pauseAt === 'later-step') {
            await new Promise<void>((resolve) => setImmediate(resolve));
            controller.abort(reason);
          }
          throw reason;
        }),
    };
    const suite: TestSuite = {
      providers: [composite],
      prompts: [toPrompt('Known Sequence child costs')],
      defaultTest: { provider: strategy },
      tests: [{}],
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
        response: {
          output: compositeResponse?.output,
          tokenUsage: {
            total: fixture.independent ? 15 : 10,
            numRequests: fixture.independent ? 3 : 2,
          },
          metadata: { interruptedStrategy: true },
        },
      });
      expect(rows[0].response?.cost).toBe(fixture.expectedCost);
      expect(rows[0].response?.incurredCost).toBe(fixture.expectedIncurredCost);
      if (fixture.expectedCost !== undefined) {
        expect(rows[0].cost).toBe(fixture.expectedCost);
      }
      const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
        response: ProviderResponse;
      }[];
      expect(snapshots).toHaveLength(fixture.independent ? 2 : 1);
      const retainedSequence = snapshots.at(-1)?.response;
      expect(retainedSequence?.cost).toBe(fixture.independent ? 0.5 : fixture.expectedCost);
      expect(retainedSequence?.incurredCost).toBe(
        fixture.independent ? 0.5 : fixture.expectedIncurredCost,
      );
      expect(retainedSequence?.tokenUsage).toMatchObject({ total: 10, numRequests: 2 });
      if (fixture.cached) {
        expect(rows[0].response?.tokenUsage?.incurredTokenUsage?.numRequests).toBe(
          fixture.cached === 'all' ? 0 : 1,
        );
      }
      expect(compositeResponse?.cost).toBe(fixture.pricing?.cost);
      expect(compositeResponse?.incurredCost).toBe(fixture.pricing?.incurredCost);
      if (fixture.pauseAt !== 'next-input') {
        expect(sequenceResponse?.output).toBe(compositeResponse?.output);
        expect(sequenceResponse?.cost).toBeUndefined();
        expect(sequenceResponse?.incurredCost).toBeUndefined();
        expect(sequenceResponse?.tokenUsage).toMatchObject({ total: 10, numRequests: 2 });
      }
      expect(childResponses).toHaveLength(2);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toHaveLength(1);
      expect(composite.callApi).toHaveBeenCalledTimes(fixture.pauseAt === 'next-input' ? 2 : 1);
      expect(leaf.callApi).toHaveBeenCalledTimes(2);
      expect(independent.callApi).toHaveBeenCalledTimes(fixture.independent ? 1 : 0);
      expect(strategy.callApi).toHaveBeenCalledOnce();
    } finally {
      controller.abort(reason);
      await pending;
    }
  });
});

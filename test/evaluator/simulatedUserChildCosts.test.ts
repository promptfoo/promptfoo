import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import {
  getProviderCallExecutionContext,
  withProviderCallExecutionContext,
} from '../../src/scheduler/providerCallExecutionContext';
import telemetry from '../../src/telemetry';
import {
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../src/util/tokenUsageUtils';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

interface Fixture {
  name: string;
  pauseAt: 'delay' | 'same-turn' | 'later-step';
  cached?: 'all' | 'first';
  knownCosts?: 'first' | 'incurred-only' | 'none';
  explicitCost?: number;
  explicitIncurredCost?: number;
  nested?: boolean;
  expectedCost?: number;
  expectedIncurredCost?: number;
}

const fixtures: Fixture[] = [
  { name: 'target delay', pauseAt: 'delay', expectedCost: 0.5, expectedIncurredCost: 0.5 },
  {
    name: 'same-turn fulfillment',
    pauseAt: 'same-turn',
    expectedCost: 0.5,
    expectedIncurredCost: 0.5,
  },
  {
    name: 'later strategy pause',
    pauseAt: 'later-step',
    expectedCost: 0.5,
    expectedIncurredCost: 0.5,
  },
  {
    name: 'cached children',
    pauseAt: 'delay',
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
    name: 'explicit aggregate costs',
    pauseAt: 'later-step',
    explicitCost: 0.75,
    explicitIncurredCost: 0.75,
    expectedCost: 0.75,
    expectedIncurredCost: 0.75,
  },
  {
    name: 'priced aggregate with mixed cached children',
    pauseAt: 'delay',
    cached: 'first',
    explicitCost: 0.5,
    expectedCost: 0.5,
    expectedIncurredCost: 0.25,
  },
  {
    name: 'only incurred child costs',
    pauseAt: 'later-step',
    knownCosts: 'incurred-only',
    expectedIncurredCost: 0.5,
  },
  { name: 'unknown child costs', pauseAt: 'later-step', knownCosts: 'none' },
  {
    name: 'nested replacements',
    pauseAt: 'later-step',
    nested: true,
    expectedCost: 0.5,
    expectedIncurredCost: 0.5,
  },
  {
    name: 'cached nested replacements',
    pauseAt: 'later-step',
    nested: true,
    cached: 'all',
    expectedCost: 0.5,
    expectedIncurredCost: 0,
  },
];

function createSimulation(): SimulatedUser {
  return new SimulatedUser({
    config: {
      maxTurns: 0,
      initialMessages: [{ role: 'user', content: 'Seeded question' }],
    },
  });
}

describeCancellationEvaluator(
  'known costs from a completed simulated-user composite target',
  () => {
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
      const reason = new Error('Pause after completed composite work');
      const aggregateObserved = createDeferred<void>();
      const childResponses: ProviderResponse[] = [];
      const leaf: ApiProvider = {
        id: () => 'known-child-cost-leaf',
        callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(async () => {
          const index = childResponses.length;
          const cached = fixture.cached === 'all' || (fixture.cached === 'first' && index === 0);
          const known =
            fixture.knownCosts !== 'none' && (fixture.knownCosts !== 'first' || index === 0);
          const response: ProviderResponse = {
            output: `Completed fragment ${index + 1}`,
            tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
            ...(cached && { cached: true }),
            ...(known &&
              (fixture.knownCosts === 'incurred-only' ? { incurredCost: 0.25 } : { cost: 0.25 })),
          };
          childResponses.push(response);
          return response;
        }),
      };
      const nestedSimulation = createSimulation();
      let compositeResponse: ProviderResponse | undefined;
      const composite: ApiProvider = {
        id: () => 'costless-composite-target',
        ...(fixture.pauseAt !== 'later-step' && { delay: 60_000 }),
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockImplementation(async (prompt, context, options) => {
            const tokenUsage = createEmptyTokenUsage();
            const outputs: string[] = [];
            for (let index = 0; index < 2; index++) {
              const response = fixture.nested
                ? await callTargetProvider(
                    nestedSimulation,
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
              ...(fixture.explicitCost !== undefined && {
                cost: fixture.explicitCost,
              }),
              ...(fixture.explicitIncurredCost !== undefined && {
                incurredCost: fixture.explicitIncurredCost,
              }),
            };
            if (fixture.pauseAt === 'same-turn') {
              controller.abort(reason);
            }
            return compositeResponse;
          }),
      };
      const simulation = createSimulation();
      let conversationResponse: ProviderResponse | undefined;
      const strategy: ApiProvider = {
        id: () => 'child-cost-simulation-strategy',
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockImplementation(async (prompt, context, options) => {
            const executionContext = getProviderCallExecutionContext();
            conversationResponse = await withProviderCallExecutionContext(
              {
                ...executionContext,
                onTargetResponse: (targetPrompt, response, metadata) => {
                  executionContext?.onTargetResponse?.(targetPrompt, response, metadata);
                  if (response === compositeResponse) {
                    aggregateObserved.resolve();
                  }
                },
              },
              () => callTargetProvider(simulation, prompt, context, options),
            );
            await new Promise<void>((resolve) => setImmediate(resolve));
            controller.abort(reason);
            throw reason;
          }),
      };
      const suite: TestSuite = {
        providers: [composite],
        prompts: [toPrompt('Known nested target costs')],
        defaultTest: { provider: strategy },
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });

      try {
        if (fixture.pauseAt === 'delay') {
          await Promise.race([
            aggregateObserved.promise,
            pending.then(() => {
              throw new Error('Evaluation ended before the target delay');
            }),
          ]);
          controller.abort(reason);
        }
        await pending;
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: false,
          response: {
            tokenUsage: { total: 10, numRequests: 2 },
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
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0].response.cost).toBe(fixture.expectedCost);
        expect(snapshots[0].response.incurredCost).toBe(fixture.expectedIncurredCost);
        expect(snapshots[0].response.tokenUsage).toMatchObject({ total: 10, numRequests: 2 });
        if (fixture.cached) {
          expect(rows[0].response?.tokenUsage?.incurredTokenUsage?.numRequests).toBe(
            fixture.cached === 'all' ? 0 : 1,
          );
        }
        expect(compositeResponse?.cost).toBe(fixture.explicitCost);
        if (fixture.pauseAt === 'later-step') {
          expect(conversationResponse?.output).toContain('Assistant:');
          expect(conversationResponse?.cost).toBeUndefined();
          expect(conversationResponse?.incurredCost).toBeUndefined();
        }
        expect(childResponses).toHaveLength(2);
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toHaveLength(1);
        expect(composite.callApi).toHaveBeenCalledOnce();
        expect(leaf.callApi).toHaveBeenCalledTimes(2);
        expect(strategy.callApi).toHaveBeenCalledOnce();
      } finally {
        controller.abort(reason);
        await pending;
      }
    });
  },
);

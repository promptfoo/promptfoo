import { randomUUID } from 'crypto';

import { beforeEach, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { PromptfooSimulatedUserProvider } from '../../src/providers/promptfoo';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import {
  getProviderCallExecutionContext,
  type TargetResponseMetadata,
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

type TargetSnapshot = {
  prompt: string;
  response: ProviderResponse;
  metadata?: TargetResponseMetadata;
  accountingOnly?: true;
};

function createSimulation(maxTurns = 0) {
  return new SimulatedUser({
    config: {
      maxTurns,
      initialMessages: [{ role: 'user', content: 'seeded question' }],
    },
  });
}

function paidResponse(output: string): ProviderResponse {
  return {
    output,
    tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
    cost: 0.25,
    incurredCost: 0.25,
  };
}

function createLeaf() {
  let calls = 0;
  return {
    id: () => 'simulated-user-leaf',
    callApi: vi
      .fn<ApiProvider['callApi']>()
      .mockImplementation(async () => paidResponse(`fragment ${++calls}`)),
  };
}

function createComposite(leaf: ApiProvider, onCompleted?: () => void): ApiProvider {
  return {
    id: () => 'simulated-user-composite',
    callApi: vi
      .fn<ApiProvider['callApi']>()
      .mockImplementation(async (prompt, context, options) => {
        const first = await callTargetProvider(leaf, `${prompt} part 1`, context, options);
        const second = await callTargetProvider(leaf, `${prompt} part 2`, context, options);
        const tokenUsage = createEmptyTokenUsage();
        accumulateResponseTokenUsage(tokenUsage, first);
        accumulateResponseTokenUsage(tokenUsage, second);
        onCompleted?.();
        return {
          output: `${first.output} / ${second.output}`,
          tokenUsage,
          cost: Number(first.cost) + Number(second.cost),
          incurredCost: Number(first.incurredCost) + Number(second.incurredCost),
        };
      }),
  };
}

function observeSimulation(
  simulation: SimulatedUser,
  onTargetResponse: (
    prompt: string,
    response: ProviderResponse,
    metadata?: TargetResponseMetadata,
  ) => void,
): ApiProvider {
  return {
    id: () => 'observed-simulated-conversation',
    callApi: vi
      .fn<ApiProvider['callApi']>()
      .mockImplementation(async (prompt, context, options) => {
        const executionContext = getProviderCallExecutionContext();
        if (!context || !executionContext) {
          throw new Error('Expected evaluation and provider call contexts');
        }
        return withProviderCallExecutionContext(
          {
            ...executionContext,
            onTargetResponse: (targetPrompt, response, metadata) => {
              onTargetResponse(targetPrompt, response, metadata);
              executionContext.onTargetResponse?.(targetPrompt, response, metadata);
            },
          },
          () => simulation.callApi(prompt, context, options),
        );
      }),
  };
}

function createSuite(target: ApiProvider, simulation: ApiProvider = createSimulation()): TestSuite {
  return {
    providers: [target],
    prompts: [toPrompt('Nested target accounting')],
    defaultTest: { provider: simulation },
    tests: [{}],
  };
}

describeCancellationEvaluator('simulated-user composite target accounting', () => {
  beforeEach(() => {
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
  });

  it.each(['target delay', 'same-turn completion'] as const)(
    'retains each paid call once when pausing during %s',
    async (pauseAt) => {
      const controller = new AbortController();
      const reason = new Error('pause after paid composite work');
      const delayStarted = createDeferred<void>();
      const leaf = createLeaf();
      const composite = createComposite(
        leaf,
        pauseAt === 'same-turn completion' ? () => controller.abort(reason) : undefined,
      );
      composite.delay = 60_000;
      const simulation = observeSimulation(createSimulation(), (_prompt, response) => {
        if (response.output === 'fragment 1 / fragment 2') {
          delayStarted.resolve();
        }
      });
      const suite = createSuite(composite, simulation);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });

      try {
        if (pauseAt === 'target delay') {
          await Promise.race([
            delayStarted.promise,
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
          cost: 0.5,
          response: {
            cost: 0.5,
            incurredCost: 0.5,
            tokenUsage: { prompt: 4, completion: 6, total: 10, numRequests: 2 },
            metadata: { interruptedStrategy: true },
          },
        });
        const snapshots = rows[0].response?.metadata?.completedTargetResponses as TargetSnapshot[];
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0].response).toMatchObject({
          output: 'fragment 1 / fragment 2',
          cost: 0.5,
          tokenUsage: { total: 10 },
        });

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toHaveLength(1);
        expect(composite.callApi).toHaveBeenCalledOnce();
        expect(leaf.callApi).toHaveBeenCalledTimes(2);
      } finally {
        controller.abort(reason);
        await pending;
      }
    },
  );

  it('reconciles the target aggregate when the simulated conversation completes normally', async () => {
    const leaf = createLeaf();
    const composite = createComposite(leaf);
    const simulation = createSimulation();
    const snapshots: TargetSnapshot[] = [];
    const suite = createSuite(
      composite,
      observeSimulation(simulation, (prompt, response, metadata) =>
        snapshots.push({ prompt, response, metadata }),
      ),
    );
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: true,
      response: { tokenUsage: { prompt: 4, completion: 6, total: 10, numRequests: 2 } },
    });
    expect(rows[0].response?.output).toContain('Assistant: fragment 1 / fragment 2');
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0].response).toMatchObject({
      output: 'fragment 1 / fragment 2',
      cost: 0.5,
      incurredCost: 0.5,
      tokenUsage: { total: 10 },
    });
    expect(snapshots[0].metadata?.scopes).toHaveLength(1);
    expect(snapshots[1].response).toMatchObject({
      output: expect.stringContaining('Assistant: fragment 1 / fragment 2'),
      tokenUsage: { total: 10, numRequests: 2 },
    });
    expect(snapshots[1].response.cost).toBeUndefined();
    expect(snapshots[1].metadata?.replaces).toBe(snapshots[0].metadata?.scopes?.[0]);
    expect(snapshots[1].metadata?.scopes).toEqual(snapshots[0].metadata?.scopes);
    expect(composite.callApi).toHaveBeenCalledOnce();
    expect(leaf.callApi).toHaveBeenCalledTimes(2);
  });

  it('keeps a fulfilled target response when cancellation arrives in the same turn', async () => {
    const controller = new AbortController();
    const reason = new Error('cancel in the target completion turn');
    const leaf = createLeaf();
    const composite = createComposite(leaf, () => controller.abort(reason));
    const simulation = createSimulation();
    const snapshots: TargetSnapshot[] = [];
    const response = await withProviderCallExecutionContext(
      {
        abortSignal: controller.signal,
        targetProvider: simulation,
        onTargetResponse: (prompt, completed, metadata) =>
          snapshots.push({ prompt, response: completed, metadata }),
      },
      () =>
        simulation.callApi(
          'Completed nested conversation',
          {
            originalProvider: composite,
            vars: {},
            prompt: toPrompt('Completed nested conversation'),
          },
          { abortSignal: controller.signal },
        ),
    );

    expect(response.error).toBeUndefined();
    expect(response.output).toContain('Assistant: fragment 1 / fragment 2');
    expect(response.tokenUsage).toMatchObject({ total: 10, numRequests: 2 });
    expect(response.cost).toBeUndefined();
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0].response).toMatchObject({
      output: 'fragment 1 / fragment 2',
      cost: 0.5,
      tokenUsage: { total: 10 },
    });
    expect(snapshots[0].metadata?.scopes).toHaveLength(1);
    expect(snapshots[1].response).toBe(response);
    expect(snapshots[1].metadata?.replaces).toBe(snapshots[0].metadata?.scopes?.[0]);
    expect(snapshots[1].metadata?.scopes).toEqual(snapshots[0].metadata?.scopes);
    expect(composite.callApi).toHaveBeenCalledOnce();
    expect(leaf.callApi).toHaveBeenCalledTimes(2);
  });

  it('retains completed fragments when the enclosing composite is interrupted', async () => {
    const controller = new AbortController();
    const reason = new Error('pause the second composite fragment');
    const started = createDeferred<void>();
    const leaf = createLeaf();
    leaf.callApi.mockReset();
    leaf.callApi.mockResolvedValueOnce(paidResponse('completed fragment'));
    leaf.callApi.mockImplementationOnce(async (_prompt, _context, options) => {
      const signal = options?.abortSignal;
      if (!signal) {
        throw new Error('Expected target cancellation signal');
      }
      return new Promise<ProviderResponse>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        started.resolve();
      });
    });
    const composite = createComposite(leaf);
    const suite = createSuite(composite);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });

    try {
      await Promise.race([
        started.promise,
        pending.then(() => {
          throw new Error('Evaluation ended before the partial composite started');
        }),
      ]);
      controller.abort(reason);
      await pending;
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        success: false,
        cost: 0.25,
        response: {
          output: 'completed fragment',
          cost: 0.25,
          incurredCost: 0.25,
          tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
          metadata: { interruptedStrategy: true },
        },
      });
      expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toHaveLength(1);
      expect(composite.callApi).toHaveBeenCalledOnce();
      expect(leaf.callApi).toHaveBeenCalledTimes(2);
    } finally {
      controller.abort(reason);
      await pending;
    }
  });

  it('keeps completed user usage separate from the paid target snapshots', async () => {
    const controller = new AbortController();
    const reason = new Error('pause after generating the next user turn');
    const leaf = createLeaf();
    const composite = createComposite(leaf);
    const simulation = createSimulation(1);
    const generate = vi
      .spyOn(PromptfooSimulatedUserProvider.prototype, 'callApi')
      .mockImplementation(async () => {
        controller.abort(reason);
        return {
          output: 'next generated question',
          cost: 9,
          tokenUsage: { prompt: 40, completion: 60, total: 100, numRequests: 1 },
        };
      });
    const suite = createSuite(composite, simulation);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    try {
      await evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        success: false,
        cost: 0.5,
        response: {
          output: 'fragment 1 / fragment 2',
          cost: 0.5,
          incurredCost: 0.5,
          tokenUsage: { prompt: 44, completion: 66, total: 110, numRequests: 3 },
        },
      });
      const snapshots = rows[0].response?.metadata?.completedTargetResponses as TargetSnapshot[];
      expect(snapshots.filter((snapshot) => !snapshot.accountingOnly)).toEqual([
        expect.objectContaining({
          response: expect.objectContaining({
            output: 'fragment 1 / fragment 2',
            cost: 0.5,
            incurredCost: 0.5,
            tokenUsage: expect.objectContaining({ total: 10, numRequests: 2 }),
          }),
        }),
      ]);
      expect(
        snapshots.filter((snapshot) => snapshot.accountingOnly).map(({ response }) => response),
      ).toEqual([
        {
          tokenUsage: expect.objectContaining({
            prompt: 40,
            completion: 60,
            total: 100,
            numRequests: 1,
          }),
          cached: false,
        },
      ]);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toEqual(rows);
      expect(generate).toHaveBeenCalledOnce();
      expect(composite.callApi).toHaveBeenCalledOnce();
      expect(leaf.callApi).toHaveBeenCalledTimes(2);
    } finally {
      generate.mockRestore();
    }
  });
});

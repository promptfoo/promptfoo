import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import * as esm from '../../src/esm';
import { evaluate } from '../../src/evaluator';
import { callGradingProvider as callMatcherGradingProvider } from '../../src/matchers/providers';
import Eval from '../../src/models/eval';
import { OpenAICodexSecurityProvider } from '../../src/providers/openai/codex-security';
import { PromptfooSimulatedUserProvider } from '../../src/providers/promptfoo';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { SequenceProvider } from '../../src/providers/sequence';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import {
  callGradingProvider as callStrategyGradingProvider,
  callTargetProvider,
} from '../../src/redteam/providers/shared';
import { getProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import telemetry from '../../src/telemetry';
import { isCallerAbortError } from '../../src/util/fetch/requestSignal';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
  TestSuite,
} from '../../src/types/index';

type GradingHelper = 'matcher' | 'strategy';

const targetResponse: ProviderResponse = {
  output: 'real target answer',
  tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
  cost: 0.25,
  incurredCost: 0.25,
};
const auxiliaryResponse: ProviderResponse = {
  output: 'auxiliary participant answer',
  tokenUsage: { prompt: 60, completion: 40, total: 100, numRequests: 1 },
  cost: 9,
  incurredCost: 9,
};
const validate = vi.fn();
const close = vi.fn();
const sdk = {
  VERSION: '0.2.0',
  CodexSecurity: class {
    validate = validate;
    close = close;
  },
};

class BoundSequence extends SequenceProvider {
  constructor(private readonly child: ApiProvider) {
    super({ config: { inputs: ['First grading step', 'Second grading step'] } });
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

function createSimulation(seeded = true) {
  return new SimulatedUser({
    config: seeded
      ? { maxTurns: 0, initialMessages: [{ role: 'user', content: 'Seeded grading question' }] }
      : { maxTurns: 1 },
  });
}

function callAuxiliary(
  helper: GradingHelper,
  simulation: SimulatedUser,
  context: CallApiContextParams,
  options?: CallApiOptionsParams,
) {
  return helper === 'matcher'
    ? callMatcherGradingProvider(
        simulation,
        'auxiliary conversation',
        (tracedContext) => simulation.callApi('Grade the answer', tracedContext, options),
        { callContext: context },
      )
    : callStrategyGradingProvider(simulation, 'Grade the answer', context, options);
}

function createSuite(target: ApiProvider, driver: ApiProvider): TestSuite {
  return {
    providers: [target],
    prompts: [toPrompt('Target answer before auxiliary conversation')],
    defaultTest: { provider: driver },
    tests: [{}],
  };
}

async function expectRetainedTarget(record: Eval) {
  const rows = await record.getResults();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    success: false,
    cost: 0.25,
    response: {
      ...targetResponse,
      metadata: { interruptedStrategy: true },
    },
  });
  expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
  return rows;
}

describeCancellationEvaluator('auxiliary simulated-user target isolation', () => {
  beforeEach(() => {
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    vi.spyOn(PromptfooSimulatedUserProvider.prototype, 'callApi').mockResolvedValue({
      output: 'Generated grading question',
    });
    vi.spyOn(esm, 'resolvePackageEntryPoint').mockReturnValue('/fixture/codex-security/index.js');
    vi.spyOn(esm, 'importModule').mockReset();
    vi.mocked(esm.importModule).mockResolvedValue(sdk);
    validate.mockReset();
    close.mockReset();
    close.mockResolvedValue(undefined);
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'true');
    disableCache();
  });

  afterEach(async () => {
    await providerRegistry.shutdownAll();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    enableCache();
  });

  it.each([
    { helper: 'matcher' as const, seeded: true, nested: false },
    { helper: 'matcher' as const, seeded: false, nested: false },
    { helper: 'strategy' as const, seeded: true, nested: true },
    { helper: 'strategy' as const, seeded: false, nested: true },
  ])(
    'preserves the actual target after $helper grading (seeded=$seeded, Sequence=$nested)',
    async ({ helper, seeded, nested }) => {
      const controller = new AbortController();
      const reason = new Error('Pause after auxiliary conversation');
      const scopes: (ApiProvider | undefined)[] = [];
      const collectors: boolean[] = [];
      const target: ApiProvider = {
        id: () => 'actual-target',
        callApi: vi.fn<ApiProvider['callApi']>().mockResolvedValue(targetResponse),
      };
      const leaf: ApiProvider = {
        id: () => 'auxiliary-participant',
        callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(async (prompt) => {
          const execution = getProviderCallExecutionContext();
          scopes.push(execution?.targetProvider);
          collectors.push(Boolean(execution?.onTargetResponse));
          if (execution?.targetProvider === leaf) {
            execution.onTargetResponse?.(prompt, auxiliaryResponse);
          }
          return auxiliaryResponse;
        }),
      };
      const participant = nested ? new BoundSequence(leaf) : leaf;
      const simulation = createSimulation(seeded);
      const driver: ApiProvider = {
        id: () => 'auxiliary-conversation-driver',
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockImplementation(async (prompt, context, options) => {
            if (!context) {
              throw new Error('Expected the evaluator call context');
            }
            await callTargetProvider(target, prompt, context, options);
            await callAuxiliary(
              helper,
              simulation,
              { ...context, originalProvider: participant },
              options,
            );
            controller.abort(reason);
            throw reason;
          }),
      };
      const suite = createSuite(target, driver);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });

      const rows = await expectRetainedTarget(record);
      expect(scopes).toEqual(nested ? [undefined, undefined] : [undefined]);
      expect(collectors).toEqual(nested ? [true, true] : [true]);
      expect(leaf.callApi).toHaveBeenCalledTimes(nested ? 2 : 1);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toEqual(rows);
      expect(target.callApi).toHaveBeenCalledOnce();
      expect(driver.callApi).toHaveBeenCalledOnce();
      expect(leaf.callApi).toHaveBeenCalledTimes(nested ? 2 : 1);
    },
  );

  it.each(['matcher', 'strategy'] as const)(
    'preserves native SDK caller cancellation in an auxiliary %s conversation',
    async (helper) => {
      const controller = new AbortController();
      const reason = new Error('Pause auxiliary SDK validation');
      let auxiliaryScope: ApiProvider | undefined;
      let hasCollector = false;
      let gradingError: unknown;
      validate.mockImplementationOnce(async () => {
        const execution = getProviderCallExecutionContext();
        auxiliaryScope = execution?.targetProvider;
        hasCollector = Boolean(execution?.onTargetResponse);
        controller.abort(reason);
        throw new DOMException('SDK validation cancelled', 'AbortError');
      });
      const participant = Object.assign(
        new OpenAICodexSecurityProvider({ config: { operation: 'validation' } }),
        { delay: 0 },
      );
      const target: ApiProvider = {
        id: () => 'actual-target-before-sdk-grading',
        callApi: vi.fn<ApiProvider['callApi']>().mockResolvedValue(targetResponse),
      };
      const simulation = createSimulation();
      const driver: ApiProvider = {
        id: () => 'auxiliary-sdk-driver',
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockImplementation(async (prompt, context, options) => {
            if (!context) {
              throw new Error('Expected the evaluator call context');
            }
            await callTargetProvider(target, prompt, context, options);
            try {
              await callAuxiliary(
                helper,
                simulation,
                { ...context, originalProvider: participant },
                options,
              );
            } catch (error) {
              gradingError = error;
              throw error;
            }
            controller.signal.throwIfAborted();
            throw new Error('Expected SDK cancellation');
          }),
      };
      const suite = createSuite(target, driver);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });

      const rows = await expectRetainedTarget(record);
      expect(
        isCallerAbortError(gradingError, controller.signal, { requireReasonMatch: true }),
      ).toBe(true);
      expect(auxiliaryScope).toBeUndefined();
      expect(hasCollector).toBe(true);
      expect(validate).toHaveBeenCalledOnce();
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toEqual(rows);
      expect(target.callApi).toHaveBeenCalledOnce();
      expect(driver.callApi).toHaveBeenCalledOnce();
      expect(validate).toHaveBeenCalledOnce();
    },
  );
});

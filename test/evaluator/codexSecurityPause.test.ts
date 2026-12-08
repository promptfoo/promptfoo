import { randomUUID } from 'crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import * as esm from '../../src/esm';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { OpenAICodexSecurityProvider } from '../../src/providers/openai/codex-security';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import telemetry from '../../src/telemetry';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';
import type { ScanOptions, ValidationOptions } from '@openai/codex-security';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

const validate = vi.fn();
const run = vi.fn();
const close = vi.fn();
const sdk = {
  VERSION: '0.2.0',
  CodexSecurity: class {
    validate = validate;
    run = run;
    close = close;
  },
};
const completed = { disposition: 'reportable', report: 'Completed finding validation' };

interface CompletionFixture {
  name: string;
  operation?: 'validation';
  cost?: number;
  observedCost?: 'zero' | 'positive';
  normalReturn?: boolean;
  invocations?: number;
  auxiliary?: boolean;
}

const completionFixtures: CompletionFixture[] = [
  { name: 'scan cost reported only in the final result', cost: 0.25 },
  { name: 'scan completion after a zero-cost notification', cost: 0.25, observedCost: 'zero' },
  { name: 'validation completion without a cost notification', operation: 'validation' },
  { name: 'scan usage with unknown cost' },
  { name: 'scan usage with zero final cost', cost: 0 },
  {
    name: 'completion replacing a positive cost notification',
    cost: 0.25,
    observedCost: 'positive',
  },
  { name: 'normal return before a later pause', cost: 0.25, normalReturn: true },
  { name: 'two independent invocations returning the same SDK result', cost: 0.25, invocations: 2 },
  { name: 'a fulfilled auxiliary scan', cost: 0.25, auxiliary: true },
];

function createTarget(operation: 'validation' | 'security-scan' = 'validation') {
  return Object.assign(new OpenAICodexSecurityProvider({ config: { operation } }), { delay: 0 });
}

function suiteFor(target: OpenAICodexSecurityProvider): TestSuite {
  return {
    providers: [target],
    prompts: [toPrompt('Codex Security cancellation')],
    defaultTest: {
      provider: new SimulatedUser({
        config: {
          maxTurns: 0,
          initialMessages: [{ role: 'user', content: 'Validate the supplied finding' }],
        },
      }),
    },
    tests: [{}],
  };
}

describeCancellationEvaluator('Codex Security simulated-user pause propagation', () => {
  beforeEach(() => {
    vi.spyOn(esm, 'resolvePackageEntryPoint').mockReturnValue('/fixture/codex-security/index.js');
    vi.spyOn(esm, 'importModule').mockReset();
    vi.mocked(esm.importModule).mockResolvedValue(sdk);
    validate.mockReset();
    validate.mockResolvedValue(completed);
    run.mockReset();
    close.mockReset();
    close.mockResolvedValue(undefined);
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

  it.each(['reason', 'native'] as const)(
    'resumes an unfinished validation after SDK cancellation with a %s error',
    async (errorKind) => {
      const started = createDeferred<void>();
      validate.mockImplementationOnce(
        (options: ValidationOptions) =>
          new Promise((_resolve, reject) => {
            const signal = options.signal!;
            signal.addEventListener(
              'abort',
              () =>
                reject(
                  errorKind === 'reason'
                    ? signal.reason
                    : new DOMException('SDK validation aborted', 'AbortError'),
                ),
              { once: true },
            );
            started.resolve();
          }),
      );
      const suite = suiteFor(createTarget());
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const controller = new AbortController();
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await Promise.race([
          started.promise,
          pending.then(() => {
            throw new Error('Evaluation ended before validation reached the pause point');
          }),
        ]);
        controller.abort(new Error('Pause unfinished validation'));
        await pending;
        expect(await record.getResults()).toHaveLength(0);
        expect(validate).toHaveBeenCalledOnce();

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0].success).toBe(true);
        expect(rows[0].response?.output).toContain(completed.report);
        expect(rows[0].response?.error).toBeUndefined();
        expect(validate).toHaveBeenCalledTimes(2);
      } finally {
        controller.abort();
        await pending;
      }
    },
  );

  it('keeps standalone validation cancellation as a resolved provider error', async () => {
    const controller = new AbortController();
    validate.mockImplementationOnce(async (options: ValidationOptions) => {
      controller.abort(new Error('Standalone cancellation'));
      throw options.signal!.reason;
    });
    await expect(
      createTarget().callApi('Validate', undefined, { abortSignal: controller.signal }),
    ).resolves.toEqual({ error: 'Codex Security operation failed: Standalone cancellation' });
  });

  it('rejects an already-paused evaluator call without starting the SDK', async () => {
    const target = createTarget();
    const controller = new AbortController();
    controller.abort(new Error('Already paused'));
    const onTargetResponse = vi.fn();
    await expect(
      withProviderCallExecutionContext({ targetProvider: target, onTargetResponse }, () =>
        target.callApi('Validate', undefined, { abortSignal: controller.signal }),
      ),
    ).rejects.toMatchObject({ name: 'AbortError', cause: controller.signal.reason });
    expect(validate).not.toHaveBeenCalled();
    expect(onTargetResponse).not.toHaveBeenCalled();
  });

  it.each(['Error', 'AbortError'])(
    'preserves an independent %s when the caller pauses during SDK cleanup',
    async (name) => {
      const target = createTarget();
      const controller = new AbortController();
      validate.mockRejectedValueOnce(Object.assign(new Error('Independent failure'), { name }));
      close.mockImplementationOnce(async () => controller.abort(new Error('Later pause')));
      const onTargetResponse = vi.fn();
      await expect(
        withProviderCallExecutionContext({ targetProvider: target, onTargetResponse }, () =>
          target.callApi('Validate', undefined, { abortSignal: controller.signal }),
        ),
      ).resolves.toEqual({ error: 'Codex Security operation failed: Independent failure' });
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );

  it('retains a validation that fulfills as the caller pauses without replaying it', async () => {
    const controller = new AbortController();
    validate.mockImplementationOnce(async () => {
      controller.abort(new Error('Pause as validation completes'));
      return completed;
    });
    const suite = suiteFor(createTarget());
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].response?.output).toContain(completed.report);
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(validate).toHaveBeenCalledOnce();
  });

  it('retains observed paid scan work once before propagating a pause', async () => {
    const controller = new AbortController();
    run.mockImplementationOnce(async (_repository: string, options: ScanOptions) => {
      options.onCost?.({
        model: 'fixture',
        inputTokens: 120,
        outputTokens: 30,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        estimatedUsd: 0.02,
      });
      controller.abort(new Error('Pause after observed scan work'));
      throw options.signal!.reason;
    });
    const suite = suiteFor(createTarget('security-scan'));
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].response).toMatchObject({
      cost: 0.02,
      tokenUsage: { prompt: 120, completion: 30, total: 150 },
    });
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(run).toHaveBeenCalledOnce();
  });

  it('retains cumulative scan costs before a slow SDK drains after cancellation', async () => {
    const controller = new AbortController();
    const started = createDeferred<void>();
    const release = createDeferred<never>();
    let updateCost: (total: number) => void = () => {};
    run.mockImplementationOnce(async (_repository: string, options: ScanOptions) => {
      updateCost = (total) =>
        options.onCost?.({
          model: 'fixture',
          inputTokens: total,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          estimatedUsd: total / 1000,
        });
      updateCost(20);
      options.signal!.addEventListener('abort', () => updateCost(30), { once: true });
      started.resolve();
      return release.promise;
    });
    const suite = suiteFor(createTarget('security-scan'));
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    try {
      await started.promise;
      controller.abort(new Error('Pause before the SDK has drained'));
      await pending;
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].response).toMatchObject({
        cost: 0.03,
        tokenUsage: { prompt: 30, completion: 0, total: 30 },
      });
      expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
      updateCost(500);
      release.reject(controller.signal.reason);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await record.getResults()).toEqual(rows);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(run).toHaveBeenCalledOnce();
    } finally {
      controller.abort();
      release.reject(controller.signal.reason);
      await pending;
    }
  });

  it('retains completed validation while SDK cleanup is still pending', async () => {
    const controller = new AbortController();
    const closing = createDeferred<void>();
    const release = createDeferred<void>();
    close.mockImplementationOnce(() => {
      closing.resolve();
      return release.promise;
    });
    const suite = suiteFor(createTarget());
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    try {
      await closing.promise;
      controller.abort(new Error('Pause during SDK cleanup'));
      await pending;
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].response?.output).toContain(completed.report);
      expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
      release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await record.getResults()).toEqual(rows);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(validate).toHaveBeenCalledOnce();
    } finally {
      controller.abort();
      release.resolve();
      await pending;
    }
  });

  it.each([false, true])(
    'does not promote an auxiliary scan or zero-usage observation to a completed target (auxiliary=%s)',
    async (auxiliary) => {
      const controller = new AbortController();
      const pauseReason = new Error('Pause scan');
      const target = createTarget('security-scan');
      const onTargetResponse = vi.fn();
      run.mockImplementationOnce(async (_repository: string, options: ScanOptions) => {
        options.onCost?.({
          model: 'fixture',
          inputTokens: auxiliary ? 120 : 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          estimatedUsd: auxiliary ? 0.02 : 0,
        });
        controller.abort(pauseReason);
        throw options.signal!.reason;
      });
      await expect(
        withProviderCallExecutionContext(
          { targetProvider: auxiliary ? createTarget() : target, onTargetResponse },
          () => target.callApi('Scan', undefined, { abortSignal: controller.signal }),
        ),
      ).rejects.toMatchObject({ name: 'AbortError', cause: pauseReason });
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );

  it.each(completionFixtures)(
    'accounts once for $name through the target helper',
    async (fixture) => {
      const controller = new AbortController();
      const reason = new Error('Pause while the completed SDK result returns through the helper');
      const invocations = fixture.invocations ?? 1;
      const operation = fixture.operation ?? 'security-scan';
      const scanResult = {
        threadId: 'completed-scan-thread',
        scanDir: '/fixture/completed-scan',
        reportPath: '/fixture/completed-scan/report.md',
        manifestPath: '/fixture/completed-scan/manifest.json',
        findingsPath: '/fixture/completed-scan/findings.json',
        pluginVersion: 'fixture',
        cost:
          fixture.cost === undefined
            ? undefined
            : {
                model: 'fixture',
                inputTokens: 2,
                outputTokens: 3,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 0,
                estimatedUsd: fixture.cost,
              },
        turnResult: { usage: { input_tokens: 2, output_tokens: 3 } },
        findings: { findings: [] },
        toJSON: () => ({ findings: [] }),
      };
      let sdkCalls = 0;
      const completeSdk = () => {
        sdkCalls++;
        if (!fixture.normalReturn && sdkCalls === invocations) {
          controller.abort(reason);
        }
      };
      validate.mockImplementation(async () => {
        completeSdk();
        return { ...completed, outputDir: '/fixture/completed-validation' };
      });
      run.mockImplementation(async (_repository: string, options: ScanOptions) => {
        if (fixture.observedCost) {
          const positive = fixture.observedCost === 'positive';
          options.onCost?.({
            model: 'fixture',
            inputTokens: positive ? 1 : 0,
            outputTokens: 0,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            estimatedUsd: positive ? 0.1 : 0,
          });
        }
        completeSdk();
        return scanResult;
      });
      const target = createTarget(operation);
      let returned: ProviderResponse | undefined;
      const strategy: ApiProvider = {
        id: () => 'codex-security-completed-helper-strategy',
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockImplementation(async (prompt, context, options) => {
            for (let index = 0; index < invocations; index++) {
              returned = fixture.auxiliary
                ? await target.callApi(prompt, context, options)
                : await callTargetProvider(target, prompt, context, options);
            }
            if (fixture.normalReturn) {
              controller.abort(reason);
            }
            options?.abortSignal?.throwIfAborted();
            return returned!;
          }),
      };
      const suite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('Completed Codex Security target accounting')],
        defaultTest: { provider: strategy },
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
      const rows = await record.getResults();
      expect(returned?.error).toBeUndefined();
      expect(sdkCalls).toBe(invocations);
      if (fixture.auxiliary) {
        expect(rows).toEqual([]);
      } else {
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: false,
          response: {
            tokenUsage: {
              total: operation === 'validation' ? 0 : 5 * invocations,
              numRequests: invocations,
            },
            metadata: { interruptedStrategy: true },
          },
        });
        const expectedCost = fixture.cost === undefined ? undefined : fixture.cost * invocations;
        expect(rows[0].response?.cost).toBe(expectedCost);
        expect(rows[0].response?.incurredCost).toBe(expectedCost);
        const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
          response: ProviderResponse;
        }[];
        expect(snapshots).toHaveLength(invocations);
        expect(snapshots.at(-1)?.response).toMatchObject(returned!);
      }
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(sdkCalls).toBe(fixture.auxiliary ? invocations + 1 : invocations);
      expect(strategy.callApi).toHaveBeenCalledTimes(fixture.auxiliary ? 2 : 1);
      if (fixture.auxiliary) {
        const resumed = await record.getResults();
        expect(resumed).toHaveLength(1);
        expect(resumed[0].success).toBe(true);
      } else {
        expect(await record.getResults()).toEqual(rows);
      }
    },
  );

  it.each(
    [false, true].flatMap((simulated) =>
      ['same-turn', 'after-pause'].map((settlement) => ({ simulated, settlement })),
    ),
  )(
    'keeps an independent paid SDK failure once when cleanup settles $settlement (simulated=$simulated)',
    async ({ simulated, settlement }) => {
      const controller = new AbortController();
      const closing = createDeferred<void>();
      const release = createDeferred<void>();
      const returned = createDeferred<ProviderResponse>();
      close.mockImplementationOnce(() => {
        closing.resolve();
        return release.promise;
      });
      run.mockImplementationOnce(async (_repository: string, options: ScanOptions) => {
        options.onCost?.({
          model: 'fixture',
          inputTokens: 2,
          outputTokens: 3,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          estimatedUsd: 0.25,
        });
        throw new Error('Independent paid SDK failure');
      });
      const target = createTarget('security-scan');
      const simulation = new SimulatedUser({
        config: {
          maxTurns: 0,
          initialMessages: [{ role: 'user', content: 'Scan the supplied repository' }],
        },
      });
      const strategy: ApiProvider = {
        id: () => 'codex-security-independent-error-strategy',
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockImplementation(async (prompt, context, options) => {
            const response = await callTargetProvider(
              simulated ? simulation : target,
              prompt,
              { ...context!, originalProvider: target },
              options,
            );
            returned.resolve(response);
            options?.abortSignal?.throwIfAborted();
            return response;
          }),
      };
      const suite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('Independent Codex Security failure before cleanup pause')],
        defaultTest: { provider: strategy },
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await Promise.race([
          closing.promise,
          pending.then(() => {
            throw new Error('Evaluation ended before SDK cleanup began');
          }),
        ]);
        controller.abort(new Error('Later cleanup pause'));
        if (settlement === 'same-turn') {
          release.resolve();
        }
        await pending;
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0].response).toMatchObject({
          error: 'Codex Security operation failed: Independent paid SDK failure',
          cost: 0.25,
          incurredCost: 0.25,
          tokenUsage: { total: 5, numRequests: 1 },
          metadata: { interruptedStrategy: true },
        });
        expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
        release.resolve();
        expect((await returned.promise).error).toBe(
          'Codex Security operation failed: Independent paid SDK failure',
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(await record.getResults()).toEqual(rows);
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toEqual(rows);
        expect(run).toHaveBeenCalledOnce();
        expect(strategy.callApi).toHaveBeenCalledOnce();
      } finally {
        controller.abort();
        release.resolve();
        await pending;
      }
    },
  );
});

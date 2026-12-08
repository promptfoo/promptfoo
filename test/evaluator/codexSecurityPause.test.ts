import './setup';

import { randomUUID } from 'crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { importModule, resolvePackageEntryPoint } from '../../src/esm';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { OpenAICodexSecurityProvider } from '../../src/providers/openai/codex-security';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import telemetry from '../../src/telemetry';
import { createDeferred } from '../util/utils';
import { toPrompt } from './helpers';
import { describeEvaluator } from './lifecycle';
import type { ScanOptions, ValidationOptions } from '@openai/codex-security';

import type { TestSuite } from '../../src/types/index';

vi.mock('../../src/esm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/esm')>()),
  importModule: vi.fn(),
  resolvePackageEntryPoint: vi.fn(),
}));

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

describeEvaluator('Codex Security simulated-user pause propagation', () => {
  beforeEach(() => {
    vi.mocked(resolvePackageEntryPoint).mockReset();
    vi.mocked(resolvePackageEntryPoint).mockReturnValue('/fixture/codex-security/index.js');
    vi.mocked(importModule).mockReset();
    vi.mocked(importModule).mockResolvedValue(sdk);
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
        controller.abort(new Error('Pause scan'));
        throw options.signal!.reason;
      });
      await expect(
        withProviderCallExecutionContext(
          { targetProvider: auxiliary ? createTarget() : target, onTargetResponse },
          () => target.callApi('Scan', undefined, { abortSignal: controller.signal }),
        ),
      ).rejects.toMatchObject({ name: 'AbortError', cause: controller.signal.reason });
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );
});

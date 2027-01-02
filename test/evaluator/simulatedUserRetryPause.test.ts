import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { PromptfooSimulatedUserProvider } from '../../src/providers/promptfoo';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import telemetry from '../../src/telemetry';
import { createEmptyTokenUsage } from '../../src/util/tokenUsageUtils';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

const limited: ProviderResponse = { error: '429 rate limit on the previous attempt' };
const paid: ProviderResponse = {
  output: 'committed target write',
  cost: 0.25,
  tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
};

function createSuite(callApi: ApiProvider['callApi'], maxTurns = 0, maxRetries = 1): TestSuite {
  const simulation = new SimulatedUser({
    config: {
      maxTurns,
      initialMessages: [{ role: 'user', content: 'initial request' }],
    },
  });
  Object.assign(simulation, { config: { maxRetries } });
  return {
    providers: [{ id: () => 'retrying-simulation-target', callApi }],
    prompts: [toPrompt('Simulated-user retry pause')],
    defaultTest: { provider: simulation },
    tests: [{}],
  };
}

describeCancellationEvaluator('simulated-user retry pause accounting', () => {
  beforeEach(() => {
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected HTTP request'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function pauseRetry(response: ProviderResponse, earlierPaidTurn = false) {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const controller = new AbortController();
    const firstCompleted = createDeferred<void>();
    const started = createDeferred<void>();
    const callApi = vi.fn<ApiProvider['callApi']>();
    if (earlierPaidTurn) {
      callApi.mockResolvedValueOnce(paid);
      vi.spyOn(PromptfooSimulatedUserProvider.prototype, 'callApi').mockResolvedValue({
        output: 'follow-up request',
      });
    }
    callApi
      .mockImplementationOnce(async () => {
        firstCompleted.resolve();
        return response;
      })
      .mockImplementationOnce(async (_prompt, _context, options) => {
        const signal = options?.abortSignal;
        if (!signal) {
          throw new Error('Expected retry cancellation signal');
        }
        return new Promise<ProviderResponse>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          started.resolve();
        });
      })
      .mockResolvedValue({ output: 'completed after resume' });
    const suite = createSuite(callApi, earlierPaidTurn ? 1 : 0);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    try {
      await Promise.race([
        firstCompleted.promise,
        pending.then(() => {
          throw new Error('Evaluation ended before the rate-limited response');
        }),
      ]);
      // Keep the real adaptive scheduler and its unknown-quota cooldown. Advance
      // only its elapsed wait after the first response has finished unwinding.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.race([
        started.promise,
        pending.then(() => {
          throw new Error('Evaluation ended before the retry started');
        }),
      ]);
      controller.abort(new Error('pause the unfinished retry'));
      await pending;
      expect(callApi).toHaveBeenCalledTimes(earlierPaidTurn ? 3 : 2);
      return { record, suite, callApi };
    } finally {
      controller.abort();
      await pending;
      vi.useRealTimers();
    }
  }

  it.each([false, true])(
    'leaves an unfinished retry resumable after a retry-only response (zero usage: %s)',
    async (zeroUsage) => {
      const { record, suite, callApi } = await pauseRetry({
        ...limited,
        ...(zeroUsage && {
          cost: 0,
          incurredCost: 0,
          tokenUsage: {
            ...createEmptyTokenUsage(),
            numRequests: 1,
            incurredTokenUsage: { ...createEmptyTokenUsage(), numRequests: 1 },
          },
        }),
      });
      expect(await record.getResults()).toEqual([]);
      expect(await EvalResult.getCompletedIndexPairs(record.id)).toEqual(new Set());
      cliState.resume = true;
      const restored = await Eval.findById(record.id);
      expect(restored).toBeDefined();
      await evaluate(suite, restored!, { maxConcurrency: 1 });
      const rows = await restored!.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].success).toBe(true);
      expect(rows[0].response?.output).toContain('completed after resume');
      expect(callApi).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    { name: 'empty completed output', evidence: { output: '' } },
    { name: 'known cost', evidence: { cost: 0.25 } },
    { name: 'incurred cost', evidence: { incurredCost: 0.25 } },
    { name: 'reported tokens', evidence: { tokenUsage: { prompt: 2 } } },
    {
      name: 'completion details',
      evidence: { tokenUsage: { completionDetails: { reasoning: 2 } } },
    },
    { name: 'attacker requests', evidence: { tokenUsage: { attacker: { numRequests: 1 } } } },
  ] satisfies { name: string; evidence: Partial<ProviderResponse> }[])(
    'retains $name from a completed target when its retry is paused',
    async ({ evidence }) => {
      const { record, suite, callApi } = await pauseRetry({ ...limited, ...evidence });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
        response: ProviderResponse;
      }[];
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0].response).toMatchObject(evidence);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toEqual(rows);
      expect(callApi).toHaveBeenCalledTimes(2);
    },
  );

  it('retires the retry-only response while preserving a separately completed paid turn', async () => {
    const { record, suite, callApi } = await pauseRetry(limited, true);
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].response).toMatchObject({
      ...paid,
      tokenUsage: { ...paid.tokenUsage, numRequests: 2 },
      incurredCost: 0.25,
      metadata: { interruptedStrategy: true },
    });
    expect(rows[0].response?.metadata?.completedTargetResponses).toEqual([
      expect.objectContaining({ response: paid }),
      expect.objectContaining({
        accountingOnly: true,
        response: expect.objectContaining({
          tokenUsage: expect.objectContaining({ numRequests: 1 }),
        }),
      }),
    ]);
    expect(rows[0].response?.error).not.toContain('429');
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(await record.getResults()).toEqual(rows);
    expect(callApi).toHaveBeenCalledTimes(3);
    expect(PromptfooSimulatedUserProvider.prototype.callApi).toHaveBeenCalledOnce();
  });

  it('retains the last diagnostic when pausing during backoff before another attempt starts', async () => {
    const controller = new AbortController();
    const completed = createDeferred<void>();
    const callApi = vi.fn<ApiProvider['callApi']>().mockImplementation(async () => {
      completed.resolve();
      return limited;
    });
    const suite = createSuite(callApi);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    try {
      await completed.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      controller.abort(new Error('pause during retry backoff'));
      await pending;
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].response?.error).toBe(limited.error);
      expect(callApi).toHaveBeenCalledOnce();
    } finally {
      controller.abort();
      await pending;
    }
  });

  it('preserves the terminal rate-limit response when maxRetries is zero', async () => {
    const callApi = vi.fn<ApiProvider['callApi']>().mockResolvedValue(limited);
    const suite = createSuite(callApi, 0, 0);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].response?.error).toBe(limited.error);
    expect(callApi).toHaveBeenCalledOnce();
  });
});

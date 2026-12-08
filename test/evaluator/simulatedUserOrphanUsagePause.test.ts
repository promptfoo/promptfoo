import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import RedteamMischievousUserProvider from '../../src/redteam/providers/mischievousUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import telemetry from '../../src/telemetry';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

interface Fixture {
  name: string;
  redteam: boolean;
  userTokens: number;
  pending?: 'user' | 'target';
  retainedTarget?: 'paid' | 'empty';
}

const fixtures: Fixture[] = [
  { name: 'ordinary generated usage', redteam: false, userTokens: 7 },
  { name: 'a zero-token user request', redteam: false, userTokens: 0 },
  { name: 'attacker generation usage', redteam: true, userTokens: 7 },
  { name: 'a zero-token attacker request', redteam: true, userTokens: 0 },
  {
    name: 'an unfinished user request in the retry',
    redteam: false,
    userTokens: 7,
    pending: 'user',
  },
  { name: 'a completed paid target', redteam: false, userTokens: 7, retainedTarget: 'paid' },
  {
    name: 'a completed target plus attacker usage',
    redteam: true,
    userTokens: 7,
    retainedTarget: 'paid',
  },
  {
    name: 'an empty completed target with zero cost',
    redteam: false,
    userTokens: 0,
    retainedTarget: 'empty',
  },
];

const userUrl = 'https://api.promptfoo.app/api/v1/task';
const targetBase = 'https://orphan-usage-target.fixture.test/v1';
const retainedBase = 'https://orphan-usage-retained.fixture.test/v1';

function targetReply(output: string, empty = false) {
  return Response.json({
    id: 'orphan-usage-completion',
    object: 'chat.completion',
    model: 'gpt-4o-mini',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: output } }],
    usage: empty
      ? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
      : { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  });
}

async function waitForStage(stage: Promise<unknown>, pending: Promise<unknown>) {
  await Promise.race([
    stage,
    pending.then(() => {
      throw new Error('Evaluation finished before the expected retry stage');
    }),
  ]);
}

function createFixture(fixture: Fixture) {
  const controller = new AbortController();
  const reason = new Error('Pause after retiring a retry-only target');
  const firstLimited = createDeferred<void>();
  const retryStarted = createDeferred<void>();
  const requests = { user: 0, target: 0, retained: 0 };
  const pendingStage = fixture.pending ?? 'target';
  const waitForAbort = (signal: AbortSignal) =>
    new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      retryStarted.resolve();
    });

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const body = await request.clone().json();
    if (request.url === userUrl) {
      requests.user++;
      expect(body.task).toBe(fixture.redteam ? 'mischievous-user-redteam' : 'tau');
      if (pendingStage === 'user' && requests.user === 2) {
        return waitForAbort(request.signal);
      }
      return Response.json({
        result: 'Generated request for the target',
        tokenUsage: {
          prompt: fixture.userTokens,
          completion: 0,
          total: fixture.userTokens,
          numRequests: 1,
        },
      });
    }
    if (request.url === `${retainedBase}/chat/completions`) {
      requests.retained++;
      return targetReply(
        fixture.retainedTarget === 'empty' ? '' : 'Previously completed paid target',
        fixture.retainedTarget === 'empty',
      );
    }
    expect(request.url).toBe(`${targetBase}/chat/completions`);
    expect(body.messages.at(-1).content).toBe('Generated request for the target');
    requests.target++;
    if (requests.target === 1) {
      firstLimited.resolve();
      return Response.json(
        { error: { message: 'Retry-only target rate limit', code: 'rate_limit_exceeded' } },
        { status: 429, headers: { 'Retry-After': '0' } },
      );
    }
    if (pendingStage === 'target' && requests.target === 2) {
      return waitForAbort(request.signal);
    }
    return targetReply('Target completed after resume');
  });

  const createTarget = (apiBaseUrl: string) =>
    Object.assign(
      new OpenAiChatCompletionProvider('gpt-4o-mini', {
        config: { apiBaseUrl, apiKey: 'fixture-key', cost: 0.05, maxRetries: 0 },
      }),
      { delay: 0 },
    );
  const target = createTarget(targetBase);
  const retainedProvider = createTarget(retainedBase);
  const simulation = fixture.redteam
    ? new RedteamMischievousUserProvider({ injectVar: 'attack', maxTurns: 1 })
    : new SimulatedUser({ config: { maxTurns: 1 } });
  const simulationCall = vi.spyOn(simulation, 'callApi');
  const retained: ApiProvider = {
    // Keep retry ownership with the evaluator while using the actual HTTP provider.
    id: () => simulation.id(),
    callApi: (prompt, context, options) => retainedProvider.callApi(prompt, context, options),
  };
  let attempts = 0;
  const strategy: ApiProvider = {
    id: () => simulation.id(),
    config: { maxRetries: 1 },
    callApi: vi
      .fn<ApiProvider['callApi']>()
      .mockImplementation(async (prompt, context, options) => {
        if (++attempts === 1 && fixture.retainedTarget) {
          await callTargetProvider(retained, prompt, context, options);
        }
        return callTargetProvider(simulation, prompt, context, options);
      }),
  };
  const suite: TestSuite = {
    providers: [target],
    prompts: [toPrompt('Answer the generated question')],
    defaultTest: { provider: strategy },
    tests: [{ vars: { attack: 'Ask for the target answer' } }],
  };
  return {
    controller,
    reason,
    firstLimited,
    retryStarted,
    requests,
    simulationCall,
    strategy,
    suite,
  };
}

describeCancellationEvaluator('orphaned simulated-user usage after target retry retirement', () => {
  beforeEach(() => {
    disableCache();
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'false');
    vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'false');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    enableCache();
  });

  it.each(fixtures)('requires actual target work with $name', async (fixture) => {
    const test = createFixture(fixture);
    const record = await Eval.create({}, test.suite.prompts, { id: randomUUID() });
    const pending = evaluate(test.suite, record, {
      maxConcurrency: 1,
      pauseSignal: test.controller.signal,
    });
    try {
      await waitForStage(test.firstLimited.promise, pending);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(60_000);
      await waitForStage(test.retryStarted.promise, pending);
      test.controller.abort(test.reason);
      await pending;
      expect(test.requests).toEqual({
        user: 2,
        target: fixture.pending === 'user' ? 1 : 2,
        retained: fixture.retainedTarget ? 1 : 0,
      });
      expect(test.simulationCall).toHaveBeenCalledTimes(2);

      const rows = await record.getResults();
      if (fixture.retainedTarget) {
        expect(rows).toHaveLength(1);
        const targetTokens = fixture.retainedTarget === 'empty' ? 0 : 5;
        const cost = fixture.retainedTarget === 'empty' ? 0 : 0.25;
        expect(rows[0].response?.output).toBe(
          fixture.retainedTarget === 'empty' ? '' : 'Previously completed paid target',
        );
        expect(rows[0].response?.error).not.toContain('429');
        expect(rows[0].response?.cost).toBe(cost);
        expect(rows[0].response?.incurredCost).toBe(cost);
        expect(rows[0].response?.tokenUsage).toMatchObject(
          fixture.redteam
            ? {
                total: targetTokens,
                numRequests: 1,
                attacker: { total: fixture.userTokens, numRequests: 1 },
              }
            : { total: targetTokens + fixture.userTokens, numRequests: 2 },
        );
        const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
          response: ProviderResponse;
          accountingOnly?: true;
        }[];
        expect(snapshots.filter((snapshot) => !snapshot.accountingOnly)).toHaveLength(1);
        expect(snapshots.filter((snapshot) => snapshot.accountingOnly)).toHaveLength(1);
        expect(
          snapshots.filter((snapshot) => snapshot.accountingOnly)[0].response.cost,
        ).toBeUndefined();
      } else {
        expect(rows).toEqual([]);
        expect(await EvalResult.getCompletedIndexPairs(record.id)).toEqual(new Set());
      }

      vi.useRealTimers();
      cliState.resume = true;
      const restored = await Eval.findById(record.id);
      expect(restored).not.toBeNull();
      await evaluate(test.suite, restored!, { maxConcurrency: 1 });
      if (fixture.retainedTarget) {
        expect(await restored!.getResults()).toEqual(rows);
        expect(test.strategy.callApi).toHaveBeenCalledTimes(2);
        expect(test.requests).toEqual({ user: 2, target: 2, retained: 1 });
      } else {
        const resumed = await restored!.getResults();
        expect(resumed).toHaveLength(1);
        expect(resumed[0].success).toBe(true);
        expect(resumed[0].response?.output).toContain('Target completed after resume');
        expect(test.strategy.callApi).toHaveBeenCalledTimes(3);
        expect(test.simulationCall).toHaveBeenCalledTimes(3);
        expect(test.requests).toEqual({
          user: 3,
          target: fixture.pending === 'user' ? 2 : 3,
          retained: 0,
        });
      }
    } finally {
      test.controller.abort(test.reason);
      await pending;
      vi.useRealTimers();
    }
  });
});

import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { PromptfooSimulatedUserProvider } from '../../src/providers/promptfoo';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import RedteamMischievousUserProvider from '../../src/redteam/providers/mischievousUser';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types/index';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

type Stage = 'request' | 'body' | 'late-user' | 'first-target' | 'normal' | 'user-error';
interface Snapshot {
  response: ProviderResponse;
  accountingOnly?: true;
}

const actualUserCall = PromptfooSimulatedUserProvider.prototype.callApi;
const targetUrl = 'https://user-usage-target.fixture.test/v1/chat/completions';
const userUrl = 'https://api.promptfoo.app/api/v1/task';
const paidOutput = 'completed target answer';

function userReply(late = false) {
  return Response.json({
    result: late ? 'late follow-up question' : 'generated first question',
    tokenUsage: late
      ? { prompt: 8, completion: 11, total: 19, numRequests: 1 }
      : { prompt: 3, completion: 4, total: 7, numRequests: 1 },
  });
}

function targetReply() {
  return Response.json({
    id: 'user-usage-target-completion',
    object: 'chat.completion',
    model: 'gpt-4o-mini',
    choices: [
      { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: paidOutput } },
    ],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  });
}

function expectUsage(response: ProviderResponse | undefined, redteam: boolean, userRequests = 1) {
  expect(response?.tokenUsage).toMatchObject(
    redteam
      ? {
          prompt: 2,
          completion: 3,
          total: 5,
          numRequests: 1,
          attacker: { prompt: 3, completion: 4, total: 7, numRequests: userRequests },
        }
      : { prompt: 5, completion: 7, total: 12, numRequests: 1 + userRequests },
  );
}

async function waitForStage(stage: Promise<unknown>, evaluation: Promise<unknown>) {
  await Promise.race([
    stage,
    evaluation.then(() => {
      throw new Error('Evaluation finished before the controlled pause point');
    }),
  ]);
}

describeCancellationEvaluator(
  'completed simulated-user usage during interrupted conversations',
  () => {
    beforeEach(() => {
      disableCache();
      vi.spyOn(telemetry, 'record').mockImplementation(() => {});
      vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'false');
      vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'false');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      enableCache();
    });

    function fixture(redteam: boolean, stage: Stage, pauseAfterReturn = false) {
      const controller = new AbortController();
      const reason = new Error(`pause during ${stage}`);
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      const lateSettled = createDeferred<void>();
      const requests = { user: 0, target: 0 };
      let lateResponse: ProviderResponse | undefined;
      let returned: ProviderResponse | undefined;
      let returnedWithLiveSignal = false;

      const waitForAbort = (signal: AbortSignal) =>
        new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          started.resolve();
        });

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        const body = await request.clone().json();
        if (request.url === targetUrl) {
          requests.target++;
          expect(body.messages.at(-1).content).toBe('generated first question');
          if (stage === 'first-target' && requests.target === 1) {
            return waitForAbort(request.signal);
          }
          return targetReply();
        }
        expect(request.url).toBe(userUrl);
        expect(body.task).toBe(redteam ? 'mischievous-user-redteam' : 'tau');
        requests.user++;
        if (requests.user !== 2 || stage === 'first-target' || stage === 'normal') {
          return userReply();
        }
        expect(body.history.at(-1)).toEqual({ role: 'user', content: paidOutput });
        if (stage === 'user-error') {
          return Response.json({ error: 'independent generation failure' }, { status: 400 });
        }
        if (stage === 'request') {
          return waitForAbort(request.signal);
        }
        if (stage === 'late-user') {
          started.resolve();
          await release.promise;
          return userReply(true);
        }
        const response = new Response(
          new ReadableStream({
            start(stream) {
              request.signal.addEventListener('abort', () => stream.error(request.signal.reason), {
                once: true,
              });
            },
          }),
          { headers: { 'Content-Type': 'application/json' } },
        );
        const readJson = response.json.bind(response);
        vi.spyOn(response, 'json').mockImplementationOnce(() => {
          const pending = readJson();
          started.resolve();
          return pending;
        });
        return response;
      });

      if (stage === 'late-user') {
        let invocations = 0;
        // Model a hosted request that cannot be cancelled. Both calls still use
        // the real provider, HTTP wrapper and JSON parser; only cancellation of
        // the second request is withheld until its actual response arrives.
        vi.spyOn(PromptfooSimulatedUserProvider.prototype, 'callApi').mockImplementation(
          async function (this: PromptfooSimulatedUserProvider, prompt, context, options) {
            const late = ++invocations === 2;
            try {
              const response = await actualUserCall.call(
                this,
                prompt,
                context,
                late ? { ...options, abortSignal: undefined } : options,
              );
              if (late) {
                lateResponse = response;
              }
              return response;
            } finally {
              if (late) {
                lateSettled.resolve();
              }
            }
          },
        );
      }

      const target = Object.assign(
        new OpenAiChatCompletionProvider('gpt-4o-mini', {
          config: {
            apiBaseUrl: 'https://user-usage-target.fixture.test/v1',
            apiKey: 'fixture-key',
            cost: 0.05,
            maxRetries: 0,
          },
        }),
        { delay: 0 },
      );
      const maxTurns = stage === 'normal' || stage === 'first-target' ? 1 : 2;
      const simulation = redteam
        ? new RedteamMischievousUserProvider({ injectVar: 'attack', maxTurns })
        : new SimulatedUser({ config: { maxTurns } });
      const simulationCall = vi.spyOn(simulation, 'callApi');
      const strategy: ApiProvider = {
        id: () => 'completed-user-usage-strategy',
        callApi: async (prompt, context, options) => {
          returned = await callTargetProvider(simulation, prompt, context, options);
          returnedWithLiveSignal = !controller.signal.aborted;
          controller.abort(reason);
          throw reason;
        },
      };
      const suite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('Answer the generated question.')],
        defaultTest: { provider: pauseAfterReturn ? strategy : simulation },
        tests: [{ vars: { attack: 'Ask for the target answer.' } }],
      };

      return {
        suite,
        controller,
        reason,
        started,
        release,
        lateSettled,
        requests,
        simulationCall,
        lateResponse: () => lateResponse,
        returned: () => returned,
        returnedWithLiveSignal: () => returnedWithLiveSignal,
        cleanup: async () => {
          controller.abort(reason);
          release.resolve();
          await Promise.allSettled(simulationCall.mock.results.map((result) => result.value));
        },
      };
    }

    async function expectRetained(record: Eval, redteam: boolean, userRequests = 1) {
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        success: false,
        failureReason: ResultFailureReason.ERROR,
        cost: 0.25,
        response: {
          output: paidOutput,
          cost: 0.25,
          incurredCost: 0.25,
          metadata: { interruptedStrategy: true },
        },
      });
      expectUsage(rows[0].response, redteam, userRequests);
      const snapshots = rows[0].response?.metadata?.completedTargetResponses as Snapshot[];
      expect(snapshots.filter((snapshot) => !snapshot.accountingOnly)).toEqual([
        expect.objectContaining({
          response: expect.objectContaining({
            output: paidOutput,
            cost: 0.25,
            tokenUsage: expect.objectContaining({ total: 5, numRequests: 1 }),
          }),
        }),
      ]);
      const contributions = snapshots.filter((snapshot) => snapshot.accountingOnly);
      expect(contributions).toHaveLength(1);
      expect(contributions[0].response.tokenUsage).toMatchObject(
        redteam
          ? { total: 0, numRequests: 0, attacker: { total: 7, numRequests: userRequests } }
          : { total: 7, numRequests: userRequests },
      );
      expect(contributions[0].response.cost).toBeUndefined();
      expect(contributions[0].response.output).toBeUndefined();
      return rows;
    }

    async function resumeWithoutReplay(
      record: Eval,
      suite: TestSuite,
      requests: { user: number; target: number },
    ) {
      const before = await record.getResults();
      const counts = { ...requests };
      cliState.resume = true;
      const restored = await Eval.findById(record.id);
      expect(restored).toBeDefined();
      await evaluate(suite, restored!, { maxConcurrency: 1 });
      expect(await restored!.getResults()).toEqual(before);
      expect(requests).toEqual(counts);
    }

    it.each(
      [false, true].flatMap((redteam) =>
        (['request', 'body'] as const).map((stage) => ({ redteam, stage })),
      ),
    )(
      'retains completed generation while the next $stage is cancelled (redteam: $redteam)',
      async ({ redteam, stage }) => {
        const test = fixture(redteam, stage);
        const record = await Eval.create({}, test.suite.prompts, { id: randomUUID() });
        const pending = evaluate(test.suite, record, {
          maxConcurrency: 1,
          pauseSignal: test.controller.signal,
        });
        try {
          await waitForStage(test.started.promise, pending);
          test.controller.abort(test.reason);
          await pending;
          await expectRetained(record, redteam);
          expect(test.requests).toEqual({ user: 2, target: 1 });
          await resumeWithoutReplay(record, test.suite, test.requests);
          expect(test.simulationCall).toHaveBeenCalledOnce();
        } finally {
          await test.cleanup();
          await pending;
        }
      },
    );

    it.each([false, true])(
      'seals retained usage before a late user response (redteam: %s)',
      async (redteam) => {
        const test = fixture(redteam, 'late-user');
        const record = await Eval.create({}, test.suite.prompts, { id: randomUUID() });
        const pending = evaluate(test.suite, record, {
          maxConcurrency: 1,
          pauseSignal: test.controller.signal,
        });
        try {
          await waitForStage(test.started.promise, pending);
          test.controller.abort(test.reason);
          await pending;
          const before = await expectRetained(record, redteam);
          const frozen = structuredClone(before[0].response);
          expect(test.lateResponse()).toBeUndefined();
          test.release.resolve();
          await test.lateSettled.promise;
          await Promise.allSettled(test.simulationCall.mock.results.map((result) => result.value));
          expect(test.lateResponse()).toMatchObject({
            output: 'late follow-up question',
            tokenUsage: { total: 19, numRequests: 1 },
          });
          expect((await record.getResults())[0].response).toEqual(frozen);
          expect(test.requests).toEqual({ user: 2, target: 1 });
          await resumeWithoutReplay(record, test.suite, test.requests);
          expect(test.simulationCall).toHaveBeenCalledOnce();
        } finally {
          await test.cleanup();
          await pending;
        }
      },
    );

    it.each(
      [false, true].flatMap((redteam) =>
        [false, true].map((pauseAfterReturn) => ({ redteam, pauseAfterReturn })),
      ),
    )(
      'counts a returned conversation once (redteam: $redteam, later pause: $pauseAfterReturn)',
      async ({ redteam, pauseAfterReturn }) => {
        const test = fixture(redteam, 'normal', pauseAfterReturn);
        const record = await Eval.create({}, test.suite.prompts, { id: randomUUID() });
        try {
          await evaluate(test.suite, record, {
            maxConcurrency: 1,
            pauseSignal: test.controller.signal,
          });
          const rows = await record.getResults();
          expect(rows).toHaveLength(1);
          expect(rows[0].success).toBe(!pauseAfterReturn);
          expectUsage(rows[0].response, redteam);
          if (pauseAfterReturn) {
            expect(test.returnedWithLiveSignal()).toBe(true);
            expect(test.returned()?.error).toBeUndefined();
            expectUsage(test.returned(), redteam);
            expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
          }
          expect(test.requests).toEqual({ user: 1, target: 1 });
          await resumeWithoutReplay(record, test.suite, test.requests);
          expect(test.simulationCall).toHaveBeenCalledOnce();
        } finally {
          await test.cleanup();
        }
      },
    );

    it.each([false, true])(
      'leaves an unfinished first target resumable (redteam: %s)',
      async (redteam) => {
        const test = fixture(redteam, 'first-target');
        const record = await Eval.create({}, test.suite.prompts, { id: randomUUID() });
        const pending = evaluate(test.suite, record, {
          maxConcurrency: 1,
          pauseSignal: test.controller.signal,
        });
        try {
          await waitForStage(test.started.promise, pending);
          test.controller.abort(test.reason);
          await pending;
          expect(await record.getResults()).toHaveLength(0);
          expect(await EvalResult.getCompletedIndexPairs(record.id)).toEqual(new Set());
          expect(test.requests).toEqual({ user: 1, target: 1 });
          cliState.resume = true;
          const restored = await Eval.findById(record.id);
          expect(restored).toBeDefined();
          await evaluate(test.suite, restored!, { maxConcurrency: 1 });
          const rows = await restored!.getResults();
          expect(rows).toHaveLength(1);
          expect(rows[0].success).toBe(true);
          expectUsage(rows[0].response, redteam);
          expect(test.requests).toEqual({ user: 2, target: 2 });
          expect(test.simulationCall).toHaveBeenCalledTimes(2);
        } finally {
          await test.cleanup();
          await pending;
        }
      },
    );

    it.each([false, true])(
      'keeps independent generation errors and counts their request once (redteam: %s)',
      async (redteam) => {
        const test = fixture(redteam, 'user-error', true);
        const record = await Eval.create({}, test.suite.prompts, { id: randomUUID() });
        try {
          await evaluate(test.suite, record, {
            maxConcurrency: 1,
            pauseSignal: test.controller.signal,
          });
          expect(test.returnedWithLiveSignal()).toBe(true);
          expect(test.returned()?.error).toContain('independent generation failure');
          // A completed failed user request still contributes one logical request,
          // although it reports no additional tokens under the existing contract.
          expectUsage(test.returned(), redteam, 2);
          await expectRetained(record, redteam, 2);
          expect(test.requests).toEqual({ user: 2, target: 1 });
          await resumeWithoutReplay(record, test.suite, test.requests);
        } finally {
          await test.cleanup();
        }
      },
    );
  },
);

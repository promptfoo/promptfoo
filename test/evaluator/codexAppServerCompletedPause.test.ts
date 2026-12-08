import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { OpenAICodexAppServerProvider } from '../../src/providers/openai/codex-app-server';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types/index';
import { createMockAppServer } from '../providers/appServerTestUtils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';
import type { MockAppServer } from '../providers/appServerTestUtils';

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: mocks.spawn,
}));

const threadId = 'thread_completed_pause';
const turnId = 'turn_completed_pause';

function deliverAnswer(server: MockAppServer) {
  server.send({
    method: 'thread/tokenUsage/updated',
    params: {
      threadId,
      turnId,
      tokenUsage: { last: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 10 } },
    },
  });
  server.send({
    method: 'item/completed',
    params: {
      threadId,
      turnId,
      item: { id: 'answer', type: 'agentMessage', text: 'completed app-server answer' },
    },
  });
}

function finishTurn(server: MockAppServer, status = 'completed', id = turnId) {
  server.send({
    method: 'turn/completed',
    params: {
      threadId,
      turn: { id, status, items: [], error: null },
    },
  });
}

function suiteFor(target: ApiProvider, simulated = true): TestSuite {
  return {
    providers: [target],
    prompts: [toPrompt('Codex app-server question')],
    ...(simulated && {
      defaultTest: {
        provider: new SimulatedUser({
          config: {
            maxTurns: 0,
            initialMessages: [{ role: 'user', content: 'Complete the requested turn' }],
          },
        }),
      },
    }),
    tests: [{}],
  };
}

describeCancellationEvaluator('Codex app-server terminal delivery during pause', () => {
  let servers: MockAppServer[] = [];

  beforeEach(() => {
    servers = [];
    mocks.spawn.mockReset();
    mocks.spawn.mockImplementation(() => {
      const server = createMockAppServer({
        autoReplyThread: threadId,
        autoReplyTurn: turnId,
        autoReplyText: 'completed app-server answer',
        holdTurn: servers.length === 0,
      });
      servers.push(server);
      return server.proc;
    });
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'true');
    disableCache();
  });

  afterEach(async () => {
    await providerRegistry.shutdownAll();
    vi.unstubAllEnvs();
    enableCache();
  });

  function target() {
    return Object.assign(
      new OpenAICodexAppServerProvider({
        config: { model: 'gpt-4.1', skip_git_repo_check: true },
      }),
      { delay: 0 },
    );
  }

  async function start(provider: OpenAICodexAppServerProvider, suite = suiteFor(provider)) {
    // Observe the real waiter after its abort listener has been installed.
    const waiting = vi.spyOn(provider as any, 'waitForTurnCompletion');
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const controller = new AbortController();
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    await Promise.race([
      vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce(), { interval: 0 }),
      pending.then(() => {
        throw new Error('Evaluation ended before the app-server completion waiter');
      }),
    ]);
    return { record, controller, pending, server: servers[0]!, suite };
  }

  function turnStarts() {
    return servers.reduce((count, server) => count + server.requests('turn/start').length, 0);
  }

  it.each(
    [false, true].flatMap((simulated) =>
      ['abort-first', 'completion-first'].map((order) => ({ simulated, order })),
    ),
  )(
    'retains same-turn completion ($order, simulated=$simulated) without replay',
    async ({ simulated, order }) => {
      const provider = target();
      const { record, controller, pending, server, suite } = await start(
        provider,
        suiteFor(provider, simulated),
      );
      deliverAnswer(server);
      if (order === 'abort-first') {
        controller.abort(new Error('Pause while turn completion is delivered'));
        finishTurn(server);
      } else {
        finishTurn(server);
        controller.abort(new Error('Pause after turn completion is delivered'));
      }
      await pending;

      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].response?.output).toContain('completed app-server answer');
      expect(rows[0].response?.tokenUsage).toMatchObject({
        prompt: 100,
        completion: 20,
        total: 120,
        numRequests: 1,
      });
      if (order === 'abort-first') {
        expect(rows[0].cost).toBeGreaterThan(0);
        expect(rows[0]).toMatchObject({
          success: false,
          failureReason: ResultFailureReason.ERROR,
          response: {
            output: 'completed app-server answer',
            sessionId: threadId,
            metadata: { interruptedStrategy: true, codexAppServer: { threadId, turnId } },
          },
        });
        expect(rows[0].response?.incurredCost).toBe(rows[0].cost);
        const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
          response: ProviderResponse;
        }[];
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0].response.output).toBe('completed app-server answer');
        expect(snapshots[0].response.cost).toBe(rows[0].cost);
        expect(JSON.parse(snapshots[0].response.raw as string).turn).toMatchObject({
          id: turnId,
          status: 'completed',
        });
      } else {
        expect(rows[0].success).toBe(true);
        expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
        if (!simulated) {
          expect(rows[0].cost).toBeGreaterThan(0);
        }
      }
      expect(turnStarts()).toBe(1);

      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(await record.getResults()).toHaveLength(1);
      expect(turnStarts()).toBe(1);
    },
  );

  it.each(['unfinished', 'interrupted', 'foreign-turn', 'late-completion'] as const)(
    'resumes %s work without inventing a completed target',
    async (kind) => {
      const { record, controller, pending, server, suite } = await start(target());
      deliverAnswer(server);
      controller.abort(new Error('Pause before this turn completes'));
      if (kind === 'interrupted') {
        finishTurn(server, 'interrupted');
      } else if (kind === 'foreign-turn') {
        finishTurn(server, 'completed', 'different-turn');
      } else if (kind === 'late-completion') {
        // Thread cleanup starts after the active turn has been unregistered.
        await server.next('thread/unsubscribe');
        finishTurn(server);
      }
      await pending;
      expect(await record.getResults()).toHaveLength(0);
      expect(turnStarts()).toBe(1);
      expect(server.requests('turn/interrupt')).toHaveLength(1);

      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].success).toBe(true);
      expect(rows[0].response?.output).toContain('completed app-server answer');
      expect(turnStarts()).toBe(2);
    },
  );

  it('does not publish an auxiliary app-server completion as the active target', async () => {
    const auxiliary = target();
    const outer: ApiProvider = {
      id: () => 'outer-target',
      delay: 0,
      callApi: (prompt, context, options) => auxiliary.callApi(prompt, context, options),
    };
    const { record, controller, pending, server, suite } = await start(auxiliary, suiteFor(outer));
    deliverAnswer(server);
    controller.abort(new Error('Pause while auxiliary turn completes'));
    finishTurn(server);
    await pending;
    expect(await record.getResults()).toHaveLength(0);
    expect(turnStarts()).toBe(1);

    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(await record.getResults()).toHaveLength(1);
    expect(turnStarts()).toBe(2);
  });
});

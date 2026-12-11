import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { OpenAiAgentsApiProvider } from '../../src/providers/openai/agents-api';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import telemetry from '../../src/telemetry';
import { mockHttp } from '../providers/mockHttp';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

const usage = { input_tokens: 2, output_tokens: 3, total_tokens: 5 };
const turn = { id: 'turn_complete', status: 'completed', subagent_id: null, usage };
const message = {
  id: 'message_complete',
  type: 'message',
  role: 'assistant',
  phase: 'final_answer',
  status: 'completed',
  turn_id: turn.id,
  content: [{ type: 'output_text', text: 'agents api answer' }],
};
const page = (data: unknown[]) => ({ data, has_more: false, last_id: null });

function suiteFor(target: ApiProvider, simulated = true): TestSuite {
  return {
    providers: [target],
    prompts: [toPrompt('Agents API completed session pause')],
    ...(simulated && {
      defaultTest: {
        provider: new SimulatedUser({
          config: {
            maxTurns: 0,
            initialMessages: [{ role: 'user', content: 'Complete the task.' }],
          },
        }),
      },
    }),
    tests: [{}],
  };
}

async function waitForStage(stage: Promise<void>, evaluation: Promise<unknown>) {
  await Promise.race([
    stage,
    evaluation.then(() => {
      throw new Error('Evaluation ended before the intended session boundary');
    }),
  ]);
}

describeCancellationEvaluator('OpenAI Agents API cleanup pause', () => {
  const send = mockHttp('OPENAI_');

  beforeEach(() => {
    disableCache();
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'true');
  });

  afterEach(() => {
    enableCache();
    vi.unstubAllEnvs();
  });

  function setup(
    options: {
      deletion?: (id: string) => Response | Promise<Response>;
      turns?: (id: string) => unknown | Promise<unknown>;
    } = {},
  ) {
    let sessions = 0;
    send.mockImplementation(async (request) => {
      expect(new URL(request.url).origin).toBe('https://api.openai.com');
      request.signal.throwIfAborted();
      const path = new URL(request.url).pathname;
      if (request.method === 'POST' && path === '/v1/agents/sessions') {
        const body = await request.json();
        expect(body.input).toBeTruthy();
        return Response.json({
          id: `sess_pause_${++sessions}`,
          status: 'idle',
          agent: { model: 'gpt-4.1' },
          usage,
        });
      }
      const match = /^\/v1\/agents\/sessions\/([^/]+)(.*)$/.exec(path);
      if (!match) {
        throw new Error(`Unexpected Agents API request: ${request.method} ${path}`);
      }
      const [, id, resource] = match;
      let response: unknown;
      if (request.method === 'DELETE' && resource === '') {
        response = (await options.deletion?.(id)) ?? new Response(null, { status: 204 });
      } else if (request.method === 'GET' && resource === '') {
        response = { id, status: 'idle', agent: { model: 'gpt-4.1' }, usage };
      } else if (request.method === 'GET' && resource === '/turns') {
        response = (await options.turns?.(id)) ?? page([turn]);
      } else if (request.method === 'GET' && resource === `/turns/${turn.id}`) {
        response = turn;
      } else if (request.method === 'GET' && resource === '/items') {
        response = page([message]);
      } else if (request.method === 'POST' && resource === '/events') {
        response = new Response(null, { status: 202 });
      } else {
        throw new Error(`Unexpected Agents API request: ${request.method} ${path}`);
      }
      request.signal.throwIfAborted();
      return response instanceof Response ? response : Response.json(response);
    });
    const provider = Object.assign(
      new OpenAiAgentsApiProvider('gpt-4.1', {
        config: { apiKey: 'agents-api-fixture-key', cost: 0.05, maxRetries: 0 },
      }),
      { delay: 0 },
    );
    return { provider, sessions: () => sessions };
  }

  it.each(
    [false, true].flatMap((simulated) =>
      [false, true].map((slowCleanup) => ({ simulated, slowCleanup })),
    ),
  )(
    'retains a completed session during cleanup (simulated=$simulated, slow=$slowCleanup)',
    async ({ simulated, slowCleanup }) => {
      const controller = new AbortController();
      const started = createDeferred<void>();
      const release = createDeferred<Response>();
      const fixture = setup({
        deletion: () => {
          started.resolve();
          if (slowCleanup) {
            return release.promise;
          }
          controller.abort(new Error('Pause as completed session cleanup responds'));
          return new Response(null, { status: 204 });
        },
      });
      const call = vi.spyOn(fixture.provider, 'callApi');
      const suite = suiteFor(fixture.provider, simulated);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await waitForStage(started.promise, pending);
        if (slowCleanup) {
          controller.abort(new Error('Pause while completed session cleanup is pending'));
        }
        await pending;
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: false,
          cost: 0.25,
          response: {
            output: 'agents api answer',
            cost: 0.25,
            incurredCost: 0.25,
            tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
            metadata: { interruptedStrategy: true },
          },
        });
        const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
          response: ProviderResponse;
        }[];
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0].response.metadata).toMatchObject({
          sessionId: 'sess_pause_1',
          turnId: turn.id,
          model: 'gpt-4.1',
        });
        expect(snapshots[0].response.metadata?.sessionDeleted).toBeUndefined();
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(fixture.sessions()).toBe(1);
        release.resolve(new Response(null, { status: 204 }));
        await Promise.resolve(call.mock.results[0].value).catch(() => {});
        expect((await record.getResults())[0].response).toEqual(rows[0].response);
      } finally {
        release.resolve(new Response(null, { status: 204 }));
        await pending;
        await Promise.resolve(call.mock.results[0]?.value).catch(() => {});
      }
    },
  );

  it('keeps an unfinished turn resumable without publishing its late response', async () => {
    const controller = new AbortController();
    const started = createDeferred<void>();
    const release = createDeferred<unknown>();
    const fixture = setup({
      turns: (id) => {
        if (id === 'sess_pause_1') {
          started.resolve();
          return release.promise;
        }
        return page([turn]);
      },
    });
    const call = vi.spyOn(fixture.provider, 'callApi');
    const suite = suiteFor(fixture.provider);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    try {
      await waitForStage(started.promise, pending);
      controller.abort(new Error('Pause before the turn completed'));
      await pending;
      expect(await record.getResults()).toHaveLength(0);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0].success).toBe(true);
      expect(fixture.sessions()).toBe(2);
      release.resolve(page([turn]));
      await Promise.resolve(call.mock.results[0].value).catch(() => {});
      expect((await record.getResults())[0].response).toEqual(rows[0].response);
    } finally {
      release.resolve(page([turn]));
      await pending;
      await Promise.resolve(call.mock.results[0]?.value).catch(() => {});
    }
  });

  it('preserves an independent failed turn and its cleanup', async () => {
    const fixture = setup({
      turns: () => page([{ ...turn, status: 'failed', error: { message: 'root turn failed' } }]),
    });
    const suite = suiteFor(fixture.provider, false);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0].success).toBe(false);
    expect(JSON.stringify(rows[0])).toContain('root turn failed');
    expect(rows[0].response?.metadata?.sessionDeleted).toBe(true);
    expect(rows[0].response?.metadata?.completedTargetResponses).toBeUndefined();
  });

  it.each(['standalone', 'auxiliary'] as const)(
    'preserves %s cancellation during cleanup without target publication',
    async (mode) => {
      const controller = new AbortController();
      const reason = new Error('Pause during non-target cleanup');
      const fixture = setup({
        deletion: () => {
          controller.abort(reason);
          return new Response(null, { status: 204 });
        },
      });
      const onTargetResponse = vi.fn();
      const invoke = () =>
        fixture.provider.callApi('prompt', undefined, { abortSignal: controller.signal });
      await expect(
        mode === 'standalone'
          ? invoke()
          : withProviderCallExecutionContext(
              { onTargetResponse, targetProvider: undefined },
              invoke,
            ),
      ).rejects.toBe(reason);
      expect(onTargetResponse).not.toHaveBeenCalled();
      expect(send.mock.calls.some(([request]) => request.method === 'DELETE')).toBe(true);
    },
  );

  it('preserves normal output, billing and cleanup without extra snapshots', async () => {
    const fixture = setup();
    const suite = suiteFor(fixture.provider, false);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: true,
      cost: 0.25,
      response: {
        output: 'agents api answer',
        tokenUsage: { prompt: 2, completion: 3, total: 5 },
        metadata: { sessionDeleted: true },
      },
    });
    expect(rows[0].response?.metadata?.completedTargetResponses).toBeUndefined();
    expect(fixture.sessions()).toBe(1);
  });
});

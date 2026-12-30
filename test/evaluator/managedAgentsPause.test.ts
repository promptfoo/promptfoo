import { randomUUID } from 'node:crypto';

import Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { AnthropicManagedAgentsProvider } from '../../src/providers/anthropic/managedAgents';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import telemetry from '../../src/telemetry';
import { createDeferred } from '../util/utils';
import { describeCancellationEvaluator } from './cancellationLifecycle';
import { toPrompt } from './helpers';

import type { ApiProvider, ProviderResponse, TestSuite } from '../../src/types/index';

const apiKey = 'sk-ant-api03-managed-agents-test-key';
const usage = {
  input_tokens: 10,
  output_tokens: 20,
  list_cost: { amount: '123', currency: 'USD' },
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function setup(
  options: {
    create?: (sessionId: string, count: number) => Response | Promise<Response>;
    cleanup?: (
      sessionId: string,
      stage: 'archive' | 'usage',
    ) => Response | Promise<Response> | undefined;
    events?: (sessionId: string) => Array<{ type: string } & Record<string, unknown>>;
    timeoutMs?: number;
  } = {},
) {
  const calls: { route: string; body: any }[] = [];
  let sessions = 0;
  const fetch = async (url: string | URL | Request, init: RequestInit = {}) => {
    const parsed = new URL(url instanceof Request ? url.url : String(url));
    expect(parsed.origin).toBe('https://managed-agents.test');
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const route = `${method} ${parsed.pathname}`;
    calls.push({ route, body });
    if (route === 'POST /v1/sessions') {
      const id = `sesn_pause_${++sessions}`;
      return options.create?.(id, sessions) ?? json({ id });
    }
    const match = /^\/v1\/sessions\/([^/]+)(.*)$/.exec(parsed.pathname);
    if (!match) {
      throw new Error(`Unexpected Managed Agents request: ${route}`);
    }
    const [, id, resource] = match;
    if (method === 'GET' && resource === '/events/stream') {
      const events = options.events?.(id) ?? [
        {
          id: `${id}_answer`,
          type: 'agent.message',
          content: [{ type: 'text', text: 'managed answer' }],
        },
        { id: `${id}_idle`, type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
      ];
      const stream = events
        .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        .join('');
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (method === 'POST' && resource === '/events') {
      return json({ data: [] });
    }
    if (method === 'POST' && resource === '/archive') {
      return options.cleanup?.(id, 'archive') ?? json({ id });
    }
    if (method === 'GET' && resource === '') {
      return options.cleanup?.(id, 'usage') ?? json({ id, status: 'idle', usage });
    }
    throw new Error(`Unexpected Managed Agents request: ${route}`);
  };
  const provider = Object.assign(
    new AnthropicManagedAgentsProvider({
      config: {
        apiKey,
        agent_id: 'agent_existing',
        environment_id: 'environment_existing',
        timeoutMs: options.timeoutMs,
      },
    }),
    { delay: 0 },
  );
  provider.anthropic = new Anthropic({
    apiKey,
    baseURL: 'https://managed-agents.test',
    fetch,
    maxRetries: 0,
  });
  return {
    provider,
    calls,
    sessions: () => sessions,
    prompts: () => calls.filter((call) => call.body?.events?.[0]?.type === 'user.message'),
  };
}

function suiteFor(target: ApiProvider, simulated = true): TestSuite {
  return {
    providers: [target],
    prompts: [toPrompt('Managed Agents pause boundary')],
    ...(simulated && {
      defaultTest: {
        provider: new SimulatedUser({
          config: {
            maxTurns: 0,
            initialMessages: [{ role: 'user', content: 'Run this test prompt.' }],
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
      throw new Error('Evaluation ended before the intended cleanup boundary');
    }),
  ]);
}

describeCancellationEvaluator('Managed Agents pause boundaries', () => {
  beforeEach(() => {
    disableCache();
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'true');
  });

  afterEach(() => {
    enableCache();
    vi.unstubAllEnvs();
  });

  it.each(
    [false, true].flatMap((simulated) =>
      [false, true].map((slowCleanup) => ({ simulated, slowCleanup })),
    ),
  )(
    'resumes a never-sent prompt (simulated=$simulated, slow cleanup=$slowCleanup)',
    async ({ simulated, slowCleanup }) => {
      const controller = new AbortController();
      const archived = createDeferred<Response>();
      const fixture = setup({
        create: (id, count) => {
          if (count === 1) {
            controller.abort(new Error('Pause as session creation completes'));
          }
          return json({ id });
        },
        cleanup: (id, stage) =>
          slowCleanup && id === 'sesn_pause_1' && stage === 'archive'
            ? archived.promise
            : undefined,
      });
      const call = vi.spyOn(fixture.provider, 'callApi');
      const suite = suiteFor(fixture.provider, simulated);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await pending;
        expect(fixture.prompts()).toHaveLength(0);
        expect(fixture.sessions()).toBe(1);
        expect(
          fixture.calls.some((call) => call.route === 'POST /v1/sessions/sesn_pause_1/archive'),
        ).toBe(true);
        expect(await record.getResults()).toHaveLength(0);

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0].success).toBe(true);
        expect(rows[0].response?.output).toContain('managed answer');
        expect(fixture.sessions()).toBe(2);
        expect(fixture.prompts()).toHaveLength(1);
        expect(fixture.prompts()[0].route).toContain('sesn_pause_2');

        archived.resolve(json({ id: 'sesn_pause_1' }));
        await Promise.resolve(call.mock.results[0].value).catch(() => {});
        expect((await record.getResults())[0].response).toEqual(rows[0].response);
      } finally {
        archived.resolve(json({ id: 'sesn_pause_1' }));
        await pending;
        await Promise.resolve(call.mock.results[0]?.value).catch(() => {});
      }
    },
  );

  it.each(
    (['archive', 'usage'] as const).flatMap((stage) =>
      [false, true].flatMap((simulated) =>
        [false, true].map((slowCleanup) => ({ stage, slowCleanup, simulated })),
      ),
    ),
  )(
    'retains a completed answer during $stage cleanup (slow=$slowCleanup, simulated=$simulated)',
    async ({ stage, slowCleanup, simulated }) => {
      const controller = new AbortController();
      const started = createDeferred<void>();
      const release = createDeferred<Response>();
      const fixture = setup({
        cleanup: (_id, current) => {
          if (current === stage) {
            started.resolve();
            if (slowCleanup) {
              return release.promise;
            }
            controller.abort(new Error('Pause as completed session cleanup responds'));
            return json({ id: 'sesn_pause_1', status: 'idle', usage });
          }
          return undefined;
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
          controller.abort(new Error('Pause after the session completed during cleanup'));
        }
        await pending;
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: false,
          response: { output: 'managed answer', metadata: { interruptedStrategy: true } },
        });
        const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
          response: ProviderResponse;
        }[];
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0].response.metadata).toMatchObject({
          sessionId: 'sesn_pause_1',
          agentId: 'agent_existing',
          environmentId: 'environment_existing',
          stopReason: 'end_turn',
          workflowRuns: [],
          toolCalls: [],
        });
        if (slowCleanup) {
          // The usage read is still pending when the evaluator saves the row.
          expect(snapshots[0].response.cost).toBeUndefined();
          expect(snapshots[0].response.tokenUsage).toBeUndefined();
        } else {
          const billing = { cost: 1.23, tokenUsage: { prompt: 10, completion: 20, total: 30 } };
          expect(snapshots[0].response).toMatchObject(billing);
          expect(rows[0]).toMatchObject({ cost: 1.23, response: billing });
        }
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(fixture.sessions()).toBe(1);
        expect(fixture.prompts()).toHaveLength(1);

        release.resolve(json({ id: 'sesn_pause_1', status: 'idle', usage }));
        await Promise.resolve(call.mock.results[0].value).catch(() => {});
        expect((await record.getResults())[0].response).toEqual(rows[0].response);
      } finally {
        release.resolve(json({ id: 'sesn_pause_1', status: 'idle', usage }));
        await pending;
        await Promise.resolve(call.mock.results[0]?.value).catch(() => {});
      }
    },
  );

  it.each([false, true])(
    'preserves a billed terminal workflow error after usage delivery (pause=%s)',
    async (pause) => {
      const controller = new AbortController();
      let usageReads = 0;
      const fixture = setup({
        events: (id) => [
          {
            id: `${id}_run_created`,
            type: 'workflow_run.created',
            workflow_run_id: 'wrun_failed',
            name: 'failing workflow',
          },
          {
            id: `${id}_run_ended`,
            type: 'workflow_run.status_ended',
            workflow_run_id: 'wrun_failed',
            result: {
              type: 'error',
              error: { type: 'tool_error', message: 'terminal workflow failure' },
            },
          },
          {
            id: `${id}_answer`,
            type: 'agent.message',
            content: [{ type: 'text', text: 'The workflow failed.' }],
          },
          { id: `${id}_idle`, type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
        ],
        cleanup: (id, stage) => {
          if (stage !== 'usage') {
            return undefined;
          }
          const response = json({ id, status: 'idle', usage });
          const read = response.json.bind(response);
          vi.spyOn(response, 'json').mockImplementation(async () => {
            const body = await read();
            usageReads++;
            if (pause) {
              controller.abort(new Error('Pause after the failed session usage body is received'));
            }
            return body;
          });
          return response;
        },
      });
      const call = vi.spyOn(fixture.provider, 'callApi');
      const suite = suiteFor(fixture.provider, false);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });
      try {
        await pending;
        expect(usageReads).toBe(1);
        expect(controller.signal.aborted).toBe(pause);
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: false,
          cost: 1.23,
          response: {
            error: expect.stringContaining('workflow wrun_failed ended with error'),
            cost: 1.23,
            cached: false,
            tokenUsage: { prompt: 10, completion: 20, total: 30, numRequests: 1 },
            metadata: { sessionArchived: true, rateLimitRetryable: false },
          },
        });
        expect(rows[0].response?.output).toBeUndefined();
        expect(fixture.sessions()).toBe(1);
        expect(fixture.prompts()).toHaveLength(1);

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toEqual(rows);
        expect(fixture.sessions()).toBe(1);
        expect(fixture.prompts()).toHaveLength(1);
      } finally {
        await pending;
        await Promise.resolve(call.mock.results[0]?.value).catch(() => {});
      }
    },
  );

  it.each(['independent refusal', 'deadline first'] as const)(
    'keeps %s separate from a later caller pause',
    async (kind) => {
      const controller = new AbortController();
      const fixture = setup({
        timeoutMs: kind === 'deadline first' ? 0 : undefined,
        create: async (id) => {
          if (kind === 'deadline first') {
            // Fire the provider's deadline before the caller cancellation below.
            await vi.advanceTimersByTimeAsync(0);
          }
          controller.abort(new Error('Concurrent caller pause'));
          return kind === 'independent refusal'
            ? json(
                {
                  type: 'error',
                  error: { type: 'invalid_request_error', message: 'session refused' },
                },
                400,
              )
            : json({ id });
        },
      });
      const call = vi.spyOn(fixture.provider, 'callApi');
      const suite = suiteFor(fixture.provider);
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      if (kind === 'deadline first') {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      }
      try {
        await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0].success).toBe(false);
        expect(fixture.prompts()).toHaveLength(0);
        expect(rows[0].response?.metadata?.interruptedStrategy).toBeUndefined();
        if (kind === 'independent refusal') {
          expect((await call.mock.results[0].value).metadata.http.status).toBe(400);
        }
      } finally {
        if (kind === 'deadline first') {
          vi.useRealTimers();
        }
      }
    },
  );

  it.each(['standalone', 'auxiliary'] as const)(
    'preserves the %s cancellation response contract',
    async (mode) => {
      const controller = new AbortController();
      const fixture = setup({
        create: (id) => {
          controller.abort(new Error('Pause before a prompt is sent'));
          return json({ id });
        },
      });
      const onTargetResponse = vi.fn();
      const invoke = () =>
        fixture.provider.callApi('prompt', undefined, { abortSignal: controller.signal });
      const response = await (mode === 'standalone'
        ? invoke()
        : withProviderCallExecutionContext(
            { onTargetResponse, targetProvider: undefined },
            invoke,
          ));
      expect(response.error).toBe('Claude Managed Agents call was cancelled');
      expect(response.metadata?.sessionArchived).toBe(true);
      expect(fixture.prompts()).toHaveLength(0);
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );

  it('preserves normal completion, usage, cost, and cleanup', async () => {
    const fixture = setup();
    const suite = suiteFor(fixture.provider, false);
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: true,
      cost: 1.23,
      response: {
        output: 'managed answer',
        tokenUsage: { prompt: 10, completion: 20, total: 30 },
        metadata: { sessionArchived: true },
      },
    });
    expect(rows[0].response?.metadata?.completedTargetResponses).toBeUndefined();
    expect(fixture.prompts()).toHaveLength(1);
  });
});

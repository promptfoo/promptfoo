import Anthropic from '@anthropic-ai/sdk';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import { loadApiProvider } from '../../../src/providers';
import { AnthropicManagedAgentsProvider } from '../../../src/providers/anthropic/managedAgents';
import { isProviderResponseRateLimited } from '../../../src/scheduler/types';

// Requests go through the real SDK to a fake `fetch`, so paths, beta headers, retries,
// and SSE parsing are exercised. Event shapes follow a recorded workflow session.
type Handler = (request: {
  body: any;
  signal?: AbortSignal | null;
}) => Response | Promise<Response>;

const SESSION = 'sesn_test';
const API_KEY = 'sk-ant-api03-promptfoo-test-key-0123456789';
const usage = {
  input_tokens: 10,
  output_tokens: 20,
  cache_read_input_tokens: 30,
  cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 50 },
  list_cost: { amount: '123', currency: 'USD' },
};
let eventCount = 0;
const event = (type: string, fields: object = {}) => ({
  id: `sevt_${++eventCount}`,
  type,
  ...fields,
});
const message = (text: string) => event('agent.message', { content: [{ type: 'text', text }] });
const idle = (type = 'end_turn') => event('session.status_idle', { stop_reason: { type } });
const run = (type: string, fields: object = {}) =>
  event(`workflow_run.${type}`, { workflow_run_id: 'wrun_1', ...fields });

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    // Keeps the SDK's own retries fast.
    headers: { 'content-type': 'application/json', 'retry-after-ms': '1' },
  });
const apiError = (status: number, type: string, message: string) =>
  json({ type: 'error', error: { type, message }, request_id: 'req_test' }, status);
const stillRunning = () =>
  apiError(
    400,
    'invalid_request_error',
    `Session ${SESSION} cannot be archived while its status is "running".`,
  );

/** An event stream. An open one stays connected, as a live stream does, until aborted. */
const sse =
  (events: object[], { open = false } = {}): Handler =>
  ({ signal }) => {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        for (const item of events) {
          const { type } = item as { type: string };
          controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify(item)}\n\n`));
        }
        if (!open) {
          controller.close();
        }
        signal?.addEventListener('abort', () =>
          controller.error(new DOMException('aborted', 'AbortError')),
        );
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  };

function setup(
  config: object = { agent_id: 'agent_existing', environment_id: 'env_existing' },
  events?: object[],
  overrides?: Record<string, Handler | Handler[]>,
) {
  const provider = new AnthropicManagedAgentsProvider({ config: { apiKey: API_KEY, ...config } });
  return serveSession(provider, events, overrides);
}

async function loadManagedAgent(providerPath: string, config: object) {
  const provider = await loadApiProvider(providerPath, {
    options: { config: { apiKey: API_KEY, ...config } },
  });
  assert.instanceOf(provider, AnthropicManagedAgentsProvider);
  return serveSession(provider);
}

function serveSession(
  provider: AnthropicManagedAgentsProvider,
  events: object[] = [message('answer'), idle()],
  overrides: Record<string, Handler | Handler[]> = {},
) {
  const routes: Record<string, Handler | Handler[]> = {
    'POST /v1/agents': () => json({ id: 'agent_new' }),
    'POST /v1/environments': () => json({ id: 'env_new' }),
    'POST /v1/sessions': () => json({ id: SESSION }),
    [`GET /v1/sessions/${SESSION}/events/stream`]: sse(events),
    [`POST /v1/sessions/${SESSION}/events`]: () => json({ data: [] }),
    [`GET /v1/sessions/${SESSION}/events`]: () => json({ data: [], next_page: null }),
    [`POST /v1/sessions/${SESSION}/archive`]: () => json({ id: SESSION }),
    [`GET /v1/sessions/${SESSION}`]: () => json({ id: SESSION, status: 'idle', usage }),
    'POST /v1/agents/agent_new/archive': () => json({ id: 'agent_new' }),
    'POST /v1/environments/env_new/archive': () => json({ id: 'env_new' }),
    ...overrides,
  };
  const calls: { route: string; body: any; headers: Headers }[] = [];
  const fetch = async (url: string | URL | Request, init: RequestInit = {}) => {
    const route = `${init.method ?? 'GET'} ${new URL(String(url)).pathname}`;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ route, body, headers: new Headers(init.headers) });
    const handlers = routes[route];
    // A list answers in turn and then repeats its last response.
    const handler = Array.isArray(handlers)
      ? handlers.length > 1
        ? handlers.shift()
        : handlers[0]
      : handlers;
    const response = handler
      ? handler({ body, signal: init.signal })
      : apiError(404, 'not_found_error', route);
    // Like fetch, an aborted request rejects before its response arrives.
    const { signal } = init;
    return signal
      ? Promise.race([
          new Promise<never>((_resolve, reject) => {
            const abort = () => reject(new DOMException('aborted', 'AbortError'));
            signal.aborted ? abort() : signal.addEventListener('abort', abort);
          }),
          response,
        ])
      : response;
  };
  provider.anthropic = new Anthropic({ apiKey: API_KEY, baseURL: 'https://api.test', fetch });
  const sent = (type: string) =>
    calls.filter((call) => call.body?.events?.[0]?.type === type).map((call) => call.body);
  return { provider, calls, routes: () => calls.map((call) => call.route), sent };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AnthropicManagedAgentsProvider', () => {
  it.each([
    [{ environment_id: 'env' }, 'exactly one of agent_id or agent'],
    [{ agent_id: 'a', agent: { name: 'n', model: 'm' }, environment_id: 'e' }, 'agent_id or agent'],
    [{ agent_id: 'a' }, 'exactly one of environment_id or environment'],
    [{ agent: { name: 'n', model: 'm' }, agent_version: 2, environment_id: 'e' }, 'agent_version'],
  ])('rejects invalid config %j', (config, error) => {
    expect(() => new AnthropicManagedAgentsProvider({ config: config as never })).toThrow(error);
  });

  it('exposes no cleanup hook, which the provider registry calls without arguments', () => {
    expect((setup().provider as { cleanup?: unknown }).cleanup).toBeUndefined();
  });

  it('starts a session with the agent in the provider path when config names another agent', async () => {
    const { provider, calls } = await loadManagedAgent('anthropic:managed-agents:agent-path', {
      agent_id: 'agent-config',
      environment_id: 'env-test',
    });
    expect(provider.id()).toBe('anthropic:managed-agents:agent-path');
    expect((await provider.callApi('question')).output).toBe('answer');
    expect(calls[0]).toMatchObject({
      route: 'POST /v1/sessions',
      body: { agent: 'agent-path', environment_id: 'env-test' },
    });
  });

  it('rejects an unknown managed agent subtype', async () => {
    await expect(loadApiProvider('anthropic:managed-agents-unknown')).rejects.toThrow(
      'Unknown Anthropic model type or model name: managed-agents-unknown',
    );
  });

  it('runs a session on the configured agent and archives only the session', async () => {
    const { provider, routes, calls, sent } = await loadManagedAgent('anthropic:managed-agents', {
      agent_id: 'agent_existing',
      agent_version: 3,
      environment_id: 'env_existing',
      session: {
        title: 'eval',
        budget: { type: 'limit', max_list_cost: { amount: '5', currency: 'USD' } },
      },
    });

    expect(provider.id()).toBe('anthropic:managed-agents:agent_existing');
    const response = await provider.callApi('What is 17 + 25?');

    expect(response.error).toBeUndefined();
    expect(response.output).toBe('answer');
    expect(response.cached).toBe(false);
    expect(response.cost).toBe(1.23);
    expect(response.tokenUsage).toEqual({
      prompt: 130,
      completion: 20,
      total: 150,
      completionDetails: { cacheReadInputTokens: 30, cacheCreationInputTokens: 90 },
    });
    expect(calls[0].body).toEqual({
      title: 'eval',
      budget: { type: 'limit', max_list_cost: { amount: '5', currency: 'USD' } },
      agent: { type: 'agent', id: 'agent_existing', version: 3 },
      environment_id: 'env_existing',
    });
    expect(sent('user.message')[0].events[0].content).toEqual([
      { type: 'text', text: 'What is 17 + 25?' },
    ]);
    expect(sent('user.interrupt')).toEqual([]);
    // The stream is opened before the prompt is sent, and usage is read after archival.
    expect(routes()).toEqual([
      'POST /v1/sessions',
      `GET /v1/sessions/${SESSION}/events/stream`,
      `POST /v1/sessions/${SESSION}/events`,
      `POST /v1/sessions/${SESSION}/archive`,
      `GET /v1/sessions/${SESSION}`,
    ]);
    expect(response.metadata).toMatchObject({
      sessionId: SESSION,
      agentId: 'agent_existing',
      environmentId: 'env_existing',
      sessionArchived: true,
      stopReason: 'end_turn',
      workflowRuns: [],
      toolCalls: [],
    });
  });

  it('creates and archives an inline agent and environment', async () => {
    const agent = { name: 'Verifier', model: 'claude-sonnet-5' };
    const environment = { name: 'Env', config: { type: 'cloud' as const } };
    const { provider, routes, calls } = await loadManagedAgent('anthropic:managed-agents', {
      agent,
      environment,
    });
    expect(provider.id()).toBe('anthropic:managed-agents');

    const response = await provider.callApi('prompt');

    expect(response.output).toBe('answer');
    expect(calls[0].body).toEqual(agent);
    expect(calls[1].body).toEqual(environment);
    expect(calls[2].body).toEqual({ agent: 'agent_new', environment_id: 'env_new' });
    expect(routes().slice(-4)).toEqual([
      `POST /v1/sessions/${SESSION}/archive`,
      'POST /v1/agents/agent_new/archive',
      'POST /v1/environments/env_new/archive',
      `GET /v1/sessions/${SESSION}`,
    ]);
    expect(response.metadata).toMatchObject({ agentId: 'agent_new', environmentId: 'env_new' });
  });

  it('returns the answer written after the workflow run ended, with tool metadata', async () => {
    const { provider } = setup(undefined, [
      run('created', { name: 'Check calculations' }),
      run('status_running'),
      message("I've started the workflow."),
      event('agent.tool_use', { name: 'bash', input: {}, evaluated_permission: 'allow' }),
      event('agent.tool_result', { tool_use_id: `sevt_${eventCount}`, is_error: true }),
      run('status_ended', { result: { type: 'completed' } }),
      message('VERIFIED'),
      idle(),
    ]);

    const response = await provider.callApi('prompt');

    expect(response.output).toBe('VERIFIED');
    expect(response.metadata?.workflowRuns).toEqual([
      { id: 'wrun_1', name: 'Check calculations', status: 'ended', result: { type: 'completed' } },
    ]);
    expect(response.metadata?.toolCalls).toEqual([
      { id: expect.any(String), name: 'bash', is_error: true },
    ]);
  });

  it('waits for an open workflow run even after an end_turn idle', async () => {
    const { provider } = setup(undefined, [
      run('created'),
      message('Launched.'),
      idle(),
      run('status_ended', { result: { type: 'completed' } }),
      message('done'),
      idle(),
    ]);
    expect((await provider.callApi('prompt')).output).toBe('done');
  });

  it.each([
    [
      'a failed workflow run, with the credential removed',
      [
        run('created'),
        run('status_ended', {
          result: { type: 'error', error: { type: 'tool_error', message: `echo ${API_KEY}` } },
        }),
        message('done'),
        idle(),
      ],
      'workflow wrun_1 ended with error (tool_error: echo [REDACTED])',
    ],
    [
      'a refused workflow start',
      [
        event('workflow_run.error', {
          workflow_run_id: null,
          error: { type: 'workflow_error', message: 'not enabled' },
        }),
        message('I could not start it.'),
        idle(),
      ],
      'could not start a workflow (workflow_error: not enabled)',
    ],
    [
      'progress text written before the run ended',
      [
        run('created'),
        message('working'),
        run('status_ended', { result: { type: 'completed' } }),
        idle(),
      ],
      'completed without a text response',
    ],
    [
      'an agent that gave up',
      [
        event('session.error', { error: { type: 'model_overloaded_error' } }),
        idle('retries_exhausted'),
      ],
      'stopped: retries_exhausted (model_overloaded_error)',
    ],
    ['a terminated session', [event('session.status_terminated')], 'session terminated'],
    [
      'a custom tool',
      [event('agent.custom_tool_use', { name: 'lookup', input: {} })],
      'requires client action for tool lookup',
    ],
    [
      'a permission confirmation',
      [event('agent.tool_use', { name: 'bash', input: {}, evaluated_permission: 'ask' })],
      'requires client action for tool bash',
    ],
  ])('reports %s as an error and interrupts before archiving', async (_name, events, error) => {
    const { provider, sent } = setup(undefined, events);

    const response = await provider.callApi('prompt');

    expect(response.error).toContain(error);
    expect(response.output).toBeUndefined();
    expect(JSON.stringify(response)).not.toContain(API_KEY);
    expect(sent('user.interrupt')).toHaveLength(1);
    expect(response.metadata).toMatchObject({ sessionArchived: true, rateLimitRetryable: false });
    expect(response.cost).toBe(1.23);
  });

  it('reconnects after a dropped stream and skips events it already recorded', async () => {
    const created = run('created');
    const tool = event('agent.tool_use', { name: 'bash', input: {} });
    const ended = run('status_ended', { result: { type: 'completed' } });
    const answer = message('VERIFIED');
    const { provider, routes } = setup(undefined, [], {
      [`GET /v1/sessions/${SESSION}/events/stream`]: [sse([created, tool]), sse([answer, idle()])],
      // The history covers the gap, and repeats what the first stream delivered.
      [`GET /v1/sessions/${SESSION}/events`]: () =>
        json({ data: [created, tool, ended], next_page: null }),
    });

    const response = await provider.callApi('prompt');

    expect(response.output).toBe('VERIFIED');
    expect(response.metadata?.toolCalls).toHaveLength(1);
    expect(response.metadata?.workflowRuns).toHaveLength(1);
    // The new stream is opened before the history is read.
    const reconnect = routes().lastIndexOf(`GET /v1/sessions/${SESSION}/events/stream`);
    expect(routes()[reconnect + 1]).toBe(`GET /v1/sessions/${SESSION}/events`);
  });

  it('keeps reconnecting while a reconnect fails or only the history has news', async () => {
    const created = run('created');
    const ended = run('status_ended', { result: { type: 'completed' } });
    const answer = message('done');
    const unavailable = () => apiError(503, 'overloaded_error', 'Overloaded');
    const { provider } = setup(undefined, [], {
      // Every stream closes at once; one reconnect fails outright after the SDK's retries.
      [`GET /v1/sessions/${SESSION}/events/stream`]: [
        sse([]),
        unavailable,
        unavailable,
        unavailable,
        sse([]),
      ],
      [`GET /v1/sessions/${SESSION}/events`]: [
        () => json({ data: [created], next_page: null }),
        () => json({ data: [created, ended], next_page: null }),
        () => json({ data: [created, ended], next_page: null }),
        () => json({ data: [created, ended], next_page: null }),
        () => json({ data: [created, ended, answer, idle()], next_page: null }),
      ],
    });

    const response = await provider.callApi('prompt');

    expect(response.error).toBeUndefined();
    expect(response.output).toBe('done');
  });

  it('gives up on a stream that keeps ending with nothing new', async () => {
    const { provider, routes } = setup(undefined, [message('partial')]);

    const response = await provider.callApi('prompt');

    expect(response.error).toContain('event stream ended before the session completed');
    expect(routes().filter((route) => route.endsWith('/events/stream'))).toHaveLength(4);
  });

  it('times out, interrupts, and archives once the session stops running', async () => {
    const { provider, sent, routes } = setup(
      { agent_id: 'agent_existing', environment_id: 'env_existing', timeoutMs: 50 },
      [],
      {
        [`GET /v1/sessions/${SESSION}/events/stream`]: sse([run('created')], { open: true }),
        [`POST /v1/sessions/${SESSION}/archive`]: [stillRunning, () => json({ id: SESSION })],
        [`GET /v1/sessions/${SESSION}`]: [
          () => json({ id: SESSION, status: 'running', usage }),
          () => json({ id: SESSION, status: 'idle', usage }),
        ],
      },
    );

    const response = await provider.callApi('prompt');

    expect(response.error).toBe('Claude Managed Agents timed out after 50ms');
    expect(sent('user.interrupt')).toHaveLength(1);
    expect(routes().filter((route) => route.endsWith('/archive'))).toHaveLength(2);
    expect(response.metadata).toMatchObject({ sessionArchived: true, rateLimitRetryable: false });
    expect(response.metadata?.workflowRuns).toEqual([{ id: 'wrun_1', status: 'created' }]);
  });

  it('archives a session that stopped running between a refusal and the status check', async () => {
    const { provider, routes } = setup(undefined, [event('agent.custom_tool_use', { name: 't' })], {
      [`POST /v1/sessions/${SESSION}/archive`]: [stillRunning, () => json({ id: SESSION })],
    });

    const response = await provider.callApi('prompt');

    expect(response.error).toContain('requires client action');
    expect(response.error).not.toContain('cleanup failed');
    expect(response.metadata?.sessionArchived).toBe(true);
    expect(routes().filter((route) => route.endsWith('/archive'))).toHaveLength(2);
  });

  it('sends configured headers on every request, except an anthropic-beta override', async () => {
    const { provider, calls } = setup({
      agent: { name: 'n', model: 'm' },
      environment: { name: 'e' },
      headers: { 'x-gateway-key': 'gateway', 'anthropic-beta': 'other-beta' },
    });

    expect((await provider.callApi('prompt')).output).toBe('answer');
    expect(calls.length).toBeGreaterThan(5);
    for (const { route, headers } of calls) {
      expect([route, headers.get('x-gateway-key')]).toEqual([route, 'gateway']);
      expect([route, headers.get('anthropic-beta')]).toEqual([route, 'managed-agents-2026-04-01']);
    }
  });

  it('makes no request for a call that was already cancelled', async () => {
    const { provider, routes } = setup({ agent: { name: 'n', model: 'm' }, environment_id: 'e' });

    const response = await provider.callApi('prompt', undefined, {
      abortSignal: AbortSignal.abort(),
    });

    expect(response.error).toBe('Claude Managed Agents call was cancelled');
    expect(routes()).toEqual([]);
  });

  it('reports a caller cancellation', async () => {
    const controller = new AbortController();
    const { provider } = setup(undefined, [], {
      [`GET /v1/sessions/${SESSION}/events/stream`]: (request) => {
        setTimeout(() => controller.abort(), 10);
        return sse([], { open: true })(request);
      },
    });

    const response = await provider.callApi('prompt', undefined, {
      abortSignal: controller.signal,
    });

    expect(response.error).toBe('Claude Managed Agents call was cancelled');
    expect(response.metadata?.sessionArchived).toBe(true);
  });

  it('lets a create finish after cancellation so its resource can be archived', async () => {
    const controller = new AbortController();
    const { provider, routes } = setup(
      { agent: { name: 'n', model: 'm' }, environment_id: 'env_existing' },
      undefined,
      {
        'POST /v1/agents': async () => {
          controller.abort();
          return json({ id: 'agent_new' });
        },
      },
    );

    const response = await provider.callApi('prompt', undefined, {
      abortSignal: controller.signal,
    });

    expect(response.error).toBe('Claude Managed Agents call was cancelled');
    expect(routes()).toEqual(['POST /v1/agents', 'POST /v1/agents/agent_new/archive']);
  });

  it('keeps definitions and reports their ids when the session cannot be archived', async () => {
    const { provider, routes } = setup(
      { agent: { name: 'n', model: 'm' }, environment: { name: 'e' } },
      [run('created'), idle('requires_action')],
      {
        // An open workflow run can refuse archival of a session that is no longer running.
        [`POST /v1/sessions/${SESSION}/archive`]: () =>
          apiError(400, 'invalid_request_error', 'workflow_run_open'),
      },
    );

    const response = await provider.callApi('prompt');

    expect(response.error).toBe(
      `Claude Managed Agents stopped: requires_action. Claude Managed Agents cleanup failed: session ${SESSION}: Claude Managed Agents API error (HTTP 400): invalid_request_error: workflow_run_open`,
    );
    expect(response.metadata?.sessionArchived).toBe(false);
    expect(response.metadata?.cleanupErrors).toHaveLength(1);
    expect(routes()).not.toContain('POST /v1/agents/agent_new/archive');
  });

  it('reports a session still running at the cleanup deadline', async () => {
    const { provider } = setup(
      { agent_id: 'a', environment_id: 'e', timeoutMs: 20, cleanupTimeoutMs: 400 },
      [],
      {
        [`GET /v1/sessions/${SESSION}/events/stream`]: sse([], { open: true }),
        [`POST /v1/sessions/${SESSION}/archive`]: stillRunning,
        [`GET /v1/sessions/${SESSION}`]: () => json({ id: SESSION, status: 'running', usage }),
      },
    );

    const response = await provider.callApi('prompt');

    expect(response.error).toContain(
      `cleanup failed: session ${SESSION}: not archived within the 400ms cleanup deadline`,
    );
  });

  it('reports API errors with their type and logs them', async () => {
    const logged = vi.spyOn(logger, 'error').mockImplementation(() => logger);
    const { provider, routes } = setup(
      { agent: { name: 'n', model: 'm' }, environment: { name: 'e' } },
      undefined,
      { 'POST /v1/agents': () => apiError(401, 'authentication_error', 'invalid x-api-key') },
    );

    const response = await provider.callApi('prompt');

    expect(response.error).toBe(
      'Claude Managed Agents API error (HTTP 401): authentication_error: invalid x-api-key',
    );
    expect(response.metadata?.http).toEqual({ status: 401, statusText: 'authentication_error' });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('HTTP 401'));
    expect(routes()).toEqual(['POST /v1/agents']);
  });

  it('does not report transport error text, which can quote header values', async () => {
    const { provider } = setup();
    provider.anthropic = new Anthropic({
      apiKey: API_KEY,
      baseURL: 'https://api.test',
      maxRetries: 0,
      fetch: async () => {
        throw new TypeError(`Headers.append: "${API_KEY}\n" is an invalid header value.`);
      },
    });

    const response = await provider.callApi('prompt');

    expect(response.error).toBe('Claude Managed Agents API connection error');
  });

  it('lets the scheduler retry a call whose prompt was refused with HTTP 429', async () => {
    const { provider, routes } = setup(undefined, undefined, {
      [`POST /v1/sessions/${SESSION}/events`]: () =>
        apiError(429, 'rate_limit_error', 'Rate limited'),
    });

    const response = await provider.callApi('prompt');

    expect(response.metadata?.http?.status).toBe(429);
    expect(response.metadata?.rateLimitRetryable).toBeUndefined();
    expect(isProviderResponseRateLimited(response, undefined)).toBe(true);
    expect(routes()).toContain(`POST /v1/sessions/${SESSION}/archive`);
  });

  it('does not retry a call after its prompt was accepted', async () => {
    const { provider } = setup(undefined, [message('partial')], {
      [`GET /v1/sessions/${SESSION}/events/stream`]: [
        sse([message('partial')]),
        () => apiError(429, 'rate_limit_error', 'Rate limited'),
      ],
    });

    const response = await provider.callApi('prompt');

    expect(response.metadata?.http?.status).toBe(429);
    expect(response.metadata?.rateLimitRetryable).toBe(false);
    expect(isProviderResponseRateLimited(response, undefined)).toBe(false);
  });

  it('keeps the answer when the usage read fails', async () => {
    const { provider } = setup(undefined, undefined, {
      [`GET /v1/sessions/${SESSION}`]: () => apiError(500, 'api_error', 'boom'),
    });

    const response = await provider.callApi('prompt');

    expect(response.output).toBe('answer');
    expect(response.error).toBeUndefined();
    expect(response.tokenUsage).toBeUndefined();
    expect(response.metadata?.usageError).toContain('HTTP 500');
  });

  it('archives created definitions even when the usage read stalls', async () => {
    const { provider, routes } = setup(
      { agent: { name: 'n', model: 'm' }, environment: { name: 'e' }, cleanupTimeoutMs: 200 },
      undefined,
      { [`GET /v1/sessions/${SESSION}`]: () => new Promise<Response>(() => {}) },
    );

    const response = await provider.callApi('prompt');

    expect(response.output).toBe('answer');
    expect(response.error).toBeUndefined();
    expect(response.metadata?.usageError).toBeDefined();
    expect(routes()).toEqual(
      expect.arrayContaining([
        'POST /v1/agents/agent_new/archive',
        'POST /v1/environments/env_new/archive',
      ]),
    );
  });

  it('retains a successful session and its definitions on request', async () => {
    const { provider, routes } = setup({
      agent: { name: 'n', model: 'm' },
      environment: { name: 'e' },
      retainSession: true,
    });

    const response = await provider.callApi('prompt');

    expect(response.output).toBe('answer');
    expect(response.metadata?.sessionArchived).toBe(false);
    expect(routes().filter((route) => route.endsWith('/archive'))).toEqual([]);
  });
});

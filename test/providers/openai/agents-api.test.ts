import { trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import { loadApiProvider } from '../../../src/providers';
import { OpenAiAgentsApiProvider } from '../../../src/providers/openai/agents-api';
import * as tracing from '../../../src/providers/tracing';
import * as otelSdk from '../../../src/tracing/otelSdk';
import { getTraceStore } from '../../../src/tracing/store';
import { checkProviderApiKeys } from '../../../src/util/provider';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';

import type { Vars } from '../../../src/types';

const invalidIds = [undefined, null, '', ' ', '.', '..'];
const usage = {
  input_tokens: 100,
  output_tokens: 20,
  total_tokens: 120,
  input_tokens_details: { cached_tokens: 40, cache_write_tokens: 0 },
  output_tokens_details: { reasoning_tokens: 5 },
};
const usageCountFields = [
  'input_tokens',
  'output_tokens',
  'total_tokens',
  'cached_tokens',
  'reasoning_tokens',
] as const;
/** Replace one count, including the cached and reasoning counts nested in usage details. */
const usageWith = (
  field: (typeof usageCountFields)[number],
  count: unknown,
  base: object = usage,
) => ({
  ...base,
  ...(field === 'cached_tokens'
    ? { input_tokens_details: { cached_tokens: count } }
    : field === 'reasoning_tokens'
      ? { output_tokens_details: { reasoning_tokens: count } }
      : { [field]: count }),
});
const session = { id: 'sess_test', status: 'idle', agent: { model: 'gpt-6-astra' }, usage };
const turn = { id: 'turn_test', status: 'completed', subagent_id: null, usage };
const message = {
  id: 'msg_final',
  type: 'message',
  role: 'assistant',
  phase: 'final_answer',
  status: 'completed',
  turn_id: turn.id,
  content: [{ type: 'output_text', text: '42' }],
};
const page = (data: unknown[], more = false, lastId: string | null = null) => ({
  data,
  has_more: more,
  last_id: lastId,
});
const apiError = (status: number, message: string) =>
  Response.json({ error: { message } }, { status });
const failedTurn = (message: string) => page([{ ...turn, status: 'failed', error: { message } }]);

const send = mockHttp('OPENAI_');
const requests = () => send.mock.calls.map(([request]) => request);
const creation = () => send.mock.calls[0][0].json();
type Reply = (request: Request) => unknown;
let respond: Reply;

// Routes other than creation are relative to the ID returned by the service.
function sessionApi(overrides: Record<string, Reply> = {}, id = session.id): Reply {
  const base = '/agents/sessions';
  const endpoint = `${base}/${encodeURIComponent(id)}`;
  const current = { ...session, id };
  const routes: Record<string, Reply> = {
    'POST /agents/sessions': () => current,
    'GET /': () => current,
    'GET /turns': () => page([turn]),
    'GET /turns/turn_test': () => turn,
    'GET /items': () => page([message]),
    'GET /subagents': () => page([]),
    'GET /subagents/:id/items': () => page([]),
    'GET /subagents/:id/turns': () => page([]),
    'POST /events': () => new Response(null, { status: 202 }),
    'DELETE /': () => new Response(null, { status: 204 }),
    ...overrides,
  };
  return (request) => {
    const { pathname } = new URL(request.url);
    const index = pathname.lastIndexOf(base);
    const path = index < 0 ? '' : pathname.slice(index);
    const relative = path === endpoint ? '/' : path.replace(endpoint + '/', '/');
    const route = relative.replace(/^\/subagents\/[^/]+\//, '/subagents/:id/');
    const handler = routes[`${request.method} ${route}`];
    return handler
      ? handler(request)
      : apiError(400, `Unexpected request: ${request.method} ${path}`);
  };
}

const missingUsage = {
  'POST /agents/sessions': () => ({ ...session, usage: null }),
  'GET /': () => ({ ...session, usage: null }),
  'GET /turns': () => page([{ ...turn, usage: null }]),
  'GET /turns/turn_test': () => ({ ...turn, usage: null }),
};
const multiAgent = { ...session.agent, multi_agent: { enabled: true } };
const expectedUsage = {
  prompt: 100,
  completion: 20,
  total: 120,
  cached: 40,
  completionDetails: { reasoning: 5 },
};

type Config = NonNullable<
  NonNullable<ConstructorParameters<typeof OpenAiAgentsApiProvider>[1]>['config']
>;
const keyless = (config: Config) => new OpenAiAgentsApiProvider('', { config });
const provider = (config: Config = {}) => keyless({ apiKey: 'test-key', ...config });

const promptContext = (config: Record<string, unknown>, vars: Vars = {}) => ({
  vars,
  prompt: { raw: 'hi', label: 'test', config },
});

function expectHeaders(expected: Record<string, string | null>, hostname?: string) {
  expect(send).toHaveBeenCalled();
  for (const { url, headers } of requests()) {
    if (hostname) {
      expect(new URL(url).hostname).toBe(hostname);
    }
    for (const [name, value] of Object.entries(expected)) {
      expect(headers.get(name), name + ' on ' + new URL(url).pathname).toBe(value);
    }
  }
}

describe('OpenAiAgentsApiProvider', () => {
  beforeEach(() => {
    respond = sessionApi();
    send.mockImplementation(async (request) => {
      request.signal.throwIfAborted();
      const result = await respond(request);
      return result instanceof Response ? result : Response.json(result);
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('creates an isolated session, prices the final answer and deletes the session', async () => {
    respond = sessionApi({
      'GET /items': () =>
        page([
          { id: 'rs', type: 'reasoning', turn_id: turn.id },
          { id: 'msg', type: 'agent_message', turn_id: turn.id },
          { id: 'cmd', type: 'command_execution', status: 'failed', turn_id: turn.id },
          message,
        ]),
    });
    const result = await provider().callApi('Compute six times seven');
    expect(requests()[0].url).toBe('https://api.openai.com/v1/agents/sessions');
    expectHeaders(
      {
        'OpenAI-Beta': 'agents=v1',
        Authorization: 'Bearer test-key',
        'Content-Type': 'application/json',
      },
      'api.openai.com',
    );
    expect(await creation()).toEqual({
      agent: { model: 'gpt-6-astra' },
      environment: { type: 'none' },
      input: 'Compute six times seven',
      stream: false,
    });
    expect(result).toMatchObject({
      output: '42',
      cached: false,
      tokenUsage: expectedUsage,
      metadata: {
        sessionId: session.id,
        turnId: turn.id,
        sessionDeleted: true,
        costScope: 'model tokens only; excludes tools and sandbox charges',
      },
    });
    expect(result.cost).toBeCloseTo(0.00164, 10);
    expect(result.metadata?.toolCalls).toEqual([
      { id: 'cmd', type: 'command_execution', status: 'failed', turnId: turn.id },
    ]);
    expect(result.metadata).not.toHaveProperty('usageMayExcludeSubagents');
    expect(result.metadata).not.toHaveProperty('subagentUsage');
    expect(requests().some(({ url }) => new URL(url).pathname.includes('/subagents'))).toBe(false);
    expect(requests().at(-1)).toMatchObject({
      method: 'DELETE',
      url: 'https://api.openai.com/v1/agents/sessions/sess_test',
    });
  });

  it('attributes an exported invocation to the saved agent and the model that answered', async () => {
    const exporter = new InMemorySpanExporter();
    const tracer = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    trace.setGlobalTracerProvider(tracer);
    try {
      const config = {
        agent_id: 'agent_saved',
        agent: { instructions: 'Be concise' },
        environment: { type: 'openai_hosted' as const, network: { access: 'disabled' } },
        vault_ids: ['vault_test'],
        metadata: { purpose: 'eval' },
      };
      vi.stubEnv('OPENAI_API_KEY', 'ambient-key');
      const instance = await loadApiProvider('openai:agents-api', {
        env: { OPENAI_API_KEY: 'suite-key' },
        options: { id: 'hosted-agent', config },
      });
      expect(provider(config).id()).toBe('openai:agents-api');
      await instance.callApi('Hello');
      expectHeaders({ Authorization: 'Bearer suite-key' });
      expect(await creation()).toEqual({ ...config, input: 'Hello', stream: false });
      expect(exporter.getFinishedSpans()).toContainEqual(
        expect.objectContaining({
          name: 'invoke_agent',
          attributes: expect.objectContaining({
            'gen_ai.agent.id': 'agent_saved',
            'promptfoo.provider.id': 'hosted-agent',
            'gen_ai.response.model': 'gpt-6-astra',
            'gen_ai.usage.input_tokens': 100,
            'gen_ai.usage.output_tokens': 20,
          }),
        }),
      );
    } finally {
      trace.disable();
      await tracer.shutdown();
    }
  });

  const gateway = 'https://gateway.example/v1';
  const ambient = 'Bearer ambient-openai-key';
  const query = gateway + '?tenant=a;api-key=gateway-query-secret';
  const passwordUrl = 'https://gateway-user:p%40ss@gateway.example/v1';
  const fragment = gateway + '#access_token=offline-fragment';
  const header = { 'api-key': 'gateway-credential' };
  const opaque = { 'X-Gateway-Auth': 'opaque' };
  const basic = (decoded: string) => 'Basic ' + Buffer.from(decoded).toString('base64');

  describe('gateway authentication', () => {
    it.each([{}, { apiBaseUrl: gateway, headers: opaque }, { apiBaseUrl: fragment }])(
      'requires a key without a recognized credential %j',
      async (config) => {
        expect((await keyless(config).callApi('hi')).error).toContain('OPENAI_API_KEY');
        expect(send).not.toHaveBeenCalled();
      },
    );

    it.each([
      { apiBaseUrl: gateway, headers: header },
      { apiBaseUrl: query },
      { apiBaseUrl: passwordUrl },
    ])('accepts a prompt credential supplied after CLI preflight %j', async (config) => {
      const instance = new OpenAiAgentsApiProvider();
      expect(checkProviderApiKeys([instance])).toEqual(new Map());
      expect((await instance.callApi('hi', promptContext(config))).output).toBe('42');
    });

    const credentials: Array<[Config, string | null]> = [
      [{ apiBaseUrl: gateway, headers: header }, null],
      [{ apiBaseUrl: gateway, headers: opaque }, null],
      [
        {
          apiBaseUrl: gateway,
          headers: { Accept: 'application/json', 'OpenAI-Project': 'proj_eval' },
        },
        ambient,
      ],
      [{ apiBaseUrl: gateway, headers: opaque, apiKeyEnvar: 'GATEWAY_KEY' }, 'Bearer chosen'],
      [{ headers: header }, ambient],
      [{ apiBaseUrl: 'https://api.openai.com/v1?api-key=ignored' }, ambient],
      [{ apiBaseUrl: fragment }, ambient],
      [{ apiBaseUrl: gateway + '/auth/proxy/v1' }, ambient],
      [{ apiBaseUrl: gateway + '/token/count/v1' }, ambient],
      [{ apiHost: 'user@gateway.example' }, basic('user:')],
      [
        { apiBaseUrl: 'https://us%40er:p%40ss%3Aword@gateway.example/v1' },
        basic('us@er:p@ss:word'),
      ],
      [
        { apiBaseUrl: 'https://user:bad%zz%40secret@gateway.example/v1' },
        basic('user:bad%zz%40secret'),
      ],
      [{ apiBaseUrl: passwordUrl, apiKey: 'literal' }, 'Bearer literal'],
      [{ apiBaseUrl: passwordUrl, apiKeyEnvar: 'GATEWAY_KEY' }, 'Bearer chosen'],
      [
        {
          apiBaseUrl: passwordUrl,
          apiKeyEnvar: 'GATEWAY_KEY',
          headers: { authorization: 'Bearer supplied' },
        },
        'Bearer supplied',
      ],
    ];
    it.each(credentials)('selects the credential for %j', async (config, expected) => {
      mockProcessEnv({ OPENAI_API_KEY: 'ambient-openai-key', GATEWAY_KEY: 'chosen' });
      expect((await keyless(config).callApi('hi')).output).toBe('42');
      expectHeaders({ ...config.headers, Authorization: expected });
    });

    it.each([
      ['OPENAI_BASE_URL', query, null],
      ['OPENAI_API_HOST', 'user:secret@gateway.example', basic('user:secret')],
    ] as const)(
      'carries %s credentials into cancellation and cleanup',
      async (name, url, authorization) => {
        mockProcessEnv({ OPENAI_API_KEY: 'ambient-openai-key', [name]: url });
        respond = sessionApi({ 'GET /turns': () => failedTurn('stopped') });
        expect(await keyless({}).callApi('hi')).toMatchObject({
          error: expect.stringContaining('stopped'),
          metadata: { sessionCancelled: true, sessionDeleted: true },
        });
        expectHeaders({ Authorization: authorization }, 'gateway.example');
        if (url === query) {
          for (const request of requests()) {
            expect(new URL(request.url).search).toContain('tenant=a;api-key=gateway-query-secret');
          }
        }
      },
    );

    it.each([
      [query, 'gateway-query-secret'],
      ['https://gateway.example/auth/opaquegateway7294/v1', 'opaquegateway7294'],
      ['https://gateway.example/%61uth/%6Fpaquegateway7294/v1', 'opaquegateway7294'],
      [gateway + '?code=' + 'FunctionKey0123456789'.repeat(4), 'FunctionKey0123456789'.repeat(4)],
    ])(
      'recognizes and redacts a prompt path or query credential %s',
      async (apiBaseUrl, secret) => {
        vi.stubEnv('OPENAI_API_KEY', 'ambient-openai-key');
        respond = () => apiError(401, 'Rejected ' + secret);
        const result = await keyless({}).callApi('hi', promptContext({ apiBaseUrl }));
        expectHeaders({ Authorization: null });
        expect(result.error).toContain('Rejected [REDACTED]');
        expect(JSON.stringify(result)).not.toContain(secret);
      },
    );

    const decoded = 'gateway-user-name:p@ss:word-value';
    it.each([
      { apiBaseUrl: 'https://gateway-user-name:p%40ss%3Aword-value@gateway.example/v1' },
      { apiBaseUrl: gateway, headers: { Authorization: basic(decoded) } },
    ])('redacts the Basic token and decoded credential components %j', async (config) => {
      const secrets = [
        Buffer.from(decoded).toString('base64'),
        'gateway-user-name',
        'p@ss:word-value',
        decoded,
      ];
      respond = () => apiError(401, 'Rejected ' + secrets.join(', '));
      const result = await keyless(config).callApi('hi');
      expectHeaders({ Authorization: basic(decoded) });
      expect(result.error).toContain('HTTP 401');
      for (const secret of secrets) {
        expect(result.error).not.toContain(secret);
      }
    });
  });

  it('removes sensitive MCP HTTP and stdio values from diagnostics but retains public context', async () => {
    const filename = 'ledger.csv';
    const secrets = [
      'violet-bridge',
      'amber-willow',
      'coral-meadow',
      'maple-stream',
      'pine-garden',
      'ruby-blossom',
      'linden-blossom',
      'orange-bloom',
      'leaf-sky',
      'misty-hill',
    ];
    respond = () => apiError(401, [filename, ...secrets].join(' '));
    const result = await provider({
      agent: {
        tools: [
          {
            type: 'mcp',
            server_label: 'ledger',
            transport: {
              type: 'stdio',
              command: '/usr/bin/ledger',
              cwd: '/workspace',
              args: [
                '--file',
                filename,
                '--api-key',
                secrets[0],
                `--password=${secrets[1]}`,
                '-H',
                `Authorization: Bearer ${secrets[2]}`,
                `SERVICE_API_KEY=${secrets[3]}`,
                '--header',
                `X-Honeycomb-Team: ${secrets[4]}`,
                '-H',
                `Cookie: auth=${secrets[5]}`,
                '-u',
                `alice:${secrets[6]}`,
                `--user=bob:${secrets[7]}`,
              ],
            },
          },
          {
            type: 'mcp',
            server_label: 'remote',
            transport: {
              type: 'http',
              url: 'https://mcp.example/api',
              authorization: `DPoP ${secrets[8]}`,
              headers: { Cookie: `auth="${secrets[9]}"; count=1` },
            },
          },
        ],
      },
    }).callApi('hi');
    expect(result.error).toContain(filename);
    for (const secret of secrets) {
      expect(result.error).not.toContain(secret);
    }
  });

  describe('hosted trace export', () => {
    const calls = () =>
      requests().map(({ url, method }) => ({ method, pathname: new URL(url).pathname }));
    const serveTraces = (response: Reply) => {
      respond = sessionApi({ 'GET /traces': response });
    };
    const localTraceId = 'f'.repeat(32);
    const wrapperId = 'e'.repeat(16);
    const row = {
      vars: {},
      prompt: { raw: 'hi', label: 'hi' },
      traceparent: `00-${localTraceId}-${'a'.repeat(16)}-01`,
    };
    function recordWrapper(localExporter = true) {
      vi.spyOn(otelSdk, 'hasLocalSpanExporter').mockReturnValue(localExporter);
      vi.spyOn(getTraceStore(), 'getTraceMetadata').mockResolvedValue({});
      const span = trace.wrapSpanContext({
        traceId: localTraceId,
        spanId: wrapperId,
        traceFlags: 1,
      });
      vi.spyOn(span, 'isRecording').mockReturnValue(true);
      vi.spyOn(tracing, 'withGenAISpan').mockImplementationOnce((_ctx, run) => run(span));
      return vi.spyOn(span, 'setAttribute');
    }

    function published(status = 'complete') {
      const root = {
        name: 'invoke_agent',
        traceId: 'b'.repeat(32),
        spanId: 'c'.repeat(16),
        startTimeUnixNano: '1700000000000000000',
        endTimeUnixNano: '1700000000025000000',
        attributes: [
          { key: 'gen_ai.operation.name', value: { stringValue: 'invoke_agent' } },
          {
            key: 'openai.managed_agents.trace.completeness',
            value: {
              stringValue: JSON.stringify({ status, missing_outputs: [], ordering_issues: [] }),
            },
          },
        ],
      };
      return {
        id: turn.id,
        session_id: session.id,
        otlp: { resourceSpans: [{ scopeSpans: [{ spans: [root] }] }] },
      };
    }

    it.each(invalidIds)(
      'rejects a completed root turn with invalid ID %j before collecting evidence',
      async (id) => {
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        respond = sessionApi({ 'GET /turns': () => page([{ ...turn, id }]) });
        const result = await provider({
          hostedTrace: true,
          artifactPaths: ['/workspace/outputs/file'],
          retainSession: true,
        }).callApi('hi', row);
        expect(result.error).toMatch(/turn ID/i);
        expect(result.output).toBeUndefined();
        expect(result.metadata).toMatchObject({ sessionCancelled: true, sessionDeleted: true });
        expect(calls().some(({ pathname }) => /\/(items|traces|artifacts)$/.test(pathname))).toBe(
          false,
        );
        expect(addSpans).not.toHaveBeenCalled();
      },
    );

    it('requests no native traces for wrapper-only and untraced rows', async () => {
      const attributes = recordWrapper();
      const wrapperOnly = await provider().callApi('hi', row);
      expect(attributes).not.toHaveBeenCalledWith('promptfoo.openai.hosted_trace_requested', true);
      expect(wrapperOnly.metadata).not.toHaveProperty('hostedTrace');
      const untraced = await provider({ hostedTrace: true }).callApi('hi');
      expect(untraced).toMatchObject({
        output: '42',
        metadata: { sessionDeleted: true, hostedTrace: { status: 'unavailable' } },
      });
      expect(calls().some((request) => request.pathname.endsWith('/traces'))).toBe(false);
    });

    it('skips the hosted export when the local span exporter is disabled', async () => {
      vi.stubEnv('PROMPTFOO_OTEL_LOCAL_EXPORT', 'false');
      const attributes = recordWrapper();
      const addSpans = vi.spyOn(getTraceStore(), 'addSpans');
      const result = await provider({ hostedTrace: true }).callApi('hi', row);
      expect(attributes).toHaveBeenCalledWith('promptfoo.openai.hosted_trace_requested', true);
      expect(result).toMatchObject({
        output: '42',
        metadata: {
          sessionDeleted: true,
          hostedTrace: { status: 'unavailable', reason: expect.stringContaining('local') },
        },
      });
      expect(calls().some((request) => request.pathname.endsWith('/traces'))).toBe(false);
      expect(addSpans).not.toHaveBeenCalled();
    });

    it('retains the provider output when exporter discovery fails', async () => {
      recordWrapper();
      vi.mocked(otelSdk.hasLocalSpanExporter).mockImplementationOnce(() => {
        throw new Error('private exporter detail');
      });
      const result = await provider({ hostedTrace: true }).callApi('hi', row);
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({
        output: '42',
        metadata: { sessionDeleted: true, hostedTrace: { status: 'unavailable' } },
      });
      expect(JSON.stringify(result)).not.toContain('private exporter detail');
    });

    it('skips an import when a concurrent evaluation initialized an external-only SDK', async () => {
      vi.stubEnv('PROMPTFOO_OTEL_LOCAL_EXPORT', 'true');
      recordWrapper(false);
      const result = await provider({ hostedTrace: true }).callApi('hi', row);
      expect(result).toMatchObject({
        output: '42',
        metadata: {
          sessionDeleted: true,
          hostedTrace: {
            status: 'unavailable',
            reason: expect.stringContaining('no local span exporter'),
          },
        },
      });
      expect(calls().some((request) => request.pathname.endsWith('/traces'))).toBe(false);
      expect(getTraceStore().getTraceMetadata).not.toHaveBeenCalled();
    });

    it('downloads this session and root turn on later pages before deleting it', async () => {
      vi.useFakeTimers();
      recordWrapper();
      const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
      let poll = 0;
      respond = async (options) => {
        const url = options.url;
        const { pathname, searchParams } = new URL(String(url));
        if (pathname.endsWith('/traces')) {
          const after = searchParams.get('after');
          if (!after) {
            poll++;
            if (poll === 1) {
              return page([]);
            }
            if (poll === 2) {
              return page([published('partial')]);
            }
            return { data: [{ id: 'other-turn', session_id: session.id }], has_more: true };
          }
          if (after === 'other-turn') {
            return page(
              [{ id: 'foreign-turn', session_id: 'other-session' }],
              true,
              'foreign-turn',
            );
          }
          expect(after).toBe('foreign-turn');
          return page([published()]);
        }
        if (options?.method === 'DELETE') {
          expect(poll).toBe(3);
        }
        return sessionApi()(options);
      };
      const pending = provider({ hostedTrace: true, pollIntervalMs: 10 }).callApi('hi', row);
      await vi.advanceTimersByTimeAsync(20);
      await expect(pending).resolves.toMatchObject({
        latencyMs: 0,
        output: '42',
        metadata: {
          sessionDeleted: true,
          hostedTrace: {
            source: 'openai:agents-api',
            status: 'imported',
            spanCount: 1,
            errorStatusComplete: true,
            includeToolArguments: false,
            toolArgumentsComplete: false,
          },
        },
      });
      expect(poll).toBe(3);
      expect(addSpans).toHaveBeenCalledOnce();
      expect(addSpans).toHaveBeenCalledWith(
        localTraceId,
        [expect.objectContaining({ name: 'invoke_agent', parentSpanId: wrapperId })],
        { abortSignal: expect.any(AbortSignal), deadline: expect.any(Number) },
      );
    });

    it('rejects a hosted trace page with conflicting continuation IDs before storing it', async () => {
      recordWrapper();
      const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
      let pages = 0;
      serveTraces(() => {
        return ++pages === 1 ? page([published()], true, 'unrelated-turn') : page([]);
      });
      const result = await provider({ hostedTrace: true }).callApi('hi', row);
      expect(result.metadata).toMatchObject({
        hostedTrace: { status: 'unavailable' },
        sessionDeleted: true,
      });
      expect(pages).toBe(1);
      expect(addSpans).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'rejects duplicate trace IDs before storing spans (across pages: %s)',
      async (acrossPages) => {
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        const valid = published();
        const otherSession = { ...valid, session_id: 'other-session' };
        let reads = 0;
        serveTraces(() => {
          reads++;
          if (!acrossPages) {
            return page([otherSession, valid]);
          }
          return reads === 1 ? page([otherSession], true, valid.id) : page([valid]);
        });
        const result = await provider({ hostedTrace: true }).callApi('hi', row);
        expect(result.metadata).toMatchObject({
          hostedTrace: { status: 'unavailable' },
          sessionDeleted: true,
        });
        expect(addSpans).not.toHaveBeenCalled();
      },
    );

    it.each([
      { owner: session.id, expected: 'unavailable' },
      { owner: 'other-session', expected: 'imported' },
    ])(
      'checks ownership before ignoring a missing trace ID ($owner)',
      async ({ owner, expected }) => {
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        const records = [published(), { session_id: owner }];
        serveTraces(() => page(records));
        const result = await provider({ hostedTrace: true }).callApi('hi', row);
        expect(result.metadata).toMatchObject({
          hostedTrace: { status: expected },
          sessionDeleted: true,
        });
        expect(addSpans).toHaveBeenCalledTimes(expected === 'imported' ? 1 : 0);
      },
    );

    it.each(['parent arrives', 'parent absent', 'cycle', 'duplicate'])(
      'polls only repairable disconnected snapshots (%s)',
      async (outcome) => {
        vi.useFakeTimers();
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        let polls = 0;
        serveTraces(() => {
          polls++;
          const resource = published();
          const spans = resource.otlp.resourceSpans[0].scopeSpans[0].spans;
          const [root] = spans;
          const parentSpanId = '8'.repeat(16);
          const child = {
            ...root,
            spanId: 'd'.repeat(16),
            parentSpanId,
            attributes: [{ key: 'gen_ai.operation.name', value: { stringValue: 'chat' } }],
          };
          spans.push(child);
          if (outcome === 'parent arrives' && polls > 1) {
            const parent = { ...child, spanId: parentSpanId, parentSpanId: root.spanId };
            spans.push(parent);
          } else if (outcome === 'cycle') {
            const cycle = { ...child, spanId: '9'.repeat(16), parentSpanId: '9'.repeat(16) };
            spans.push(cycle);
          } else if (outcome === 'duplicate') {
            spans.push(child);
          }
          return page([resource]);
        });
        const pending = provider({ hostedTrace: { timeoutMs: 25 }, pollIntervalMs: 10 }).callApi(
          'hi',
          row,
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(addSpans).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(25);
        const result = await pending;
        expect(result).toMatchObject({ output: '42', metadata: { sessionDeleted: true } });
        if (outcome === 'parent arrives') {
          expect(polls).toBe(2);
          expect(result.metadata?.hostedTrace).toMatchObject({ status: 'imported', spanCount: 3 });
          expect(addSpans).toHaveBeenCalledOnce();
        } else {
          expect(polls).toBe(outcome === 'parent absent' ? 3 : 1);
          expect(result.metadata?.hostedTrace).toMatchObject({ status: 'unavailable' });
          expect(addSpans).not.toHaveBeenCalled();
        }
      },
    );

    it.each([
      'latest',
      'provider deadline',
      'later empty page',
      'denied',
      'orphan',
      'unmatched',
      'cancelled',
    ] as const)(
      'retains only validated partial evidence after a deadline (%s)',
      async (outcome) => {
        vi.useFakeTimers();
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        const controller = new AbortController();
        const expectPartial =
          outcome === 'latest' || outcome === 'provider deadline' || outcome === 'later empty page';
        let polls = 0;
        serveTraces(() => {
          polls++;
          if (outcome === 'later empty page' && polls > 2) {
            return page([]);
          }
          const resource = published();
          const spans = resource.otlp.resourceSpans[0].scopeSpans[0].spans;
          const [root] = spans;
          root.attributes = root.attributes.filter((attr) => attr.key === 'gen_ai.operation.name');
          if (outcome === 'unmatched') {
            return page([{ ...resource, id: 'other-turn' }]);
          }
          if (polls > 1) {
            if (outcome === 'denied') {
              return apiError(403, 'Export disabled');
            }
            const tool = {
              ...root,
              spanId: 'd'.repeat(16),
              parentSpanId: outcome === 'orphan' ? '9'.repeat(16) : root.spanId,
              attributes: [
                { key: 'gen_ai.operation.name', value: { stringValue: 'execute_tool' } },
                { key: 'gen_ai.tool.name', value: { stringValue: 'lookup' } },
                { key: 'gen_ai.tool.call.arguments', value: { stringValue: '{"order_id":"123"}' } },
              ],
            };
            spans.push(tool);
          }
          return page([resource]);
        });

        const pending = provider({
          hostedTrace: {
            includeToolArguments: true,
            timeoutMs: outcome === 'provider deadline' ? 75 : 25,
          },
          timeoutMs: outcome === 'provider deadline' ? 25 : 100,
          pollIntervalMs: 10,
        }).callApi('hi', row, { abortSignal: controller.signal });
        await vi.advanceTimersByTimeAsync(0);
        expect(polls).toBe(1);
        expect(addSpans).not.toHaveBeenCalled();
        if (outcome === 'cancelled') {
          const rejected = expect(pending).rejects.toThrow('stop while partial');
          controller.abort(new Error('stop while partial'));
          await rejected;
        } else {
          await vi.advanceTimersByTimeAsync(24);
          expect(addSpans).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          const result = await pending;
          expect(result).toMatchObject({ output: '42', metadata: { sessionDeleted: true } });
          if (expectPartial) {
            expect(result.metadata?.hostedTrace).toMatchObject({
              status: 'partial',
              includeToolArguments: true,
              toolArgumentsComplete: false,
              spanCount: 2,
              parentSpanId: wrapperId,
            });
            expect(addSpans).toHaveBeenCalledOnce();
            expect(addSpans).toHaveBeenCalledWith(
              localTraceId,
              expect.arrayContaining([
                expect.objectContaining({
                  name: 'execute_tool lookup',
                  attributes: expect.objectContaining({ 'tool.arguments': '{"order_id":"123"}' }),
                }),
              ]),
              { abortSignal: expect.any(AbortSignal), deadline: expect.any(Number) },
            );
          } else {
            expect(result.metadata?.hostedTrace).toMatchObject({ status: 'unavailable' });
          }
        }
        if (!expectPartial) {
          expect(addSpans).not.toHaveBeenCalled();
        }
        expect(calls().at(-1)?.method).toBe('DELETE');
      },
    );

    function publishedWithTool(args?: Record<string, unknown>) {
      const resource = published();
      const spans = resource.otlp.resourceSpans[0].scopeSpans[0].spans;
      const [root] = spans;
      const tool = {
        ...root,
        parentSpanId: root.spanId,
        spanId: 'd'.repeat(16),
        name: 'execute_tool lookup',
        attributes: [
          { key: 'gen_ai.operation.name', value: { stringValue: 'execute_tool' } },
          { key: 'gen_ai.tool.name', value: { stringValue: 'lookup' } },
          ...(args
            ? [{ key: 'gen_ai.tool.call.arguments', value: { stringValue: JSON.stringify(args) } }]
            : []),
        ],
      };
      spans.push(tool);
      return resource;
    }

    it.each([true, { timeoutMs: 1000 }, { includeToolArguments: false }] as const)(
      'stores neither argument alias for metadata-only hosted capture %j',
      async (hostedTrace) => {
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        const resource = publishedWithTool({ order_id: '8163940275' });
        serveTraces(() => page([resource]));
        const result = await provider({ hostedTrace }).callApi('hi', row);
        expect(result.metadata?.hostedTrace).toMatchObject({
          status: 'imported',
          includeToolArguments: false,
        });
        const stored = addSpans.mock.calls[0][1];
        const tool = stored.find((span) => span.name === 'execute_tool lookup');
        expect(tool?.attributes).toMatchObject({ 'gen_ai.tool.name': 'lookup' });
        expect(tool?.attributes).not.toHaveProperty(['tool.arguments']);
        expect(tool?.attributes).not.toHaveProperty(['gen_ai.tool.call.arguments']);
        expect(JSON.stringify(stored)).not.toContain('8163940275');
      },
    );

    it('redacts hosted llm-rubric grader spans using the owning trace policy', async () => {
      const { runAssertions } = await import('../../../src/assertions');
      recordWrapper();
      const store = getTraceStore();
      vi.spyOn(store, 'getTraceMetadata').mockResolvedValue({
        otlpHttpRedactAttributes: ['order_id'],
      });
      const addSpans = vi.spyOn(store, 'addSpans').mockResolvedValue({ stored: true });
      respond = sessionApi({
        'GET /traces': () => page([publishedWithTool({ order_id: '8163940275', limit: 3 })]),
        'GET /items': () =>
          page([
            {
              ...message,
              content: [
                { type: 'output_text', text: '{"pass":true,"score":1,"reason":"correct"}' },
              ],
            },
          ]),
      });
      const grader = provider({ hostedTrace: { includeToolArguments: true } });
      const result = await runAssertions({
        provider: { id: () => 'target', callApi: async () => ({ output: '42' }) },
        providerResponse: { output: '42' },
        test: { assert: [{ type: 'llm-rubric', value: 'The answer is 42', provider: grader }] },
        traceId: localTraceId,
      });
      expect(result.pass).toBe(true);
      expect(store.getTraceMetadata).toHaveBeenCalledWith(localTraceId);
      expect(addSpans).toHaveBeenCalledWith(localTraceId, expect.any(Array), expect.any(Object));
      const stored = addSpans.mock.calls[0][1];
      expect(JSON.stringify(stored)).not.toContain('8163940275');
      expect(stored.find((span) => span.name === 'execute_tool lookup')?.attributes).toMatchObject({
        'promptfoo.tool.arguments_redacted': true,
      });
    });

    it.each([undefined, { otlpHttpRedactAttributes: 'customer_id' }])(
      'skips hosted import when the owning trace policy cannot be read (%j)',
      async (metadata) => {
        recordWrapper();
        const store = getTraceStore();
        vi.mocked(store.getTraceMetadata).mockResolvedValue(metadata);
        const addSpans = vi.spyOn(store, 'addSpans');
        const result = await provider({ hostedTrace: true }).callApi('hi', row);
        expect(result).toMatchObject({
          output: '42',
          metadata: { sessionDeleted: true, hostedTrace: { status: 'unavailable' } },
        });
        expect(addSpans).not.toHaveBeenCalled();
        expect(calls().some((request) => request.pathname.endsWith('/traces'))).toBe(false);
      },
    );

    it.each([
      { args: { order_id: '123' }, complete: true },
      { args: { order_id: '123', apiKey: 'private-value' }, complete: false },
      { args: undefined, complete: false },
    ])(
      'marks tool arguments complete only when the import preserves them ($args)',
      async ({ args, complete }) => {
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        const resource = publishedWithTool(args);
        serveTraces(() => page([resource]));
        const result = await provider({ hostedTrace: { includeToolArguments: true } }).callApi(
          'hi',
          row,
        );
        expect(result.metadata?.hostedTrace).toMatchObject({
          status: 'imported',
          spanCount: 2,
          includeToolArguments: true,
          toolArgumentsComplete: complete,
        });
        expect(JSON.stringify(addSpans.mock.calls)).not.toContain('private-value');
      },
    );

    it.each([
      { command: 'head -n42 ledger.csv', complete: false },
      { command: ['tail', '-c42', 'ledger.csv'], complete: false },
      { command: 'head -42 ledger.csv', complete: false },
      { command: 'head -n12 ledger.csv', complete: true },
    ])(
      'checks attached command counts against configured credentials ($command)',
      async ({ command, complete }) => {
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        const args = { command, cwd: '/workspace' };
        serveTraces(() => page([publishedWithTool(args)]));

        const result = await provider({
          apiKey: '42',
          hostedTrace: { includeToolArguments: true },
        }).callApi('hi', row);

        expect(result.metadata?.hostedTrace).toMatchObject({
          status: 'imported',
          toolArgumentsComplete: complete,
        });
        const tool = addSpans.mock.calls[0][1].find((span) => span.name === 'execute_tool lookup');
        const expected = JSON.stringify(complete ? args : { cwd: '/workspace' });
        expect(tool?.attributes).toMatchObject({
          'tool.arguments': expected,
          'gen_ai.tool.call.arguments': expected,
        });
      },
    );

    it.each([
      ['violet-bridge', 'unavailable'],
      ['public-ledger.csv', 'imported'],
    ])(
      'checks a native tool identity against configured stdio credentials: %s',
      async (suffix, status) => {
        recordWrapper();
        const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
        const resource = publishedWithTool();
        const tool = resource.otlp.resourceSpans[0].scopeSpans[0].spans[1];
        tool.attributes.find((attr) => attr.key === 'gen_ai.tool.name')!.value.stringValue =
          `lookup_${suffix}`;
        serveTraces(() => page([resource]));
        const result = await provider({
          hostedTrace: true,
          agent: {
            tools: [
              {
                type: 'mcp',
                server_label: 'ledger',
                transport: {
                  type: 'stdio',
                  cwd: '/workspace',
                  command: '/usr/bin/ledger',
                  args: ['--api-key', 'violet-bridge', '--file', 'public-ledger.csv'],
                },
              },
            ],
          },
        }).callApi('hi', row);
        expect(result.output).toBe('42');
        expect(result.metadata?.hostedTrace).toMatchObject({ status });
        const persisted = JSON.stringify(addSpans.mock.calls);
        expect(persisted).not.toContain('violet-bridge');
        if (status === 'imported') {
          expect(persisted).toContain('lookup_public-ledger.csv');
        }
      },
    );

    it('preserves the answer when an opaque authorization scheme hides native identities', async () => {
      recordWrapper();
      const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockResolvedValue({ stored: true });
      const resource = publishedWithTool();
      const tool = resource.otlp.resourceSpans[0].scopeSpans[0].spans[1];
      tool.attributes.find((attr) => attr.key === 'gen_ai.tool.name')!.value.stringValue =
        'lookup_violet-bridge';
      serveTraces(() => page([resource]));
      const result = await provider({
        hostedTrace: true,
        agent: {
          tools: [
            {
              type: 'mcp',
              server_label: 'ledger',
              transport: {
                type: 'http',
                url: 'https://mcp.example/api',
                authorization: 'Digest username="ledger", response="violet-bridge"',
              },
            },
          ],
        },
      }).callApi('hi', row);
      expect(result.output).toBe('42');
      expect(result.metadata?.hostedTrace).toMatchObject({ status: 'unavailable' });
      expect(addSpans).not.toHaveBeenCalled();
    });

    it('keeps the answer and deletes the session when export is denied', async () => {
      recordWrapper();
      serveTraces(() => apiError(403, 'sensitive remote detail'));
      const result = await provider({ hostedTrace: true }).callApi('hi', row);
      expect(result).toMatchObject({
        output: '42',
        metadata: {
          sessionDeleted: true,
          hostedTrace: { status: 'unavailable', reason: expect.stringContaining('403') },
        },
      });
      expect(JSON.stringify(result)).not.toContain('sensitive remote detail');
      expect(calls().filter((request) => request.pathname.endsWith('/traces'))).toHaveLength(1);
    });

    it.each(['deadline', 'cancellation'] as const)(
      'bounds a stalled export on %s and cleans up',
      async (cause) => {
        vi.useFakeTimers();
        recordWrapper();
        const controller = new AbortController();
        const requestStarted = createDeferred<void>();
        respond = async (options) => {
          const url = options.url;
          const { pathname } = new URL(String(url));
          if (pathname.endsWith('/traces')) {
            const signal = options.signal;
            requestStarted.resolve();
            return new Promise<Response>((_, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
          }
          return sessionApi()(options);
        };
        const pending = provider({ hostedTrace: { timeoutMs: 25 } }).callApi('hi', row, {
          abortSignal: controller.signal,
        });
        await requestStarted.promise;
        if (cause === 'cancellation') {
          const rejected = expect(pending).rejects.toThrow('cancel eval');
          controller.abort(new Error('cancel eval'));
          await rejected;
        } else {
          await vi.advanceTimersByTimeAsync(25);
          await expect(pending).resolves.toMatchObject({
            latencyMs: 0,
            output: '42',
            metadata: {
              sessionDeleted: true,
              hostedTrace: { status: 'unavailable', reason: expect.stringContaining('Timed out') },
            },
          });
        }
        expect(calls().at(-1)?.method).toBe('DELETE');
      },
    );

    it('deletes the session on the hosted deadline while the local policy read is queued', async () => {
      recordWrapper();
      const queued = createDeferred<Record<string, unknown>>();
      vi.mocked(getTraceStore().getTraceMetadata).mockReturnValue(queued.promise);
      const result = await provider({ hostedTrace: { timeoutMs: 25 } }).callApi('hi', row);
      expect(result).toMatchObject({
        output: '42',
        metadata: { sessionDeleted: true, hostedTrace: { status: 'unavailable' } },
      });
      queued.resolve({});
      expect(calls().some((request) => request.pathname.endsWith('/traces'))).toBe(false);
    });

    it.each([true, false])(
      'releases the session on cancellation while the local write is queued (retainSession=%s)',
      async (retainSession) => {
        recordWrapper();
        const controller = new AbortController();
        const started = createDeferred<void>();
        const queued = createDeferred<{ stored: boolean }>();
        vi.spyOn(getTraceStore(), 'addSpans').mockImplementation(() => {
          started.resolve();
          return queued.promise;
        });
        serveTraces(() => page([published()]));
        const pending = provider({ hostedTrace: true, retainSession }).callApi('hi', row, {
          abortSignal: controller.signal,
        });
        await started.promise;
        const deletions = () => calls().filter((request) => request.method === 'DELETE');
        expect(deletions()).toHaveLength(retainSession ? 0 : 1);
        controller.abort(new Error('cancel while storing'));
        await expect(pending).rejects.toThrow('cancel while storing');
        expect(deletions()).toHaveLength(1);
        queued.reject(new Error('late database failure'));
      },
    );

    it.each([
      { budget: 'provider', complete: true, providerMs: 25, hostedMs: 100, expires: 25 },
      { budget: 'hosted', complete: true, providerMs: 100, hostedMs: 25, expires: 25 },
      {
        budget: 'short partial write',
        complete: false,
        providerMs: 25,
        hostedMs: 100,
        expires: 50,
      },
      {
        budget: 'partial write cap',
        complete: false,
        providerMs: 600,
        hostedMs: 400,
        expires: 650,
      },
    ])('bounds a queued local write by the $budget deadline', async (rowBudget) => {
      vi.useFakeTimers();
      recordWrapper();
      const requestStarted = createDeferred<void>();
      const publication = createDeferred<void>();
      const queued = createDeferred<{ stored: boolean }>();
      const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockReturnValue(queued.promise);
      respond = async (options) => {
        const url = options.url;
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/traces')) {
          requestStarted.resolve();
          await publication.promise;
          return page([published(rowBudget.complete ? 'complete' : 'partial')]);
        }
        return sessionApi()(options);
      };
      const pending = provider({
        timeoutMs: rowBudget.providerMs,
        hostedTrace: { timeoutMs: rowBudget.hostedMs },
      }).callApi('hi', row);
      await requestStarted.promise;
      const publicationDelayMs = 10;
      await vi.advanceTimersByTimeAsync(publicationDelayMs);
      expect(addSpans).not.toHaveBeenCalled();
      publication.resolve();
      await vi.advanceTimersByTimeAsync(rowBudget.expires - publicationDelayMs - 1);
      expect(addSpans).toHaveBeenCalledOnce();
      const signal = addSpans.mock.calls[0][2]?.abortSignal;
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(signal?.aborted).toBe(true);
      await expect(pending).resolves.toMatchObject({
        output: '42',
        metadata: {
          sessionDeleted: true,
          hostedTrace: { status: 'unavailable', reason: 'Timed out storing the hosted trace' },
        },
      });
      expect(calls().filter((request) => request.method === 'DELETE')).toHaveLength(1);
      queued.reject(new Error('late write rejection'));
    });

    it('keeps a successful trace import and flags a late commit receipt', async () => {
      vi.useFakeTimers();
      recordWrapper();
      const deadline = Date.now() + 100;
      vi.spyOn(getTraceStore(), 'addSpans').mockImplementation(async () => {
        vi.setSystemTime(deadline + 1);
        return { stored: true };
      });
      serveTraces(() => page([published()]));
      const result = await provider({ hostedTrace: true, timeoutMs: 100 }).callApi('hi', row);
      expect(result).toMatchObject({
        output: '42',
        metadata: {
          sessionDeleted: true,
          hostedTrace: { status: 'imported', spanCount: 1, storageDeadlineExceeded: true },
        },
      });
    });

    it('reports a local write deadline that expires before the timer callback runs', async () => {
      vi.useFakeTimers();
      recordWrapper();
      const deadline = Date.now() + 100;
      const addSpans = vi.spyOn(getTraceStore(), 'addSpans').mockImplementation(async () => {
        vi.setSystemTime(deadline);
        throw new Error('Database locked');
      });
      serveTraces(() => page([published()]));
      const result = await provider({ hostedTrace: true, timeoutMs: 100 }).callApi('hi', row);
      expect(result).toMatchObject({
        output: '42',
        metadata: {
          sessionDeleted: true,
          hostedTrace: { status: 'unavailable', reason: 'Timed out storing the hosted trace' },
        },
      });
      expect(addSpans.mock.calls[0][2]?.deadline).toBe(deadline);
    });

    it('rejects invalid options before creating a session', () => {
      expect(() => provider({ hostedTrace: { timeoutMs: -1 } })).toThrow('hostedTrace.timeoutMs');
      expect(() => provider({ hostedTrace: { includeToolArguments: 'false' as never } })).toThrow(
        'hostedTrace.includeToolArguments',
      );
      expect(send).not.toHaveBeenCalled();
    });
  });

  it('renders nested settings once without interpreting literal braces in commands or substitutions', async () => {
    const setupCommands = [
      { command: "docker inspect -f '{{.State.Running}}' app" },
      { command: `python -c "print(f'{{name}}')"` },
      { command: 'echo "{{"answer": 42}}"' },
    ];
    const instance = provider({
      agent: { instructions: 'Follow {{role}}', tools: [{ server_label: '{{tool}}' }] },
      metadata: { purpose: '{{purpose}}' },
      environment: { type: 'openai_hosted', setup_commands: setupCommands },
    });
    await instance.callApi(
      'hi',
      promptContext({}, { role: '{{ 6 * 7 }}', tool: 'docs', purpose: 'qa' }),
    );
    expect(await creation()).toMatchObject({
      agent: { instructions: 'Follow {{ 6 * 7 }}', tools: [{ server_label: 'docs' }] },
      metadata: { purpose: 'qa' },
      environment: { setup_commands: setupCommands },
    });
    expect(instance.config.agent?.instructions).toBe('Follow {{role}}');
  });

  it('selects the saved agent from the prompt without invoking its attached provider', async () => {
    const callApi = vi.fn();
    const config = {
      agent_id: '{{saved}}',
      agent: { instructions: '{{role}}' },
      environment: { type: 'openai_hosted' },
      provider: { callApi },
    };
    await provider().callApi(
      'hi',
      promptContext(config, { role: 'Be concise', saved: 'agent_prompt' }),
    );
    expect(await creation()).toEqual({
      agent_id: 'agent_prompt',
      agent: { instructions: 'Be concise' },
      environment: { type: 'openai_hosted' },
      input: 'hi',
      stream: false,
    });
    expect(callApi).not.toHaveBeenCalled();
  });

  it.each([
    ['openai:agents-api:gpt-6-astra', 'gpt-6-astra'],
    ['openai:agents-api:gpt-6.3-astra', 'gpt-6.3-astra'],
    ['openai:agents-api', 'gpt-5.6'],
  ])(
    'selects the prompt model unless the provider specifies a suffix (%s)',
    async (path, model) => {
      vi.stubEnv('OPENAI_API_KEY', 'ambient-key');
      const instance = await loadApiProvider(path, {
        env: { OPENAI_API_KEY: 'suite-key' },
        options: {
          id: 'hosted-agent',
          env: { OPENAI_API_KEY: 'provider-key' },
          config: { model: 'gpt-6-astra', agent_id: 'agent_saved' },
        },
      });
      await instance.callApi('hi', promptContext({ agent: { model: 'gpt-5.6' } }));
      expect(instance.id()).toBe('hosted-agent');
      expectHeaders({ Authorization: 'Bearer provider-key' });
      expect(await creation()).toMatchObject({ agent_id: 'agent_saved', agent: { model } });
    },
  );

  it('keeps credentials, outputs and cleanup isolated when prompt sessions overlap', async () => {
    const secondCreated = createDeferred<void>();
    const first = sessionApi(
      {
        'POST /agents/sessions': async () => {
          await secondCreated.promise;
          return { ...session, id: 'sess_first' };
        },
      },
      'sess_first',
    );
    const second = sessionApi(
      {
        'POST /agents/sessions': () => {
          secondCreated.resolve();
          return { ...session, id: 'sess_second' };
        },
        'GET /items': () => page([{ ...message, content: [{ type: 'output_text', text: '99' }] }]),
      },
      'sess_second',
    );
    respond = (request) =>
      new URL(request.url).hostname === 'first.example' ? first(request) : second(request);
    const instance = provider();
    const run = (name: string) =>
      instance.callApi(
        name,
        promptContext(
          {
            apiKey: '{{name}}-key',
            apiBaseUrl: 'https://{{name}}.example/v1',
            agent: { instructions: '{{name}}' },
            retainSession: name === 'first',
          },
          { name },
        ),
      );
    const results = await Promise.all([run('first'), run('second')]);
    expect(results).toMatchObject([
      { output: '42', metadata: { sessionId: 'sess_first' } },
      { output: '99', metadata: { sessionId: 'sess_second', sessionDeleted: true } },
    ]);
    for (const request of requests()) {
      const { method, url, headers } = request;
      const name = new URL(url).hostname.split('.')[0];
      expect(headers.get('Authorization')).toBe(`Bearer ${name}-key`);
      if (method === 'POST') {
        expect(await request.json()).toMatchObject({ input: name, agent: { instructions: name } });
      }
    }
    expect(
      requests()
        .filter(({ method }) => method === 'DELETE')
        .map(({ url }) => url),
    ).toEqual(['https://second.example/v1/agents/sessions/sess_second']);
    expect(instance.config.apiKey).toBe('test-key');
    expect(instance.config.apiBaseUrl).toBeUndefined();
  });

  it.each([
    [
      { apiHost: 'provider.example', apiKey: 'literal' },
      { apiBaseUrl: gateway, apiKeyEnvar: 'NAMED_KEY' },
      'Bearer named',
    ],
    [
      { apiBaseUrl: 'https://provider.example/v1', apiKeyEnvar: 'NAMED_KEY' },
      { apiHost: 'gateway.example', apiKey: 'literal' },
      'Bearer literal',
    ],
  ] as const)(
    'gives prompt aliases precedence over %j',
    async (config, override, authorization) => {
      vi.stubEnv('NAMED_KEY', 'named');
      expect((await keyless(config).callApi('hi', promptContext(override))).output).toBe('42');
      expectHeaders({ Authorization: authorization }, 'gateway.example');
    },
  );

  describe('changing the endpoint in a prompt', () => {
    const target = { apiBaseUrl: 'https://prompt.example/v1' };
    const sensitive = 'X-Goog-Iap-Jwt-Assertion';
    const original = { [sensitive]: 'opaque-original-key', 'X-Tenant-Id': 'tenant-a' };
    beforeEach(() => {
      mockProcessEnv({ OPENAI_API_KEY: 'ambient-openai-key', REPLACEMENT_KEY: 'replacement' });
    });

    function change(config: Config, override: Record<string, unknown> = {}, vars: Vars = {}) {
      return keyless({ apiBaseUrl: gateway, ...config }).callApi(
        'hi',
        promptContext({ ...target, ...override }, vars),
      );
    }

    it.each([target, { apiHost: 'prompt.example' }])(
      'filters secrets and retains ordinary headers across %j without changing the original provider',
      async (endpoint) => {
        const instance = provider({
          apiBaseUrl: gateway,
          headers: {
            ...original,
            'X-Custom-Gateway': 123,
            'X-Organization-Id': '{{ credential }}',
            'User-Agent': false,
          } as unknown as Record<string, string>,
        });
        const result = await instance.callApi(
          'hi',
          promptContext(endpoint, { credential: 'Bearer old-secret' }),
        );
        expect(result.output).toBe('42');
        expectHeaders(
          {
            [sensitive]: null,
            'X-Custom-Gateway': null,
            'X-Organization-Id': null,
            'X-Tenant-Id': 'tenant-a',
            'User-Agent': 'false',
          },
          'prompt.example',
        );
        send.mockClear();
        expect((await instance.callApi('hi')).output).toBe('42');
        expectHeaders(original, 'gateway.example');
      },
    );

    it.each([
      ['Bearer {{ auth.token.trim() }}', {}],
      ['Bearer {{ auth.token | trim }}', { headers: { Authorization: 'Bearer replacement' } }],
      ['Bearer {{ (auth.token | load).access_token }}', { headers: {} }],
    ] as const)(
      'discards a failing credential template %s before using its replacement',
      async (template, override) => {
        const result = await change(
          { headers: { Authorization: template }, apiKey: 'replacement' },
          override,
          { auth: {} },
        );
        expect(result.output).toBe('42');
        expectHeaders({ Authorization: 'Bearer replacement' });
      },
    );

    it('surfaces a rendering error in an ordinary retained header', async () => {
      const result = await change(
        { headers: { 'Content-Type': '{{ auth.token | trim }}' } },
        {},
        { auth: {} },
      );
      expect(result.error).toContain('TypeError');
      expect(send).not.toHaveBeenCalled();
    });

    it.each([
      ['   ', ambient],
      ['{{ optional }}', ambient],
      ['Bearer {{ auth.token | trim }}', null],
    ] as const)(
      'distinguishes blank and unrenderable old credentials (%s)',
      async (value, expected) => {
        const result = await change(
          { headers: { 'X-Gateway-Auth': value }, apiKeyRequired: false },
          {},
          { optional: '', auth: {} },
        );
        expect(result.output).toBe('42');
        expectHeaders({ Authorization: expected });
      },
    );

    it.each([undefined, {}, { Accept: 'application/json' }])(
      'requires replacement credentials unless the caller allows anonymous requests (%j)',
      async (headers) => {
        const blocked = await change({ headers: { [sensitive]: 'old' } }, { headers });
        expect(blocked.error).toContain('API key');
        expect(send).not.toHaveBeenCalled();
        const allowed = await change({ headers: original, apiKeyRequired: false }, { headers });
        expect(allowed.output).toBe('42');
        expectHeaders({
          Authorization: null,
          [sensitive]: null,
          'X-Tenant-Id': headers ? null : 'tenant-a',
        });
      },
    );

    it.each([
      [{ headers: { [sensitive]: 'replacement' } }, null],
      [{ headers: { 'api-key': 'chosen' } }, null],
      [{ headers: { Authorization: 'Bearer selected' } }, 'Bearer selected'],
      [{ apiKey: 'replacement' }, 'Bearer replacement'],
      [{ apiKeyEnvar: 'REPLACEMENT_KEY' }, 'Bearer replacement'],
    ] as const)(
      'uses explicit replacement %j after discarding previous headers',
      async (override, authorization) => {
        const result = await change({ headers: original }, { headers: {}, ...override });
        expect(result.output).toBe('42');
        expectHeaders({
          [sensitive]: null,
          'X-Tenant-Id': null,
          ...('headers' in override ? override.headers : {}),
          Authorization: authorization,
        });
      },
    );

    it('uses ambient auth after removing only ordinary headers', async () => {
      expect(
        (await change({ headers: { Accept: 'application/json' } }, { headers: {} })).output,
      ).toBe('42');
      expectHeaders({ Authorization: ambient });
    });

    const secret = 'offline-url-credential';
    const explicit = ' https://gateway.example/v1?access_token=' + secret + ' ';
    it.each([
      explicit,
      'https://user:' + secret + '@gateway.example/v1',
      gateway + '?api-key=offline%2Durl%2Dcredential',
      gateway + '#access_token=offline%2Durl%2Dcredential',
    ])('filters and redacts credentials inside a rendered URL %s', async (url) => {
      respond = sessionApi({
        'GET /turns': () => failedTurn('Rejected ' + secret),
        'DELETE /': () => apiError(400, 'Cleanup ' + secret),
      });
      const ordinary = { 'X-Organization-Id': gateway + '/orgs/a', Accept: 'application/json' };
      const result = await change(
        { apiKeyRequired: false, headers: { 'X-Tenant-Id': '{{ url }}', ...ordinary } },
        {},
        { url },
      );
      expect(result.error).toContain('Rejected [REDACTED]');
      expect(result.metadata?.cleanupError).toContain('Cleanup [REDACTED]');
      expect(JSON.stringify(result)).not.toContain(secret);
      expectHeaders({ ...ordinary, Authorization: null, 'X-Tenant-Id': null }, 'prompt.example');
    });

    it('sends a credential URL explicitly selected for the destination', async () => {
      await change(
        { headers: { 'X-Tenant-Id': query } },
        { headers: { 'X-Tenant-Id': explicit }, apiKey: 'replacement' },
      );
      expectHeaders({ 'X-Tenant-Id': explicit.trim() }, 'prompt.example');
    });

    it.each(['Authorization', 'X-Custom-Gateway'])(
      'redacts discarded %s echoed in an instruction validation error',
      async (name) => {
        respond = () => apiError(400, 'Invalid instructions: ' + secret);
        const result = await change(
          {
            headers: { [name]: 'Bearer {{ credential }}' },
            agent: { instructions: '{{ credential }}' },
          },
          { headers: {}, apiKeyEnvar: 'REPLACEMENT_KEY' },
          { credential: secret },
        );
        expect(result.error).toContain('Invalid instructions: [REDACTED]');
        expect(result.error).not.toContain(secret);
        expect(await creation()).toMatchObject({ agent: { instructions: secret } });
        expectHeaders({ [name]: null, Authorization: 'Bearer replacement' });
      },
    );

    it.each([
      [{ apiBaseUrl: gateway }, null],
      [{ apiHost: 'api.openai.com' }, ambient],
    ] as const)('preserves ambient-key routing for %j', async (endpoint, authorization) => {
      const instance = keyless({
        apiBaseUrl: gateway,
        apiKeyRequired: false,
        headers: { [sensitive]: 'gateway-credential' },
      });
      expect((await instance.callApi('hi', promptContext(endpoint))).output).toBe('42');
      expectHeaders({ Authorization: authorization, [sensitive]: null });
    });

    it('redacts provider and prompt credentials from one error', async () => {
      respond = () =>
        apiError(
          401,
          'Rejected replacement; provider-key and provider-user:provider-pass are stale',
        );
      const instance = provider({
        apiKey: 'provider-key',
        apiHost: 'provider-user:provider-pass@provider.example',
      });
      const result = await instance.callApi(
        'hi',
        promptContext({ ...target, apiKeyEnvar: 'REPLACEMENT_KEY' }),
      );
      expect(result.error).toContain('HTTP 401');
      expect(result.error).not.toMatch(/replacement|provider-key|provider-user|provider-pass/);
      expectHeaders({ Authorization: 'Bearer replacement' }, 'prompt.example');
    });
  });

  it('redacts the named prompt credential when validation quotes its rejected value', async () => {
    vi.stubEnv('PROMPT_KEY', 'prompt!secret\nsecond!line');
    const result = await keyless({}).callApi('hi', promptContext({ apiKeyEnvar: 'PROMPT_KEY' }));
    expect(result.error).toContain('invalid header value');
    expect(result.error).not.toMatch(/prompt!secret|second!line/);
    expect(send).not.toHaveBeenCalled();
  });

  it('carries the scoped organization and tenant alongside a case-insensitive credential override', async () => {
    vi.stubEnv('OPENAI_ORGANIZATION', 'ambient-org');
    const instance = new OpenAiAgentsApiProvider('', {
      env: { OPENAI_API_KEY: 'scoped-key', OPENAI_ORGANIZATION: 'scoped-org' },
      config: {
        apiBaseUrl: gateway + '/?tenant=one',
        headers: { authorization: 'Bearer header-key' },
      },
    });
    expect((await instance.callApi('hi')).output).toBe('42');
    expectHeaders({ Authorization: 'Bearer header-key', 'OpenAI-Organization': 'scoped-org' });
    for (const { url } of requests()) {
      expect(new URL(url).searchParams.get('tenant')).toBe('one');
    }
  });

  it.each([
    { timeoutMs: 0 },
    { timeoutMs: -1 },
    { pollIntervalMs: NaN },
    { pollIntervalMs: 1.5 },
    { cleanupTimeoutMs: 2_147_483_648 },
    { usageTimeoutMs: -1 },
    { usageTimeoutMs: NaN },
    { usageTimeoutMs: 0.5 },
    { usageTimeoutMs: 2_147_483_648 },
  ])('rejects invalid timer setting %j', (config) => {
    expect(() => provider(config)).toThrow(/integer/);
  });

  it.each([
    [{ timeoutMs: 0 }, 'timeoutMs must be a positive integer'],
    [
      { environment: { type: 'self_hosted' } },
      'environment.type must be "none" or "openai_hosted"',
    ],
  ] as const)(
    'validates %j after merging prompt settings before creating a session',
    async (config, diagnostic) => {
      expect((await provider().callApi('hi', promptContext(config))).error).toContain(diagnostic);
      expect(send).not.toHaveBeenCalled();
    },
  );

  async function runFor(ms: number, config: Config = {}) {
    vi.useFakeTimers({ now: 0 });
    const result = provider(config).callApi('hi');
    await vi.advanceTimersByTimeAsync(ms);
    return result;
  }

  describe('session lifecycle', () => {
    const lostResponse = () => {
      throw new TypeError('connection reset');
    };

    it.each([
      ['connection reset', lostResponse],
      ['HTTP 429', () => apiError(429, 'slow down')],
      ['HTTP 503', () => apiError(503, 'upstream unavailable')],
    ] as const)('never replays a billable creation after %s', async (reason, fail) => {
      let creations = 0;
      respond = sessionApi({
        'POST /agents/sessions': () => (++creations === 1 ? fail() : session),
      });
      const result = await runFor(65_000, { maxRetries: 2 });
      expect(creations).toBe(1);
      expect(result.error).toContain(reason);
      expect(result.output).toBeUndefined();
    });

    it.each(invalidIds)('rejects root turn ID %j before reading its messages', async (id) => {
      respond = sessionApi({ 'GET /turns': () => page([{ ...turn, id }]) });
      const result = await provider({ retainSession: true }).callApi('hi');
      expect(result.error).toContain('turn ID');
      expect(result.output).toBeUndefined();
      expect(result.metadata).toMatchObject({ sessionCancelled: true, sessionDeleted: true });
      expect(requests().some(({ url }) => url.includes('/items'))).toBe(false);
    });

    it.each(invalidIds)('rejects session ID %j without attempting cleanup', async (id) => {
      respond = sessionApi({ 'POST /agents/sessions': () => ({ id, status: 'idle' }) });
      expect((await provider().callApi('hi')).error).toContain('did not return a session ID');
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('waits through an idle session and completed subagent before the root finishes', async () => {
      const child = { ...turn, id: 'turn_child', subagent_id: 'child' };
      const history = [[], [child], [child, turn]];
      respond = sessionApi({ 'GET /turns': () => page(history.shift() ?? [turn]) });
      expect(await runFor(2_000)).toMatchObject({ output: '42', metadata: { turnId: turn.id } });
      expect(history).toHaveLength(0);
    });

    it('continues polling at the configured interval when the session remains busy after root completion', async () => {
      const reads: number[] = [];
      respond = sessionApi({
        'GET /': () => {
          reads.push(Date.now());
          return reads.length === 1 ? { ...session, status: 'in_progress' } : session;
        },
      });
      expect((await runFor(500, { pollIntervalMs: 500 })).output).toBe('42');
      expect(reads[1] - reads[0]).toBe(500);
    });

    it('rejects a refreshed session that failed after root completion', async () => {
      respond = sessionApi({
        'GET /': () => ({
          ...session,
          status: 'failed',
          error: 'Rejected sk-live1234567890abcdefXYZ for test-key',
        }),
      });
      const result = await runFor(1_000);
      expect(result.error).toBe('Agents API session failed: Rejected [REDACTED] for [REDACTED]');
      expect(result.output).toBeUndefined();
      expect(result.metadata).toMatchObject({ sessionCancelled: true, sessionDeleted: true });
    });

    it.each(['failed', 'cancelled'])(
      'rejects a %s root turn even with an idle session',
      async (status) => {
        respond = sessionApi({
          'GET /turns': () => page([{ ...turn, status, error: { message: 'task stopped' } }]),
        });
        const result = await provider().callApi('hi');
        expect(result.error).toContain(`turn ${status}: task stopped`);
        expect(result.output).toBeUndefined();
        expect(result.metadata).toMatchObject({ sessionCancelled: true, sessionDeleted: true });
      },
    );

    it('cancels a required action before retrying deletion until idle even with retention enabled', async () => {
      const events: unknown[] = [];
      let deletes = 0;
      respond = sessionApi({
        'POST /agents/sessions': () => ({
          ...session,
          status: 'requires_action',
          required_actions: [{ type: 'function_call' }],
        }),
        'POST /events': async (request) => {
          events.push(await request.json());
          return events.length === 1 ? lostResponse() : new Response(null, { status: 202 });
        },
        'DELETE /': () => {
          if (events.length < 2) {
            return apiError(400, 'cancel before deletion');
          }
          return ++deletes < 3
            ? apiError(409, 'session must be durably idle')
            : new Response(null, { status: 204 });
        },
      });
      const result = await runFor(10_000, { maxRetries: 1, retainSession: true });
      expect(result.error).toContain('requires client-side actions (function_call)');
      expect(result.metadata).toMatchObject({ sessionCancelled: true, sessionDeleted: true });
      const cancellation = { events: [{ type: 'agent.session.input.cancel' }] };
      expect(events).toEqual([cancellation, cancellation]);
      expect(deletes).toBe(3);
    });

    it('reports a redacted cleanup timeout without cancelling a successful run', async () => {
      respond = sessionApi({ 'DELETE /': () => apiError(409, 'session busy for test-key') });
      const result = await runFor(3_000, { cleanupTimeoutMs: 3_000 });
      expect(result.output).toBe('42');
      expect(result.error).toBeUndefined();
      expect(result.metadata).toMatchObject({
        sessionId: session.id,
        sessionDeleted: false,
        cleanupError: expect.stringMatching(
          /cleanup timed out after 3000ms.*HTTP 409.*session busy for \[REDACTED\]/,
        ),
      });
      expect(JSON.stringify(result)).not.toContain('test-key');
      expect(requests().some(({ url }) => new URL(url).pathname.endsWith('/events'))).toBe(false);
    });

    it('surfaces a permanent cleanup error beside the successful answer', async () => {
      respond = sessionApi({ 'DELETE /': () => apiError(403, 'missing api.agents.write') });
      expect(await provider().callApi('hi')).toMatchObject({
        output: '42',
        metadata: {
          sessionId: session.id,
          sessionDeleted: false,
          cleanupError: expect.stringMatching(/HTTP 403.*missing api.agents.write/),
        },
      });
      expect(requests().filter(({ method }) => method === 'DELETE')).toHaveLength(1);
    });

    it('recovers from transient reads and an already committed deletion', async () => {
      const reads = [lostResponse, () => apiError(502, 'gateway'), () => apiError(503, 'busy')];
      const deletes = [() => apiError(503, 'busy'), lostResponse];
      let alreadyDeleted = false;
      respond = sessionApi({
        'GET /turns': () => reads.shift()?.() ?? page([turn]),
        'DELETE /': () => {
          const fail = deletes.shift();
          if (fail) {
            return fail();
          }
          alreadyDeleted = true;
          return apiError(404, 'session no longer exists');
        },
      });
      expect(await runFor(30_000)).toMatchObject({
        output: '42',
        metadata: { sessionDeleted: true },
      });
      expect(alreadyDeleted).toBe(true);
    });

    it.each([
      ['HTTP 503', () => apiError(503, 'busy')],
      ['connection reset', lostResponse],
    ] as const)('bounds read retries after %s before cleanup', async (reason, fail) => {
      let reads = 0;
      respond = sessionApi({ 'GET /turns': () => (++reads <= 2 ? fail() : page([turn])) });
      const result = await runFor(30_000, { maxRetries: 1 });
      expect(reads).toBe(2);
      expect(result.error).toContain(reason);
      expect(result.metadata).toMatchObject({ sessionCancelled: true, sessionDeleted: true });
    });

    it('creates a fresh retained session even for identical inputs', async () => {
      const instance = provider({ retainSession: true });
      for (const id of ['sess_one', 'sess_two']) {
        respond = sessionApi({}, id);
        expect(await instance.callApi('hi')).toMatchObject({
          cached: false,
          metadata: { sessionId: id },
        });
      }
      expect(requests().filter(({ method }) => method === 'POST')).toHaveLength(2);
      expect(requests().some(({ method }) => method === 'DELETE')).toBe(false);
    });

    it('bounds polling by the overall timeout and releases the session', async () => {
      respond = sessionApi({ 'GET /turns': () => page([]) });
      expect(await runFor(100, { timeoutMs: 100 })).toMatchObject({
        error: 'Agents API request timed out after 100ms',
        metadata: { sessionCancelled: true, sessionDeleted: true },
      });
    });

    it('checks cancellation before creation', async () => {
      const reason = new Error('cancel eval');
      await expect(
        provider().callApi('hi', undefined, { abortSignal: AbortSignal.abort(reason) }),
      ).rejects.toBe(reason);
      expect(send).not.toHaveBeenCalled();
    });

    it('forwards cancellation to an in-flight turn read and independently cancels and deletes the session', async () => {
      const started = createDeferred<AbortSignal>();
      const release = createDeferred<void>();
      respond = sessionApi({
        'GET /turns': async ({ signal }) => {
          started.resolve(signal);
          await release.promise;
          signal.throwIfAborted();
          return page([turn]);
        },
      });
      const controller = new AbortController();
      const reason = new Error('cancel eval');
      const result = provider().callApi('hi', undefined, { abortSignal: controller.signal });
      const signal = await started.promise;
      controller.abort(reason);
      release.resolve();
      await expect(result).rejects.toBe(reason);
      expect(signal.reason).toBe(reason);
      const [cancel, deletion] = requests().slice(-2);
      expect(new URL(cancel.url).pathname).toMatch(/\/sess_test\/events$/);
      expect(deletion.method).toBe('DELETE');
      expect(cancel.signal.aborted).toBe(false);
      expect(deletion.signal.aborted).toBe(false);
    });

    it('finishes a conflicted deletion before propagating mid-cleanup cancellation', async () => {
      vi.useFakeTimers();
      const started = createDeferred<void>();
      let deletes = 0;
      respond = sessionApi({
        'DELETE /': () => {
          started.resolve();
          return ++deletes < 3
            ? apiError(409, 'session must be durably idle')
            : new Response(null, { status: 204 });
        },
      });
      const controller = new AbortController();
      const reason = new Error('cancel eval');
      const pending = provider().callApi('hi', undefined, { abortSignal: controller.signal });
      const rejected = expect(pending).rejects.toBe(reason);
      await started.promise;
      controller.abort(reason);
      await vi.advanceTimersByTimeAsync(3_000);
      await rejected;
      expect(deletes).toBe(3);
    });
  });

  // Lists default to descending order. A cursor is the last item the server returned.
  function history(items: { id: string }[], count = 1): Reply {
    return ({ url }) => {
      const { searchParams } = new URL(url);
      const ordered = searchParams.get('order') === 'asc' ? items : [...items].reverse();
      const after = searchParams.get('after');
      const start = ordered.findIndex((item) => item.id === after) + 1;
      if (after && !start) {
        return apiError(400, 'unknown cursor');
      }
      const data = ordered.slice(start, start + count);
      return page(data, start + count < ordered.length, data.at(-1)?.id);
    };
  }
  const childId = ({ url }: Request) =>
    decodeURIComponent(new URL(url).pathname.split('/').at(-2)!);
  const childSession = {
    'GET /': () => ({ ...session, agent: multiAgent }),
    'GET /subagents': history([{ id: 'child/a' }, { id: 'child_b' }]),
  };

  describe('history and output', () => {
    it('scores completed root answers in chronological order across pages', async () => {
      const child = { ...turn, id: 'turn_child', subagent_id: 'child' };
      const items = [
        { ...message, id: 'other', turn_id: child.id },
        { ...message, id: 'progress', phase: 'commentary' },
        { ...message, id: 'partial', status: 'incomplete' },
        { ...message, id: 'fallback', phase: null },
        {
          ...message,
          id: 'answer/one&two',
          content: [
            { type: 'output_text', text: 'First' },
            { type: 'output_text', text: 'Second' },
          ],
        },
        message,
      ];
      respond = sessionApi({ 'GET /turns': history([child, turn]), 'GET /items': history(items) });
      expect(await provider().callApi('hi')).toMatchObject({
        output: 'First\nSecond\n42',
        metadata: { turnId: turn.id },
      });
    });

    it.each([
      ['final_answer', ''],
      [null, '42'],
    ])('preserves assistant text when phase is %s', async (phase, text) => {
      respond = sessionApi({
        'GET /items': () =>
          page([
            {
              ...message,
              id: 'input',
              phase: null,
              role: 'user',
              content: [{ type: 'input_text', text: 'hi' }],
            },
            { ...message, phase: 'commentary' },
            { ...message, id: 'answer', phase, content: [{ type: 'output_text', text }] },
          ]),
      });
      const result = await provider().callApi('hi');
      expect(result.output).toBe(text);
      expect(result.error).toBeUndefined();
    });

    it.each([{ phase: 'commentary' }, { content: [{ type: 'output_text' }] }])(
      'rejects a completed turn without final text (%j)',
      async (override) => {
        respond = sessionApi({ 'GET /items': () => page([{ ...message, ...override }]) });
        expect((await provider().callApi('hi')).error).toContain(
          'without a final assistant answer',
        );
      },
    );

    it.each([
      [{ data: null }, 'invalid list response'],
      [page([turn], true), 'invalid pagination cursor'],
      [page([turn], true, 'same'), 'invalid pagination cursor'],
    ] as const)(
      'rejects unusable history %j before scoring a partial result',
      async (response, reason) => {
        respond = sessionApi({ 'GET /turns': () => response });
        const result = await provider().callApi('hi');
        expect(result.error).toContain(reason);
        expect(result.output).toBeUndefined();
        expect(result.metadata?.sessionDeleted).toBe(true);
      },
    );

    it('charges retained items and bytes once when polls replace the same snapshot', async () => {
      let polls = 0;
      const failedChildren = Array.from({ length: 99 }, (_, i) => ({
        id: 'turn_' + i,
        subagent_id: 'child_' + i,
        status: 'failed',
        error: { message: 'x'.repeat(1700) },
      }));
      respond = sessionApi({
        'GET /turns': () =>
          page([
            { ...turn, status: ++polls >= 101 ? 'completed' : 'in_progress' },
            ...failedChildren,
          ]),
      });
      expect((await runFor(1_000, { pollIntervalMs: 10 })).output).toBe('42');
      expect(polls).toBe(101);
    });

    it.each(['items', 'pages'])(
      'bounds %s across subagent histories and resets the budget for the next session',
      async (limit) => {
        const agents = Array.from({ length: 11 }, (_, i) => ({ id: 'child_' + i }));
        // Each history fits the per-list limits. Together they exceed the session limit.
        const childItems =
          limit === 'items'
            ? Array.from({ length: 1000 }, (_, i) => ({
                id: 'tool_' + i,
                type: 'command_execution',
              }))
            : Array.from({ length: 99 }, (_, i) => ({
                id: 'tool_' + i,
                type: 'command_execution',
              }));
        respond = sessionApi({
          ...childSession,
          'GET /subagents': () => page(agents),
          'GET /subagents/:id/items': history(childItems, limit === 'items' ? 100 : 1),
        });
        const instance = provider();
        expect(await instance.callApi('hi')).toMatchObject({
          output: '42',
          metadata: {
            subagentToolCallsUnavailable: true,
            usageMayExcludeSubagents: true,
            sessionDeleted: true,
          },
        });
        if (limit === 'pages') {
          expect(
            requests().filter(({ url }) =>
              /\/(turns|items|subagents)$/.test(new URL(url).pathname),
            ),
          ).toHaveLength(1000);
        }
        // The second session needs enough items to exceed any remaining budget.
        respond = sessionApi({ 'GET /items': history([...childItems, message], 100) });
        expect((await instance.callApi('hi')).output).toBe('42');
      },
    );

    it('bounds the pages in a single list even if each cursor advances', async () => {
      let pages = 0;
      respond = sessionApi({ 'GET /turns': () => page([turn], ++pages <= 100, 'cursor_' + pages) });
      const result = await provider().callApi('hi');
      expect(result.error).toContain('pagination limit');
      expect(result.metadata?.sessionDeleted).toBe(true);
      expect(pages).toBe(100);
    });

    it('caps items from an oversized page before scoring the answer', async () => {
      respond = sessionApi({ 'GET /turns': () => page(Array(10_001).fill(turn)) });
      expect(await provider().callApi('hi')).toMatchObject({
        error: expect.stringContaining('10000 items'),
        metadata: { sessionDeleted: true },
      });
    });

    it('caps retained bytes even when individual responses fit', async () => {
      const payload = 'x'.repeat(9 * 1024 * 1024);
      const items = [
        { ...message, id: 'one', payload },
        { ...message, id: 'two', payload },
      ];
      respond = sessionApi({ 'GET /items': history(items) });
      expect((await provider().callApi('hi')).error).toContain('pagination limit');
    });
  });

  function stall({ signal }: Request) {
    return new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }

  describe('published artifacts', () => {
    const path = '/workspace/outputs/report.bin';
    const artifact = {
      id: 'art_test',
      session_id: session.id,
      turn_id: turn.id,
      path,
      size_bytes: 7,
    };
    const endpoint = '/artifacts/art_test/content';
    const config = { artifactPaths: [path] };
    const contentReads = () => requests().filter(({ url }) => url.endsWith('/content'));

    function artifactApi(routes: Record<string, Reply> = {}) {
      respond = sessionApi({
        'GET /artifacts': () => page([artifact]),
        ['GET ' + endpoint]: () => new Response('example'),
        ...routes,
      });
    }

    async function checkStatus(status: string) {
      const result = await provider(config).callApi('hi');
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({
        output: '42',
        metadata: { sessionDeleted: true, artifacts: [{ path, status }] },
      });
      expect(JSON.stringify(result)).not.toContain('sensitive backend detail');
    }

    it.each([
      { paths: [path, path] },
      { paths: ['/workspace/outputs/../secret'] },
      { paths: ['relative.bin'] },
      { paths: Array.from({ length: 9 }, (_, i) => `/workspace/outputs/${i}.bin`) },
    ])('rejects invalid artifact paths: $paths', ({ paths }) => {
      expect(() => provider({ artifactPaths: paths })).toThrow('artifactPaths');
      expect(send).not.toHaveBeenCalled();
    });

    it.each([
      { paths: ['{{unknown}}'] },
      { paths: ['/workspace/outputs/{{unknown}}.bin'] },
      { paths: ['{{traversal}}'] },
      { paths: ['{{first}}', '{{second}}'] },
    ])('rejects invalid rendered paths: $paths', async ({ paths }) => {
      const result = await provider(config).callApi(
        'hi',
        promptContext(
          { artifactPaths: paths },
          { traversal: '/workspace/outputs/../secret', first: path, second: path },
        ),
      );
      expect(result.error).toContain('artifactPaths');
      expect(send).not.toHaveBeenCalled();
    });

    it('does not collect artifacts unless configured', async () => {
      const result = await provider().callApi('hi');
      expect(result.metadata).not.toHaveProperty('artifacts');
      expect(requests().some(({ url }) => url.includes('/artifacts'))).toBe(false);
    });

    it('hashes only requested root-turn bytes and follows implicit artifact cursors', async () => {
      const missing = '/workspace/outputs/missing.bin';
      const bytes = Uint8Array.from([0, 128, 255, 97, 114, 116, 10]);
      const cursors: (string | null)[] = [];
      artifactApi({
        'GET /artifacts': ({ url }) => {
          const after = new URL(url).searchParams.get('after');
          cursors.push(after);
          return after
            ? page([
                artifact,
                { ...artifact, id: 'art_other', path: missing, turn_id: 'turn_child' },
              ])
            : {
                data: [
                  { ...artifact, id: 'art_foreign', session_id: 'sess_other' },
                  { ...artifact, id: 'art_child', turn_id: 'turn_child' },
                ],
                has_more: true,
              };
        },
        ['GET ' + endpoint]: () => new Response(bytes),
      });
      const agent = new OpenAiAgentsApiProvider('', {
        env: { OPENAI_API_KEY: 'provider-scoped-key' },
        config: {
          apiBaseUrl: 'https://gateway.example/v1',
          artifactPaths: ['{{outputPath}}', missing],
        },
      });
      const result = await agent.callApi('hi', promptContext({}, { outputPath: path }));
      expect(result.error).toBeUndefined();
      expect(result.metadata?.artifacts).toEqual([
        {
          path,
          status: 'available',
          sizeBytes: bytes.length,
          sha256: '7b16924509e220adba59ed291ae37641a335bb3ae7e619afc868c1e65f72cb6e',
        },
        { path: missing, status: 'missing' },
      ]);
      expect(cursors).toEqual([null, 'art_child']);
      expect(contentReads()).toHaveLength(1);
      expectHeaders({ authorization: 'Bearer provider-scoped-key' }, 'gateway.example');
      expect(requests().at(-1)?.method).toBe('DELETE');
      expect(result.metadata?.sessionDeleted).toBe(true);
      expect(JSON.stringify(result)).not.toContain('provider-scoped-key');
    });

    it('starts downloads before optional history and accounting consume the session deadline', async () => {
      const id = 'artifact.release-1/β?rev=2';
      const uri = '/artifacts/' + encodeURIComponent(id) + '/content';
      artifactApi({
        ...missingUsage,
        'GET /items': () =>
          page([message, { id: 'child', type: 'create_subagent_call', turn_id: turn.id }]),
        'GET /subagents': () => page([{ id: 'child' }]),
        'GET /subagents/:id/items': stall,
        'GET /artifacts': () => page([{ ...artifact, id }]),
        ['GET ' + uri]: () => new Response('example'),
      });
      const result = await runFor(25, { ...config, timeoutMs: 25 });
      expect(result).toMatchObject({
        output: '42',
        metadata: {
          sessionDeleted: true,
          subagentToolCallsUnavailable: true,
          usageUnavailable: true,
          artifacts: [
            {
              path,
              status: 'available',
              sizeBytes: 7,
              sha256: '50d858e0985ecc7f60418aaf0cc5ab587f42c2570a884095a9e8ccacd0f6545c',
            },
          ],
        },
      });
      const paths = requests().map(({ url }) => new URL(url).pathname);
      expect(paths.findIndex((p) => p.endsWith('/artifacts'))).toBeLessThan(
        paths.findIndex((p) => p.endsWith('/turns/turn_test')),
      );
      expect(contentReads()[0]).toMatchObject({
        url: expect.stringContaining(uri),
        redirect: 'manual',
      });
      expect(requests().at(-1)?.method).toBe('DELETE');
    });

    it('keeps the answer when the session deadline interrupts a download', async () => {
      artifactApi({ ['GET ' + endpoint]: stall });
      expect(await runFor(25, { ...config, timeoutMs: 25 })).toMatchObject({
        output: '42',
        metadata: { sessionDeleted: true, artifacts: [{ path, status: 'unavailable' }] },
      });
    });

    it.each([
      { data: [] },
      { data: [], has_more: true, last_id: 123 },
      { data: [], has_more: true },
      { data: [{ ...artifact, id: ' ' }], has_more: true },
      { data: [{ ...artifact, id: undefined }], has_more: true, last_id: 'art_other' },
      { data: [artifact], has_more: true, last_id: ' ' },
      { data: [artifact], has_more: true, last_id: 'art_other' },
      page([null]),
      page([{ ...artifact, id: '..' }]),
      page([{ ...artifact, size_bytes: 1024 * 1024 + 1 }]),
      page([{ ...artifact, session_id: undefined }]),
      page([{ ...artifact, path: undefined }]),
      page([{ ...artifact, turn_id: undefined }]),
      page([{ ...artifact, path: 'other' }]),
      page([artifact, { ...artifact, id: 'duplicate_path' }]),
      page([artifact, { ...artifact, session_id: undefined }]),
      page([artifact, { ...artifact, path: '/workspace/outputs/other' }]),
    ])('rejects malformed or ambiguous listings before download: %j', async (listing) => {
      const list = vi.fn(() => listing);
      artifactApi({ 'GET /artifacts': list });
      await checkStatus('unavailable');
      expect(list).toHaveBeenCalledOnce();
      expect(contentReads()).toHaveLength(0);
    });

    it.each([
      { path: '/workspace/outputs/other', session_id: undefined },
      { path: undefined, session_id: 'sess_other' },
    ])('ignores evidence that belongs elsewhere: %j', async (foreign) => {
      artifactApi({ 'GET /artifacts': () => page([{ ...artifact, ...foreign }]) });
      await checkStatus('missing');
      expect(contentReads()).toHaveLength(0);
    });

    it.each(['cursor', 'id'])('rejects a repeated %s across pages', async (field) => {
      const cursors: (string | null)[] = [];
      artifactApi({
        'GET /artifacts': ({ url }) => {
          const after = new URL(url).searchParams.get('after');
          cursors.push(after);
          return field === 'id' && after
            ? page([{ ...artifact, path: '/workspace/outputs/other' }])
            : { data: [artifact], has_more: true };
        },
      });
      await checkStatus('unavailable');
      expect(cursors).toEqual([null, artifact.id]);
      expect(contentReads()).toHaveLength(0);
    });

    it.each(['/artifacts', endpoint])('redacts errors from %s', async (route) => {
      artifactApi({ ['GET ' + route]: () => apiError(403, 'sensitive backend detail') });
      await checkStatus('unavailable');
    });

    it.each([
      () => new Response('short'),
      () => new Response('example', { headers: { 'Content-Range': 'bytes 0-6/42' } }),
      () => new Response('example', { status: 206, headers: { 'Content-Range': 'bytes 0-6/42' } }),
      () => new Response(null, { status: 302, headers: { Location: '/artifacts/other/content' } }),
    ])('rejects incomplete or redirected files', async (response) => {
      artifactApi({ ['GET ' + endpoint]: response });
      await checkStatus('unavailable');
    });

    it('cancels downloads larger than the published file', async () => {
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(256 * 1024));
        },
        cancel,
      });
      artifactApi({ ['GET ' + endpoint]: () => new Response(body) });
      await checkStatus('unavailable');
      expect(cancel).toHaveBeenCalledOnce();
    });
  });

  describe('usage and pricing', () => {
    it.each([0, 25])(
      'accepts totals after %i ms and cancels one stalled fallback',
      async (delay) => {
        let reads = 0;
        const fallback = vi.fn(stall);
        respond = sessionApi({
          ...missingUsage,
          'GET /': () => (++reads > 1 && Date.now() >= delay ? { usage } : missingUsage['GET /']()),
          'GET /turns/turn_test': fallback,
        });
        const result = await runFor(100, { usageTimeoutMs: 100, pollIntervalMs: delay || 500 });
        expect(fallback).toHaveBeenCalledTimes(1);
        expect(fallback.mock.calls[0][0].signal.aborted).toBe(true);
        expect(result).toMatchObject({
          output: '42',
          tokenUsage: expectedUsage,
          metadata: { model: session.agent.model, sessionDeleted: true },
        });
      },
    );

    it.each(['session', 'turn'])('ignores empty optional %s reads', async (resource) => {
      let reads = 0;
      const empty = vi.fn(() => new Response(null, { status: resource === 'turn' ? 204 : 200 }));
      respond = sessionApi({
        'GET /': () => (++reads > 1 && resource === 'session' ? empty() : missingUsage['GET /']()),
        'GET /turns/turn_test': () => (resource === 'turn' ? empty() : turn),
      });
      const result = await runFor(25, { usageTimeoutMs: 25 });
      expect(empty).toHaveBeenCalled();
      expect(result).toMatchObject({
        output: '42',
        tokenUsage: expectedUsage,
        metadata: { sessionDeleted: true },
      });
      expect(result.metadata).not.toHaveProperty('sessionCancelled');
    });

    it('waits for an outstanding fallback if the session read fails', async () => {
      vi.useFakeTimers();
      let reads = 0;
      const fallback = createDeferred<typeof turn>();
      respond = sessionApi({
        ...missingUsage,
        'GET /': () => (++reads > 1 ? apiError(403, 'unavailable') : missingUsage['GET /']()),
        'GET /turns/turn_test': () => fallback.promise,
      });
      const pending = provider().callApi('hi');
      await vi.advanceTimersByTimeAsync(0);
      fallback.resolve(turn);
      await expect(pending).resolves.toMatchObject({
        output: '42',
        tokenUsage: expectedUsage,
        metadata: { sessionDeleted: true },
      });
    });

    it.each(['deadline', 'cancellation'])(
      'interrupts a stalled session poll on %s',
      async (reason) => {
        vi.useFakeTimers();
        let reads = 0;
        const poll = vi.fn(stall);
        respond = sessionApi({
          ...missingUsage,
          'GET /': (request) => (++reads > 1 ? poll(request) : missingUsage['GET /']()),
          'GET /turns/turn_test': () => turn,
        });
        const controller = new AbortController();
        const pending = provider({ usageTimeoutMs: 25 }).callApi('hi', undefined, {
          abortSignal: controller.signal,
        });
        await vi.advanceTimersByTimeAsync(5);
        expect(poll).toHaveBeenCalledOnce();
        if (reason === 'cancellation') {
          const rejected = expect(pending).rejects.toThrow('cancel eval');
          controller.abort(new Error('cancel eval'));
          await rejected;
        } else {
          await vi.advanceTimersByTimeAsync(20);
          expect(await pending).toMatchObject({
            output: '42',
            tokenUsage: expectedUsage,
            metadata: { sessionDeleted: true },
          });
        }
        expect(poll.mock.calls[0][0].signal.aborted).toBe(true);
        expect(requests().at(-1)).toMatchObject({ method: 'DELETE', signal: { aborted: false } });
      },
    );

    it('waits for session usage despite a failed root read, then prices the reported model and tier', async () => {
      const sessionUsage = { ...usage, input_tokens: 110, total_tokens: 130 };
      let deletedAt = 0;
      respond = sessionApi({
        ...missingUsage,
        'GET /turns/turn_test': () =>
          Date.now() === 1000 ? apiError(403, 'turn unavailable') : turn,
        'GET /': () => ({
          ...session,
          agent:
            Date.now() >= 2_000
              ? { ...session.agent, service_tier: 'priority' }
              : { model: 'gpt-5.6' },
          usage: Date.now() >= 2_000 ? sessionUsage : null,
        }),
        'DELETE /': () => {
          deletedAt = Date.now();
          return new Response(null, { status: 204 });
        },
      });
      const result = await runFor(2_000, { agent: { model: 'gpt-5.6', service_tier: 'default' } });
      expect(result.tokenUsage).toEqual({ ...expectedUsage, prompt: 110, total: 130 });
      expect(result.metadata).toMatchObject({ model: 'gpt-6-astra', sessionDeleted: true });
      expect(result.metadata).not.toHaveProperty('usageUnavailable');
      expect(result.cost).toBeCloseTo(0.00348, 10);
      expect(deletedAt).toBeGreaterThanOrEqual(2_000);
    });

    it.each([
      [undefined, undefined],
      [7, 0.0016575],
    ])('handles cache writes in Astra pricing (%s)', async (cacheWriteTokens, cost) => {
      respond = sessionApi({
        'GET /': () => ({
          ...session,
          usage: {
            ...usage,
            input_tokens_details: { cached_tokens: 40, cache_write_tokens: cacheWriteTokens },
          },
        }),
      });
      const result = await provider().callApi('hi');
      expect(result.output).toBe('42');
      expect(result.tokenUsage).toEqual(expectedUsage);
      if (cost === undefined) {
        expect(result.cost).toBeUndefined();
      } else {
        expect(result.cost).toBeCloseTo(cost, 10);
      }
    });

    it.each([
      { model: 'gpt-6.2-sol', started: '2027-03-01T07:59:59Z', expected: 0.000972 },
      { model: 'gpt-6.2-astra', started: '2027-03-01T08:00:00Z', expected: 0.007776 },
    ])(
      'prices $model Ultrafast using the root turn start',
      async ({ model, started, expected }) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2027-03-02T00:00:00Z'));
        const agent = { model, service_tier: 'ultrafast', reasoning: { effort: 'high' } } as const;
        respond = sessionApi({
          'POST /agents/sessions': () => ({ ...session, agent }),
          'GET /': () => ({ ...session, agent }),
          'GET /turns': () =>
            page([
              {
                ...turn,
                created_at: Date.parse('2027-03-01T07:00:00Z') / 1000,
                started_at: Date.parse(started) / 1000,
              },
            ]),
        });
        const result = await provider({ agent }).callApi('hi');
        expect((await creation()).agent).toEqual(agent);
        expect(result.output).toBe('42');
        expect(result.cost).toBeCloseTo(expected, 10);
      },
    );

    it('uses the configured tier when the final session omits it', async () => {
      const result = await provider({ agent: { service_tier: 'priority' } }).callApi('hi');
      expect(result.cost).toBeCloseTo(0.00328, 10);
    });

    it.each([
      ['input_tokens', -1],
      ['output_tokens', 0.5],
      ['total_tokens', Number.MAX_SAFE_INTEGER + 1],
      ['cached_tokens', '20'],
      ['reasoning_tokens', -1],
    ] as const)('rejects %s = %j in session and root usage', async (field, count) => {
      const invalid = usageWith(field, count);
      const instance = provider({ usageTimeoutMs: 0 });
      const malformedSession = { 'GET /': () => ({ ...session, usage: invalid }) };
      respond = sessionApi(malformedSession);
      const fallback = await instance.callApi('hi');
      expect(fallback.tokenUsage).toEqual(expectedUsage);
      expect(fallback.cost).toBeCloseTo(0.00164, 10);
      respond = sessionApi({
        ...malformedSession,
        'GET /turns': () => page([{ ...turn, usage: invalid }]),
      });
      const unavailable = await instance.callApi('hi');
      expect(unavailable).toMatchObject({ output: '42', metadata: { usageUnavailable: true } });
      expect(unavailable.tokenUsage).toBeUndefined();
      expect(unavailable.cost).toBeUndefined();
    });

    it('preserves zero and the largest safe count while omitting null details', async () => {
      respond = sessionApi({
        'GET /': () => ({
          ...session,
          usage: {
            input_tokens: 0,
            output_tokens: Number.MAX_SAFE_INTEGER,
            total_tokens: Number.MAX_SAFE_INTEGER,
            input_tokens_details: { cached_tokens: null },
            output_tokens_details: { reasoning_tokens: null },
          },
        }),
      });
      expect((await provider({ usageTimeoutMs: 0 }).callApi('hi')).tokenUsage).toEqual({
        prompt: 0,
        completion: Number.MAX_SAFE_INTEGER,
        total: Number.MAX_SAFE_INTEGER,
        completionDetails: {},
      });
    });

    it.each([{ usageTimeoutMs: 0 }, { usageTimeoutMs: 2_000 }, { timeoutMs: 1_500 }])(
      'returns the answer when %j expires before usage arrives',
      async (config) => {
        respond = sessionApi(missingUsage);
        const result = await runFor(config.usageTimeoutMs ?? config.timeoutMs, config);
        expect(result).toMatchObject({
          output: '42',
          metadata: { usageUnavailable: true, sessionDeleted: true },
        });
        expect(result.error).toBeUndefined();
        expect(result.tokenUsage).toBeUndefined();
        expect(result.cost).toBeUndefined();
        if (config.usageTimeoutMs === 0) {
          expect(
            requests().filter(({ url, method }) => method === 'GET' && url.endsWith('/sess_test')),
          ).toHaveLength(1);
          expect(
            requests().some(({ url }) => new URL(url).pathname.endsWith('/turns/turn_test')),
          ).toBe(false);
        }
      },
    );

    it.each([
      [false, 120],
      [true, 920],
    ] as const)(
      'waits past the root grace period for aggregate usage only with subagents (%s)',
      async (enabled, total) => {
        const root = { ...turn, id: 'root/one' };
        respond = sessionApi(
          {
            'GET /turns': () => page([{ ...root, usage: null }]),
            'GET /items': () => page([{ ...message, turn_id: root.id }]),
            'GET /turns/root%2Fone': () => root,
            'GET /': () => ({
              ...session,
              agent: { ...session.agent, multi_agent: { enabled } },
              usage: Date.now() >= 7000 ? { ...usage, input_tokens: 900, total_tokens: 920 } : null,
            }),
          },
          'session/one',
        );
        const result = await runFor(8_000);
        expect(result.tokenUsage).toEqual({ ...expectedUsage, prompt: total - 20, total });
        expect(result.metadata).toMatchObject({
          sessionId: 'session/one',
          turnId: root.id,
          sessionDeleted: true,
        });
        expect(result.metadata).not.toHaveProperty('usageFromRootTurn');
        expect(result.metadata).not.toHaveProperty('usageUnavailable');
        if (enabled) {
          expect(result.cost).toBeUndefined();
          expect(result.metadata?.costScope).toBe('unavailable for aggregate subagent usage');
        }
      },
    );

    it('marks root usage when aggregate usage remains malformed at the deadline', async () => {
      let deletedAt = 0;
      respond = sessionApi({
        'GET /': () => ({ ...session, agent: multiAgent, usage: {} }),
        'DELETE /': () => {
          deletedAt = Date.now();
          return new Response(null, { status: 204 });
        },
      });
      const result = await runFor(8_000, { usageTimeoutMs: 8_000 });
      expect(result.tokenUsage).toEqual(expectedUsage);
      expect(result.metadata).toMatchObject({ usageFromRootTurn: true, sessionDeleted: true });
      expect(result.metadata).not.toHaveProperty('usageUnavailable');
      expect(result.cost).toBeUndefined();
      expect(deletedAt).toBe(8_000);
    });

    it('releases a retained session on cancellation while waiting for usage', async () => {
      vi.useFakeTimers();
      respond = sessionApi(missingUsage);
      const controller = new AbortController();
      const reason = new Error('cancel eval');
      const pending = provider({ retainSession: true }).callApi('hi', undefined, {
        abortSignal: controller.signal,
      });
      const rejected = expect(pending).rejects.toBe(reason);
      await vi.advanceTimersByTimeAsync(500);
      controller.abort(reason);
      await rejected;
      expect(requests().at(-1)?.method).toBe('DELETE');
    });
  });

  describe('subagent metadata', () => {
    const createCall = {
      id: 'call_create',
      type: 'create_subagent_call',
      turn_id: turn.id,
      status: 'completed',
    };
    const createSummary = {
      id: 'call_create',
      type: 'create_subagent_call',
      turnId: turn.id,
      status: 'completed',
    };
    const workerTurn = (id: string, child: string, input: number, output: number) => ({
      ...turn,
      id,
      subagent_id: child,
      usage: {
        input_tokens: input,
        input_tokens_details: { cached_tokens: 10 },
        output_tokens: output,
        output_tokens_details: { reasoning_tokens: 3 },
        total_tokens: input + output,
      },
    });

    it('reads observed subagents across pages, reporting their tools and usage separately from the root answer', async () => {
      const first = workerTurn('turn_a1', 'child/a', 100, 10);
      const second = workerTurn('turn_a2', 'child/a', 200, 20);
      const third = workerTurn('turn_b1', 'child_b', 300, 30);
      const mcp = {
        id: 'call_mcp',
        type: 'mcp_call',
        name: 'list_mcp_resources',
        status: 'completed',
        turn_id: first.id,
        arguments: 'private',
      };
      const command = {
        id: 'call_cmd',
        type: 'command_execution',
        status: 'failed',
        turn_id: third.id,
      };
      const childMessage = {
        ...message,
        turn_id: second.id,
        content: [{ type: 'output_text', text: '99' }],
      };
      respond = sessionApi({
        ...childSession,
        'GET /': () => ({
          ...session,
          agent: { ...session.agent, multi_agent: { enabled: false } },
        }),
        'GET /items': () =>
          page([
            createCall,
            {
              id: 'call_wait',
              type: 'wait_for_subagents_call',
              turn_id: turn.id,
              status: 'completed',
            },
            message,
            {
              type: 'agent_message',
              turn_id: turn.id,
              sender_agent_id: first.subagent_id,
              content: '99',
            },
          ]),
        'GET /subagents/:id/turns': (req) =>
          childId(req) === first.subagent_id ? history([first, second])(req) : page([third]),
        'GET /subagents/:id/items': (req) =>
          childId(req) === first.subagent_id ? history([childMessage, mcp])(req) : page([command]),
      });
      const result = await provider().callApi('hi');
      expect(result.output).toBe('42');
      expect(result.tokenUsage).toEqual(expectedUsage);
      expect(result.cost).toBeUndefined();
      expect(result.metadata).toMatchObject({
        turnId: turn.id,
        sessionDeleted: true,
        costScope: 'unavailable for aggregate subagent usage',
        usageMayExcludeSubagents: true,
        subagentUsage: {
          prompt: 600,
          completion: 60,
          total: 660,
          cached: 30,
          completionDetails: { reasoning: 9 },
        },
      });
      expect(result.metadata).not.toHaveProperty('usageFromRootTurn');
      expect(result.metadata).not.toHaveProperty('subagentToolCallsUnavailable');
      expect(result.metadata?.toolCalls).toEqual([
        createSummary,
        { id: 'call_wait', type: 'wait_for_subagents_call', status: 'completed', turnId: turn.id },
        {
          id: 'call_mcp',
          type: 'mcp_call',
          name: 'list_mcp_resources',
          status: 'completed',
          turnId: first.id,
        },
        { id: 'call_cmd', type: 'command_execution', status: 'failed', turnId: third.id },
      ]);
    });

    it.each(usageCountFields)(
      'omits subagent usage when the sum of %s overflows',
      async (field) => {
        const zero = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
        respond = sessionApi({
          ...childSession,
          'GET /subagents/:id/turns': (req) => {
            const id = childId(req);
            return page([
              {
                ...turn,
                subagent_id: id,
                usage: usageWith(field, id === 'child/a' ? Number.MAX_SAFE_INTEGER : 1, zero),
              },
            ]);
          },
        });
        const result = await provider().callApi('hi');
        expect(result.tokenUsage).toEqual(expectedUsage);
        expect(result.metadata?.usageMayExcludeSubagents).toBe(true);
        expect(result.metadata).not.toHaveProperty('subagentUsage');
      },
    );

    it.each(invalidIds)('skips history and usage requests for subagent ID %j', async (id) => {
      respond = sessionApi({
        'GET /items': () => page([createCall, message]),
        'GET /subagents': () => page([{ id }]),
      });
      const result = await provider().callApi('hi');
      expect(result).toMatchObject({
        output: '42',
        metadata: {
          subagentToolCallsUnavailable: true,
          usageMayExcludeSubagents: true,
          sessionDeleted: true,
        },
      });
      expect(
        requests().filter(({ url }) => /\/(items|turns)$/.test(new URL(url).pathname)),
      ).toHaveLength(2);
    });

    const denied = () => apiError(403, 'missing api.agents.read');
    it('keeps root tools and marks missing worker tools and usage on a subagent list denial', async () => {
      respond = sessionApi({
        'GET /items': () => page([createCall, message]),
        'GET /subagents': denied,
      });
      const result = await provider().callApi('hi');
      expect(result).toMatchObject({
        output: '42',
        metadata: {
          toolCalls: [createSummary],
          subagentToolCallsUnavailable: true,
          usageMayExcludeSubagents: true,
          sessionDeleted: true,
        },
      });
      expect(result.error).toBeUndefined();
      expect(result.metadata).not.toHaveProperty('subagentUsage');
    });

    it.each([
      ['a failed read', denied],
      ['a missing count', () => page([{ ...turn, usage: null }])],
    ] as const)('discards a partial subagent usage total after %s', async (_, fail) => {
      respond = sessionApi({
        ...childSession,
        'GET /subagents/:id/turns': (req) => (childId(req) === 'child/a' ? page([turn]) : fail()),
      });
      const result = await provider().callApi('hi');
      expect(result).toMatchObject({
        output: '42',
        tokenUsage: expectedUsage,
        metadata: { usageMayExcludeSubagents: true, sessionDeleted: true },
      });
      expect(result.metadata).not.toHaveProperty('subagentUsage');
      expect(result.metadata).not.toHaveProperty('subagentToolCallsUnavailable');
    });

    it.each(['items', 'turns'])(
      'releases the session on cancellation while reading subagent %s',
      async (resource) => {
        const controller = new AbortController();
        const reason = new Error('cancel eval');
        respond = sessionApi({
          ...childSession,
          [`GET /subagents/:id/${resource}`]: () => {
            controller.abort(reason);
            return denied();
          },
        });
        await expect(
          provider({ retainSession: true }).callApi('hi', undefined, {
            abortSignal: controller.signal,
          }),
        ).rejects.toBe(reason);
        expect(requests().at(-1)?.method).toBe('DELETE');
      },
    );
  });

  describe('diagnostics', () => {
    it('redacts inline and nested credentials while preserving useful HTTP diagnostics', async () => {
      const secrets = [
        'test-key',
        'opaque-tenant',
        'nested-token',
        'opaquegateway7294',
        'auth-supersecretvalue123',
      ];
      respond = () =>
        apiError(
          400,
          'Invalid environment for ' +
            secrets.join(' ') +
            ', type application/json, user promptfoo-eval',
        );
      const result = await provider({
        headers: { 'X-Tenant': 'opaque-tenant', 'User-Agent': 'promptfoo-eval' },
        agent: {
          tools: [
            {
              type: 'mcp',
              server_url: 'https://mcp.example/auth/opaquegateway7294',
              headers: {
                'X-Outer': { 'X-Inner': 'nested-token' },
                'Content-Type': 'application/json',
              },
            },
            { type: 'mcp', server_url: 'https://mcp.example/auth-supersecretvalue123' },
          ],
        },
      }).callApi('hi');
      for (const secret of secrets) {
        expect(result.error).not.toContain(secret);
      }
      expect(result.error).toMatch(
        /400.*Invalid environment.*REDACTED.*application.json.*promptfoo-eval/,
      );
    });

    it('protects MCP credentials echoed in failed turns without replacing single digits', async () => {
      const detail =
        'MCP rejected Authorization: Bearer nested-token (nested-token), subscription-secret and query-secret for req_1a2b at index 1';
      respond = sessionApi({ 'GET /turns': () => failedTurn(detail) });
      const result = await provider({
        headers: { 'x-api-key': '1' },
        agent: {
          tools: [
            {
              type: 'mcp',
              server_url: 'https://mcp.example/sse?key=query-secret',
              headers: {
                Authorization: 'Bearer nested-token',
                'X-Subscription-Key': 'subscription-secret',
              },
            },
          ],
        },
      }).callApi('hi');
      expect(result.error).toContain('Agents API turn failed: MCP rejected Authorization:');
      expect(result.error).toContain('for req_1a2b at index 1');
      expect(result.error).not.toMatch(/nested-token|subscription-secret|query-secret/);
    });

    const credentialUrl =
      'https://gateway-user-name:gateway-password-value@gateway.example/v1?api-key=query+secret/value';
    it.each(['config', 'ambient', 'scoped'])(
      'redacts %s URL credentials from API errors',
      async (source) => {
        if (source === 'ambient') {
          vi.stubEnv('OPENAI_BASE_URL', credentialUrl);
        }
        const instance = new OpenAiAgentsApiProvider('', {
          config: {
            apiKey: 'test-key',
            apiBaseUrl: source === 'config' ? credentialUrl : undefined,
          },
          env: source === 'scoped' ? { OPENAI_API_BASE_URL: credentialUrl } : undefined,
        });
        respond = () => apiError(401, 'Gateway rejected ' + credentialUrl);
        const result = await instance.callApi('hi');
        expect(result.error).toMatch(/HTTP 401.*Gateway rejected https:\/\//);
        expect(result.error).not.toMatch(
          /gateway-user-name|gateway-password-value|query\+secret\/value/,
        );
      },
    );

    it.each([
      ['https://[bad]/auth-supersecretvalue123', 'auth-supersecretvalue123'],
      ['https://[bad]/?key=s3cr3t', 's3cr3t'],
      ['https://user:gateway-pass@[bad]/', 'gateway-pass'],
    ])(
      'protects credentials in malformed URL %s when fetch rejects it',
      async (apiBaseUrl, secret) => {
        const result = await provider({ apiBaseUrl }).callApi('hi');
        expect(result.error).toBeTruthy();
        expect(result.error).not.toContain(secret);
      },
    );

    it('redacts short header tokens inside diagnostics while preserving unrelated words', async () => {
      respond = () =>
        apiError(
          400,
          'Invalid api-key: s3cr3t in {"api-key":"s3cr3t"} and ?api-key=s3cr3t, see s3cr3tive, xs3cr3t and s3cr3t_id.',
        );
      const result = await keyless({
        apiBaseUrl: gateway,
        headers: { 'api-key': 's3cr3t' },
      }).callApi('hi');
      expect(result.error).toContain('HTTP 400');
      expect(result.error).toContain(
        'Invalid api-key: [REDACTED] in {"api-key":"[REDACTED]"} and ?api-key=[REDACTED], see s3cr3tive, xs3cr3t and s3cr3t_id.',
      );
    });

    it('keeps bodies and short credentials out of debug logs even if cancellation fails', async () => {
      const debug = vi.spyOn(logger, 'debug');
      respond = sessionApi({
        'GET /turns': () =>
          failedTurn('Gateway rejected password pa55wd for gw-user:pa55wd@gateway.example'),
        'POST /events': () => apiError(400, 'no active turn to cancel for api-key s3cr3t'),
      });
      const result = await keyless({
        apiBaseUrl: 'https://gw-user:pa55wd@gateway.example/v1',
        headers: { 'api-key': 's3cr3t' },
      }).callApi('private prompt');
      expect(result.error).toContain(
        'Agents API turn failed: Gateway rejected password [REDACTED]',
      );
      expect(result.error).not.toContain('pa55wd');
      expect(result.metadata?.sessionDeleted).toBe(true);
      expect(result.metadata).not.toHaveProperty('sessionCancelled');
      const logged = JSON.stringify(debug.mock.calls);
      expect(logged).toContain('no active turn to cancel for api-key [REDACTED]');
      expect(logged).not.toMatch(/s3cr3t|pa55wd|private prompt|Gateway rejected password/);
    });

    it('bounds long validation details after redacting credentials', async () => {
      respond = () => apiError(400, 'x'.repeat(1020) + 'test-key' + 'y'.repeat(3000));
      const result = await provider().callApi('hi');
      expect(result.error).toContain('HTTP 400');
      expect(result.error).not.toContain('test');
      expect(result.error!.length).toBeLessThan(1100);
    });

    it.each([
      [200, 16 * 1024 * 1024],
      [400, 8192],
    ])(
      'cancels an oversized %s stream before reading the full JSON payload',
      async (status, limit) => {
        const payload = JSON.stringify(
          status === 200 ? session : { error: { message: 'oversized detail' } },
        );
        const cancel = vi.fn();
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from(payload.slice(0, -1).padEnd(limit)));
            controller.enqueue(Buffer.from('}'));
            controller.close();
          },
          cancel,
        });
        respond = sessionApi({ 'POST /agents/sessions': () => new Response(body, { status }) });
        const result = await provider().callApi('hi');
        expect(result.error).toBeTruthy();
        expect(result.error).not.toContain('oversized detail');
        expect(result.output).toBeUndefined();
        expect(cancel).toHaveBeenCalled();
      },
    );
  });
});

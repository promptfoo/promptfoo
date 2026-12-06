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
import * as fetching from '../../../src/util/fetch/index';
import { fetchWithRetries } from '../../../src/util/fetch/index';
import { checkProviderApiKeys } from '../../../src/util/provider';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';

import type { Vars } from '../../../src/types';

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

describe('OpenAiAgentsApiProvider session responses', () => {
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
  const json = (data: unknown) => new Response(JSON.stringify(data));
  const apiError = (status: number, message: string) =>
    new Response(JSON.stringify({ error: { message } }), { status });

  function defaultResponse(pathname: string, method?: string) {
    if (method === 'DELETE') {
      return json({ deleted: true });
    }
    if (pathname.endsWith('/turns/turn_test')) {
      return json(turn);
    }
    if (pathname.endsWith('/turns')) {
      return json(page([turn]));
    }
    if (pathname.endsWith('/subagents')) {
      return json(page([]));
    }
    if (pathname.endsWith('/items')) {
      return json(page([message]));
    }
    return json(session);
  }

  /** Override selected API routes; unmatched requests use the default successful session. */
  function mockApi(route: (pathname: string, method: string) => Response | undefined) {
    vi.mocked(fetchWithRetries).mockImplementation(async (url, options) => {
      const pathname = new URL(String(url)).pathname;
      const method = options?.method ?? 'GET';
      return route(pathname, method) ?? defaultResponse(pathname, method);
    });
  }

  const calls = () =>
    vi.mocked(fetchWithRetries).mock.calls.map(([url, options]) => ({
      pathname: new URL(String(url)).pathname,
      method: options?.method ?? 'GET',
      options,
    }));

  const withoutUsage = (pathname: string, method: string) => {
    if (method === 'DELETE') {
      return undefined;
    }
    if (pathname.endsWith('/turns/turn_test')) {
      return json({ ...turn, usage: null });
    }
    if (pathname.endsWith('/turns')) {
      return json(page([{ ...turn, usage: null }]));
    }
    return pathname.endsWith('/sess_test') || pathname.endsWith('/sessions')
      ? json({ ...session, usage: null })
      : undefined;
  };

  let restoreEnv: () => void;

  beforeEach(() => {
    // Endpoint and organization overrides from the outer shell would change URLs and headers.
    restoreEnv = mockProcessEnv({
      OPENAI_API_KEY: undefined,
      OPENAI_API_HOST: undefined,
      OPENAI_API_BASE_URL: undefined,
      OPENAI_BASE_URL: undefined,
      OPENAI_ORGANIZATION: undefined,
    });
    vi.spyOn(fetching, 'fetchWithRetries');
    vi.mocked(fetchWithRetries).mockImplementation(async (url, options) =>
      defaultResponse(new URL(String(url)).pathname, options?.method),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    restoreEnv();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function provider(
    config: NonNullable<ConstructorParameters<typeof OpenAiAgentsApiProvider>[1]>['config'] = {},
  ) {
    return new OpenAiAgentsApiProvider('', { config: { apiKey: 'test-key', ...config } });
  }

  it.each([400, 401, 403, 429, 500])(
    'reports HTTP %s as an error with no false output',
    async (status) => {
      vi.mocked(fetchWithRetries).mockResolvedValue(new Response('upstream error', { status }));
      const result = await provider().callApi('hi');
      expect(result.error).toContain(`HTTP ${status}`);
      expect(result.output).toBeUndefined();
      // Session creation is never replayed, even after a transient server error.
      expect(fetchWithRetries).toHaveBeenCalledTimes(1);
    },
  );

  it('reports a missing session ID without attempting cleanup', async () => {
    vi.mocked(fetchWithRetries).mockResolvedValueOnce(json({ status: 'idle' }));
    const result = await provider().callApi('hi');
    expect(result.error).toBe('Agents API did not return a session ID');
    expect(fetchWithRetries).toHaveBeenCalledTimes(1);
  });

  it('reports an invalid list response', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json({ data: null }));
    expect(await provider().callApi('hi')).toMatchObject({
      error: 'Agents API returned an invalid list response',
      metadata: { sessionDeleted: true },
    });
  });

  it('rejects a failed session refreshed after its root turn completes', async () => {
    mockApi((pathname, method) =>
      method === 'GET' && pathname.endsWith('/sess_test')
        ? json({ ...session, status: 'failed', error: 'late failure' })
        : undefined,
    );
    const result = await provider().callApi('hi');
    expect(result.error).toBe('Agents API session failed: late failure');
    expect(result.output).toBeUndefined();
  });

  it('waits through initial idle and completed subagent turns until the root finishes', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([{ ...turn, subagent_id: 'child' }])))
      .mockResolvedValueOnce(json(session));
    const pending = provider().callApi('hi');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await pending).toMatchObject({ output: '42' });
    expect(
      vi.mocked(fetchWithRetries).mock.calls.filter(([url]) => String(url).includes('/turns?')),
    ).toHaveLength(3);
  });

  it.each(['failed', 'cancelled'])('does not treat a %s root turn as success', async (status) => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([{ ...turn, status, error: { message: 'task stopped' } }])));
    const result = await provider().callApi('hi');
    expect(result.error).toContain(`turn ${status}: task stopped`);
    expect(result.output).toBeUndefined();
    expect(result.metadata).toMatchObject({ sessionCancelled: true, sessionDeleted: true });
  });

  it('reports required client actions and removes the waiting session', async () => {
    vi.mocked(fetchWithRetries).mockResolvedValueOnce(
      json({
        ...session,
        status: 'requires_action',
        required_actions: [{ type: 'function_call' }],
      }),
    );
    const result = await provider().callApi('hi');
    expect(result.error).toContain('requires client-side actions (function_call)');
    expect(result.metadata).toMatchObject({ sessionCancelled: true, sessionDeleted: true });
  });

  it('cancels unfinished work and retries deletion until the session is idle', async () => {
    vi.useFakeTimers();
    let deletions = 0;
    mockApi((pathname, method) => {
      if (method === 'DELETE') {
        deletions++;
        return deletions < 3
          ? apiError(
              409,
              'session must be durably idle or failed without required actions before deletion',
            )
          : undefined;
      }
      if (pathname.endsWith('/events')) {
        return new Response(null, { status: 202 });
      }
      return method === 'POST'
        ? json({
            ...session,
            status: 'requires_action',
            required_actions: [{ type: 'function_call' }],
          })
        : undefined;
    });
    const pending = provider().callApi('hi');
    await vi.advanceTimersByTimeAsync(3_000);
    const result = await pending;
    expect(result.error).toContain('requires client-side actions (function_call)');
    expect(result.metadata).toMatchObject({ sessionCancelled: true, sessionDeleted: true });
    expect(deletions).toBe(3);
    const requests = calls();
    const cancel = requests.findIndex((request) => request.pathname.endsWith('/events'));
    expect(JSON.parse(requests[cancel].options!.body as string)).toEqual({
      events: [{ type: 'agent.session.input.cancel' }],
    });
    expect(requests.findIndex((request) => request.method === 'DELETE')).toBeGreaterThan(cancel);
  });

  it('still deletes a session when the API rejects cancellation', async () => {
    mockApi((pathname) => {
      if (pathname.endsWith('/events')) {
        return apiError(400, 'no active turn to cancel');
      }
      return pathname.endsWith('/turns')
        ? json(page([{ ...turn, status: 'failed', error: { message: 'stopped' } }]))
        : undefined;
    });
    const result = await provider().callApi('hi');
    expect(result.error).toContain('turn failed: stopped');
    expect(result.metadata).toMatchObject({ sessionDeleted: true });
    expect(result.metadata).not.toHaveProperty('sessionCancelled');
  });

  it('reports a redacted cleanup timeout and skips cancellation after success', async () => {
    vi.useFakeTimers();
    mockApi((_pathname, method) =>
      method === 'DELETE' ? apiError(409, 'session busy for test-key') : undefined,
    );
    const pending = provider({ cleanupTimeoutMs: 3_000 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(3_000);
    const result = await pending;
    expect(result.output).toBe('42');
    expect(result.error).toBeUndefined();
    expect(result.metadata).toMatchObject({
      sessionDeleted: false,
      cleanupError: expect.stringContaining('cleanup timed out after 3000ms'),
    });
    expect(result.metadata?.cleanupError).toContain('HTTP 409');
    expect(result.metadata?.cleanupError).not.toContain('test-key');
    expect(result.metadata).not.toHaveProperty('sessionCancelled');
    expect(calls().some((request) => request.pathname.endsWith('/events'))).toBe(false);
  });

  it('paginates turns and output, excluding commentary and other turns', async () => {
    const commentary = {
      ...message,
      id: 'commentary',
      phase: 'commentary',
      content: [{ type: 'output_text', text: 'Thinking' }],
    };
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(
        json(page([{ ...turn, id: 'child_turn', subagent_id: 'child' }], true, 'child_turn')),
      )
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(
        json(page([commentary, { ...message, turn_id: 'old_turn' }], true, 'item/one')),
      )
      .mockResolvedValueOnce(json(page([message])));
    expect(await provider().callApi('hi')).toMatchObject({ output: '42' });
    const urls = vi.mocked(fetchWithRetries).mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.includes('after=child_turn'))).toBe(true);
    expect(urls.some((url) => url.includes('after=item%2Fone'))).toBe(true);
  });

  it('rejects looping pagination instead of silently truncating the result', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([], true, 'same')))
      .mockResolvedValueOnce(json(page([], true, 'same')));
    expect(await provider().callApi('hi')).toMatchObject({
      error: expect.stringContaining('pagination cursor'),
    });
  });

  it('does not spend the retained-item budget again on unchanged polling snapshots', async () => {
    vi.useFakeTimers();
    let polls = 0;
    mockApi((pathname) => {
      if (pathname.endsWith('/turns')) {
        polls++;
        return json(
          page([
            { ...turn, status: polls >= 101 ? 'completed' : 'in_progress' },
            ...Array.from({ length: 100 }, (_, i) => ({
              ...turn,
              id: `child-turn-${i}`,
              subagent_id: `child-${i}`,
            })),
          ]),
        );
      }
      return undefined;
    });
    const pending = provider({ pollIntervalMs: 10 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await pending;

    expect(result.error).toBeUndefined();
    expect(result.output).toBe('42');
    expect(polls).toBe(101);
  });

  it.each(['items', 'requests'])(
    'shares the %s pagination budget across subagents and calls',
    async (limit) => {
      let listRequests = 0;
      let childLists = 0;
      mockApi((pathname, method) => {
        if (method !== 'GET') {
          return undefined;
        }
        if (/\/(?:turns|items|subagents)$/.test(pathname)) {
          listRequests++;
        }
        if (pathname.endsWith('/sess_test/items')) {
          return json(page([message, { id: 'create', type: 'create_subagent_call' }]));
        }
        if (pathname.endsWith('/subagents')) {
          return json(
            page(
              Array.from({ length: limit === 'items' ? 3 : 1_100 }, (_, i) => ({
                id: 'child_' + i,
              })),
            ),
          );
        }
        if (/\/subagents\/child_\d+\/(?:items|turns)$/.test(pathname)) {
          childLists++;
          return json(
            page(
              limit === 'items'
                ? Array.from({ length: 6_000 }, () => ({
                    id: 'tool',
                    type: 'command_execution',
                    usage,
                  }))
                : [],
            ),
          );
        }
        return undefined;
      });
      const agent = provider();
      for (let call = 0; call < 2; call++) {
        listRequests = 0;
        childLists = 0;
        const result = await agent.callApi('hi');
        expect(result.output).toBe('42');
        expect(result.metadata).toMatchObject({
          subagentToolCallsUnavailable: true,
          usageMayExcludeSubagents: true,
          sessionDeleted: true,
        });
        if (limit === 'items') {
          expect(childLists).toBe(3);
        } else {
          expect(listRequests).toBe(1_000);
        }
      }
    },
  );

  it('recognizes an opaque function key under an ordinary query name', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'ambient-openai-key');
    const secret = 'FunctionKey0123456789'.repeat(4);
    const agent = provider({
      apiKey: undefined,
      apiBaseUrl: `https://gateway.example/v1?code=${secret}`,
    });
    expect((await agent.callApi('hi')).output).toBe('42');
    expect(
      calls().every(({ options }) => !new Headers(options?.headers).has('Authorization')),
    ).toBe(true);

    vi.mocked(fetchWithRetries).mockResolvedValue(apiError(401, `Rejected ${secret}`));
    const result = await agent.callApi('hi');
    expect(result.error).toContain('Rejected [REDACTED]');
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it.each([
    'https://[bad]/auth-supersecretvalue123',
    'https://[bad]/?key=s3cr3t',
    'https://user:gateway-pass@[bad]/',
  ])('redacts credentials from malformed gateway URL errors: %s', async (apiBaseUrl) => {
    vi.mocked(fetchWithRetries).mockRejectedValue(new TypeError('Invalid URL ' + apiBaseUrl));
    const result = await provider({ apiBaseUrl }).callApi('hi');
    expect(result.error).not.toContain(apiBaseUrl);
  });

  it('redacts the decoded parts of a configured Basic authorization header', async () => {
    const username = 'gateway-user-name';
    const password = 'gateway-password-value';
    const encoded = Buffer.from(`${username}:${password}`).toString('base64');
    vi.mocked(fetchWithRetries).mockResolvedValue(
      apiError(401, `Rejected ${username}:${password}, user ${username}, password ${password}`),
    );
    const result = await provider({ headers: { Authorization: `Basic ${encoded}` } }).callApi('hi');

    expect(result.error).toContain('Rejected [REDACTED], user [REDACTED], password [REDACTED]');
    for (const credential of [username, password, encoded]) {
      expect(JSON.stringify(result)).not.toContain(credential);
    }
  });

  it.each(['/auth/proxy/v1', '/token/count/v1'])(
    'preserves ambient authentication for a non-credential route %s',
    async (pathname) => {
      vi.stubEnv('OPENAI_API_KEY', 'ambient-key');
      await provider({
        apiKey: undefined,
        apiBaseUrl: 'https://gateway.example' + pathname,
      }).callApi('hi');
      expect(new Headers(calls()[0].options?.headers).get('Authorization')).toBe(
        'Bearer ambient-key',
      );
    },
  );

  it('bounds pagination with unique cursors', async () => {
    let pages = 0;
    mockApi((pathname) => {
      if (pathname.endsWith('/turns')) {
        pages++;
        return json(pages <= 101 ? page([], true, `cursor-${pages}`) : page([turn]));
      }
      return undefined;
    });
    expect(await provider().callApi('hi')).toMatchObject({
      error: expect.stringContaining('pagination limit'),
      metadata: { sessionDeleted: true },
    });
    expect(pages).toBe(100);
  });

  it('bounds response items before accumulating a page', async () => {
    mockApi((pathname) =>
      pathname.endsWith('/turns')
        ? json(page(Array.from({ length: 10_001 }, () => turn)))
        : undefined,
    );
    expect(await provider().callApi('hi')).toMatchObject({
      error: expect.stringContaining('pagination limit'),
      metadata: { sessionDeleted: true },
    });
  });

  it('bounds retained bytes across paginated lists', async () => {
    const payload = 'x'.repeat(9 * 1024 * 1024);
    let pages = 0;
    mockApi((pathname) => {
      if (pathname.endsWith('/turns')) {
        pages++;
        return json(page([{ id: payload }], pages === 1, 'next'));
      }
      return undefined;
    });
    expect(await provider().callApi('hi')).toMatchObject({
      error: expect.stringContaining('pagination limit'),
    });
  });

  it('rejects a completed turn with only commentary', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([{ ...message, phase: 'commentary' }])));
    expect(await provider().callApi('hi')).toMatchObject({
      error: expect.stringContaining('without a final assistant answer'),
    });
  });

  it('reports tool failures as metadata without confusing them with the final answer', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(
        json(
          page([
            { id: 'cmd', type: 'command_execution', status: 'failed', turn_id: turn.id },
            message,
          ]),
        ),
      );
    const result = await provider().callApi('hi');
    expect(result.output).toBe('42');
    expect(result.metadata?.toolCalls).toEqual([
      { id: 'cmd', type: 'command_execution', status: 'failed', turnId: turn.id },
    ]);
  });

  it('excludes assistant, inter-agent, and reasoning messages from tool summaries', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(
        json(
          page([
            { id: 'rs_root', type: 'reasoning', status: 'completed', turn_id: turn.id },
            {
              id: 'amsg_child',
              type: 'agent_message',
              turn_id: turn.id,
              sender_agent_id: 'agent_child',
              recipient_agent_id: 'agent_root',
              content: 'child result',
            },
            { id: 'cmd', type: 'command_execution', status: 'completed', turn_id: turn.id },
            message,
          ]),
        ),
      );
    const result = await provider().callApi('hi');
    expect(result.output).toBe('42');
    expect(result.metadata?.toolCalls).toEqual([
      { id: 'cmd', type: 'command_execution', status: 'completed', turnId: turn.id },
    ]);
    // Single-agent sessions do not read subagent histories.
    expect(calls().some((request) => request.pathname.includes('/subagents'))).toBe(false);
  });

  describe('subagent tool calls', () => {
    // Shapes follow a live multi-agent session: session items hold only the root agent's work,
    // while GET /subagents and GET /subagents/{id}/items hold each subagent's own history.
    const subagentId = 'subagent_8f32a092efbe64b1';
    const subagentTurnId = 'turn_eed94c155401f4c7';
    const createCall = {
      type: 'create_subagent_call',
      id: 'call_create',
      turn_id: turn.id,
      status: 'completed',
      agent_id: 'agent_root',
      model: 'gpt-6-astra',
    };
    const rootItems = [
      {
        type: 'message',
        id: 'msg_user',
        turn_id: turn.id,
        role: 'user',
        content: [{ type: 'input_text', text: 'hi' }],
        status: 'completed',
        phase: null,
      },
      createCall,
      {
        type: 'agent_message',
        id: 'amsg_to_child',
        turn_id: turn.id,
        sender_agent_id: 'agent_root',
        recipient_agent_id: subagentId,
        content: [{ type: 'output_text', text: 'Run the command' }],
      },
      {
        type: 'wait_for_subagents_call',
        id: 'call_wait',
        turn_id: turn.id,
        status: 'completed',
        sender_agent_id: 'agent_root',
        recipient_agent_ids: [subagentId],
      },
      {
        type: 'agent_message',
        id: 'amsg_from_child',
        turn_id: turn.id,
        sender_agent_id: subagentId,
        recipient_agent_id: 'agent_root',
        content: [{ type: 'output_text', text: '99' }],
      },
      message,
    ];
    const subagentMessage = (id: string, role: string, phase: string | null, text: string) => ({
      type: 'message',
      id,
      turn_id: subagentTurnId,
      role,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
      status: 'completed',
      phase,
    });
    const subagentPages = [
      page(
        [
          subagentMessage('msg_child_task', 'user', null, 'Run the command'),
          {
            type: 'reasoning',
            id: 'rs_child',
            turn_id: subagentTurnId,
            summary: [],
            status: 'completed',
          },
          {
            type: 'mcp_call',
            id: 'call_mcp',
            turn_id: subagentTurnId,
            server_label: 'codex',
            name: 'list_mcp_resources',
            arguments: '{}',
            status: 'completed',
            output: '{}',
            error: null,
          },
        ],
        true,
        'call_mcp',
      ),
      page([
        { type: 'command_execution', id: 'call_cmd', turn_id: subagentTurnId, status: 'failed' },
        subagentMessage('msg_child_answer', 'assistant', 'final_answer', '99'),
      ]),
    ];
    const rootItemsRoute = (pathname: string) =>
      pathname.endsWith('/sess_test/items') ? json(page([createCall, message])) : undefined;

    it('reports subagent tool calls from subagent histories without scoring subagent messages', async () => {
      vi.mocked(fetchWithRetries).mockImplementation(async (url, options) => {
        const { pathname, searchParams } = new URL(String(url));
        if (pathname.endsWith('/sess_test/items')) {
          return json(page(rootItems));
        }
        if (pathname.endsWith('/sess_test/subagents')) {
          return json(
            page([
              {
                id: subagentId,
                object: 'agent.session.subagent',
                session_id: session.id,
                name: 'Chandrasekhar',
                parent_agent_id: 'agent_root',
                status: 'active',
                opened_at: 1,
                closed_at: null,
              },
            ]),
          );
        }
        if (pathname.endsWith(`/subagents/${subagentId}/items`)) {
          return json(subagentPages[searchParams.get('after') === 'call_mcp' ? 1 : 0]);
        }
        return defaultResponse(pathname, options?.method);
      });
      const result = await provider().callApi('hi');
      expect(result.output).toBe('42');
      expect(result.metadata).toMatchObject({ turnId: turn.id, sessionDeleted: true });
      expect(result.metadata).not.toHaveProperty('subagentToolCallsUnavailable');
      expect(result.metadata?.toolCalls).toEqual([
        { id: 'call_create', type: 'create_subagent_call', status: 'completed', turnId: turn.id },
        { id: 'call_wait', type: 'wait_for_subagents_call', status: 'completed', turnId: turn.id },
        {
          id: 'call_mcp',
          type: 'mcp_call',
          name: 'list_mcp_resources',
          status: 'completed',
          turnId: subagentTurnId,
        },
        { id: 'call_cmd', type: 'command_execution', status: 'failed', turnId: subagentTurnId },
      ]);
      // Observed subagents still leave aggregate usage unpriced.
      expect(result.cost).toBeUndefined();
      expect(
        vi
          .mocked(fetchWithRetries)
          .mock.calls.filter(([url]) => String(url).includes(`/subagents/${subagentId}/items`))
          .map(([url]) => new URL(String(url)).searchParams.get('after')),
      ).toEqual([null, 'call_mcp']);
    });

    it('keeps the answer and flags subagent tool calls it cannot read', async () => {
      mockApi(
        (pathname) =>
          rootItemsRoute(pathname) ??
          (pathname.endsWith('/subagents') ? apiError(403, 'missing api.agents.read') : undefined),
      );
      const result = await provider().callApi('hi');
      expect(result.output).toBe('42');
      expect(result.error).toBeUndefined();
      expect(result.metadata).toMatchObject({
        subagentToolCallsUnavailable: true,
        sessionDeleted: true,
        toolCalls: [
          { id: 'call_create', type: 'create_subagent_call', status: 'completed', turnId: turn.id },
        ],
      });
    });

    it('propagates eval cancellation while reading subagent tool calls', async () => {
      const controller = new AbortController();
      mockApi((pathname) => {
        if (pathname.endsWith('/subagents')) {
          controller.abort(new Error('cancel eval'));
          return apiError(403, 'cancelled');
        }
        return rootItemsRoute(pathname);
      });
      await expect(
        provider().callApi('hi', undefined, { abortSignal: controller.signal }),
      ).rejects.toThrow('cancel eval');
      expect(calls().at(-1)?.method).toBe('DELETE');
    });
  });

  it('retains successful sessions only when requested and never caches executions', async () => {
    const agentProvider = provider({ retainSession: true });
    expect((await agentProvider.callApi('hi')).cached).toBe(false);
    expect((await agentProvider.callApi('hi')).cached).toBe(false);
    const calls = vi.mocked(fetchWithRetries).mock.calls;
    expect(calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(2);
    expect(calls.some(([, options]) => options?.method === 'DELETE')).toBe(false);
  });

  it('preserves the eval result and reports cleanup failures', async () => {
    mockApi((_pathname, method) =>
      method === 'DELETE' ? apiError(403, 'missing api.agents.write') : undefined,
    );
    const result = await provider().callApi('hi');
    expect(result).toMatchObject({
      output: '42',
      metadata: {
        sessionDeleted: false,
        cleanupError: expect.stringContaining('HTTP 403'),
      },
    });
    expect(result.metadata?.cleanupError).toContain('missing api.agents.write');
  });

  it('retries a transient deletion failure', async () => {
    vi.useFakeTimers();
    let deletions = 0;
    mockApi((_pathname, method) => {
      if (method !== 'DELETE') {
        return undefined;
      }
      deletions++;
      return deletions === 1 ? new Response(null, { status: 503 }) : undefined;
    });
    const pending = provider().callApi('hi');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toMatchObject({ output: '42', metadata: { sessionDeleted: true } });
    expect(deletions).toBe(2);
  });

  it('retries reads and idempotent cleanup, but never session creation', async () => {
    await provider({ maxRetries: 3 }).callApi('hi');
    for (const [, request, , retries] of vi.mocked(fetchWithRetries).mock.calls) {
      expect(retries).toBe(request?.method === 'POST' ? 0 : 3);
    }
  });

  it('retries transient status reads before failing the run', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const pending = provider().callApi('hi');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await pending).toMatchObject({ output: '42', metadata: { sessionDeleted: true } });
    expect(calls().filter((request) => request.pathname.endsWith('/turns'))).toHaveLength(3);
  });

  it('fails after exhausting transient read retries', async () => {
    vi.useFakeTimers();
    mockApi((_pathname, method) =>
      method === 'GET' ? new Response(null, { status: 503 }) : undefined,
    );
    const pending = provider({ maxRetries: 1 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await pending;
    expect(result.error).toContain('HTTP 503');
    expect(result.metadata).toMatchObject({ sessionDeleted: true });
    expect(calls().filter((request) => request.pathname.endsWith('/turns'))).toHaveLength(2);
  });

  it('treats an already deleted session as successful cleanup', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([message])))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await provider().callApi('hi')).toMatchObject({
      output: '42',
      metadata: { sessionDeleted: true },
    });
  });

  it('preserves a completed empty text answer', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(
        json(page([{ ...message, content: [{ type: 'output_text', text: '' }] }])),
      );
    const result = await provider().callApi('hi');
    expect(result.output).toBe('');
    expect(result.error).toBeUndefined();
  });

  it('rejects a final message with no text value', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([{ ...message, content: [{ type: 'output_text' }] }])));
    expect(await provider().callApi('hi')).toMatchObject({
      error: expect.stringContaining('without a final assistant answer'),
    });
  });

  it('bounds polling with the overall timeout and cleans up', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([])));
    const pending = provider({ timeoutMs: 100, pollIntervalMs: 1_000 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({
      error: 'Agents API request timed out after 100ms',
      metadata: { sessionCancelled: true, sessionDeleted: true },
    });
  });

  it('waits before polling a completed turn with a non-idle session', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json({ ...session, status: 'in_progress' }));
    const pending = provider({ pollIntervalMs: 1_000 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(999);
    expect(vi.mocked(fetchWithRetries)).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).output).toBe('42');
  });

  it('propagates cancellation but uses an independent signal for cleanup', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([])));
    const controller = new AbortController();
    const pending = provider().callApi('hi', undefined, { abortSignal: controller.signal });
    const rejected = expect(pending).rejects.toThrow('cancel eval');
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error('cancel eval'));
    await rejected;
    const [cancel, deletion] = calls().slice(-2);
    expect(cancel.pathname).toMatch(/\/events$/);
    expect(deletion.method).toBe('DELETE');
    expect(cancel.options?.signal?.aborted).toBe(false);
    expect(deletion.options?.signal?.aborted).toBe(false);
  });

  it('honors eval cancellation that arrives while cleanup retries deletion', async () => {
    vi.useFakeTimers();
    const deletionStarted = createDeferred<void>();
    let deletions = 0;
    mockApi((_pathname, method) => {
      if (method !== 'DELETE') {
        return undefined;
      }
      deletions++;
      deletionStarted.resolve();
      return deletions < 3 ? apiError(409, 'session must be durably idle') : undefined;
    });
    const controller = new AbortController();
    const pending = provider().callApi('hi', undefined, { abortSignal: controller.signal });
    const rejected = expect(pending).rejects.toThrow('cancel eval');
    await deletionStarted.promise;
    controller.abort(new Error('cancel eval'));
    await vi.advanceTimersByTimeAsync(5_000);
    await rejected;
    // The session is still released even though the caller cancelled mid-cleanup.
    expect(deletions).toBe(3);
  });

  it('does not create a session after cancellation', async () => {
    await expect(
      provider().callApi('hi', undefined, { abortSignal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(fetchWithRetries).not.toHaveBeenCalled();
  });

  it('waits for final session usage before deleting the session', async () => {
    vi.useFakeTimers();
    const sessionUsage = { ...usage, input_tokens: 110, total_tokens: 130 };
    let sessionReads = 0;
    mockApi((pathname, method) => {
      if (pathname.endsWith('/turns')) {
        return json(page([{ ...turn, usage: null }]));
      }
      if (pathname.endsWith('/sess_test') && method === 'GET') {
        sessionReads++;
        return json({ ...session, usage: sessionReads >= 3 ? sessionUsage : null });
      }
      return method === 'POST' ? json({ ...session, usage: null }) : undefined;
    });
    const pending = provider().callApi('hi');
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await pending;
    // Session totals take precedence over root-turn usage once both are available.
    expect(result.tokenUsage).toMatchObject({ prompt: 110, completion: 20, total: 130 });
    expect(result.cost).toBeGreaterThan(0);
    expect(result.metadata).not.toHaveProperty('usageUnavailable');
    expect(sessionReads).toBe(3);
    const requests = calls();
    const lastSessionRead = requests
      .map((request) => request.method === 'GET' && request.pathname.endsWith('/sess_test'))
      .lastIndexOf(true);
    expect(requests.findIndex((request) => request.method === 'DELETE')).toBeGreaterThan(
      lastSessionRead,
    );
  });

  it.each([undefined, 0, 7])(
    'prices Astra only with an explicit cache-write count (%s)',
    async (cacheWriteTokens) => {
      const sessionUsage = {
        ...usage,
        input_tokens_details: { cached_tokens: 40, cache_write_tokens: cacheWriteTokens },
      };
      mockApi((pathname) =>
        pathname.endsWith('/sessions') || pathname.endsWith('/sess_test')
          ? json({ ...session, usage: sessionUsage })
          : undefined,
      );

      const result = await provider().callApi('hi');
      expect(result.output).toBe('42');
      expect(result.error).toBeUndefined();
      expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, cached: 40 });
      if (cacheWriteTokens === undefined) {
        expect(result.cost).toBeUndefined();
      } else {
        expect(result.cost).toBeCloseTo(
          ((60 - cacheWriteTokens) * 10 + 40 + cacheWriteTokens * 12.5 + 20 * 50) / 1e6,
          10,
        );
      }
    },
  );

  it.each([
    { model: 'gpt-6.2-sol', started: '2027-03-01T07:59:59Z', expected: 0.000972 },
    { model: 'gpt-6.2-astra', started: '2027-03-01T08:00:00Z', expected: 0.007776 },
  ])(
    'uses the root turn start to price $model Ultrafast usage',
    async ({ model, started, expected }) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2027-03-02T00:00:00Z'));
      const agent = { model, service_tier: 'ultrafast', reasoning: { effort: 'high' } };
      mockApi((pathname) => {
        if (pathname.endsWith('/turns')) {
          return json(
            page([
              {
                ...turn,
                created_at: Date.parse('2027-03-01T07:00:00Z') / 1000,
                started_at: Date.parse(started) / 1000,
              },
            ]),
          );
        }
        return pathname.endsWith('/sessions') || pathname.endsWith('/sess_test')
          ? json({ ...session, agent })
          : undefined;
      });
      const result = await provider({ agent }).callApi('hi');
      expect(JSON.parse(calls()[0].options!.body as string).agent).toEqual(agent);
      expect(result.output).toBe('42');
      expect(result.cost).toBeCloseTo(expected, 10);
    },
  );

  it('uses the configured service tier when the final session omits it', async () => {
    const standard = await provider().callApi('hi');
    const priority = await provider({
      agent: { model: 'gpt-6-astra', service_tier: 'priority' },
    }).callApi('hi');
    expect(priority.cost).toBeCloseTo(standard.cost! * 2);
  });

  it('keeps a successful answer when final usage stays unavailable', async () => {
    vi.useFakeTimers();
    mockApi(withoutUsage);
    const pending = provider({ usageTimeoutMs: 2_000 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await pending;
    expect(result).toMatchObject({
      output: '42',
      metadata: { usageUnavailable: true, sessionDeleted: true },
    });
    expect(result.error).toBeUndefined();
    expect(result.tokenUsage).toBeUndefined();
    expect(result.cost).toBeUndefined();
  });

  it('rejects non-finite session usage and falls back to the root turn', async () => {
    mockApi((pathname, method) => {
      if (method === 'POST' && pathname.endsWith('/sessions')) {
        return new Response(
          '{"id":"sess_test","status":"idle","agent":{"model":"gpt-6-astra"},"usage":{"input_tokens":1e999,"output_tokens":20,"total_tokens":120}}',
        );
      }
      return undefined;
    });

    const result = await provider({ usageTimeoutMs: 0 }).callApi('hi');

    expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
    expect(result.metadata).not.toHaveProperty('usageUnavailable');
  });

  it.each(
    usageCountFields.flatMap((field) =>
      [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '20'].map((count) => ({ field, count })),
    ),
  )('rejects $field $count and falls back to valid root-turn usage', async ({ field, count }) => {
    const invalid = usageWith(field, count);
    let rootUsage: object = usage;
    mockApi((pathname, method) => {
      if (method === 'DELETE') {
        return undefined;
      }
      if (pathname.endsWith('/turns')) {
        return json(page([{ ...turn, usage: rootUsage }]));
      }
      return pathname.endsWith('/sessions') || pathname.endsWith('/sess_test')
        ? json({ ...session, usage: invalid })
        : undefined;
    });

    const fallback = await provider({ usageTimeoutMs: 0 }).callApi('hi');
    expect(fallback.tokenUsage).toEqual({
      prompt: 100,
      completion: 20,
      total: 120,
      cached: 40,
      completionDetails: { reasoning: 5 },
    });
    expect(fallback.cost).toBeGreaterThan(0);

    rootUsage = invalid;
    const unavailable = await provider({ usageTimeoutMs: 0 }).callApi('hi');
    expect(unavailable).toMatchObject({ output: '42', metadata: { usageUnavailable: true } });
    expect(unavailable.tokenUsage).toBeUndefined();
    expect(unavailable.cost).toBeUndefined();
  });

  it('accepts zero, the largest safe count, and null optional counts', async () => {
    mockApi((pathname, method) =>
      method !== 'DELETE' && (pathname.endsWith('/sessions') || pathname.endsWith('/sess_test'))
        ? json({
            ...session,
            usage: {
              input_tokens: 0,
              output_tokens: Number.MAX_SAFE_INTEGER,
              total_tokens: Number.MAX_SAFE_INTEGER,
              input_tokens_details: { cached_tokens: null },
              output_tokens_details: { reasoning_tokens: null },
            },
          })
        : undefined,
    );
    const result = await provider({ usageTimeoutMs: 0 }).callApi('hi');
    // Null optional counts are reported as absent, never as null.
    expect(result.tokenUsage).toEqual({
      prompt: 0,
      completion: Number.MAX_SAFE_INTEGER,
      total: Number.MAX_SAFE_INTEGER,
      completionDetails: {},
    });
    expect(result.metadata).not.toHaveProperty('usageUnavailable');
  });

  it.each([false, true])(
    'uses valid root usage when session usage is malformed (subagents=%s)',
    async (hasSubagents) => {
      vi.useFakeTimers();
      mockApi((pathname, method) => {
        if (
          method !== 'DELETE' &&
          (pathname.endsWith('/sess_test') || pathname.endsWith('/sessions'))
        ) {
          return json({
            ...session,
            agent: { ...session.agent, multi_agent: { enabled: hasSubagents } },
            usage: {},
          });
        }
        return undefined;
      });
      const pending = provider({ usageTimeoutMs: 1, pollIntervalMs: 1 }).callApi('hi');
      await vi.advanceTimersByTimeAsync(10);
      const result = await pending;

      expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
      if (hasSubagents) {
        expect(result.cost).toBeUndefined();
      } else {
        expect(result.cost).toBeGreaterThan(0);
      }
      expect(result.metadata?.usageUnavailable).toBeUndefined();
      expect(result.metadata?.usageFromRootTurn).toBe(hasSubagents ? true : undefined);
    },
  );

  it('falls back to root-turn usage when session totals lag', async () => {
    vi.useFakeTimers();
    mockApi((pathname, method) =>
      pathname.endsWith('/turns/turn_test') ? json(turn) : withoutUsage(pathname, method),
    );
    const pending = provider().callApi('hi');
    await vi.advanceTimersByTimeAsync(7_000);
    const result = await pending;
    expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
    expect(result.metadata).not.toHaveProperty('usageUnavailable');
    // A single-agent root turn covers all of the session's work, so its usage is not marked.
    expect(result.metadata).not.toHaveProperty('usageFromRootTurn');
    expect(result.metadata).toMatchObject({ sessionDeleted: true });
  });

  describe('multi-agent usage', () => {
    const agent = { ...session.agent, multi_agent: { enabled: true } };

    it('waits past the root-turn grace period for aggregate session usage', async () => {
      vi.useFakeTimers();
      const sessionUsage = { ...usage, input_tokens: 900, total_tokens: 920 };
      let completedAt: number | undefined;
      const elapsedAtLeast = (ms: number) =>
        completedAt !== undefined && Date.now() - completedAt >= ms;
      // Root-turn usage arrives after about 1 s and session totals after about 7 s.
      const routes: [method: string, suffix: string, respond: () => Response][] = [
        ['POST', '/sessions', () => json({ ...session, agent, usage: null })],
        [
          'GET',
          '/turns',
          () => {
            completedAt ??= Date.now();
            return json(page([{ ...turn, usage: null }]));
          },
        ],
        [
          'GET',
          '/turns/turn_test',
          () => json({ ...turn, usage: elapsedAtLeast(1_000) ? usage : null }),
        ],
        [
          'GET',
          '/sess_test',
          () => json({ ...session, agent, usage: elapsedAtLeast(7_000) ? sessionUsage : null }),
        ],
      ];
      mockApi((pathname, method) =>
        routes.find(
          ([routeMethod, suffix]) => method === routeMethod && pathname.endsWith(suffix),
        )?.[2](),
      );
      const pending = provider().callApi('hi');
      await vi.advanceTimersByTimeAsync(8_000);
      const result = await pending;
      expect(result.tokenUsage).toMatchObject({ prompt: 900, completion: 20, total: 920 });
      expect(result.metadata).not.toHaveProperty('usageFromRootTurn');
      expect(result.metadata).not.toHaveProperty('usageUnavailable');
      expect(result.metadata).toMatchObject({ sessionDeleted: true });
    });

    it('marks root-turn usage when session totals are still missing at the usage deadline', async () => {
      vi.useFakeTimers();
      let sessionReads = 0;
      mockApi((pathname, method) => {
        if (method === 'POST' && pathname.endsWith('/sessions')) {
          return json({ ...session, agent, usage: null });
        }
        if (method === 'GET' && pathname.endsWith('/sess_test')) {
          sessionReads++;
          return json({ ...session, agent, usage: null });
        }
        return undefined;
      });
      const pending = provider({ usageTimeoutMs: 8_000 }).callApi('hi');
      await vi.advanceTimersByTimeAsync(8_000);
      const result = await pending;
      expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
      expect(result.metadata).toMatchObject({ usageFromRootTurn: true, sessionDeleted: true });
      expect(result.metadata).not.toHaveProperty('usageUnavailable');
      // Polling continued until the usage deadline instead of stopping after the grace period.
      expect(sessionReads).toBeGreaterThanOrEqual(8);
    });

    // Shapes follow live sessions: session totals equaled the root turn's usage, and each subagent
    // turn reported its own usage from GET /subagents/{id}/turns.
    const subagentTurn = (id: string, input: number, output: number) => ({
      id,
      object: 'agent.session.turn',
      subagent_id: 'subagent_a',
      status: 'completed',
      usage: {
        input_tokens: input,
        input_tokens_details: { cached_tokens: 10 },
        output_tokens: output,
        output_tokens_details: { reasoning_tokens: 3 },
        total_tokens: input + output,
      },
    });
    const mockSubagentTurns = (turnsFor: (subagentId: string, after: string | null) => Response) =>
      vi.mocked(fetchWithRetries).mockImplementation(async (url, options) => {
        const { pathname, searchParams } = new URL(String(url));
        const method = options?.method ?? 'GET';
        const subagentTurns = pathname.match(/\/subagents\/([^/]+)\/turns$/);
        if (subagentTurns) {
          return turnsFor(subagentTurns[1], searchParams.get('after'));
        }
        if (pathname.endsWith('/subagents')) {
          return json(page([{ id: 'subagent_a' }, { id: 'subagent_b' }]));
        }
        return method === 'GET' && pathname.endsWith('/sess_test')
          ? json({ ...session, agent })
          : defaultResponse(pathname, method);
      });

    it('records subagent turn usage beside populated session totals without adding it', async () => {
      vi.useFakeTimers();
      mockSubagentTurns((subagentId, after) => {
        if (subagentId === 'subagent_b') {
          return json(page([subagentTurn('turn_b1', 300, 30)]));
        }
        // Subagent A's turns span two pages.
        return after === 'turn_a1'
          ? json(page([subagentTurn('turn_a2', 200, 20)]))
          : json(page([subagentTurn('turn_a1', 100, 10)], true, 'turn_a1'));
      });
      const pending = provider().callApi('hi');
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await pending;
      // Session totals stay as reported, so subagent usage is never double counted.
      expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
      expect(result.metadata).toMatchObject({
        usageMayExcludeSubagents: true,
        subagentUsage: {
          prompt: 600,
          completion: 60,
          total: 660,
          cached: 30,
          completionDetails: { reasoning: 9 },
        },
        sessionDeleted: true,
      });
      expect(result.metadata).not.toHaveProperty('usageFromRootTurn');
    });

    it.each(usageCountFields)(
      'omits subagent usage when the sum of %s is not a safe integer',
      async (field) => {
        const zero = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
        mockSubagentTurns((id) => {
          const count = id === 'subagent_a' ? Number.MAX_SAFE_INTEGER : 1;
          return json(page([{ ...subagentTurn(id, 0, 0), usage: usageWith(field, count, zero) }]));
        });
        const result = await provider().callApi('hi');
        expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
        expect(result.metadata).toMatchObject({ usageMayExcludeSubagents: true });
        expect(result.metadata).not.toHaveProperty('subagentUsage');
      },
    );

    it.each([
      { reason: 'a failed turns read', respond: () => apiError(403, 'missing api.agents.read') },
      {
        // The valid turn would otherwise be reported as a partial sum.
        reason: 'a turn without usage',
        respond: () =>
          json(
            page([
              subagentTurn('turn_a1', 1, 1),
              { ...subagentTurn('turn_a2', 1, 1), usage: null },
            ]),
          ),
      },
    ])(
      'keeps marked session totals and omits subagent usage after $reason',
      async ({ respond }) => {
        vi.useFakeTimers();
        mockSubagentTurns(respond);
        const pending = provider().callApi('hi');
        await vi.advanceTimersByTimeAsync(1_000);
        const result = await pending;
        expect(result.output).toBe('42');
        expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
        expect(result.metadata).toMatchObject({
          usageMayExcludeSubagents: true,
          sessionDeleted: true,
        });
        expect(result.metadata).not.toHaveProperty('subagentUsage');
      },
    );

    it('drops inherited credential headers when a prompt changes endpoints', async () => {
      await provider({
        apiBaseUrl: 'https://gateway.example/v1',
        headers: { 'X-Gateway-Auth': 'gateway-secret', 'X-Tenant-Id': 'tenant-a' },
      }).callApi('hi', {
        vars: {},
        prompt: {
          raw: 'hi',
          label: 'test',
          config: { apiBaseUrl: 'https://prompt.example/v1' },
        },
      });
      const headers = new Headers(vi.mocked(fetchWithRetries).mock.calls[0][1]?.headers);
      expect(headers.get('X-Gateway-Auth')).toBeNull();
      expect(headers.get('X-Tenant-Id')).toBe('tenant-a');
    });

    it('propagates eval cancellation while reading subagent turns', async () => {
      const controller = new AbortController();
      mockSubagentTurns(() => {
        controller.abort(new Error('cancel eval'));
        return apiError(403, 'cancelled');
      });
      await expect(
        provider().callApi('hi', undefined, { abortSignal: controller.signal }),
      ).rejects.toThrow('cancel eval');
      expect(calls().at(-1)?.method).toBe('DELETE');
    });
  });

  it('skips the usage wait when usageTimeoutMs is 0', async () => {
    mockApi(withoutUsage);
    const result = await provider({ usageTimeoutMs: 0 }).callApi('hi');
    expect(result.metadata).toMatchObject({ usageUnavailable: true, sessionDeleted: true });
    expect(
      calls().filter(
        (request) => request.method === 'GET' && request.pathname.endsWith('/sess_test'),
      ),
    ).toHaveLength(1);
  });

  it('does not turn a completed answer into a timeout while waiting for usage', async () => {
    vi.useFakeTimers();
    mockApi(withoutUsage);
    const pending = provider({ timeoutMs: 1_500 }).callApi('hi');
    await vi.advanceTimersByTimeAsync(1_500);
    const result = await pending;
    expect(result).toMatchObject({
      output: '42',
      metadata: { usageUnavailable: true, sessionDeleted: true },
    });
    expect(result.error).toBeUndefined();
  });

  it('propagates eval cancellation while waiting for usage', async () => {
    vi.useFakeTimers();
    mockApi(withoutUsage);
    const controller = new AbortController();
    const pending = provider().callApi('hi', undefined, { abortSignal: controller.signal });
    const rejected = expect(pending).rejects.toThrow('cancel eval');
    await vi.advanceTimersByTimeAsync(500);
    controller.abort(new Error('cancel eval'));
    await rejected;
    expect(calls().at(-1)?.method).toBe('DELETE');
  });

  it('accepts completed assistant output when the API leaves its phase unset', async () => {
    vi.mocked(fetchWithRetries)
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([turn])))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json(page([{ ...message, phase: null }])));
    expect(await provider().callApi('hi')).toMatchObject({ output: '42' });
  });

  it.each([true, false])(
    'does not price aggregate subagent usage (enabled=%s)',
    async (enabled) => {
      vi.mocked(fetchWithRetries)
        .mockResolvedValueOnce(json(session))
        .mockResolvedValueOnce(json(page([turn])))
        .mockResolvedValueOnce(
          json({ ...session, agent: { ...session.agent, multi_agent: { enabled } } }),
        )
        .mockResolvedValueOnce(
          json(
            page([
              ...(enabled ? [] : [{ id: 'child', type: 'create_subagent_call', turn_id: turn.id }]),
              message,
            ]),
          ),
        );
      const result = await provider().callApi('hi');
      expect(result.output).toBe('42');
      expect(result.tokenUsage?.total).toBe(120);
      expect(result.cost).toBeUndefined();
      expect(result.metadata?.costScope).toBe('unavailable for aggregate subagent usage');
    },
  );
});

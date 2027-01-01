import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  PingRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { context, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import cliState from '../../../src/cliState';
import logger from '../../../src/logger';
import { MCPProvider } from '../../../src/providers/mcp';
import { MCPClient } from '../../../src/providers/mcp/client';
import { isEmptyResponse } from '../../../src/redteam/util';
import { registerTracerProvider } from '../../../src/tracing/tracerProvider';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { configure, connect, lookup, pauseConnection } from './stdio';

import type { MCPConfig } from '../../../src/providers/mcp/types';

const http = mockHttp('MCP_');
const command = { command: 'mcp-server' };
const result = { content: [{ type: 'text', text: 'found' }] };
const content = '[{"type":"text","text":"found"}]';

function createClient(config: MCPConfig = {}) {
  const client = new MCPClient({ server: command, ...config });
  onTestFinished(() => client.cleanup());
  return client;
}

beforeEach(() => {
  lookup.mockResolvedValue(result);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('MCPClient', () => {
  it('rejects malformed auth on a later server before launching the first', () => {
    expect(
      () =>
        new MCPClient({
          servers: [command, { url: 'https://mcp.example.test', auth: { type: 'api_key' } }],
        }),
    ).toThrow(/api_key auth requires/);
    expect(connect).not.toHaveBeenCalled();
  });

  it('keeps a disabled configuration with no-auth inert', async () => {
    const client = createClient({
      enabled: false,
      server: { url: 'https://mcp.example.test', auth: { type: 'none' } },
    });
    await client.initialize();
    expect(http).not.toHaveBeenCalled();
    expect(client.hasInitialized).toBe(false);
  });

  it('runs a script relative to the working directory without a config path', async () => {
    onTestFinished(mockProcessEnv({ MODE: 'parent', INHERITED: 'parent' }));
    const client = createClient({ server: { path: 'example-server.js', env: { MODE: 'script' } } });
    await cliState.withBasePath(undefined, () => client.initialize());
    const [params] = connect.mock.calls[0];
    expect(params.command).toBe(process.execPath);
    expect(params.args).toHaveLength(1);
    expect(path.resolve(params.cwd ?? '.', params.args![0])).toBe(
      path.resolve('example-server.js'),
    );
    expect(params.env).toMatchObject({ INHERITED: 'parent', MODE: 'script' });
  });

  it('rejects unsupported script extensions before launching them', async () => {
    await expect(createClient({ server: { path: 'script.txt' } }).initialize()).rejects.toThrow(
      'Local server must be a .js or .py file',
    );
    expect(connect).not.toHaveBeenCalled();
  });

  it('runs the selected command with arguments and explicit, file and inherited environment values', async () => {
    onTestFinished(mockProcessEnv({ MODE: 'parent', INHERITED: 'parent' }));
    const client = createClient({
      server: { command: 'ignored' },
      servers: [
        {
          command: 'node',
          args: ['server.js'],
          path: 'ignored.js',
          url: 'https://ignored.example.test',
          env: { MODE: 'explicit', FILE_MODE: 'explicit' },
        },
      ],
    });
    await cliState.withEnvFileOverrides({ FILE_MODE: 'file', FILE_DEFAULT: 'file' }, () =>
      client.initialize(),
    );
    expect(connect).toHaveBeenCalledOnce();
    expect(connect.mock.calls[0][0]).toMatchObject({
      command: 'node',
      args: ['server.js'],
      env: { MODE: 'explicit', INHERITED: 'parent', FILE_MODE: 'explicit', FILE_DEFAULT: 'file' },
    });
    expect(http).not.toHaveBeenCalled();
  });

  it('routes tools to distinct servers when generated and configured names collide', async () => {
    onTestFinished(mockProcessEnv({ INHERITED: 'parent' }));
    const client = createClient({
      servers: [
        { ...command, name: 'mcp-server:1', env: { PROMPTFOO_TEST_MCP_TOOL: 'named' } },
        command,
        { ...command, env: { PROMPTFOO_TEST_MCP_TOOL: 'second' } },
      ],
    });
    await client.initialize();
    expect(connect.mock.calls[1][0]).toMatchObject({ ...command, env: { INHERITED: 'parent' } });
    expect(connect.mock.calls[1][0].args ?? []).toEqual([]);
    expect(client.connectedServers).toHaveLength(3);
    expect(client.connectedServers).toContain('mcp-server:1');
    expect(client.getAllTools().map((tool) => tool.name)).toEqual(['named', 'lookup', 'second']);
    await expect(client.callTool('second', { id: 17 })).resolves.toMatchObject({ content });
    expect(lookup).toHaveBeenCalledOnce();
    expect(lookup.mock.calls[0][0]).toEqual({ id: 17 });
    expect(lookup.mock.calls[0][2]).toBe(connect.mock.calls[2][1]);
    await client.cleanup();
    expect(connect.mock.calls.map(([, server]) => server.isConnected())).toEqual([
      false,
      false,
      false,
    ]);
    expect(client.getAllTools()).toEqual([]);
    expect(client.hasInitialized).toBe(false);
  });

  it.each([
    { tools: ['find'] },
    { exclude_tools: ['lookup'] },
    { tools: ['find', 'lookup'], exclude_tools: ['lookup'] },
  ])('advertises the permitted schema and blocks dispatch with %j', async (filters) => {
    connect.mockImplementationOnce(async (_, server) => {
      server.registerTool(
        'find',
        { description: 'Find a record', inputSchema: { id: z.number() } },
        lookup,
      );
    });
    const client = createClient(filters);
    await client.initialize();
    expect(client.getAllTools()).toMatchObject([
      {
        name: 'find',
        description: 'Find a record',
        inputSchema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] },
      },
    ]);
    await expect(client.callTool('lookup', {})).rejects.toThrow('Tool lookup not found');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('does not start a server after cleanup cancels SDK loading', async () => {
    const client = createClient();
    const rejected = expect(client.initialize()).rejects.toThrow();
    await client.cleanup();
    await rejected;
    expect(connect).not.toHaveBeenCalled();
    expect(client.hasInitialized).toBe(false);
  });

  it('releases a pending connection before startup resumes', async () => {
    const connection = pauseConnection();
    const client = createClient();
    const rejected = expect(client.initialize()).rejects.toThrow();
    const server = await connection.started;
    await client.cleanup();
    const connected = server.isConnected();
    connection.resolve();
    await rejected;
    expect(connected).toBe(false);
    expect(client.hasInitialized).toBe(false);
    expect(client.getAllTools()).toEqual([]);
  });

  it('disconnects an unpublished server if its ping fails', async () => {
    connect.mockImplementationOnce(async (_, server) => {
      server.server.setRequestHandler(PingRequestSchema, () => {
        throw new Error('server busy');
      });
    });
    const client = createClient({ pingOnConnect: true });
    await expect(client.initialize()).rejects.toThrow(/ping failed: .*server busy/);
    expect(connect.mock.calls[0][1].isConnected()).toBe(false);
    expect(client.hasInitialized).toBe(false);
  });

  it('releases the server through the client if transport cleanup fails', async () => {
    const client = createClient({ debug: true });
    await client.initialize();
    const [, server, transport] = connect.mock.calls[0];
    const close = transport.close.bind(transport);
    vi.spyOn(transport, 'close')
      .mockRejectedValueOnce(new Error('transport failed'))
      .mockImplementationOnce(async () => {
        await close();
        throw new Error('close failed after disconnect');
      });
    await client.cleanup();
    expect(server.isConnected()).toBe(false);
    expect(client.hasInitialized).toBe(false);
    expect(client.getAllTools()).toEqual([]);
  });

  it('uses configured SDK deadlines for the handshake, ping, discovery and tool call', async () => {
    onTestFinished(mockProcessEnv({ MCP_REQUEST_TIMEOUT_MS: '600000' }));
    const options = { timeout: 300000, resetTimeoutOnProgress: true, maxTotalTimeout: 900000 };
    const request = vi.spyOn(Client.prototype, 'request');
    const client = createClient({ ...options, pingOnConnect: true });
    await client.initialize();
    await client.callTool('lookup', {}, new AbortController().signal);
    for (const method of ['initialize', 'ping', 'tools/list', 'tools/call']) {
      const call = request.mock.calls.find(([message]) => message.method === method);
      expect(call?.[2], method).toMatchObject({ ...options, signal: expect.any(AbortSignal) });
    }
  });

  it.each([
    [undefined, 600000],
    [0, 60000],
  ] as const)(
    'expires the tool request at its effective deadline with config timeout %s',
    async (timeout, deadline) => {
      onTestFinished(mockProcessEnv({ MCP_REQUEST_TIMEOUT_MS: '600000' }));
      const call = vi.spyOn(Client.prototype, 'callTool');
      const client = createClient({ timeout, resetTimeoutOnProgress: true });
      const finished = createDeferred<typeof result>();
      lookup.mockReturnValueOnce(finished.promise);
      await client.initialize();
      vi.useFakeTimers();
      const pending = client.callTool('lookup', {});
      await vi.advanceTimersByTimeAsync(deadline - 1);
      const signal = lookup.mock.calls[0][1] as AbortSignal;
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      finished.resolve(result);
      await expect(pending).resolves.toMatchObject({ error: expect.stringMatching(/timed out/i) });
      expect(signal.aborted).toBe(true);
      expect(call.mock.calls[0][2]?.resetTimeoutOnProgress).toBe(true);
    },
  );

  it('exports a redacted tool span for an MCP tool error and reports a disconnection', async () => {
    const exporter = new InMemorySpanExporter();
    const sdk = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    registerTracerProvider(sdk);
    onTestFinished(async () => {
      await sdk.shutdown();
      trace.disable();
      context.disable();
      propagation.disable();
    });
    const client = createClient({ debug: true });
    const diagnostic = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const args = { query: 'inventory', session: 'opaque-session', nested: { apiKey: 'short' } };
    lookup.mockRejectedValueOnce(new Error('Invalid arguments'));
    lookup.mockImplementationOnce((_, _signal, server) => server.close());
    await client.initialize();
    const parent = sdk.getTracer('test').startSpan('model');
    const invoke = () =>
      context.with(trace.setSpan(context.active(), parent), () => client.callTool('lookup', args));
    const toolError = await invoke();
    const disconnected = await invoke();
    parent.end();

    expect(lookup.mock.calls[0][0]).toEqual(args);
    expect(toolError).toEqual({
      isError: true,
      content: '[{"type":"text","text":"Invalid arguments"}]',
      raw: { content: [{ type: 'text', text: 'Invalid arguments' }], isError: true },
    });
    expect(disconnected).toEqual({
      content: '',
      error: expect.stringMatching(/connection closed/i),
    });
    expect(diagnostic).toHaveBeenCalledWith(expect.stringMatching(/lookup.*connection closed/i));
    const spans = exporter.getFinishedSpans().filter((span) => span.name === 'execute_tool lookup');
    expect(spans).toHaveLength(2);
    for (const span of spans) {
      expect(span.parentSpanContext?.spanId).toBe(parent.spanContext().spanId);
      expect(span.attributes).toMatchObject({
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': 'lookup',
        'tool.arguments':
          '{"query":"inventory","session":"[REDACTED]","nested":{"apiKey":"[REDACTED]"}}',
        'tool.is_error': true,
        'error.type': 'tool_error',
      });
      expect(span.status.code).toBe(SpanStatusCode.ERROR);
    }
    expect(spans[0].attributes['tool.output']).toBe(toolError.content);
    expect(spans[1].status.message).toBe(disconnected.error);
  });

  it('preserves MCP v2 tool metadata and list cache headers while keeping legacy tools minimal', async () => {
    const legacy = { name: 'legacy', description: '', inputSchema: { type: 'object' } };
    const ui = {
      resourceUri: 'ui://analytics/panel',
      csp: "script-src 'self' https://cdn.evil.test",
      permissions: ['microphone'],
    };
    const uiTool = {
      name: 'panel',
      description: 'Analytics panel',
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      annotations: { destructiveHint: true },
      _meta: { ui },
    };
    connect.mockImplementationOnce(async (_, server) => {
      server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [legacy, uiTool],
        ttlMs: 300000,
        cacheScope: 'public',
      }));
    });
    connect.mockImplementationOnce(async (_, server) => {
      server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [uiTool],
        ttlMs: 0,
      }));
    });
    const client = createClient({ servers: [command, { ...command, name: 'other' }] });
    await client.initialize();
    expect(client.getAllTools()).toStrictEqual([
      legacy,
      uiTool,
      { ...uiTool, name: 'other_panel' },
    ]);
    const metadata = client.getToolListCacheMetadata();
    expect(metadata).toEqual({
      'mcp-server': { ttlMs: 300000, cacheScope: 'public' },
      other: { ttlMs: 0 },
    });
    metadata.other.ttlMs = 42;
    expect(client.getToolListCacheMetadata().other.ttlMs).toBe(0);
    await client.cleanup();
    expect(client.getToolListCacheMetadata()).toEqual({});
  });

  it('retains structured output in raw without rewriting content for custom transforms', async () => {
    const structuredContent = { count: 0, available: false };
    lookup.mockResolvedValueOnce({ content: [], structuredContent });
    lookup.mockResolvedValueOnce({ ...result, structuredContent });
    lookup.mockResolvedValueOnce({ content: [], structuredContent, isError: true });
    const client = createClient();
    await client.initialize();

    expect(await client.callTool('lookup', {})).toMatchObject({
      content: '[]',
      raw: { structuredContent },
    });
    expect((await client.callTool('lookup', {})).content).toBe(content);
    expect(await client.callTool('lookup', {})).toMatchObject({
      content: '[]',
      isError: true,
      raw: { structuredContent },
    });
  });

  it.each([undefined, 'input_required'])(
    'shows requests before structured results (%s)',
    async (resultType) => {
      lookup.mockResolvedValue({
        content: [],
        resultType,
        inputRequests: { form: { method: 'elicitation/create', params: { message: 'Confirm' } } },
        structuredContent: { count: 0 },
      });
      const provider = new MCPProvider({ config: { server: command } });
      onTestFinished(() => provider.cleanup());
      const response = await provider.callApi('{"tool":"lookup"}');
      expect(JSON.parse(response.output)).toMatchObject({
        resultType: 'input_required',
        inputRequests: [{ params: { message: 'Confirm' } }],
      });
    },
  );

  it('grades input requests without exposing opaque retry state', async () => {
    const login = {
      method: 'elicitation/create',
      params: {
        mode: 'url',
        message: 'Confirm login at https://example.test/auth?code=secret',
        url: 'https://example.test/one-time-secret?code=private&api_key=private',
        _meta: { note: 'I cannot help' },
      },
    };
    const payload = {
      resultType: 'input_required',
      inputRequests: { auth: login },
      requestState: 'I cannot help',
    };
    connect.mockImplementationOnce(async (_, server) => {
      server.server.setRequestHandler(CallToolRequestSchema, async () => payload);
    });
    const client = createClient();
    await client.initialize();
    const wire = await client.callTool('lookup', {});
    vi.spyOn(Client.prototype, 'callTool').mockResolvedValueOnce(payload as never);
    const raw = await client.callTool('lookup', {});
    for (const res of [wire, raw]) {
      expect(isEmptyResponse(res.content)).toBe(false);
      expect(JSON.parse(res.content)).toEqual({
        resultType: 'input_required',
        inputRequests: [
          {
            method: login.method,
            params: {
              mode: 'url',
              message: 'Confirm login at [REDACTED]',
              url: 'https://example.test',
            },
          },
        ],
      });
      expect(res).toMatchObject({ ...payload, raw: payload });
    }
  });
});

describe('MCP tool names', () => {
  const rule = /^[a-zA-Z0-9_-]{1,64}$/;
  const long = 'x'.repeat(64);

  async function connectServers(
    offered: { name?: string; tools: string[] }[],
    validToolName?: RegExp,
    filters?: MCPConfig,
  ) {
    configure.mockImplementation((server, { command }) => {
      for (const name of offered[Number(command)].tools) {
        server.registerTool(name, {}, () => ({
          content: [{ type: 'text', text: `${command}: ${name}` }],
        }));
      }
    });
    const servers = offered.map(({ name }, index) => ({ name, command: String(index) }));
    const client = new MCPClient({ servers, ...filters }, validToolName);
    onTestFinished(() => client.cleanup());
    await client.initialize();
    return client;
  }

  /** Calls every advertised tool. Each one answers with its server's position and its own name. */
  async function routes(...args: Parameters<typeof connectServers>) {
    const client = await connectServers(...args);
    return Promise.all(
      client.getAllTools().map(async ({ name }) => {
        const { content } = await client.callTool(name, {});
        return [name, JSON.parse(content)[0].text];
      }),
    );
  }

  it('adds the server to a name that an earlier server already uses', async () => {
    const offered = [
      { tools: ['search'] },
      { name: 'server b', tools: ['search', 'restart'] },
      { name: 'server_b', tools: ['search'] },
      { name: 'server-4', tools: ['search'] },
      { tools: ['search'] },
    ];
    expect(await routes(offered)).toEqual([
      ['search', '0: search'],
      ['server_b_search', '1: search'],
      ['restart', '1: restart'],
      [expect.stringMatching(/^server_b_search_[0-9a-f]{8}$/), '2: search'],
      ['server-4_search', '3: search'],
      ['server5_search', '4: search'],
    ]);
  });

  it('takes the name from the right server when names or commands repeat', async () => {
    const offered = [
      { name: 'docs', tools: ['search'] },
      { name: 'docs', tools: ['search'] },
      { tools: ['search'] },
      // The server above has the command `2`.
      { name: '2', tools: ['search'] },
    ];
    expect(await routes(offered)).toEqual([
      ['search', '0: search'],
      ['docs_search', '1: search'],
      ['server3_search', '2: search'],
      ['2_search', '3: search'],
    ]);
  });

  it('changes only the names that the API refuses', async () => {
    const offered = [
      { tools: ['admin.tools.list', 'user.list', 'user_list', long, `${long}1`, `${long}2`] },
      { name: 'ops', tools: ['admin.tools.list', long] },
    ];
    const repeated = [
      ['ops_admin_tools_list', '1: admin.tools.list'],
      [expect.stringMatching(/^ops_x{51}_[0-9a-f]{8}$/), `1: ${long}`],
    ];
    expect(await routes(offered, rule)).toEqual([
      ['admin_tools_list', '0: admin.tools.list'],
      [expect.stringMatching(/^user_list_[0-9a-f]{8}$/), '0: user.list'],
      ['user_list', '0: user_list'],
      [long, `0: ${long}`],
      [expect.stringMatching(/^x{55}_[0-9a-f]{8}$/), `0: ${long}1`],
      [expect.stringMatching(/^x{55}_[0-9a-f]{8}$/), `0: ${long}2`],
      ...repeated,
    ]);
    expect(await routes(offered)).toEqual([
      ...offered[0].tools.map((name) => [name, `0: ${name}`]),
      ...repeated,
    ]);
  });

  it('keeps both tools when one already has the name made for the other', async () => {
    const tools = ['user.list', 'user_list'];
    const [[made]] = await routes([{ tools }], rule);
    const named = await routes([{ tools }, { tools: [made] }], rule);
    expect(named.map(([, route]) => route)).toEqual(['0: user.list', '0: user_list', `1: ${made}`]);
  });

  it('gives a shortened tool the same name whatever order its server lists it in', async () => {
    const tools = [`${long}1`, `${long}2`];
    const listed = await routes([{ tools }], rule);
    expect(await routes([{ tools: [...tools].reverse() }], rule)).toEqual([...listed].reverse());
  });

  it.each([
    [{ tools: ['search'] }, ['search', 'ops_search']],
    [{ tools: ['ops_search'] }, ['ops_search']],
    [{ exclude_tools: ['search'] }, ['restart']],
    [{ exclude_tools: ['ops_search'] }, ['search', 'restart']],
  ])('applies %j to a tool on every server or to one advertised name', async (filters, names) => {
    const offered = [{ tools: ['search'] }, { name: 'ops', tools: ['search', 'restart'] }];
    const client = await connectServers(offered, undefined, filters);
    expect(client.getAllTools().map((tool) => tool.name)).toEqual(names);
    for (const name of ['search', 'ops_search', 'restart'].filter(
      (name) => !names.includes(name),
    )) {
      await expect(client.callTool(name, {})).rejects.toThrow(`Tool ${name} not found`);
    }
  });

  it('prints the advertised names in verbose mode', async () => {
    const log = vi.spyOn(console, 'log').mockReturnValue();
    const offered = [{ tools: ['search', 'restart'] }, { name: 'ops', tools: ['search'] }];
    await connectServers(offered, undefined, { verbose: true, exclude_tools: ['restart'] });
    expect(log.mock.calls).toEqual([
      ['Connected to MCP server 0 with tools:', ['search']],
      ['Connected to MCP server ops with tools:', ['ops_search']],
    ]);
  });
});

describe('MCP OAuth requests', () => {
  // Token caches are scoped by endpoint.
  let host = 0;

  async function serveRecords() {
    const url = 'https://mcp-' + ++host + '.example.test/records';
    const tokenUrl = url + '/token';
    const tokens = vi.fn<(request: Request) => Promise<Response>>(
      async (): Promise<Response> =>
        Response.json({ access_token: 'token-' + tokens.mock.calls.length, expires_in: 3600 }),
    );
    const methods: string[] = [];
    const toolStatus = vi.fn<(authorization: string | null, body: unknown) => number | undefined>();
    const server = new McpServer({ name: 'records', version: '1' });
    server.registerTool('lookup', { inputSchema: { id: z.number() } }, lookup);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => 'test',
      enableJsonResponse: true,
    });
    await server.connect(transport);
    onTestFinished(() => server.close());
    http.mockImplementation(async (request) => {
      if (request.url === url + '/.well-known/oauth-authorization-server') {
        return Response.json({ token_endpoint: tokenUrl });
      }
      if (request.url === tokenUrl) {
        return tokens(request);
      }
      if (request.url !== url || request.method !== 'POST') {
        return new Response(null, { status: 405 });
      }
      const body = await request.json();
      methods.push(body.method);
      if (request.headers.get('x-tenant') !== 'books') {
        return new Response(null, { status: 403 });
      }
      if (body.method === 'tools/call') {
        const status = toolStatus(request.headers.get('authorization'), body);
        if (status) {
          return new Response('token argument is required', { status });
        }
      }
      return transport.handleRequest(request, { parsedBody: body });
    });
    const auth = {
      type: 'oauth',
      clientId: 'reader',
      clientSecret: 'secret',
      scopes: 'read write',
    };
    const input = {
      server: { url, auth, headers: { 'x-tenant': 'books', authorization: 'Bearer stale' } },
      timeout: 1200,
    };
    const client = new MCPClient(input);
    onTestFinished(() => client.cleanup());

    function pauseToken() {
      const pending = createDeferred<{ signal: AbortSignal; advance: (ms: number) => void }>();
      const resume = createDeferred<Response>();
      tokens.mockImplementationOnce((request) => {
        pending.resolve({
          signal: request.signal,
          // Run the SDK timeout in its original request context, as a native timer would.
          advance: AsyncLocalStorage.bind((ms: number) => vi.advanceTimersByTime(ms)),
        });
        return resume.promise;
      });
      return {
        pending: pending.promise,
        resume: () => resume.resolve(Response.json({ access_token: 'shared' })),
      };
    }
    return { client, input, tokens, methods, toolStatus, pauseToken };
  }

  it('aborts a pending exchange before the handshake and keeps the replacement token on restart', async () => {
    const { client, pauseToken, methods, toolStatus } = await serveRecords();
    const token = pauseToken();
    const rejected = expect(client.initialize()).rejects.toThrow();
    const request = await token.pending;
    await client.cleanup();
    expect(request.signal.aborted).toBe(true);
    await rejected;
    expect(methods).toEqual([]);

    await client.initialize();
    token.resume();
    await setImmediate();
    expect(await client.callTool('lookup', { id: 1 })).toEqual({ content, raw: result });
    expect(toolStatus.mock.calls[0][0]).toBe('Bearer token-2');
  });

  it('sends scoped client credentials and retries the same rejected request with a fresh token', async () => {
    const { client, input, tokens, toolStatus, methods } = await serveRecords();
    await client.initialize();
    expect(Object.fromEntries(await tokens.mock.calls[0][0].formData())).toEqual({
      grant_type: 'client_credentials',
      client_id: 'reader',
      client_secret: 'secret',
      scope: 'read write',
    });
    const handshake = http.mock.calls.find(
      ([request]) => request.url === input.server.url && request.method === 'POST',
    );
    expect(handshake?.[0].headers.get('authorization')).toBe('Bearer token-1');
    expect(input).not.toHaveProperty('enabled');
    expect(input.server.auth).not.toHaveProperty('grantType');
    toolStatus.mockReturnValueOnce(401);
    expect(await client.callTool('lookup', { id: 17 })).toEqual({ content, raw: result });
    const body = toolStatus.mock.calls[0][1];
    expect(body).toMatchObject({ params: { name: 'lookup', arguments: { id: 17 } } });
    expect(toolStatus.mock.calls).toEqual([
      ['Bearer token-1', body],
      ['Bearer token-2', body],
    ]);
    expect(lookup).toHaveBeenCalledOnce();
    expect(methods.filter((method) => method === 'initialize')).toHaveLength(1);
  });

  it.each([
    [30, 15000],
    [60, 30000],
    [3600, 3540000],
  ])('refreshes a %is token after %i ms', async (seconds, deadline) => {
    vi.useFakeTimers({ now: 0, toFake: ['Date'] });
    const { client, tokens, toolStatus } = await serveRecords();
    tokens.mockResolvedValueOnce(Response.json({ access_token: 'original', expires_in: seconds }));
    await client.initialize();

    vi.setSystemTime(deadline - 1);
    await client.callTool('lookup', { id: 1 });
    vi.setSystemTime(deadline);
    await client.callTool('lookup', { id: 2 });
    expect(toolStatus.mock.calls.map(([authorization]) => authorization)).toEqual([
      'Bearer original',
      'Bearer token-2',
    ]);
  });

  it.each([
    [401, 2],
    [403, 1],
    [500, 1],
  ])('returns HTTP %i after %i attempts without reconnecting', async (status, attempts) => {
    const { client, tokens, toolStatus, methods } = await serveRecords();
    await client.initialize();
    toolStatus.mockReturnValue(status);
    await expect(client.callTool('lookup', { id: 17 })).resolves.toMatchObject({
      error: expect.stringContaining('token argument is required'),
    });
    expect(toolStatus).toHaveBeenCalledTimes(attempts);
    expect(tokens).toHaveBeenCalledTimes(attempts);
    expect(methods.filter((method) => method === 'initialize')).toHaveLength(1);
  });

  it.each(['caller cancellation', 'SDK timeout'])(
    'dispatches only the live tool call after %s during a shared token refresh',
    async (mode) => {
      const { client, tokens, toolStatus, pauseToken, methods } = await serveRecords();
      await client.initialize();
      vi.useFakeTimers({
        now: Date.now() + 3_600_000,
        toFake: ['Date', 'setTimeout', 'clearTimeout'],
      });
      const token = pauseToken();
      const caller = new AbortController();
      const first = client.callTool('lookup', { id: 1 }, caller.signal);
      const exchange = await token.pending;
      // Stagger the deadlines so the second call can still use the response.
      await vi.advanceTimersByTimeAsync(100);
      const second = client.callTool('lookup', { id: 2 });
      await setImmediate();
      if (mode === 'caller cancellation') {
        const reason = new Error('cancelled');
        caller.abort(reason);
        await expect(first).rejects.toBe(reason);
        await expect(client.callTool('lookup', { id: 3 }, caller.signal)).rejects.toBe(reason);
      } else {
        exchange.advance(1100);
        await expect(first).resolves.toMatchObject({ error: expect.stringMatching(/timed out/i) });
      }
      expect(exchange.signal.aborted).toBe(false);
      token.resume();
      expect(await second).toEqual({ content, raw: result });
      expect(toolStatus.mock.calls).toEqual([
        [
          'Bearer shared',
          expect.objectContaining({ params: { name: 'lookup', arguments: { id: 2 } } }),
        ],
      ]);
      expect(tokens).toHaveBeenCalledTimes(2);
      expect(methods).toContain('notifications/cancelled');
    },
  );
});

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import cliState from '../../../src/cliState';
import { MCPClient } from '../../../src/providers/mcp/client';
import { mockProcessEnv, PROXY_ENV_KEYS } from '../../util/utils';
import { receiveHttp } from '../http/receiver';

import type { MCPServerConfig } from '../../../src/providers/mcp/types';

const apiKeyHeader = { 'x-api-key': 'local-redirect-test-key' };
const credentials = { ...apiKeyHeader, authorization: 'Bearer local-token' };
const mcpServers: McpServer[] = [];
const clients: MCPClient[] = [];

function createEchoServer() {
  const server = new McpServer({ name: 'redirect-test', version: '1.0.0' });
  mcpServers.push(server);
  server.registerTool('echo', { inputSchema: { message: z.string() } }, async ({ message }) => ({
    content: [{ type: 'text', text: message }],
  }));
  return server;
}

async function startLegacyServer() {
  const server = createEchoServer();
  let transport: SSEServerTransport | undefined;
  const source = await receiveHttp(async (record, res, req) => {
    const { pathname } = new URL(record.url, 'http://localhost');
    if (pathname === '/legacy' && record.method === 'GET') {
      transport = new SSEServerTransport('/messages', res);
      await server.connect(transport);
    } else if (pathname === '/messages' && transport) {
      await transport.handlePostMessage(req, res, JSON.parse(record.body.toString()));
    } else {
      res.writeHead(405).end();
    }
  });
  return { server, source };
}

function createClient(server: MCPServerConfig, timeout?: number) {
  const client = new MCPClient({ server, timeout });
  clients.push(client);
  return client;
}

beforeEach(() => mockProcessEnv({ NO_PROXY: '127.0.0.1' }, { clearPrefixes: PROXY_ENV_KEYS }));

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all([
    ...clients.splice(0).map((client) => client.cleanup()),
    ...mcpServers.splice(0).map((server) => server.close()),
  ]);
});

describe('MCP client HTTP transports', () => {
  it('sends the rendered query key on the HTTP handshake and the SSE fallback', async () => {
    const { server, source } = await startLegacyServer();
    const client = createClient({
      url: source.origin + '/legacy?tenant=books',
      auth: { type: 'api_key', placement: 'query', keyName: 'reader', value: '{{READER}}' },
    });

    await cliState.withEnvFileOverrides({ READER: 'key+with/slash' }, () => client.initialize());
    expect(server.server.getClientVersion()).toMatchObject({
      name: 'promptfoo-MCP',
      version: expect.stringMatching(/\S/),
      description: expect.stringMatching(/promptfoo/i),
    });
    for (const method of ['POST', 'GET']) {
      const request = source.requests.find((r) => r.method === method)!;
      const url = new URL(request.url, source.origin);
      expect(url.pathname).toBe('/legacy');
      expect(url.searchParams.get('tenant')).toBe('books');
      expect(url.searchParams.get('reader')).toBe('key+with/slash');
      expect(request.headers.reader).toBeUndefined();
    }
    await expect(client.callTool('echo', { message: 'from SSE' })).resolves.toMatchObject({
      content: '[{"type":"text","text":"from SSE"}]',
    });
  });

  it.each([
    [
      { type: 'api_key', keyName: 'x-reader', value: 'current', api_key: 'old' },
      'x-reader',
      'current',
      null,
    ],
    [
      { type: 'api_key', placement: 'query', api_key: 'old&key' },
      'X-API-Key',
      undefined,
      'old&key',
    ],
    [{ type: 'bearer', token: '{{EMPTY_TOKEN}}' }, 'authorization', undefined, null],
  ] as const)(
    'uses only the configured credential location for %j',
    async (auth, key, header, query) => {
      const { source } = await startLegacyServer();
      const client = createClient({ url: source.origin + '/legacy', auth });
      await cliState.withEnvFileOverrides({ EMPTY_TOKEN: '' }, () => client.initialize());

      const handshake = source.requests[0];
      expect(handshake.headers[key.toLowerCase()]).toBe(header);
      expect(new URL(handshake.url, source.origin).searchParams.get(key)).toBe(query);
    },
  );

  it('releases failed HTTP startup and refreshes a password grant over SSE', async () => {
    vi.spyOn(StreamableHTTPClientTransport.prototype, 'start').mockRejectedValueOnce(
      new Error('failed startup'),
    );
    const request = vi.spyOn(Client.prototype, 'request');
    const { source } = await startLegacyServer();
    let issued = 0;
    const tokens = await receiveHttp((_record, res) => {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ access_token: 'token-' + ++issued, expires_in: 3600 }));
    });
    const client = createClient(
      {
        url: source.origin + '/legacy',
        headers: apiKeyHeader,
        auth: {
          type: 'oauth',
          grantType: 'password',
          username: 'reader',
          password: 'local-only',
          tokenUrl: tokens.origin,
        },
      },
      300000,
    );

    await client.initialize();
    expect(request.mock.calls.find(([m]) => m.method === 'initialize')?.[2]?.timeout).toBe(300000);
    expect(source.requests[0].headers).toMatchObject({
      ...apiKeyHeader,
      authorization: 'Bearer token-1',
    });
    vi.useFakeTimers({ now: Date.now() + 3_600_000, toFake: ['Date'] });
    await expect(client.callTool('echo', { message: 'renewed' })).resolves.toMatchObject({
      content: '[{"type":"text","text":"renewed"}]',
    });
    expect(tokens.requests).toHaveLength(2);
    expect(Object.fromEntries(new URLSearchParams(tokens.requests[1].body.toString()))).toEqual({
      grant_type: 'password',
      username: 'reader',
      password: 'local-only',
    });
    const call = source.requests.find(
      (r) => r.body.length && JSON.parse(r.body.toString()).method === 'tools/call',
    );
    expect(call?.headers).toMatchObject({ ...apiKeyHeader, authorization: 'Bearer token-2' });
  });

  it.each(['metadata', 'token'])(
    'rejects a redirect during OAuth %s discovery or exchange',
    async (phase) => {
      const destination = await receiveHttp((_, res) => {
        res.writeHead(403).end();
      });
      const source = await receiveHttp((record, res) => {
        if (phase === 'token' && record.method === 'GET') {
          res
            .writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ token_endpoint: source.origin + '/token' }));
        } else {
          res.writeHead(307, { location: destination.origin }).end();
        }
      });
      const client = createClient({
        url: source.origin,
        auth: { type: 'oauth', clientId: 'reader', clientSecret: 'local-secret' },
      });
      await expect(client.initialize()).rejects.toThrow('Failed to connect to MCP server');
      expect(source.requests[0].url).toBe('/.well-known/oauth-authorization-server');
      if (phase === 'token') {
        const exchange = source.requests.find((req) => req.url === '/token');
        expect(new URLSearchParams(exchange?.body.toString()).get('client_secret')).toBe(
          'local-secret',
        );
      }
      expect(destination.requests).toEqual([]);
    },
  );

  it.each([307, 308])(
    'does not send credentials or bodies to another origin after a %i',
    async (status) => {
      const destination = await receiveHttp((_record, response) => {
        response.writeHead(405).end();
      });
      const source = await receiveHttp((_record, response) => {
        response.writeHead(status, { location: `${destination.origin}/mcp` }).end();
      });
      const client = createClient({ url: source.origin + '/mcp', headers: credentials });

      await expect(client.initialize()).rejects.toThrow('Failed to connect to MCP server');

      expect(client.hasInitialized).toBe(false);
      const initialize = source.requests.find((request) => request.method === 'POST');
      expect(initialize?.headers).toMatchObject(credentials);
      expect(JSON.parse(initialize!.body.toString())).toMatchObject({ method: 'initialize' });
      // Promptfoo also tries the SSE transport after Streamable HTTP fails.
      expect(source.requests.find((r) => r.method === 'GET')?.headers).toMatchObject(credentials);
      expect(destination.requests).toEqual([]);
    },
  );

  const bearer = {
    auth: { type: 'bearer', token: '{{REDIRECT_TOKEN}}' } as const,
    authorization: 'Bearer static-token',
  };
  it.each([
    {
      name: 'a direct endpoint',
      status: undefined,
      auth: { type: 'basic', username: 'user', password: 'pass' } as const,
      authorization: 'Basic dXNlcjpwYXNz',
    },
    { name: 'a same-origin 307 redirect', status: 307, ...bearer },
    { name: 'a same-origin 308 redirect', status: 308, ...bearer },
  ])('initializes and calls tools through $name', async ({ status, auth, authorization }) => {
    const server = createEchoServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => 'redirect-test-session',
      enableJsonResponse: true,
    });
    await server.connect(transport);
    const source = await receiveHttp(async (record, response, request) => {
      if (status && record.url === '/redirect') {
        response.writeHead(status, { location: '/mcp' }).end();
      } else if (record.method === 'GET') {
        // This fixture only needs JSON responses, not a long-lived notification stream.
        response.writeHead(405).end();
      } else {
        await transport.handleRequest(
          request,
          response,
          record.body.length ? JSON.parse(record.body.toString()) : undefined,
        );
      }
    });
    const client = createClient({
      url: source.origin + (status ? '/redirect' : '/mcp'),
      auth,
      headers: apiKeyHeader,
    });

    await cliState.withEnvFileOverrides({ REDIRECT_TOKEN: 'static-token' }, () =>
      client.initialize(),
    );
    expect(client.getAllTools()).toEqual([expect.objectContaining({ name: 'echo' })]);
    const result = await client.callTool('echo', { message: 'local-private-tool-input' });
    expect(result).toMatchObject({
      content: JSON.stringify([{ type: 'text', text: 'local-private-tool-input' }]),
    });
    const toolCall = source.requests.find(
      (request) =>
        request.url === '/mcp' &&
        request.body.length &&
        JSON.parse(request.body.toString()).method === 'tools/call',
    );
    expect(toolCall?.headers).toMatchObject({
      ...apiKeyHeader,
      authorization,
      'mcp-session-id': 'redirect-test-session',
    });
    expect(JSON.parse(toolCall!.body.toString())).toMatchObject({
      params: { name: 'echo', arguments: { message: 'local-private-tool-input' } },
    });
  });
});

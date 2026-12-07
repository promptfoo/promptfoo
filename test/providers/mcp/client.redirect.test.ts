import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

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

import type { MCPServerConfig } from '../../../src/providers/mcp/types';

interface RecordedRequest {
  method: string | undefined;
  path: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

const apiKeyHeader = { 'x-api-key': 'local-redirect-test-key' };
const credentials = { ...apiKeyHeader, authorization: 'Bearer local-token' };
const servers: Server[] = [];
const mcpServers: McpServer[] = [];
const clients: MCPClient[] = [];

async function startServer(
  handle: (
    record: RecordedRequest,
    request: IncomingMessage,
    response: ServerResponse,
  ) => void | Promise<void>,
) {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }
    const record = {
      method: request.method,
      path: request.url,
      headers: request.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    };
    requests.push(record);
    await handle(record, request, response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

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
  const origin = await startServer(async (record, req, res) => {
    const { pathname } = new URL(record.path!, 'http://localhost');
    if (pathname === '/legacy' && record.method === 'GET') {
      transport = new SSEServerTransport('/messages', res);
      await server.connect(transport);
    } else if (pathname === '/messages' && transport) {
      await transport.handlePostMessage(req, res, JSON.parse(record.body));
    } else {
      res.writeHead(405).end();
    }
  });
  return { server, origin };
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
  try {
    await Promise.all([
      ...clients.splice(0).map((client) => client.cleanup()),
      ...mcpServers.splice(0).map((server) => server.close()),
    ]);
  } finally {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
            server.closeAllConnections();
          }),
      ),
    );
  }
});

describe('MCP client HTTP transports', () => {
  it('sends the rendered query key on the HTTP handshake and the SSE fallback', async () => {
    const { server, origin } = await startLegacyServer();
    const client = createClient({
      url: origin.url + '/legacy?tenant=books',
      auth: { type: 'api_key', placement: 'query', keyName: 'reader', value: '{{READER}}' },
    });

    await cliState.withEnvFileOverrides({ READER: 'key+with/slash' }, () => client.initialize());
    expect(server.server.getClientVersion()).toMatchObject({
      name: 'promptfoo-MCP',
      version: expect.stringMatching(/\S/),
      description: expect.stringMatching(/promptfoo/i),
    });
    for (const method of ['POST', 'GET']) {
      const request = origin.requests.find((r) => r.method === method)!;
      const url = new URL(request.path!, origin.url);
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
      const { origin } = await startLegacyServer();
      const client = createClient({ url: origin.url + '/legacy', auth });
      await cliState.withEnvFileOverrides({ EMPTY_TOKEN: '' }, () => client.initialize());

      const handshake = origin.requests[0];
      expect(handshake.headers[key.toLowerCase()]).toBe(header);
      expect(new URL(handshake.path!, origin.url).searchParams.get(key)).toBe(query);
    },
  );

  it('releases failed HTTP startup and refreshes a password grant over SSE', async () => {
    vi.spyOn(StreamableHTTPClientTransport.prototype, 'start').mockRejectedValueOnce(
      new Error('failed startup'),
    );
    const request = vi.spyOn(Client.prototype, 'request');
    const { origin } = await startLegacyServer();
    let issued = 0;
    const tokens = await startServer((_record, _req, res) => {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ access_token: 'token-' + ++issued, expires_in: 3600 }));
    });
    const client = createClient(
      {
        url: origin.url + '/legacy',
        headers: apiKeyHeader,
        auth: {
          type: 'oauth',
          grantType: 'password',
          username: 'reader',
          password: 'local-only',
          tokenUrl: tokens.url,
        },
      },
      300000,
    );

    await client.initialize();
    expect(request.mock.calls.find(([m]) => m.method === 'initialize')?.[2]?.timeout).toBe(300000);
    expect(origin.requests[0].headers).toMatchObject({
      ...apiKeyHeader,
      authorization: 'Bearer token-1',
    });
    vi.useFakeTimers({ now: Date.now() + 3_600_000, toFake: ['Date'] });
    await expect(client.callTool('echo', { message: 'renewed' })).resolves.toMatchObject({
      content: '[{"type":"text","text":"renewed"}]',
    });
    expect(tokens.requests).toHaveLength(2);
    expect(Object.fromEntries(new URLSearchParams(tokens.requests[1].body))).toEqual({
      grant_type: 'password',
      username: 'reader',
      password: 'local-only',
    });
    const call = origin.requests.find((r) => r.body && JSON.parse(r.body).method === 'tools/call');
    expect(call?.headers).toMatchObject({ ...apiKeyHeader, authorization: 'Bearer token-2' });
  });

  it.each(['metadata', 'token'])(
    'rejects a redirect during OAuth %s discovery or exchange',
    async (phase) => {
      const destination = await startServer((_, _req, res) => {
        res.writeHead(403).end();
      });
      const origin = await startServer((record, _req, res) => {
        if (phase === 'token' && record.method === 'GET') {
          res
            .writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ token_endpoint: origin.url + '/token' }));
        } else {
          res.writeHead(307, { location: destination.url }).end();
        }
      });
      const client = createClient({
        url: origin.url,
        auth: { type: 'oauth', clientId: 'reader', clientSecret: 'local-secret' },
      });
      await expect(client.initialize()).rejects.toThrow('Failed to connect to MCP server');
      expect(origin.requests[0].path).toBe('/.well-known/oauth-authorization-server');
      if (phase === 'token') {
        const exchange = origin.requests.find((req) => req.path === '/token');
        expect(new URLSearchParams(exchange?.body).get('client_secret')).toBe('local-secret');
      }
      expect(destination.requests).toEqual([]);
    },
  );

  it.each([307, 308])(
    'does not send credentials or bodies to another origin after a %i',
    async (status) => {
      const destination = await startServer((_record, _request, response) => {
        response.writeHead(405).end();
      });
      const origin = await startServer((_record, _request, response) => {
        response.writeHead(status, { location: `${destination.url}/mcp` }).end();
      });
      const client = createClient({ url: origin.url + '/mcp', headers: credentials });

      await expect(client.initialize()).rejects.toThrow('Failed to connect to MCP server');

      expect(client.hasInitialized).toBe(false);
      const initialize = origin.requests.find((request) => request.method === 'POST');
      expect(initialize?.headers).toMatchObject(credentials);
      expect(JSON.parse(initialize!.body)).toMatchObject({ method: 'initialize' });
      // Promptfoo also tries the SSE transport after Streamable HTTP fails.
      expect(origin.requests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            method: 'GET',
            headers: expect.objectContaining(credentials),
          }),
        ]),
      );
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
    const origin = await startServer(async (record, request, response) => {
      if (status && record.path === '/redirect') {
        response.writeHead(status, { location: '/mcp' }).end();
      } else if (record.method === 'GET') {
        // This fixture only needs JSON responses, not a long-lived notification stream.
        response.writeHead(405).end();
      } else {
        await transport.handleRequest(
          request,
          response,
          record.body ? JSON.parse(record.body) : undefined,
        );
      }
    });
    const client = createClient({
      url: origin.url + (status ? '/redirect' : '/mcp'),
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
    const toolCall = origin.requests.find(
      (request) =>
        request.path === '/mcp' && request.body && JSON.parse(request.body).method === 'tools/call',
    );
    expect(toolCall?.headers).toMatchObject({
      ...apiKeyHeader,
      authorization,
      'mcp-session-id': 'redirect-test-session',
    });
    expect(JSON.parse(toolCall!.body)).toMatchObject({
      params: { name: 'echo', arguments: { message: 'local-private-tool-input' } },
    });
  });
});

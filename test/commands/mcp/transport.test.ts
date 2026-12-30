import { randomUUID } from 'node:crypto';
import { createServer, request as httpRequest, Server } from 'node:http';

import { getRequestListener } from '@hono/node-server';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { Command } from 'commander';
import { expect, it, onTestFinished, vi } from 'vitest';
import * as assertions from '../../../src/assertions/index';
import { mcpCommand } from '../../../src/commands/mcp';
import logger from '../../../src/logger';
import { createDeferred, mockProcessEnv } from '../../util/utils';

vi.mock('../../../src/telemetry');

import type { AddressInfo } from 'node:net';

import type { JSONRPCResponse } from '@modelcontextprotocol/sdk/types.js';

vi.mock('node:crypto', async (importOriginal) => {
  const crypto = await importOriginal<typeof import('node:crypto')>();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});
vi.mock('@modelcontextprotocol/sdk/server/streamableHttp.js', () => {
  throw new Error('The SDK Node transport must not load its nested Hono adapter');
});

async function listen() {
  const restore = mockProcessEnv({ MCP_TRANSPORT: undefined });
  const started = createDeferred<Server>();
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const existing = new Set(signals.flatMap((signal) => process.listeners(signal)));
  const listen = Server.prototype.listen;
  let server: Server | undefined;
  vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(function (this: Server, ...args) {
    server = this;
    this.once('listening', () => started.resolve(this));
    this.once('error', started.reject);
    return Reflect.apply(listen, this, [0, '127.0.0.1', args.at(-1)]);
  });
  const program = new Command();
  mcpCommand(program);
  const running = program.parseAsync(['mcp'], { from: 'user' }).then(() => 'stopped');
  onTestFinished(async () => {
    try {
      for (const signal of signals) {
        for (const handler of process.listeners(signal)) {
          if (!existing.has(handler)) {
            process.removeListener(signal, handler);
            handler(signal);
          }
        }
      }
      server?.closeAllConnections();
      await running;
    } finally {
      vi.restoreAllMocks();
      restore();
    }
  });
  const listener = await Promise.race([
    started.promise,
    running.then(() => {
      throw new Error('Unexpected shutdown');
    }),
  ]);
  const endpoint = 'http://127.0.0.1:' + (listener.address() as AddressInfo).port + '/mcp';
  return { endpoint, running };
}

async function messages(response: Response): Promise<JSONRPCResponse[]> {
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  return (await response.text())
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
}

function rawRequest(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
) {
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const request = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: body === undefined ? 'GET' : 'POST',
        headers,
        agent: false,
        signal: controller.signal,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () =>
          resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    request.once('error', reject);
    request.end(body);
  });
}

async function listenAdapter(handler: (request: Request) => Response) {
  const server = createServer(getRequestListener(handler, { overrideGlobalObjects: false }));
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const started = createDeferred<void>();
  server.once('error', started.reject);
  server.listen(0, '127.0.0.1', () => started.resolve());
  await started.promise;
  return (server.address() as AddressInfo).port;
}

it('rejects invalid hosts, malformed requests and oversized MCP batches before dispatch, preserving the HTTP session', async () => {
  const original = { Request, Response };
  const { endpoint, running } = await listen();
  expect(globalThis.Request).toBe(original.Request);
  expect(globalThis.Response).toBe(original.Response);
  const run = vi.spyOn(assertions, 'runAssertions');
  const log = vi.spyOn(logger, 'error');
  let sessionId: string | null = null;
  const post = (body: unknown) =>
    fetch(endpoint, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  const initialized = await post({
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    },
  });
  expect(await messages(initialized)).toMatchObject([{ id: 0, result: { capabilities: {} } }]);
  sessionId = initialized.headers.get('mcp-session-id');
  expect(vi.mocked(randomUUID).mock.results).toContainEqual({ type: 'return', value: sessionId });
  const ready = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  expect(ready.status).toBe(202);
  await ready.text();

  const request = (id: number) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name: 'run_assertion',
      arguments: { output: 'ok', assertion: { type: 'equals', value: 'ok' } },
    },
  });
  const blocked = await post({
    jsonrpc: '2.0',
    id: 102,
    method: 'tools/call',
    params: { name: 'test_provider', arguments: { provider: 'exec:inert-fixture' } },
  });
  expect(await messages(blocked)).toMatchObject([
    {
      result: {
        isError: true,
        content: [{ text: expect.stringContaining('disabled over HTTP') }],
      },
    },
  ]);

  const batch = Array.from({ length: 100 }, (_, i) => request(i + 1));
  const results = await messages(await post(batch));
  expect(new Set(results.map((r) => r.id))).toEqual(new Set(batch.map((r) => r.id)));
  expect(results).toHaveLength(100);
  for (const message of results) {
    expect(message).toMatchObject({
      result: {
        isError: false,
        content: [{ type: 'text', text: expect.stringContaining('"pass": true') }],
      },
    });
  }
  expect(run).toHaveBeenCalledTimes(100);

  const rejected = await post([...batch, request(101)]);
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toEqual({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32600, message: expect.stringContaining('100 messages') },
  });

  const canary = 'private-request-field';
  const malformed = await post(
    '{"secret":"' + canary + '","padding":"' + 'x'.repeat(512) + '","broken":}',
  );
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toEqual({ error: 'Bad Request' });
  expect(JSON.stringify(log.mock.calls)).toContain('SyntaxError');
  expect(JSON.stringify(log.mock.calls)).not.toContain(canary);
  expect(run).toHaveBeenCalledTimes(100);

  // The numeric hostname expands to 0.0.0.1, matching the malformed Host's length.
  // Send it on the wire so URL normalization cannot remove the injected path first.
  const invalidHost = await rawRequest(
    Number(new URL(endpoint).port),
    '/mcp',
    {
      Host: '1/admin',
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
      'mcp-session-id': sessionId!,
    },
    JSON.stringify(request(101)),
  );
  expect(invalidHost).toEqual({ status: 400, body: '' });
  expect(run).toHaveBeenCalledTimes(100);

  expect(await messages(await post(request(102)))).toMatchObject([
    { id: 102, result: { isError: false } },
  ]);
  expect(run).toHaveBeenCalledTimes(101);
  expect(await Promise.race([running, 'listening'])).toBe('listening');
});

it('rejects encoded dot segments before adapter dispatch while allowing ordinary paths and queries', async () => {
  const handle = vi.fn((request: Request) => {
    const url = new URL(request.url);
    return new Response(url.pathname + url.search);
  });
  const port = await listenAdapter(handle);
  for (const path of [
    '/public/%2e%2e/admin',
    '/public/%2E%2E/admin',
    '/public/.%2e/admin',
    '/public/%2e./admin',
    '/public/%2e/admin',
  ]) {
    expect(await rawRequest(port, path), path).toEqual({ status: 400, body: '' });
  }
  expect(handle).not.toHaveBeenCalled();

  for (const path of [
    '/public?next=/%2e%2e/admin',
    '/public/a%2e%2e/admin',
    '/public/%2e%2e%2e/admin',
    '/healthy',
  ]) {
    expect(await rawRequest(port, path)).toEqual({ status: 200, body: path });
  }
  expect(handle).toHaveBeenCalledTimes(4);
});

it('does not expose response-stream errors and keeps the adapter available', async () => {
  const canary = 'private-adapter-error-canary';
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const port = await listenAdapter((request) => {
    if (new URL(request.url).pathname === '/healthy') {
      return new Response('healthy');
    }
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error(canary));
        },
      }),
    );
  });

  const response = await rawRequest(port, '/broken');
  expect(response).toEqual({ status: 500, body: 'Internal Server Error' });
  expect(response.body).not.toContain(canary);
  expect(await rawRequest(port, '/healthy')).toEqual({ status: 200, body: 'healthy' });
});
it('preserves import failures from an installed SDK', async () => {
  const { loadMcpDependency } = await import('../../../src/util/mcpServer');
  const failure = Object.assign(new Error("Cannot find package 'fixture-dependency'"), {
    code: 'ERR_MODULE_NOT_FOUND',
  });
  await expect(loadMcpDependency(Promise.reject(failure))).rejects.toBe(failure);
});

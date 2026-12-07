import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';

const token = 'synthetic-local-websocket-token';
const require = createRequire(import.meta.url);
const responseMessage =
  require('../../examples/config-websockets/streaming/server/response-message.cjs') as (
    response: unknown,
  ) => { type: string; message: string };

async function availablePort(): Promise<number> {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Could not allocate a local port');
  }
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

function waitForReady(child: ChildProcessWithoutNullStreams, message: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => finish(new Error('WebSocket fixture did not start')), 10_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(message)) {
        finish();
      }
    };
    const onExit = () => finish(new Error('WebSocket fixture exited before listening'));
    const onError = (error: Error) => finish(error);
    function finish(error?: Error) {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    }
    child.stdout.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

function connect(url: string, authorized: boolean): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      url,
      authorized ? { headers: { authorization: `Bearer ${token}` } } : undefined,
    );
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

async function stop(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

describe('WebSocket example fixture payload limits', () => {
  it.each([
    {
      name: 'basic server',
      script: 'examples/config-websockets/basic/test-server/server.js',
      ready: 'WebSocket server is running',
      paths: ['/'],
      authorized: false,
    },
    {
      name: 'streaming server',
      script: 'examples/config-websockets/streaming/server/server.js',
      ready: 'Server listening',
      paths: ['/ws', '/ws-stream'],
      authorized: true,
    },
  ])(
    'rejects oversized frames without terminating the $name',
    async ({ script, ready, paths, authorized }) => {
      const port = await availablePort();
      const scriptPath = path.resolve(process.cwd(), script);
      const child = spawn(process.execPath, [scriptPath], {
        cwd: path.dirname(scriptPath),
        env: {
          ...process.env,
          PORT: String(port),
          OPENAI_API_KEY: 'synthetic-local-key',
          WS_DEMO_TOKEN: token,
          DOTENV_CONFIG_QUIET: 'true',
        },
        stdio: 'pipe',
      });
      try {
        await waitForReady(child, ready);
        for (const endpoint of paths) {
          const url = `ws://127.0.0.1:${port}${endpoint}`;
          const oversized = await connect(url, authorized);
          const closed = once(oversized, 'close');
          oversized.send(Buffer.alloc(16 * 1024 + 1));
          const [code] = await closed;
          expect(code).toBe(1009);
          expect(child.exitCode).toBeNull();
          const next = await connect(url, authorized);
          const nextClosed = once(next, 'close');
          next.close();
          await nextClosed;
        }
      } finally {
        await stop(child);
      }
    },
  );
});

describe('WebSocket completed response messages', () => {
  it('uses the ordered SDK aggregate without exposing leading reasoning output', () => {
    const response = {
      output: [
        { type: 'reasoning', summary: [{ text: 'synthetic private planning' }] },
        { type: 'message', content: [{ type: 'output_text', text: 'first' }] },
        { type: 'message', content: [{ type: 'output_text', text: 'second' }] },
      ],
      output_text: 'firstsecond',
    };
    expect(responseMessage(response)).toEqual({ type: 'message', message: 'firstsecond' });
  });

  it('rejects a response without completed text', () => {
    expect(() => responseMessage({ output: [{ type: 'reasoning' }] })).toThrow(
      'Missing response text',
    );
  });
});

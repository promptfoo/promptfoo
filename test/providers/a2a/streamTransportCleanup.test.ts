import { createServer, type Server } from 'node:http';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { A2AProvider } from '../../../src/providers/a2a';
import { clearAgentCache } from '../../../src/util/fetch/index';
import { mockProcessEnv, PROXY_ENV_KEYS } from '../../util/utils';

vi.mock('../../../src/util/index', async () => import('../../../src/util/render'));

let server: Server | undefined;
let restoreEnv = () => {};

beforeEach(() => {
  restoreEnv = mockProcessEnv(Object.fromEntries(PROXY_ENV_KEYS.map((key) => [key, undefined])));
});

afterEach(async () => {
  clearAgentCache();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  restoreEnv();
  vi.restoreAllMocks();
});

async function listen(): Promise<string> {
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server!.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind test server');
  }
  return `http://127.0.0.1:${address.port}`;
}

describe('A2A cleanup through the production fetch and logging wrappers', () => {
  it.each([
    {
      name: 'completed task',
      data: JSON.stringify({
        task: {
          id: 'task-1',
          status: { state: 'TASK_STATE_COMPLETED' },
          artifacts: [{ parts: [{ text: 'finished' }] }],
        },
      }),
    },
    { name: 'malformed event', data: '{invalid-json' },
  ])('closes a still-open HTTP response after a $name', async ({ name, data }) => {
    let closed = false;
    server = createServer((request, response) => {
      request.resume();
      response.on('close', () => {
        closed = true;
      });
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(`data: ${data}\n\n`);
      // Keep SSE open: the provider must stop both its reader and the logger's clone.
    });
    const url = await listen();
    const controller = new AbortController();
    const result = await new A2AProvider(`a2a:${url}`, { config: { mode: 'stream' } }).callApi(
      'hello',
      undefined,
      { abortSignal: controller.signal },
    );

    if (name === 'completed task') {
      expect(result.output).toBe('finished');
      expect(result.error).toBeUndefined();
    } else {
      expect(result.error).toBeTruthy();
    }
    expect(controller.signal.aborted).toBe(false);
    await expect.poll(() => closed).toBe(true);
  });

  it('still forwards caller cancellation to a pending streamed request', async () => {
    let onStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      onStarted = resolve;
    });
    let closed = false;
    server = createServer((request, response) => {
      request.resume();
      response.on('close', () => {
        closed = true;
      });
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(
        `data: ${JSON.stringify({ task: { id: 'task-1', status: { state: 'TASK_STATE_WORKING' } } })}\n\n`,
      );
      onStarted();
    });
    const url = await listen();
    const controller = new AbortController();
    const pending = new A2AProvider(`a2a:${url}`, { config: { mode: 'stream' } }).callApi(
      'hello',
      undefined,
      { abortSignal: controller.signal },
    );
    await started;
    controller.abort(new Error('stop this request'));

    expect((await pending).error).toBeTruthy();
    await expect.poll(() => closed).toBe(true);
  });
});

import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

import { vi } from 'vitest';

type Server = {
  env: NodeJS.ProcessEnv;
  origin: string;
  kill: ReturnType<typeof vi.fn>;
};

// Run the installed SDK client and owned launcher up to their HTTP and process boundaries.
export function interceptOpenCode() {
  const servers: Server[] = [];
  const startup = vi.fn<() => Promise<void>>(async () => {});
  vi.spyOn(childProcess, 'spawn').mockImplementation(((_command, _args, options: SpawnOptions) => {
    const origin = `http://127.0.0.1:${45001 + servers.length}`;
    const kill = vi.fn((signal: NodeJS.Signals = 'SIGTERM') => {
      if (child.exitCode === null && child.signalCode === null) {
        child.signalCode = signal;
        queueMicrotask(() => {
          child.emit('exit', null, signal);
          child.emit('close', null, signal);
        });
      }
      return true;
    });
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      signalCode: null as NodeJS.Signals | null,
      kill,
    });
    servers.push({ origin, env: { ...options.env }, kill });
    void startup().then(
      () => child.stdout.write(`opencode server listening on ${origin}\n`),
      (error) => child.emit('error', error),
    );
    return child as unknown as ChildProcess;
  }) as typeof childProcess.spawn);

  type Incoming = {
    url: URL;
    body: Record<string, unknown>;
    headers: Headers;
    signal: AbortSignal;
  };
  type Handler = (incoming: Incoming) => unknown;
  let nextSession = 0;
  const create = vi.fn<Handler>(() => ({ id: `session-${++nextSession}` }));
  const prompt = vi.fn<Handler>(() => ({
    info: { parentID: 'user', id: 'answer' },
    parts: [{ type: 'text', text: 'ok' }],
  }));
  const history = vi.fn<Handler>(() => []);
  const remove = vi.fn<Handler>(() => true);
  const abort = vi.fn<Handler>(() => true);
  const endpoints = new Map([
    ['POST /session', create],
    ['POST /session/:id/message', prompt],
    ['GET /session/:id/message', history],
    ['DELETE /session/:id', remove],
    ['POST /session/:id/abort', abort],
  ]);
  const requests: Incoming[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, options?: RequestInit) => {
    const request = new Request(input, options);
    const { headers, signal } = request;
    const url = new URL(request.url);
    const body = request.body ? await request.json() : {};
    const incoming = { url, headers, body, signal };
    requests.push(incoming);
    const path = url.pathname.replace(/^\/session\/[^/]+/, '/session/:id');
    const handle = endpoints.get(`${request.method} ${path}`);
    if (!handle) {
      throw new Error(`Unexpected OpenCode request: ${request.method} ${url.pathname}`);
    }
    const data = await handle(incoming);
    return data instanceof Response ? data : Response.json(data);
  });
  return { servers, startup, requests, create, prompt, history, remove, abort };
}

import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { sql } from 'drizzle-orm';
import { Server as SocketServer } from 'socket.io';
import { io } from 'socket.io-client';
import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import * as database from '../../src/database';
import * as signals from '../../src/database/signal';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { getCachedResultsCount } from '../../src/models/evalPerformance';
import { startServer } from '../../src/server/server';
import { promptCacheService } from '../../src/server/services/promptCacheService';
import { BrowserBehavior, checkServerRunning } from '../../src/util/server';
import EvalFactory from '../factories/evalFactory';
import { clearEvalTables } from '../util/evalDb';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

const servers: http.Server[] = [];
const watchers: fs.FSWatcher[] = [];
const sockets: ReturnType<typeof io>[] = [];
const originalServer = http.createServer;
const originalWatcher = signals.setupSignalWatcher;
const events = ['SIGINT', 'SIGTERM'] as const;
type Signal = (typeof events)[number];
let dir: string;
let previous: Record<Signal, unknown[]>;
beforeAll(async () => {
  await runDbMigrations();
});
beforeEach(async () => {
  previous = { SIGINT: process.listeners('SIGINT'), SIGTERM: process.listeners('SIGTERM') };
  dir = createTempDir();
  vi.spyOn(database, 'getDbSignalPath').mockReturnValue(path.join(dir, 'signal'));
  vi.spyOn(http, 'createServer').mockImplementation((...args) => {
    const server = originalServer(...args);
    servers.push(server);
    return server;
  });
  vi.spyOn(signals, 'setupSignalWatcher').mockImplementation((callback) => {
    const watcher = originalWatcher(callback);
    watchers.push(watcher);
    return watcher;
  });
  await clearEvalTables();
  promptCacheService.invalidate();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) {
    socket.disconnect();
  }
  for (const event of events) {
    for (const listener of added(event)) {
      process.removeListener(event, listener);
    }
  }
  for (const watcher of watchers.splice(0)) {
    watcher.close();
  }
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    if (server.listening) {
      server.close();
    }
  }
  removeTempDir(dir);
});

function added(signal: Signal) {
  return process.listeners(signal).filter((listener) => !previous[signal].includes(listener));
}
function stop(signal: Signal = 'SIGTERM') {
  // Invoke the server's listener without sending a process signal to Vitest.
  const handlers = added(signal);
  expect(handlers).toHaveLength(1);
  handlers[0](signal);
}
function expectStopped() {
  for (const signal of events) {
    expect(added(signal)).toHaveLength(0);
  }
  for (const server of servers) {
    expect(server.listening).toBe(false);
  }
}
const poll = { timeout: 3000, interval: 20 };
async function startViewer() {
  const done = startServer(0, BrowserBehavior.SKIP);
  await vi.waitFor(() => expect(servers[0]?.listening).toBe(true), poll);
  const server = servers[0];
  const port = (server.address() as AddressInfo).port;
  const url = 'http://127.0.0.1:' + port;
  return { server, done, url };
}

function connect(url: string, origin?: string) {
  const socket = io(url, {
    transports: ['websocket'],
    reconnection: false,
    autoConnect: false,
    forceNew: true,
    extraHeaders: origin ? { Origin: origin } : undefined,
  });
  sockets.push(socket);
  return socket;
}

async function serve() {
  const { server, done, url } = await startViewer();
  const updates: unknown[] = [];
  const initial: unknown[] = [];
  const socket = connect(url);
  socket.on('init', (data) => initial.push(data));
  socket.on('update', (data) => updates.push(data));
  socket.connect();
  await vi.waitFor(() => expect(initial).toHaveLength(1), poll);
  async function prompts() {
    const response = await fetch(url + '/api/prompts');
    expect(response.status).toBe(200);
    return (await response.json()).data;
  }
  return { server, done, updates, socket, prompts, initial: initial[0] };
}
function write(signal: signals.DatabaseSignal) {
  fs.writeFileSync(database.getDbSignalPath(), JSON.stringify(signal));
}
function closed() {
  return once(watchers[0], 'close');
}

it('keeps cross-origin reads and WebSocket clients working by default', async () => {
  const { url, done } = await startViewer();
  const origin = 'https://viewer.example';
  const response = await fetch(url + '/api/results', { headers: { Origin: origin } });
  expect(response.status).toBe(200);
  expect(response.headers.get('access-control-allow-origin')).toBe('*');
  const socket = connect(url, origin);
  const init = vi.fn();
  socket.on('init', init).connect();
  await vi.waitFor(() => expect(init).toHaveBeenCalledWith(null), poll);
  stop();
  await done;
});

it('can bind the viewer to IPv4 loopback without changing the results list contract', async () => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_VIEWER_LOOPBACK: 'true' }));
  await EvalFactory.create();
  await EvalFactory.create();
  const { server, done, url } = await startViewer();
  expect((server.address() as AddressInfo).address).toBe('127.0.0.1');
  const summaries = await (await fetch(url + '/api/results')).json();
  expect(summaries.data).toHaveLength(2);
  expect(await (await fetch(url + '/api/results?limit=1&offset=1')).json()).toEqual(summaries);
  stop();
  await done;
});

it('checks browser origins on Socket.IO handshakes, polling sessions and upgrades', async () => {
  const trusted = 'https://viewer.example';
  const foreign = 'https://viewer.example.invalid';
  onTestFinished(
    mockProcessEnv({
      PROMPTFOO_VIEWER_STRICT_ORIGINS: 'true',
      PROMPTFOO_CSRF_ALLOWED_ORIGINS: trusted,
    }),
  );
  const { url, done } = await startViewer();
  const port = Number(new URL(url).port);
  expect(await checkServerRunning(port)).toBe(true);
  const restore = mockProcessEnv({ PROMPTFOO_CSRF_ALLOWED_ORIGINS: '' });
  try {
    await expect(checkServerRunning(port)).rejects.toThrow('Restart the viewer');
  } finally {
    restore();
  }
  const endpoint = url + '/socket.io/?EIO=4&transport=polling';
  const denied = await fetch(endpoint, { headers: { Origin: foreign } });
  expect(denied.ok).toBe(false);
  expect(denied.headers.has('access-control-allow-origin')).toBe(false);
  const allowed = await fetch(endpoint, { headers: { Origin: trusted } });
  expect(allowed.headers.get('access-control-allow-origin')).toBe(trusted);
  expect(allowed.headers.has('access-control-allow-credentials')).toBe(false);
  const sid = JSON.parse((await allowed.text()).slice(1)).sid;
  const post = await fetch(endpoint + '&sid=' + sid, {
    method: 'POST',
    body: '40',
    headers: { Origin: foreign },
  });
  expect(post.ok).toBe(false);
  const deniedSocket = connect(url, foreign);
  const failed = vi.fn();
  deniedSocket.on('connect_error', failed).connect();
  await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce(), poll);
  for (const origin of [url, url.replace('127.0.0.1', 'localhost'), trusted, undefined]) {
    const socket = connect(url, origin);
    const init = vi.fn();
    socket.on('init', init).connect();
    await vi.waitFor(() => expect(init).toHaveBeenCalledWith(null), poll);
  }
  stop();
  await done;
});

it('requests an unscoped refresh if the initial read fails and still sends later updates', async () => {
  const latest = await EvalFactory.create();
  vi.spyOn(Eval, 'latest').mockRejectedValueOnce(new Error('busy'));
  const { initial, updates, done } = await serve();
  expect(initial).toEqual({});
  write({ type: 'update' });
  await vi.waitFor(() => expect(updates).toEqual([{ evalId: latest.id }]), poll);
  stop();
  await done;
});

it('publishes deleted IDs, surviving scoped evals including legacy rows, and finally the latest eval', async () => {
  const legacy = await EvalFactory.createOldResult();
  const scoped = await EvalFactory.create();
  const latest = await EvalFactory.create();
  const db = await database.getDb();
  await db.run('UPDATE evals SET created_at = 1');
  await db.run(sql`UPDATE evals SET created_at = 2 WHERE id = ${latest.id}`);
  const { initial, updates, done, socket } = await serve();
  expect(initial).toEqual({ evalId: latest.id });
  write({
    type: 'delete',
    deletedEvalIds: ['gone'],
    updatedEvalIds: [legacy.id, 'gone', scoped.id],
    refreshLatest: true,
  });
  await vi.waitFor(
    () =>
      expect(updates).toEqual([
        { deletedEvalIds: ['gone'] },
        { evalId: legacy.id },
        { evalId: scoped.id },
        { evalId: latest.id },
      ]),
    poll,
  );
  const watcherClosed = closed();
  stop('SIGINT');
  await done;
  await watcherClosed;
  expectStopped();
  await vi.waitFor(() => expect(socket.connected).toBe(false), poll);
});

it('refreshes only counts for changed or deleted IDs until an unscoped refresh', async () => {
  const [first, second, untouched] = [
    await EvalFactory.create(),
    await EvalFactory.create(),
    await EvalFactory.create(),
  ];
  const counts = () =>
    Promise.all([first, second, untouched].map((e) => getCachedResultsCount(e.id)));
  const { updates, done } = await serve();
  expect(await counts()).toEqual([2, 2, 2]);
  // A separate writer bypasses the viewer process's caches.
  const db = await database.getDb();
  await db.run('DELETE FROM eval_results');
  write({ type: 'update', evalId: first.id, deletedEvalIds: [second.id] });
  await vi.waitFor(
    () => expect(updates).toEqual([{ deletedEvalIds: [second.id] }, { evalId: first.id }]),
    poll,
  );
  expect(await counts()).toEqual([0, 0, 2]);
  write({ type: 'update' });
  await vi.waitFor(async () => expect(await counts()).toEqual([0, 0, 0]), poll);
  stop();
  await done;
});

it.each([
  [{ type: 'update', evalId: 'missing' }, []],
  [{ type: 'delete', deletedEvalIds: ['missing'] }, [{ deletedEvalIds: ['missing'] }]],
  [{ type: 'delete' }, [{ deletedEvalIds: [] }]],
] as [signals.DatabaseSignal, unknown[]][])(
  'refreshes /api/prompts for %j even without an eval to select',
  async (signal, expected) => {
    const record = await EvalFactory.create();
    const { updates, prompts, done } = await serve();
    const cached = await prompts();
    expect(cached[0].recentEvalId).toBe(record.id);
    expect(await getCachedResultsCount(record.id)).toBe(2);
    await clearEvalTables();
    expect(await prompts()).toEqual(cached);
    write(signal);
    await vi.waitFor(async () => expect(await prompts()).toEqual([]), poll);
    if (signal.type === 'delete' && !signal.deletedEvalIds) {
      expect(await getCachedResultsCount(record.id)).toBe(0);
    }
    // The following unscoped notification provides a delivery barrier.
    write({ type: 'update' });
    await vi.waitFor(() => expect(updates).toEqual([...expected, null]), poll);
    stop();
    await done;
  },
);

it('serves the next notification after a transient database failure', async () => {
  const { initial, updates, done } = await serve();
  expect(initial).toBeNull();
  const read = vi.spyOn(Eval, 'latest').mockRejectedValueOnce(new Error('busy'));
  write({ type: 'update' });
  await vi.waitFor(() => expect(read).toHaveBeenCalled(), poll);
  write({ type: 'update' });
  await vi.waitFor(() => expect(updates).toEqual([null]), poll);
  stop();
  await done;
});

function breakWatcher() {
  vi.spyOn(signals, 'setupSignalWatcher').mockImplementation((callback) => {
    const watcher = originalWatcher(callback);
    watchers.push(watcher);
    vi.spyOn(watcher, 'close').mockImplementationOnce(() => {
      throw new Error('watcher failed');
    });
    return watcher;
  });
}
it('reports the occupied port and releases startup listeners despite watcher failure', async () => {
  const other = http.createServer().listen(0);
  await once(other, 'listening');
  const { port } = other.address() as AddressInfo;
  breakWatcher();
  await expect(startServer(port, BrowserBehavior.SKIP)).rejects.toMatchObject({
    name: 'ServerError',
    phase: 'startup',
    port,
    code: 'EADDRINUSE',
    message: expect.stringContaining('Port ' + port + ' is already in use'),
  });
  other.close();
  expectStopped();
});

it('closes the server and watcher before rejecting a runtime error', async () => {
  const { server, done } = await serve();
  const error = Object.assign(new Error('connection lost'), { code: 'ECONNRESET' });
  const watcherClosed = closed();
  server.emit('error', error);
  await expect(done).rejects.toMatchObject({
    name: 'ServerError',
    phase: 'runtime',
    cause: error,
    code: 'ECONNRESET',
    message: expect.stringContaining('connection lost'),
  });
  await watcherClosed;
  expectStopped();
});

it('finishes a SIGTERM shutdown even if the watcher throws', async () => {
  breakWatcher();
  const { done } = await serve();
  stop();
  await done;
  expectStopped();
});

it.each([false, true])(
  'rejects partial socket shutdown after HTTP cleanup (hanging close %s)',
  async (hangs) => {
    const { server, done, socket } = await serve();
    socket.disconnect();
    const error = new Error('adapter unavailable');
    vi.spyOn(SocketServer.prototype, 'close').mockRejectedValueOnce(error);
    let release: (() => void) | undefined;
    const close = server.close.bind(server);
    vi.spyOn(server, 'close').mockImplementationOnce((callback) => {
      release = () => {
        close(callback);
      };
      return server;
    });
    if (hangs) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    }
    let settled = false;
    void done.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    stop();
    const rejected = expect(done).rejects.toMatchObject({
      phase: 'runtime',
      code: 'ESHUTDOWN',
      message: expect.stringContaining(hangs ? 'Shutdown timeout' : 'Socket.IO shutdown failed'),
    });
    if (hangs) {
      await vi.advanceTimersByTimeAsync(4999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
    } else {
      await vi.waitFor(() => expect(release).toBeDefined(), poll);
      expect(settled).toBe(false);
      release!();
    }
    await rejected;
    if (!hangs) {
      expectStopped();
    }
  },
);

it('closes the watcher and reports the reason when a port cannot be bound', async () => {
  const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  let watcherClosed: Promise<unknown> | undefined;
  vi.spyOn(http.Server.prototype, 'listen').mockImplementationOnce(function (this: http.Server) {
    watcherClosed = closed();
    setImmediate(() => this.emit('error', denied));
    return this;
  });
  await expect(startServer(81, BrowserBehavior.SKIP)).rejects.toMatchObject({
    phase: 'startup',
    port: 81,
    code: 'EACCES',
    cause: denied,
    message: expect.stringContaining('permission denied'),
  });
  expect(watcherClosed).toBeDefined();
  await watcherClosed;
  expectStopped();
});

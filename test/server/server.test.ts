import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { type AddressInfo, createConnection, type Socket } from 'node:net';
import path from 'node:path';

import { sql } from 'drizzle-orm';
import { Server as SocketServer } from 'socket.io';
import { io } from 'socket.io-client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import * as database from '../../src/database';
import * as signals from '../../src/database/signal';
import { runDbMigrations } from '../../src/migrate';
import Eval, * as evaluations from '../../src/models/eval';
import { getCachedResultsCount } from '../../src/models/evalPerformance';
import { startServer } from '../../src/server/server';
import { promptCacheService } from '../../src/server/services/promptCacheService';
import { BrowserBehavior } from '../../src/util/server';
import EvalFactory from '../factories/evalFactory';
import { clearEvalTables } from '../util/evalDb';
import { createDeferred, createTempDir, removeTempDir } from '../util/utils';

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
async function serve() {
  const done = startServer(0, BrowserBehavior.SKIP);
  await vi.waitFor(() => expect(servers[0]?.listening).toBe(true), poll);
  const server = servers[0];
  const port = (server.address() as AddressInfo).port;
  const url = 'http://127.0.0.1:' + port;
  const updates: unknown[] = [];
  const initial: unknown[] = [];
  const socket = io(url, { transports: ['websocket'], reconnection: false, autoConnect: false });
  sockets.push(socket);
  socket.on('init', (data) => initial.push(data));
  socket.on('update', (data) => updates.push(data));
  socket.connect();
  await vi.waitFor(() => expect(initial).toHaveLength(1), poll);
  async function prompts() {
    const response = await fetch(url + '/api/prompts');
    expect(response.status).toBe(200);
    return (await response.json()).data;
  }
  return { server, url, done, updates, socket, prompts, initial: initial[0] };
}
function write(signal: signals.DatabaseSignal) {
  fs.writeFileSync(database.getDbSignalPath(), JSON.stringify(signal));
}
function closed() {
  return once(watchers[0], 'close');
}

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

it.each(['normal', 'before transport cleanup', 'after one transport closes'] as const)(
  'drains HTTP and closes WebSocket transports on shutdown: %s',
  async (failurePoint) => {
    const closeError = new Error('Engine.IO close failed');
    const originalClose = SocketServer.prototype.close;
    let closingIo: SocketServer | undefined;
    vi.spyOn(SocketServer.prototype, 'close').mockImplementation(function (
      this: SocketServer,
      callback,
    ) {
      closingIo = this;
      const firstConnection = this.sockets.sockets.values().next().value?.conn;
      if (failurePoint !== 'normal') {
        vi.spyOn(this.engine, 'close').mockImplementationOnce(() => {
          if (failurePoint === 'after one transport closes') {
            expect(firstConnection).toBeDefined();
            firstConnection?.close(true);
          }
          throw closeError;
        });
      }
      return originalClose.call(this, callback);
    });

    const { server, url, done } = await serve();
    const outcome = done.catch((error: unknown) => error);
    const serverClosed = once(server, 'close');
    const release = createDeferred<void>();
    let lateUpgrade: Socket | undefined;
    try {
      const second = io(url, { transports: ['websocket'], reconnection: false });
      sockets.push(second);
      await vi.waitFor(() => expect(second.connected).toBe(true));
      const summaries = vi
        .spyOn(evaluations, 'getEvalSummaries')
        .mockImplementationOnce(async () => {
          await release.promise;
          return [];
        });
      const status = fetch(url + '/api/results', { headers: { Connection: 'close' } })
        .then(async (response) => {
          await response.text();
          return response.status;
        })
        .catch(() => undefined);
      await vi.waitFor(() => expect(summaries).toHaveBeenCalledOnce());
      if (failurePoint === 'before transport cleanup') {
        const accepted = once(server, 'connection');
        lateUpgrade = createConnection({
          host: '127.0.0.1',
          port: (server.address() as AddressInfo).port,
        });
        lateUpgrade.on('error', () => {}); // A reset also closes the rejected socket.
        const [serverSocket] = (await accepted) as [Socket];
        const headersReceived = once(serverSocket, 'data');
        // Hold the last CRLF so the HTTP parser emits 'upgrade' after the failure sweep.
        lateUpgrade.write(
          'GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\n' +
            'Host: localhost\r\n' +
            'Connection: Upgrade\r\n' +
            'Upgrade: websocket\r\n' +
            'Sec-WebSocket-Version: 13\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n',
        );
        // Let the parser start the request before HTTP shutdown sweeps idle connections.
        await headersReceived;
      }
      stop();
      await vi.waitFor(() =>
        expect(sockets.map((client) => client.io.engine.readyState)).toEqual(['closed', 'closed']),
      );
      if (lateUpgrade) {
        const socket = lateUpgrade;
        expect(socket.destroyed).toBe(false);
        const upgrade = vi.fn();
        server.once('upgrade', upgrade);
        const firstEvent = new Promise<string>((resolve) => {
          socket.once('data', (data) => resolve(data.toString()));
          socket.once('close', () => resolve('closed'));
        });
        socket.write('\r\n');
        expect(await firstEvent).toBe('closed');
        expect(upgrade).toHaveBeenCalledOnce();
      }
      release.resolve();
      expect(await status).toBe(200);
      await serverClosed;
      expectStopped();
      expect(closingIo?.engine.clientsCount).toBe(0);
      if (failurePoint === 'normal') {
        expect(await outcome).toBeUndefined();
      } else {
        expect(await outcome).toMatchObject({
          name: 'ServerError',
          code: 'ESHUTDOWN',
          phase: 'runtime',
          cause: expect.objectContaining({ cause: closeError }),
        });
      }
    } finally {
      release.resolve();
      lateUpgrade?.destroy();
      if (added('SIGTERM').length) {
        stop();
      }
      await serverClosed;
      await outcome;
    }
  },
);

it.each([false, true])(
  'rejects partial socket shutdown after HTTP cleanup (hanging close %s)',
  async (hangs) => {
    const { server, done, socket } = await serve();
    socket.disconnect();
    const error = new Error('adapter unavailable');
    vi.spyOn(SocketServer.prototype, 'close').mockImplementationOnce(() => {
      throw error;
    });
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
    const settled = vi.fn();
    void done.then(settled, settled);
    stop();
    const rejected = expect(done).rejects.toMatchObject({
      phase: 'runtime',
      code: 'ESHUTDOWN',
      message: expect.stringContaining(hangs ? 'Shutdown timeout' : 'Socket.IO shutdown failed'),
    });
    if (hangs) {
      await vi.advanceTimersByTimeAsync(4999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    } else {
      await vi.waitFor(() => expect(release).toBeDefined(), poll);
      expect(settled).not.toHaveBeenCalled();
      release!();
    }
    await rejected;
    expectStopped();
    if (hangs) {
      await expect(done).rejects.toMatchObject({ cause: { cause: { cause: error } } });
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

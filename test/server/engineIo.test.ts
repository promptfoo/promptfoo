import { once } from 'node:events';
import { createServer, type Server as HttpServer, type IncomingMessage, request } from 'node:http';
import { createConnection } from 'node:net';
import timers from 'node:timers';
import type { AddressInfo, Socket as NetSocket } from 'node:net';

import { Server, type ServerOptions, type Socket } from 'socket.io';
import { io as createClient } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

describe('Socket.IO transports', () => {
  let server: HttpServer;
  let io: Server;
  let endpoint: string;

  async function startServer(options: Partial<ServerOptions> = {}) {
    server = createServer();
    io = new Server(server, { cors: { origin: '*' }, ...options });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/socket.io/`;
  }

  beforeEach(() => startServer());

  afterEach(async () => {
    try {
      await new Promise<void>((resolve) => io.close(() => resolve()));
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  async function handshake() {
    const response = await fetch(`${endpoint}?EIO=4&transport=polling`);
    expect(response.status).toBe(200);
    const packet = await response.text();
    expect(packet[0]).toBe('0');
    return JSON.parse(packet.slice(1)).sid as string;
  }

  async function post(sid: string, body: string) {
    const response = await fetch(`${endpoint}?EIO=4&transport=polling&sid=${sid}`, {
      method: 'POST',
      body,
    });
    expect(response.status).toBe(200);
    await response.text();
  }

  async function poll(sid: string) {
    const response = await fetch(`${endpoint}?EIO=4&transport=polling&sid=${sid}`);
    expect(response.status).toBe(200);
    return response.text();
  }

  async function connectPolling() {
    const sid = await handshake();
    const connected = new Promise<Socket>((resolve) => io.once('connection', resolve));
    await post(sid, '40');
    const socket = await connected;
    expect(await poll(sid)).toBe(`40${JSON.stringify({ sid: socket.id })}`);
    return { sid, socket };
  }

  it.each(['GET', 'POST'])(
    'rejects a protocol downgrade on an existing session (%s)',
    async (method) => {
      const sid = await handshake();
      const response = await fetch(`${endpoint}?EIO=3&transport=polling&sid=${sid}`, {
        method,
        ...(method === 'POST' ? { body: '1:2' } : {}),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: 3, message: 'Bad request' });
    },
  );

  it('delivers a compressed update over the supported polling protocol', async () => {
    const sid = await handshake();
    const connected = once(io, 'connection');
    const response = await fetch(`${endpoint}?EIO=4&transport=polling&sid=${sid}`, {
      method: 'POST',
      body: '40',
    });
    expect(response.status).toBe(200);
    await response.text();
    await connected;
    // Drain the Socket.IO connection acknowledgement before emitting the update.
    await (await fetch(`${endpoint}?EIO=4&transport=polling&sid=${sid}`)).text();
    const update = { id: 'eval-test', description: 'x'.repeat(4096) };
    io.emit('update', update);
    const poll = await fetch(`${endpoint}?EIO=4&transport=polling&sid=${sid}`, {
      headers: { 'Accept-Encoding': 'gzip' },
    });

    expect(poll.status).toBe(200);
    expect(poll.headers.get('content-encoding')).toBe('gzip');
    expect(await poll.text()).toBe(`42${JSON.stringify(['update', update])}`);
  });

  it('broadcasts updates and binary data with the default WebSocket adapter', async () => {
    const clients = Array.from({ length: 2 }, () =>
      createClient(endpoint.replace('/socket.io/', ''), {
        autoConnect: false,
        transports: ['websocket'],
        reconnection: false,
        timeout: 1000,
      }),
    );
    const updates = clients.map(() => [] as unknown[]);
    const attachments = clients.map(() => [] as Buffer[]);
    const removeObservers: Array<() => void> = [];
    clients.forEach((client, index) => {
      client.on('update', (value: unknown) => updates[index].push(value));
      client.on('binary', (value: Buffer) => attachments[index].push(Buffer.from(value)));
      client.on('broadcast-barrier', (ack: (value: string) => void) => ack('received'));
    });
    try {
      clients.forEach((client) => client.connect());
      await vi.waitFor(() => {
        clients.forEach((client) => {
          expect(client.connected).toBe(true);
          expect(client.io.engine.transport.name).toBe('websocket');
        });
        expect(io.of('/').sockets.size).toBe(2);
      });

      type OutboundPacket = {
        type: string;
        data?: unknown;
        options?: { wsPreEncodedFrame?: Buffer[] };
      };
      const observed = [...io.of('/').sockets.values()].map((socket) => {
        const packets: OutboundPacket[] = [];
        const onPacket = (packet: OutboundPacket) => {
          if (packet.type === 'message') {
            packets.push(packet);
          }
        };
        socket.conn.on('packetCreate', onPacket);
        removeObservers.push(() => socket.conn.off('packetCreate', onPacket));
        // Observe the real transport; the spy retains its implementation.
        const transport = socket.conn.transport as unknown as {
          socket: {
            _sender: { sendFrame: (frame: Buffer[], callback: (error?: Error) => void) => void };
          };
        };
        return { packets, sendFrame: vi.spyOn(transport.socket._sender, 'sendFrame') };
      });
      const values = ['eval broadcast', { evalId: 'eval-websocket', description: '✓ update' }];
      const binary = Buffer.from([0, 1, 127, 128, 255]);
      for (const value of values) {
        io.emit('update', value);
      }
      io.emit('binary', binary);
      // This acknowledgement follows every broadcast on each WebSocket, so count
      // assertions include the complete sequence without an arbitrary sleep.
      expect(await io.timeout(1000).emitWithAck('broadcast-barrier')).toEqual([
        'received',
        'received',
      ]);
      expect(updates).toEqual([values, values]);
      expect(attachments).toEqual([[binary], [binary]]);

      for (const value of values) {
        const encoded = `2${JSON.stringify(['update', value])}`;
        const frames = observed.map(({ packets, sendFrame }) => {
          const matching = packets.filter((packet) => packet.data === encoded);
          expect(matching).toHaveLength(1);
          const frame = matching[0].options?.wsPreEncodedFrame;
          expect(frame, 'adapter must preserve WebSocket frame precomputation').toBeDefined();
          expect(frame?.length).toBeGreaterThan(0);
          expect(frame?.every(Buffer.isBuffer)).toBe(true);
          expect(sendFrame.mock.calls.some(([sent]) => sent === frame)).toBe(true);
          return frame;
        });
        expect(frames[0]).toBe(frames[1]);
      }
      for (const { packets } of observed) {
        const binaryPackets = packets.filter(
          ({ data }) =>
            Buffer.isBuffer(data) || (typeof data === 'string' && data.startsWith('51-')),
        );
        expect(binaryPackets).toHaveLength(2);
        binaryPackets.forEach((packet) =>
          expect(packet.options?.wsPreEncodedFrame).toBeUndefined(),
        );
      }
    } finally {
      removeObservers.forEach((remove) => remove());
      clients.forEach((client) => {
        client.disconnect();
        client.removeAllListeners();
      });
      io.disconnectSockets(true);
      await vi.waitFor(() => expect(io.engine.clientsCount).toBe(0));
    }
  });

  it('rejects noncanonical WebSocket versions and still delivers a valid client update', async () => {
    const connected = vi.fn();
    io.on('connection', connected);
    for (const version of ['0xd', '013']) {
      const outgoing = request(`${endpoint}?EIO=4&transport=websocket`, {
        agent: false,
        signal: AbortSignal.timeout(2000),
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': version,
        },
      });
      try {
        const status = await new Promise<number | undefined>((resolve, reject) => {
          outgoing.once('error', reject);
          outgoing.once('upgrade', (_response, socket) => {
            socket.destroy();
            reject(new Error(`Unexpected upgrade for version ${version}`));
          });
          outgoing.once('response', (response) => {
            response.once('error', reject);
            response.once('end', () => resolve(response.statusCode));
            response.resume();
          });
          outgoing.end();
        });
        expect(status).toBe(400);
        expect(io.engine.clientsCount).toBe(0);
        expect(connected).not.toHaveBeenCalled();
      } finally {
        outgoing.destroy();
      }
    }

    const client = createClient(endpoint.replace('/socket.io/', ''), {
      autoConnect: false,
      transports: ['websocket'],
      reconnection: false,
      timeout: 1000,
    });
    const updates: unknown[] = [];
    client.on('update', (update: unknown) => updates.push(update));
    try {
      client.connect();
      await vi.waitFor(() => expect(client.connected).toBe(true));
      expect(client.io.engine.transport.name).toBe('websocket');
      expect(connected).toHaveBeenCalledTimes(1);
      const update = { evalId: 'after-rejected-upgrade' };
      io.emit('update', update);
      await vi.waitFor(() => expect(updates).toEqual([update]));
    } finally {
      client.disconnect();
      client.removeAllListeners();
      io.off('connection', connected);
    }
    await vi.waitFor(() => expect(io.engine.clientsCount).toBe(0));
  });

  it.each(['throw', 'reject'])('returns a bad request when middleware fails (%s)', async (mode) => {
    io.engine.use(() => {
      const error = new Error('middleware failure');
      if (mode === 'throw') {
        throw error;
      }
      return Promise.reject(error);
    });
    const response = await fetch(`${endpoint}?EIO=4&transport=polling`);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: 3, message: 'Bad request' });
    expect(io.engine.clientsCount).toBe(0);
  });

  it('survives a socket error while closing an unmatched WebSocket upgrade', async () => {
    let injected = false;
    // Inject the connection reset after the real HTTP parser dispatches the upgrade.
    // This deterministically exercises the error window before Engine.IO's cleanup timer.
    const upgradeHandled = new Promise<void>((resolve, reject) => {
      server.once('upgrade', (_request, socket) => {
        injected = true;
        try {
          socket.emit(
            'error',
            Object.assign(new Error('upgrade connection reset'), { code: 'ECONNRESET' }),
          );
          resolve();
        } catch (error) {
          reject(error);
        } finally {
          socket.destroy();
        }
      });
    });
    const client = createConnection({ host: '127.0.0.1', port: Number(new URL(endpoint).port) });
    client.on('error', () => undefined);
    const closed = new Promise<void>((resolve) => client.once('close', () => resolve()));
    try {
      await once(client, 'connect');
      client.write(
        'GET /unmatched-upgrade HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
      );
      await upgradeHandled;
      await closed;
      expect(injected).toBe(true);
      await handshake();
    } finally {
      client.destroy();
    }
  });

  describe('polling request limits', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(timers, 'setTimeout').mockImplementation(setTimeout);
      vi.spyOn(timers, 'clearTimeout').mockImplementation(clearTimeout);
      io.engine.opts.maxBufferedChunks = 1000;
      io.engine.opts.httpRequestBodyTimeout = 1000;
    });

    async function openPost(sid: string) {
      // These real deadlines bound broken network waits; only the protocol clock is faked.
      const abort = new AbortController();
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(2000)]);
      const accepted = once(server, 'request', { signal });
      void accepted.catch(() => undefined);
      const outgoing = request(`${endpoint}?EIO=4&transport=polling&sid=${sid}`, {
        method: 'POST',
        agent: false,
        headers: { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' },
        signal,
      });
      // A rejected body may reset the socket after its HTTP response has completed.
      outgoing.on('error', () => undefined);
      outgoing.on('socket', (socket) => socket.setNoDelay(true));
      const response = once(outgoing, 'response', { signal }).then(async ([message]) => {
        const incoming = message as IncomingMessage;
        let body = '';
        incoming.setEncoding('utf8');
        incoming.on('data', (chunk: string) => {
          body += chunk;
        });
        await once(incoming, 'end', { signal });
        return { status: incoming.statusCode, body };
      });
      // Preserve rejection for the assertion below without an early unhandled rejection.
      void response.catch(() => undefined);
      try {
        outgoing.flushHeaders();
        const [message] = await accepted;
        const incoming = message as IncomingMessage;
        return {
          outgoing,
          response,
          async write(body: Buffer) {
            for (const byte of body) {
              // A single byte cannot split; wait for its server read before the next write.
              await Promise.all([
                once(incoming, 'data', { signal }),
                new Promise<void>((resolve, reject) => {
                  outgoing.write(Buffer.from([byte]), (error) =>
                    error ? reject(error) : resolve(),
                  );
                }),
              ]);
            }
          },
          close() {
            outgoing.destroy();
            abort.abort();
          },
        };
      } catch (error) {
        outgoing.destroy();
        abort.abort();
        throw error;
      }
    }

    it('accepts split UTF-8 bytes and clears the completed-body deadline', async () => {
      const { sid, socket } = await connectPolling();
      const received = vi.fn();
      socket.on('client-update', received);
      const payload = { text: 'hello ☃' };
      const body = Buffer.from(`42${JSON.stringify(['client-update', payload])}`);
      const pending = await openPost(sid);
      try {
        await pending.write(body);
        pending.outgoing.end();
        expect(await pending.response).toEqual({ status: 200, body: 'ok' });
        expect(received).toHaveBeenCalledExactlyOnceWith(payload);

        await vi.advanceTimersByTimeAsync(1001);
        expect(socket.connected).toBe(true);
        await post(sid, `42${JSON.stringify(['client-update', { text: 'still connected' }])}`);
        expect(received).toHaveBeenLastCalledWith({ text: 'still connected' });
        expect(received).toHaveBeenCalledTimes(2);
      } finally {
        pending.close();
      }
    });

    it('accepts the polling chunk limit and rejects one extra chunk without delivery', async () => {
      const acceptedBody = Buffer.from('42["client-update",0]');
      const rejectedBody = Buffer.from('42["client-update",12]');
      io.engine.opts.maxBufferedChunks = acceptedBody.length;
      const { sid, socket } = await connectPolling();
      const received = vi.fn();
      socket.on('client-update', received);
      const accepted = await openPost(sid);
      try {
        await accepted.write(acceptedBody);
        accepted.outgoing.end();
        expect(await accepted.response).toEqual({ status: 200, body: 'ok' });
        expect(received).toHaveBeenCalledExactlyOnceWith(0);
        expect(socket.connected).toBe(true);
      } finally {
        accepted.close();
      }

      const rejected = await openPost(sid);
      try {
        await rejected.write(rejectedBody);
        expect((await rejected.response).status).toBe(413);
        expect(received).toHaveBeenCalledExactlyOnceWith(0);
        expect(socket.connected).toBe(false);
        expect(io.engine.clientsCount).toBe(0);
        await handshake();
      } finally {
        rejected.close();
      }
    });

    it('expires an unfinished polling body at its absolute deadline despite another chunk', async () => {
      const { sid, socket } = await connectPolling();
      const received = vi.fn();
      socket.on('client-update', received);
      const pending = await openPost(sid);
      try {
        await pending.write(Buffer.from('42["client-update",'));
        await vi.advanceTimersByTimeAsync(600);
        await pending.write(Buffer.from('{"unfinished":'));
        await vi.advanceTimersByTimeAsync(399);
        expect(socket.connected).toBe(true);

        await vi.advanceTimersByTimeAsync(1);
        expect(socket.connected).toBe(false);
        expect((await pending.response).status).toBe(408);
        expect(received).not.toHaveBeenCalled();
        expect(io.engine.clientsCount).toBe(0);
        await handshake();
      } finally {
        pending.close();
      }
    });

    it('closes an oversized polling body before it reaches the application', async () => {
      io.engine.opts.maxHttpBufferSize = 64;
      const { sid, socket } = await connectPolling();
      const received = vi.fn();
      socket.on('client-update', received);
      const pending = await openPost(sid);
      try {
        const body = Buffer.from(`42${JSON.stringify(['client-update', 'x'.repeat(65)])}`);
        await pending.write(body.subarray(0, 65));
        expect((await pending.response).status).toBe(413);
        expect(received).not.toHaveBeenCalled();
        expect(socket.connected).toBe(false);
        expect(io.engine.clientsCount).toBe(0);
        await handshake();
      } finally {
        pending.close();
      }
    });
  });

  it('bounds buffered WebSocket chunks without rejecting a complete bounded event', async () => {
    const acceptedBody = Buffer.from('42["client-update",0]');
    const rejectedBody = Buffer.from('42["client-update",12]');
    await new Promise<void>((resolve) => io.close(() => resolve()));
    await startServer({ maxBufferedChunks: acceptedBody.length });

    const setupAbort = new AbortController();
    const setupSignal = AbortSignal.any([setupAbort.signal, AbortSignal.timeout(2000)]);
    const upgraded = once(server, 'upgrade', { signal: setupSignal });
    void upgraded.catch(() => undefined);
    const clientErrors: Error[] = [];
    let wire: NetSocket | undefined;
    const client = new WebSocket(`${endpoint.replace(/^http/, 'ws')}?EIO=4&transport=websocket`, {
      perMessageDeflate: false,
      createConnection: () => {
        wire = createConnection({ host: '127.0.0.1', port: Number(new URL(endpoint).port) });
        return wire;
      },
    });
    client.on('error', (error) => clientErrors.push(error));
    const outcomeAbort = new AbortController();
    try {
      const [[, peer]] = await Promise.all([
        upgraded,
        once(client, 'open', { signal: setupSignal }),
      ]);
      const [[connectedSocket]] = await Promise.all([
        once(io, 'connection', { signal: setupSignal }),
        new Promise<void>((resolve, reject) => {
          client.send('40', (error) => (error ? reject(error) : resolve()));
        }),
      ]);
      const socket = connectedSocket as Socket;
      setupAbort.abort();
      const transport = wire;
      if (!transport) {
        throw new Error('WebSocket did not create its TCP transport');
      }

      async function sendFrame(connection: NetSocket, body: Buffer) {
        expect(body.length).toBeLessThan(126);
        // Client frames must be masked. A zero mask preserves the literal payload bytes.
        const frame = Buffer.concat([Buffer.from([0x81, 0x80 | body.length, 0, 0, 0, 0]), body]);
        for (const byte of frame) {
          const abort = new AbortController();
          const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(2000)]);
          try {
            // One-byte writes, each acknowledged by the server read, cannot coalesce.
            // This also drains header/mask bytes before counting buffered payload chunks.
            const [[chunk]] = await Promise.all([
              once(peer, 'data', { signal }),
              new Promise<void>((resolve, reject) => {
                connection.write(Buffer.from([byte]), (error) =>
                  error ? reject(error) : resolve(),
                );
              }),
            ]);
            expect(chunk).toEqual(Buffer.from([byte]));
          } finally {
            abort.abort();
          }
        }
      }

      const received = once(socket, 'client-update', { signal: AbortSignal.timeout(2000) });
      const [accepted] = await Promise.all([received, sendFrame(transport, acceptedBody)]);
      expect(accepted).toEqual([0]);
      expect(clientErrors).toEqual([]);
      expect(socket.connected).toBe(true);

      // Register both outcomes before the overflowing byte. With the old Engine.IO
      // version the option is ignored and the valid message is delivered immediately.
      const outcomeSignal = AbortSignal.any([outcomeAbort.signal, AbortSignal.timeout(2000)]);
      const outcome = Promise.race([
        once(client, 'close', { signal: outcomeSignal }).then(([code]) => ({
          kind: 'close',
          code,
        })),
        once(socket, 'client-update', { signal: outcomeSignal }).then(([value]) => ({
          kind: 'event',
          value,
        })),
      ]);
      const [rejected] = await Promise.all([outcome, sendFrame(transport, rejectedBody)]);
      expect(rejected).toEqual({ kind: 'close', code: 1008 });
      expect(socket.connected).toBe(false);
      expect(io.engine.clientsCount).toBe(0);
      await handshake();
      expect(clientErrors).toEqual([]);
    } finally {
      setupAbort.abort();
      outcomeAbort.abort();
      client.terminate();
      wire?.destroy();
    }
  });

  describe('heartbeat', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      // Engine.IO uses node:timers directly, rather than the global timer functions.
      vi.spyOn(timers, 'setTimeout').mockImplementation(setTimeout);
      vi.spyOn(timers, 'clearTimeout').mockImplementation(clearTimeout);
      io.engine.opts.pingInterval = 1000;
      io.engine.opts.pingTimeout = 1000;
    });

    it('keeps an active client connected while its normal pong is delayed', async () => {
      const { sid, socket } = await connectPolling();

      // Exercise two complete cycles: each new ping must allow a fresh extension.
      for (const cycle of [1, 2]) {
        await vi.advanceTimersByTimeAsync(1000);
        expect(await poll(sid)).toBe('2');
        await vi.advanceTimersByTimeAsync(750);

        const received = once(socket, 'client-update');
        await post(sid, `42${JSON.stringify(['client-update', { cycle }])}`);
        expect(await received).toEqual([{ cycle }]);

        // The ordinary event extends the outstanding timeout past its original deadline.
        await vi.advanceTimersByTimeAsync(500);
        expect(socket.connected).toBe(true);
        expect(io.engine.clientsCount).toBe(1);
        await post(sid, '3');
      }

      const disconnected = once(socket, 'disconnect');
      await post(sid, '1');
      expect((await disconnected)[0]).toBe('transport close');
      expect(io.engine.clientsCount).toBe(0);
    });

    it('disconnects an idle client that does not answer the heartbeat', async () => {
      const { sid, socket } = await connectPolling();
      const disconnected = once(socket, 'disconnect');

      await vi.advanceTimersByTimeAsync(1000);
      expect(await poll(sid)).toBe('2');
      await vi.advanceTimersByTimeAsync(1000);

      expect((await disconnected)[0]).toBe('ping timeout');
      expect(socket.connected).toBe(false);
      expect(io.engine.clientsCount).toBe(0);
    });
  });
});

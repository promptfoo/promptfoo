import { once } from 'node:events';
import { createServer, type Server as HttpServer } from 'node:http';
import { createConnection } from 'node:net';
import timers from 'node:timers';
import type { AddressInfo } from 'node:net';

import { Server, type Socket } from 'socket.io';
import { io as createClient } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('Socket.IO transports', () => {
  let server: HttpServer;
  let io: Server;
  let endpoint: string;

  beforeEach(async () => {
    server = createServer();
    io = new Server(server, { cors: { origin: '*' } });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/socket.io/`;
  });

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

  describe('heartbeat', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      // Engine.IO uses node:timers directly, rather than the global timer functions.
      vi.spyOn(timers, 'setTimeout').mockImplementation(setTimeout);
      vi.spyOn(timers, 'clearTimeout').mockImplementation(clearTimeout);
      io.engine.opts.pingInterval = 1000;
      io.engine.opts.pingTimeout = 1000;
    });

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

    async function connect() {
      const sid = await handshake();
      const connected = new Promise<Socket>((resolve) => io.once('connection', resolve));
      await post(sid, '40');
      const socket = await connected;
      expect(await poll(sid)).toBe(`40${JSON.stringify({ sid: socket.id })}`);
      return { sid, socket };
    }

    it('keeps an active client connected while its normal pong is delayed', async () => {
      const { sid, socket } = await connect();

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
      const { sid, socket } = await connect();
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

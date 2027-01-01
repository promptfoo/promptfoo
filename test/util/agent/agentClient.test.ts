import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Server } from 'socket.io';
import { io, NodeWebSocket, type Socket } from 'socket.io-client';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createAgentClient } from '../../../src/util/agent/agentClient';
import { websocketPeer } from '../../providers/websocketPeer';

vi.mock('socket.io-client', async (importOriginal) => {
  const client = await importOriginal<typeof import('socket.io-client')>();
  return { ...client, io: vi.fn(client.io) };
});

function connect() {
  const socket = Object.assign(new EventEmitter(), {
    io: Object.assign(new EventEmitter(), { reconnection: vi.fn() }),
    disconnect: vi.fn(),
    connected: false,
    id: 'socket-1',
  });
  vi.mocked(io).mockReturnValueOnce(socket as unknown as Socket);
  const pending = createAgentClient({
    agent: 'scanner',
    host: 'https://agent.example.com',
    auth: { apiKey: 'test-key' },
    sessionId: 'scan-1',
    timeoutMs: 500,
  });
  return { socket, pending };
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('createAgentClient', () => {
  it('joins and exchanges binary events through a dedicated WebSocket transport', async () => {
    const server = createServer();
    const peer = new Server(server, { perMessageDeflate: true });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // Another namespace can have a manager cached with the default transport.
    const other = io(`${host}/other`, { autoConnect: false });
    const defaultSocket = vi.spyOn(NodeWebSocket.prototype, 'createSocket');
    onTestFinished(async () => {
      defaultSocket.mockRestore();
      other.disconnect();
      await peer.close();
    });
    const joins = vi.fn();
    peer.on('connection', (socket) => {
      socket.on('agent:join', (room) => joins(socket.handshake.auth, room));
      socket.on('agent:start', (data) => socket.emit('agent:complete', data));
    });
    const client = await createAgentClient({ host, agent: 'scanner', auth: { apiKey: 'test' } });
    try {
      const complete = vi.fn();
      client.onComplete(complete);
      const payload = { bytes: Buffer.from([0, 128, 255]) };
      client.start(payload);
      await vi.waitFor(() => expect(complete).toHaveBeenCalledExactlyOnceWith(payload));
      expect(joins).toHaveBeenCalledExactlyOnceWith(
        { agent: 'scanner', apiKey: 'test' },
        { sessionId: client.sessionId },
      );
      expect(client.socket.io).not.toBe(other.io);
      expect(defaultSocket).not.toHaveBeenCalled();
    } finally {
      client.disconnect();
    }
    await vi.waitFor(() => expect(peer.engine.clientsCount).toBe(0));
  });

  it('closes the WebSocket if the Engine.IO handshake times out', async () => {
    const { server, origin } = await websocketPeer();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = createAgentClient({
      agent: 'scanner',
      host: origin,
      auth: { apiKey: 'test' },
      timeoutMs: 500,
    });

    // Confirm the WebSocket is open without sending the Engine.IO greeting.
    const [peer] = await once(server, 'connection');
    peer.ping();
    await once(peer, 'pong');

    vi.advanceTimersByTime(500);
    await expect(pending).rejects.toThrow('Connection timeout after 500ms');
    vi.useRealTimers();
    await vi.waitFor(() => expect(server.clients.size).toBe(0));
  });

  it('closes stalled WebSockets on both retry timeout and disconnect', async () => {
    const { server, origin } = await websocketPeer();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = createAgentClient({ agent: 'scanner', host: origin, auth: { apiKey: 'test' } });
    const [first] = await once(server, 'connection');
    first.send('0{"sid":"first","upgrades":[],"pingInterval":25000,"pingTimeout":20000}');
    await once(first, 'message'); // Socket.IO connect
    first.send('40{"sid":"scanner"}');
    await once(first, 'message'); // agent:join
    const client = await pending;
    client.socket.io.randomizationFactor(0).reconnectionDelayMax(500).timeout(1000);

    const stallRetry = async () => {
      vi.advanceTimersByTime(500);
      const [peer] = await once(server, 'connection');
      peer.ping();
      await once(peer, 'pong');
    };
    try {
      const disconnected = new Promise<void>((resolve) => {
        client.socket.once('disconnect', () => resolve());
      });
      first.close();
      await disconnected;
      await stallRetry();
      vi.advanceTimersByTime(1000);
      await stallRetry();
    } finally {
      client.disconnect();
    }
    vi.useRealTimers();
    await vi.waitFor(() => expect(server.clients.size).toBe(0));
  });

  it('rejects malformed compression before sending credentials', async () => {
    const { server, origin } = await websocketPeer();
    const message = vi.fn();
    let offered: string | undefined;
    server.once('headers', (headers, request) => {
      offered = request.headers['sec-websocket-extensions'];
      headers.push('Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits=1e1');
    });
    server.once('connection', (socket) => {
      socket.on('message', message);
      // An Engine.IO open packet prompts Socket.IO to send its authentication payload.
      socket.send('0{"sid":"probe","upgrades":[],"pingInterval":25000,"pingTimeout":20000}');
    });

    await expect(
      createAgentClient({
        agent: 'scanner',
        host: origin,
        auth: { apiKey: 'test' },
      }),
    ).rejects.toThrow('Failed to connect');
    await vi.waitFor(() => expect(server.clients.size).toBe(0));
    expect(offered).toContain('permessage-deflate');
    expect(message).not.toHaveBeenCalled();
  });

  it('joins the same session after a failed reconnect attempt', async () => {
    const { socket, pending } = connect();
    const join = vi.fn();
    socket.on('agent:join', join);
    socket.connected = true;
    socket.emit('connect');
    const client = await pending;
    expect(client.sessionId).toBe('scan-1');
    expect(join).toHaveBeenCalledExactlyOnceWith({ sessionId: 'scan-1' });

    socket.connected = false;
    socket.emit('disconnect', 'transport close');
    socket.emit('connect_error', new Error('Server unavailable'));
    expect(socket.disconnect).not.toHaveBeenCalled();
    socket.id = 'socket-2';
    socket.connected = true;
    socket.emit('connect');
    expect(join).toHaveBeenCalledTimes(2);
    expect(join).toHaveBeenLastCalledWith({ sessionId: 'scan-1' });
  });

  it('delivers cancellation to the client', async () => {
    const { socket, pending } = connect();
    socket.connected = true;
    socket.emit('connect');
    const client = await pending;
    const onCancelled = vi.fn();
    client.onCancelled(onCancelled);
    socket.emit('agent:cancelled', { clientType: 'web' });
    expect(onCancelled).toHaveBeenCalledWith({ clientType: 'web' });
  });

  it('rejects and closes the socket on an initial connection error', async () => {
    const { socket, pending } = connect();
    socket.emit('connect_error', new Error('Auth failed'));
    await expect(pending).rejects.toThrow('Failed to connect to server: Auth failed');
    expect(socket.disconnect).toHaveBeenCalled();
  });

  it('closes an unconnected socket at the requested deadline', async () => {
    vi.useFakeTimers();
    const { socket, pending } = connect();
    vi.advanceTimersByTime(499);
    expect(socket.disconnect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await expect(pending).rejects.toThrow('Connection timeout after 500ms');
    expect(socket.disconnect).toHaveBeenCalled();
  });
});

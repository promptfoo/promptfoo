import { EventEmitter } from 'node:events';

import { io, type Socket } from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgentClient } from '../../../src/util/agent/agentClient';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

function connect() {
  const socket = Object.assign(new EventEmitter(), {
    io: Object.assign(new EventEmitter(), { reconnection: vi.fn() }),
    close: vi.fn(),
    connected: false,
    id: 'socket-1',
  });
  vi.mocked(io).mockReturnValue(socket as unknown as Socket);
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
    expect(socket.close).not.toHaveBeenCalled();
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
    expect(socket.close).toHaveBeenCalled();
  });

  it('closes an unconnected socket at the requested deadline', async () => {
    vi.useFakeTimers();
    const { socket, pending } = connect();
    vi.advanceTimersByTime(499);
    expect(socket.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await expect(pending).rejects.toThrow('Connection timeout after 500ms');
    expect(socket.close).toHaveBeenCalled();
  });
});

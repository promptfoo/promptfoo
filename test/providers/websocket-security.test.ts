import type { Writable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';
import * as webSocketModule from 'ws';
import { WebSocketProvider } from '../../src/providers/websocket';
import { websocketPeer } from './websocketPeer';

const { Receiver } = webSocketModule as typeof webSocketModule & {
  Receiver: new (options: { maxFragments: number }) => Writable;
};

describe('WebSocket provider compression negotiation', () => {
  it.each([
    ['server_max_window_bits', '10', true],
    ['server_max_window_bits', '1e1', false],
    ['client_max_window_bits', '1e1', false],
  ] as const)('handles %s=%s before sending a prompt', async (parameter, value, valid) => {
    const { server, url } = await websocketPeer({
      perMessageDeflate: { serverMaxWindowBits: 10, clientMaxWindowBits: 10, threshold: 0 },
    });
    let negotiated = false;
    let offered: string | undefined;
    server.on('headers', (headers, request) => {
      offered = request.headers['sec-websocket-extensions'];
      const index = headers.findIndex((header) => header.includes(`${parameter}=10`));
      if (index !== -1) {
        negotiated = true;
        // Keep the peer's real compression settings, changing only the wire token.
        headers[index] = headers[index].replace(`${parameter}=10`, `${parameter}=${value}`);
      }
    });
    const messages: string[] = [];
    const errors: Error[] = [];
    let closed = false;
    server.once('connection', (socket) => {
      socket.on('error', (error) => errors.push(error));
      socket.once('close', () => {
        closed = true;
      });
      socket.on('message', (data) => {
        messages.push(data.toString());
        socket.send(JSON.stringify({ output: data.toString() }), { compress: true });
      });
    });
    const target = new WebSocketProvider(url, {
      config: {
        messageTemplate: '{{ prompt }}',
        transformResponse: 'data.output',
        timeoutMs: 2000,
      },
    });
    const prompt = 'compression handshake probe';
    if (valid) {
      expect(await target.callApi(prompt)).toEqual({ output: prompt });
    } else {
      await expect(target.callApi(prompt)).rejects.toThrow(/^WebSocket connection failed$/);
    }

    // Assert natural closure before the helper's fallback termination runs.
    await vi.waitFor(() => expect(closed).toBe(true));
    expect(server.clients.size).toBe(0);
    expect(offered).toContain('permessage-deflate');
    expect(negotiated).toBe(true);
    expect(messages).toEqual(valid ? [prompt] : []);
    expect(errors).toEqual([]);
  });
});

describe('WebSocket provider rejected handshakes', () => {
  it.each(['duplicate compression response', 'informational response before upgrade'])(
    'does not send a prompt after a %s',
    async (response) => {
      const { server, url } = await websocketPeer({
        perMessageDeflate: { threshold: 0 },
      });
      let modified = false;
      server.on('headers', (headers) => {
        if (response === 'duplicate compression response') {
          const index = headers.findIndex((header) =>
            header.startsWith('Sec-WebSocket-Extensions:'),
          );
          expect(index).toBeGreaterThanOrEqual(0);
          headers[index] += ', permessage-deflate';
        } else {
          // Send a complete informational response before the valid 101 handshake.
          headers.unshift('HTTP/1.1 100 Continue\r\n');
        }
        modified = true;
      });
      const messages: string[] = [];
      const errors: Error[] = [];
      let closed = false;
      server.once('connection', (socket) => {
        socket.on('message', (data) => messages.push(data.toString()));
        socket.on('error', (error) => errors.push(error));
        socket.once('close', () => {
          closed = true;
        });
      });
      const target = new WebSocketProvider(url, {
        config: { messageTemplate: '{{ prompt }}', timeoutMs: 2000 },
      });

      await expect(target.callApi('private prompt')).rejects.toThrow(
        /^WebSocket connection failed$/,
      );

      await vi.waitFor(() => expect(closed).toBe(true));
      expect(modified).toBe(true);
      expect(server.clients.size).toBe(0);
      expect(messages).toEqual([]);
      expect(errors).toEqual([]);
    },
  );
});

describe('WebSocket fragment limits', () => {
  it('rejects empty message fragments once they exceed the configured limit', async () => {
    const receiver = new Receiver({ maxFragments: 2 });
    const errors: Error[] = [];

    receiver.on('error', (error: Error) => {
      errors.push(error);
    });

    receiver.write(Buffer.from([0x02, 0x00]));
    receiver.write(Buffer.from([0x00, 0x00]));
    receiver.write(Buffer.from([0x00, 0x00]));

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      code: 'WS_ERR_TOO_MANY_BUFFERED_PARTS',
      message: 'Too many message fragments',
    });
  });

  it('accepts empty message fragments within the configured limit', async () => {
    const receiver = new Receiver({ maxFragments: 3 });
    const messages: Buffer[] = [];

    receiver.on('message', (message: Buffer) => {
      messages.push(message);
    });

    receiver.write(Buffer.from([0x02, 0x00]));
    receiver.write(Buffer.from([0x00, 0x00]));
    receiver.write(Buffer.from([0x80, 0x01, 0x61]));

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(messages).toEqual([Buffer.from('a')]);
  });
});

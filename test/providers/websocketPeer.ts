import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

import { onTestFinished, vi } from 'vitest';
import type { ServerOptions } from 'ws';

export async function mockWebSocketModule() {
  const ws = await vi.importActual<typeof import('ws')>('ws');
  // Return the actual instance so a later mock implementation cannot change its prototype
  // while the peer is still processing the close handshake.
  const client = vi.fn(function (...args: ConstructorParameters<typeof ws.default>) {
    return new ws.default(...args);
  });
  return {
    ...ws,
    default: Object.assign(client, { OPEN: ws.default.OPEN, CONNECTING: ws.default.CONNECTING }),
  };
}

export async function websocketPeer(
  handleProtocols?: ServerOptions['handleProtocols'],
  options: Pick<ServerOptions, 'perMessageDeflate'> = {},
) {
  const { WebSocketServer } = await vi.importActual<typeof import('ws')>('ws');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, handleProtocols, ...options });
  onTestFinished(async () => {
    for (const client of server.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });
  await once(server, 'listening');
  const host = '127.0.0.1:' + (server.address() as AddressInfo).port;
  return { server, origin: 'http://' + host, url: 'ws://' + host };
}

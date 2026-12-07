import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import type { AddressInfo, Socket } from 'node:net';

import { aroundEach, onTestFinished } from 'vitest';
import { createTempDir, mockProcessEnv, PROXY_ENV_KEYS, removeTempDir } from '../../util/utils';

aroundEach((run) => {
  const restoreEnv = mockProcessEnv({ NO_PROXY: '127.0.0.1' }, { clearPrefixes: PROXY_ENV_KEYS });
  return run().finally(restoreEnv);
});

type Received = {
  url: string;
  method: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
};

export async function receiveHttp(
  respond: (request: Received, res: ServerResponse, raw: IncomingMessage) => void = (_, res) =>
    res.end('{}'),
) {
  const requests: Received[] = [];
  const server = createServer(async (req, res) => {
    const request = {
      url: req.url!,
      method: req.method!,
      headers: req.headers,
      body: await buffer(req),
    };
    requests.push(request);
    await respond(request, res, req);
  });
  const origin = await listen(server);
  return { host: new URL(origin).host, origin, requests };
}

export async function listen(server: Server, protocol = 'http') {
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    // closeAllConnections omits sockets upgraded by CONNECT.
    for (const socket of sockets) {
      socket.destroy();
    }
    await server[Symbol.asyncDispose]();
  });
  return protocol + '://127.0.0.1:' + (server.address() as AddressInfo).port;
}

export function configDirectory(files: Record<string, string | Buffer>) {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), source);
  }
  return dir;
}

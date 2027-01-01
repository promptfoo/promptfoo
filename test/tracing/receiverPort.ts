import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';

export async function holdPort(port = 0) {
  const server = createServer();
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port,
    async release() {
      server.close();
      await once(server, 'close');
    },
  };
}

// Evaluator startup requires an explicit port and returns no bound address.
export async function reservePort(port = 0) {
  const listener = await holdPort(port);
  await listener.release();
  return listener.port;
}

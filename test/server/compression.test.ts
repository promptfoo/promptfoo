import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';

import { afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server/server';
import { createDeferred } from '../util/utils';

const zlib = createRequire(import.meta.url)('node:zlib') as typeof import('node:zlib');
afterEach(() => vi.restoreAllMocks());

it('destroys the compressor when a client aborts a streaming response', async () => {
  const gzip = vi.spyOn(zlib, 'createGzip');
  const closed = createDeferred<void>();
  const app = createApp();
  app.post('/stream', (_req, res) => {
    res.once('close', closed.resolve);
    res.type('text/plain').write(randomBytes(64 * 1024));
  });

  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const response = await fetch('http://127.0.0.1:' + port + '/stream', {
      method: 'POST',
      headers: { 'Accept-Encoding': 'gzip' },
    });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    await closed.promise;
    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(gzip.mock.results[0].value.destroyed).toBe(true);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

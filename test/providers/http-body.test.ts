import { once } from 'events';
import { createServer } from 'http';
import { buffer } from 'stream/consumers';

import { expect, it } from 'vitest';
import { HttpProvider } from '../../src/providers/http';

it.each([
  { config: {}, method: 'GET', payload: '', contentType: undefined },
  { config: { method: 'POST' }, method: 'POST', payload: '', contentType: undefined },
  { config: { method: 'POST', body: '' }, method: 'POST', payload: '', contentType: undefined },
  {
    config: { method: 'POST', body: {} },
    method: 'POST',
    payload: '{}',
    contentType: 'application/json',
  },
])(
  'sends the configured bytes with query parameters: $config',
  async ({ config, method, payload, contentType }) => {
    let received: unknown;
    const server = createServer(async (req, res) => {
      received = {
        method: req.method,
        url: req.url,
        contentType: req.headers['content-type'],
        body: await buffer(req),
      };
      res.end('ok');
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected a TCP listener');
      }
      const provider = new HttpProvider('http', {
        config: {
          ...config,
          url: `http://127.0.0.1:${address.port}/chat`,
          queryParams: { q: '{{prompt}}' },
        },
      });

      expect(await provider.callApi('a & b')).toMatchObject({ output: 'ok' });
      expect(received).toEqual({
        method,
        url: '/chat?q=a+%26+b',
        contentType,
        body: Buffer.from(payload),
      });
    } finally {
      server.close();
    }
  },
);

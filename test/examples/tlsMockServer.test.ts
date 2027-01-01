import { once } from 'node:events';
import { createServer, request as httpsRequest } from 'node:https';
import { createRequire } from 'node:module';
import { json } from 'node:stream/consumers';

import request from 'supertest';
import { expect, it } from 'vitest';
import identity from '../fixtures/package-artifact/jks-test-identity.json';
import { listen } from '../providers/http/receiver';

const { handleRequest } = createRequire(import.meta.url)(
  '../../examples/provider-http/tls/mock-server.js',
);

it.each(['{"prompt":', '{"prompt":{"toString":0}}'])(
  'rejects an unusable body %s and continues serving valid TLS requests',
  async (body) => {
    const { cert, key } = identity;
    const server = createServer({ cert, key }, handleRequest);
    const client = request(await listen(server, 'https'));
    await client.post('/api/chat').ca(cert).type('json').send(body).expect(400, {
      error: 'Invalid JSON body',
    });

    const response = await client.post('/api/chat').ca(cert).send({ message: 'hello' }).expect(200);
    expect(response.body.result).toBe('Mock response for: hello');
  },
);

it.each([
  ['{"prompt":"first","message":"second"}', 'first'],
  ['null', 'no prompt'],
  ['', 'no body'],
  ['{"input":"hello"}', 'hello'],
])('handles %j on the chat completions route', async (body, expected) => {
  const { cert, key } = identity;
  const response = await request(createServer({ cert, key }, handleRequest))
    .post('/v1/chat/completions')
    .ca(cert)
    .type('json')
    .send(body)
    .expect(200);
  expect(response.body.choices[0].message.content).toBe(`Mock response for: ${expected}`);
});

it('decodes a prompt split inside a UTF-8 character', async () => {
  const { cert, key } = identity;
  const body = Buffer.from('{"prompt":"🌍"}');
  const split = body.indexOf('🌍') + 1;
  const server = createServer({ cert, key }, (req, res) => {
    handleRequest(req, res);
    // Wait for the first chunk to reach the handler so the writes cannot coalesce.
    req.once('data', () => client.end(body.subarray(split)));
  });
  const client = httpsRequest(`${await listen(server, 'https')}/api/chat`, {
    method: 'POST',
    ca: cert,
  });
  client.write(body.subarray(0, split));
  const [response] = await once(client, 'response');
  expect(response.statusCode).toBe(200);
  expect(await json(response)).toMatchObject({ result: 'Mock response for: 🌍' });
});

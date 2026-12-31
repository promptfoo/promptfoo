import { createServer } from 'node:https';
import { createRequire } from 'node:module';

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

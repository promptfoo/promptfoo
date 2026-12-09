import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

import request from 'supertest';
import { afterEach, it, vi } from 'vitest';
import type { Express } from 'express';

afterEach(() => vi.restoreAllMocks());

it('keeps separate chat quotas for IPv4 clients reported as IPv4-mapped IPv6', async () => {
  const example = new URL('../../examples/provider-http/auth-signature/app.js', import.meta.url);
  const requireExample = createRequire(example);
  const express: typeof import('express') = requireExample('express');
  // Capture a fresh instance of the standalone demo without binding its configured port.
  const listen = vi.spyOn(express.application, 'listen').mockReturnValue(createServer());
  runInNewContext(readFileSync(example, 'utf8'), { require: requireExample, process: { env: {} } });
  const app = listen.mock.contexts[0] as Express;
  listen.mockRestore();

  const chat = (address: string) =>
    request(
      createServer((req, res) => {
        Object.defineProperty(req.socket, 'remoteAddress', { value: address });
        app(req, res);
      }),
    ).post('/chat');

  // Unsigned requests reach signature validation (401) until the limiter rejects them (429).
  const clientA = '::ffff:192.0.2.1';
  for (let i = 0; i < 30; i++) {
    await chat(clientA).expect(401);
  }
  await chat(clientA).expect(429);
  await chat('::ffff:192.0.2.2').expect(401);
});

import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { format } from 'node:util';

import compression from 'compression';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMcpErrorHandler } from '../../../src/commands/mcp/defaultErrorHandler';
import logger, { setLogCallback } from '../../../src/logger';
import { defaultErrorHandler } from '../../../src/server/utils/defaultErrorHandler';
import { createTempDir, removeTempDir } from '../../util/utils';
import type { ErrorRequestHandler } from 'express';

const require = createRequire(import.meta.url);
const canary = 'attached-request-body-canary';
const malformed = JSON.stringify({ payloadNote: canary, padding: 'x'.repeat(512) }).slice(0, -1);
const mcp = createMcpErrorHandler((message, diagnostic) =>
  logger.error(message, { error: diagnostic }),
);
const messages: string[] = [];
beforeEach(() => {
  messages.length = 0;
  setLogCallback((message) => messages.push(message));
});
afterEach(() => {
  setLogCallback(null);
  vi.restoreAllMocks();
});

describe.each([
  ['view', defaultErrorHandler],
  ['MCP', mcp],
] as const)('%s errors', (_name, handler) => {
  it.each(['production', 'development'])('keeps malformed JSON private in %s', async (env) => {
    const app = express().set('env', env).use(express.json()).use(handler);
    await request(app).post('/').type('json').send(malformed).expect(400, { error: 'Bad Request' });
    expect(messages.join()).toContain('SyntaxError');
    expect(messages.join()).not.toContain(canary);
  });

  it.each(['identity', 'gzip'])(
    'replaces stale entity headers and delivers readable %s JSON',
    async (encoding) => {
      const app = express().use(compression({ threshold: 0 }));
      app.get('/', (_req, res) => {
        res.set({ 'Content-Language': 'fr', 'Content-Length': '10', 'Content-Encoding': 'br' });
        throw Object.assign(new Error('legacy diagnostic'), {
          body: canary,
          config: { context: canary },
          cause: new Error(canary),
          status: 429,
          statusCode: 401,
          headers: {
            'cOnTeNt-EnCoDiNg': 'br',
            'CONTENT-type': 'text/plain',
            'cOnTeNt-RaNgE': 'bytes 20-29/100',
            'Retry-After': 3,
            'WWW-Authenticate': 'Bearer',
            'Set-Cookie': ['a=1', 'b=2'],
            'X-Error-Id': 'retry-request',
            'X-Object': { body: canary },
            'X-Mixed': ['value', { body: canary }],
          },
        });
      });
      app.use(handler);
      const { headers, text } = await request(app)
        .get('/')
        .set('Accept-Encoding', encoding)
        .expect('Content-Type', /application\/json/)
        .expect(429, { error: 'Too Many Requests' });
      expect(headers).toMatchObject({
        'retry-after': '3',
        'www-authenticate': 'Bearer',
        'set-cookie': ['a=1', 'b=2'],
        'x-error-id': 'retry-request',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'",
      });
      for (const key of ['content-language', 'content-range', 'x-object', 'x-mixed']) {
        expect(headers).not.toHaveProperty(key);
      }
      expect(headers['content-encoding']).toBe(encoding === 'gzip' ? 'gzip' : undefined);
      expect(headers['content-length']).toBe(
        encoding === 'gzip' ? undefined : String(Buffer.byteLength(text)),
      );
      expect(messages.join()).toContain('legacy diagnostic');
      expect(messages.join()).not.toContain(canary);
    },
  );

  it('preserves the file size but not its validators on a 416 response', async ({
    onTestFinished,
  }) => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const file = Buffer.from('fixture');
    writeFileSync(join(dir, 'index.html'), file);
    const app = express().use(express.static(dir)).use(handler);

    const full = await request(app).head('/').expect(200);
    expect(full.headers.etag).toBeDefined();
    expect(full.headers['last-modified']).toBeDefined();
    const { headers } = await request(app)
      .get('/')
      .set('Range', `bytes=${file.length}-`)
      .expect('Content-Range', `bytes */${file.length}`)
      .expect('Content-Type', /application\/json/)
      .expect(416, { error: 'Range Not Satisfiable' });
    expect(headers).not.toHaveProperty('last-modified');
    expect(headers.etag).not.toBe(full.headers.etag);
  });

  it.each([
    [
      Object.assign(new Error('diagnostic'), { status: 200, statusCode: 401 }),
      503,
      401,
      'Unauthorized',
    ],
    ['primitive diagnostic', 503, 503, 'Service Unavailable'],
    ['primitive diagnostic', 200, 500, 'Internal Server Error'],
  ] as const)(
    'handles %s with existing status %i as HTTP %i',
    async (error, existing, expected, message) => {
      const app = express();
      app.get('/', (_req, res, next) => {
        res.status(existing);
        next(error);
      });
      app.use(handler);
      await request(app).get('/').expect(expected, { error: message });
      expect(messages.join()).toContain('diagnostic');
    },
  );

  it('keeps a throwing accessor private while reporting a formatting failure', async () => {
    const app = express();
    app.get('/', () => {
      throw Object.defineProperty(new Error(canary), 'stack', {
        get() {
          throw new Error(canary);
        },
      });
    });
    app.use(handler);
    await request(app).get('/').expect(500, { error: 'Internal Server Error' });
    expect(messages.join()).toContain('Unable to format HTTP error');
    expect(messages.join()).not.toContain(canary);
  });

  it('forwards a detached diagnostic after headers are sent without logging twice', () => {
    const inspect = vi.fn(() => canary);
    const original = Object.assign(new Error('legacy diagnostic'), {
      body: canary,
      cause: new Error(canary),
      status: 401,
      headers: { 'WWW-Authenticate': ['Bearer'] },
      [Symbol.for('nodejs.util.inspect.custom')]: inspect,
    });
    const next = vi.fn();
    handler(original, {} as express.Request, { headersSent: true } as express.Response, next);
    const forwarded = next.mock.calls[0][0];
    original.headers['WWW-Authenticate'].push(canary);
    expect(forwarded.stack).toBe(original.stack);
    expect(forwarded.status).toBe(401);
    expect(forwarded.headers).toEqual({ 'WWW-Authenticate': ['Bearer'] });
    expect(format(forwarded)).not.toContain(canary);
    expect(forwarded.body).toBeUndefined();
    expect(forwarded.cause).toBeUndefined();
    expect(inspect).not.toHaveBeenCalled();
    expect(messages).toEqual([]);
  });
});

it.each([
  'config-stateful-session-management',
  'redteam-medical-agent/src',
  'redteam-tracing-example',
  'redteam-chatbot',
  'provider-http/auth-signature',
  'provider-http/auth-signature-jks',
  'provider-http/auth-signature-pfx',
  'claude-agent-sdk/working-dir/sample-project',
])('keeps request bodies private in the standalone %s adapter', async (example) => {
  const handler: ErrorRequestHandler = require(
    '../../../examples/' + example + '/defaultErrorHandler.cjs',
  );
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const app = express().set('env', 'production').use(express.json()).use(handler);
  const response = await request(app)
    .post('/')
    .type('json')
    .send(malformed)
    .expect(400)
    .expect('Content-Type', /text\/html/);
  expect(response.text).toContain('Bad Request');
  expect(response.text).not.toContain(canary);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const diagnostic = log.mock.calls.map((args) => format(...args)).join('\n');
  expect(diagnostic).toContain('SyntaxError');
  expect(diagnostic).not.toContain(canary);
});

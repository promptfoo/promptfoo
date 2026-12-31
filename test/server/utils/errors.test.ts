import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import logger, { setLogCallback } from '../../../src/logger';
import { replyValidationError, sendError } from '../../../src/server/utils/errors';
import { ErrorResponseSchema } from '../../../src/types/api/common';

const logs: string[] = [];
beforeEach(() => {
  logs.length = 0;
  setLogCallback((message) => logs.push(message));
});
afterEach(() => {
  setLogCallback(null);
  vi.restoreAllMocks();
});

function fail(error?: unknown) {
  const app = express();
  app.get('/', (_req, res) => sendError(res, 503, 'Lookup failed', error));
  return request(app).get('/').expect(503, { error: 'Lookup failed' });
}

it('retains nested stacks and system diagnostics in logs while returning only the public message', async () => {
  const root = Object.assign(new TypeError('broken file'), {
    stack: 'frame at parser',
    code: 'ENOENT',
    path: '/path/to/file',
    errno: -2,
    syscall: 'open',
  });
  const middle = new Error('load failed', { cause: root });
  middle.stack = 'frame at loader';
  const outer = new Error('data unavailable', { cause: middle });
  outer.stack = 'frame at route';
  await fail(outer);
  const diagnostic = logs.join();
  for (const part of [
    'Lookup failed',
    'data unavailable',
    'load failed',
    'broken file',
    'TypeError',
    'ENOENT',
    '/path/to/file',
    '-2',
    'open',
    'frame at route',
    'frame at loader',
    'frame at parser',
  ]) {
    expect(diagnostic).toContain(part);
  }
});

it('bounds deep diagnostics and still responds to a cyclic cause', async () => {
  const capture = vi.spyOn(logger, 'error');
  let error = new Error('too deep');
  for (let i = 4; i >= 0; i--) {
    error = new Error('level ' + i, { cause: error });
  }
  await fail(error);
  expect(JSON.stringify(capture.mock.calls)).toContain('level 4');
  expect(JSON.stringify(capture.mock.calls)).not.toContain('too deep');
  error.cause = error;
  await fail(error);
});

it('distinguishes an explicit null diagnostic from a public-only failure', async () => {
  await fail();
  expect(logs).toEqual([]);
  await fail(null);
  expect(logs.join()).toContain('null');
});

it('still sends the public response if schema parsing fails', async () => {
  vi.spyOn(ErrorResponseSchema, 'parse').mockImplementation(() => {
    throw new Error('schema rejection');
  });
  await fail();
});

it('identifies every invalid field with a readable message and machine-readable paths', async () => {
  const schema = z.object({ name: z.string(), age: z.number().nonnegative() });
  const app = express().use(express.json());
  app.post('/', (req, res) => {
    const result = schema.safeParse(req.body);
    if (result.success) {
      return res.sendStatus(200);
    }
    replyValidationError(res, result.error);
  });
  const { body } = await request(app).post('/').send({ name: 42, age: -1 }).expect(400);
  expect(body.error).toContain('name');
  expect(body.error).toContain('age');
  expect(body.details.issues).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: ['name'], code: 'invalid_type' }),
      expect.objectContaining({ path: ['age'], code: 'too_small' }),
    ]),
  );
});

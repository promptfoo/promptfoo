import request from 'supertest';
import { expect, it, onTestFinished } from 'vitest';
import { createApp, getRequestSizeLimit } from '../../src/server/server';
import { mockProcessEnv } from '../util/utils';

it.each([
  [undefined, '100mb'],
  ['  ', '100mb'],
  ['tenmb', '100mb'],
  ['1mb!', '100mb'],
  ['9'.repeat(400) + 'mb', '100mb'],
  [' 10mb ', '10mb'],
  ['1048576', '1048576'],
  ['1 MB', '1 MB'],
  ['1pb', '1pb'],
  ['1\tkb', '1 kb'],
] as const)('resolves a request size limit of %s to %s', (configured, expected) => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_REQUEST_SIZE_LIMIT: configured }));
  expect(getRequestSizeLimit()).toBe(expected);
});

it.each([
  ['application/json', '{"data":"', '"}'],
  ['application/x-www-form-urlencoded', 'data=', ''],
])('enforces an inclusive request size limit for %s', async (type, prefix, suffix) => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_REQUEST_SIZE_LIMIT: '1\tkb' }));
  const api = request(createApp());
  const post = (bytes: number) =>
    api
      .post('/api/dataset/generate')
      .set('Content-Type', type)
      .send(prefix + 'x'.repeat(bytes - prefix.length - suffix.length) + suffix);

  await post(1025).expect(413, { error: 'Payload Too Large' });
  // A request at the limit must still reach route validation after the rejection.
  const { body } = await post(1024).expect(400);
  expect(body.details.issues).toContainEqual(expect.objectContaining({ path: ['prompts'] }));
});

it('accepts a larger JSON body under the default limit', async () => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_REQUEST_SIZE_LIMIT: undefined }));
  const { body } = await request(createApp())
    .post('/api/dataset/generate')
    .send({ data: 'x'.repeat(4096) })
    .expect(400);
  expect(body.details.issues).toContainEqual(expect.objectContaining({ path: ['prompts'] }));
});

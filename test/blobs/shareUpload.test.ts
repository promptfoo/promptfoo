import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { shouldAttemptRemoteBlobUpload, uploadBlobRemote } from '../../src/blobs/remoteUpload';
import { mockHttp } from '../providers/mockHttp';

const send = mockHttp('PROMPTFOO_CLOUD_');
const data = Buffer.from('clip');
const clipHash = '67905ad3cc2dd52b1f5f6a6d2814de0396618b29b4238b9af5207aeb69936e6d';

beforeEach(() => {
  vi.stubEnv('PROMPTFOO_DISABLE_SHARING', 'false');
  vi.stubEnv('PROMPTFOO_API_KEY', 'share-token');
  vi.stubEnv('PROMPTFOO_CLOUD_AUTH_HEADER', undefined);
  vi.stubEnv('PROMPTFOO_CLOUD_API_URL', 'https://cloud.example');
  send.mockImplementation(async () => Response.json({ ref: { hash: clipHash } }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('returns the cloud reference to the media generator using the configured header', async () => {
  vi.stubEnv('PROMPTFOO_CLOUD_AUTH_HEADER', 'X-Cloud-Key');
  expect(shouldAttemptRemoteBlobUpload()).toBe(true);
  expect((await uploadBlobRemote(data, 'audio/ogg', { evalId: 'local' }))?.ref.hash).toBe(clipHash);
  const headers = send.mock.calls[0][0].headers;
  expect(headers.get('X-Cloud-Key')).toBe('Bearer share-token');
  expect(headers.has('authorization')).toBe(false);
});

it.each([
  ['PROMPTFOO_DISABLE_SHARING', 'true'],
  ['PROMPTFOO_API_KEY', undefined],
  ['PROMPTFOO_CLOUD_API_URL', 'missing protocol'],
] as const)('prevents remote uploads with %s=%s', async (name, value) => {
  vi.stubEnv(name, value);
  expect(shouldAttemptRemoteBlobUpload()).toBe(false);
  expect(await uploadBlobRemote(data, 'audio/ogg', { evalId: 'local' })).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it('uploads to a self-hosted target using only explicit credentials', async () => {
  vi.stubEnv('PROMPTFOO_API_KEY', undefined);
  const target = {
    url: 'https://self-hosted.example/api/blobs',
    authHeaders: { 'X-Share-Token': 'test' },
  };
  expect((await uploadBlobRemote(data, 'audio/ogg', { evalId: 'remote' }, target))?.ref.hash).toBe(
    clipHash,
  );
  const [request] = send.mock.calls[0];
  expect(request.url).toBe(target.url);
  expect(request.headers.get('X-Share-Token')).toBe('test');
  expect(request.headers.has('authorization')).toBe(false);
});

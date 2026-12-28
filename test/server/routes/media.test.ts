import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../../../src/server/server';
import { LocalFileSystemProvider, resetMediaStorage, setMediaStorage } from '../../../src/storage';
import { setupTestServer } from '../../util/testServer';
import { createTempDir, removeTempDir } from '../../util/utils';

const api = setupTestServer(createApp);
const root = '/api/media/';
const info = root + 'info/';
const audio = 'audio/AbCdEf123456.wav';
const data = Buffer.from([0, 255, 42]);
const get = (key: string) => api.get(root + key);
let directory: string;
let storage: LocalFileSystemProvider;

beforeEach(() => {
  directory = createTempDir();
  storage = new LocalFileSystemProvider({ basePath: directory });
  setMediaStorage(storage);
});
afterEach(() => {
  vi.restoreAllMocks();
  resetMediaStorage();
  removeTempDir(directory);
});

async function writeLegacy(key: string) {
  const file = path.join(directory, key);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, data);
}

it.each([root, info])('validates %s paths before accessing storage', async (base) => {
  const target = 'image/abcdef123456.png';
  await writeLegacy(target);
  await api.get(base + target).expect(200);
  const exists = vi.spyOn(storage, 'exists');
  const sign = vi.spyOn(storage, 'getUrl');
  const read = vi.spyOn(storage, 'retrieve');
  for (const [key, field] of [
    ['unknown/abcdef123456.pdf', 'type'],
    ['audio/..%2Fimage%2Fabcdef123456.png', 'filename'],
    ['audio/..%2F..%2Fetc%2Fpasswd', 'filename'],
    ['audio/abcdef12345.mp3', 'filename'],
    ['audio/abcdef12345g.mp3', 'filename'],
  ]) {
    const res = await api.get(base + key).expect(400);
    expect(res.body.error).toContain(field);
  }
  expect(exists).not.toHaveBeenCalled();
  expect(sign).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it('reads the exact mixed-case legacy file and denies both endpoints after deletion', async () => {
  await writeLegacy(audio);
  await get('stats').expect(200, {
    success: true,
    data: { providerId: 'local', fileCount: 1, totalSizeBytes: 3 },
  });
  const read = vi.spyOn(storage, 'retrieve');
  const url = vi.spyOn(storage, 'getUrl').mockResolvedValue(null);
  await api
    .get(info + audio)
    .expect(200, { success: true, data: { key: audio, exists: true, url: null } });
  const res = await get(audio)
    .expect(200)
    .expect('Content-Type', 'audio/wav')
    .expect('Content-Length', '3')
    .expect('Cache-Control', 'private, no-cache');
  expect(res.body).toEqual(data);
  await rm(path.join(directory, audio));
  for (const base of [root, info]) {
    await api.get(base + audio).expect(404, { error: 'Media not found' });
  }
  expect(read).toHaveBeenCalledExactlyOnceWith(audio);
  expect(url).toHaveBeenCalledExactlyOnceWith(audio);
});

it.each([
  ['audio', 'MP3', 'audio/mpeg'],
  ['audio', 'ogg', 'audio/ogg'],
  ['audio', 'webm', 'audio/webm'],
  ['image', 'png', 'image/png'],
  ['image', 'jpeg', 'image/jpeg'],
  ['image', 'gif', 'image/gif'],
  ['image', 'webp', 'image/webp'],
  ['video', 'mp4', 'video/mp4'],
  ['video', 'ogv', 'video/ogg'],
  ['audio', 'xyz', 'application/octet-stream'],
])('serves legacy %s .%s files as %s', async (type, ext, mime) => {
  const key = type + '/abcdef123456.' + ext;
  await writeLegacy(key);
  await get(key).expect(200).expect('Content-Type', mime);
});

it('supports providers without stats and hides private provider errors', async () => {
  const fail = async () => {
    throw new Error('private details');
  };
  const links = new Map([
    ['video/abc123def456.mp4', '/signed/clip'],
    ['document/abc123def456.pdf', '/signed/invoice'],
    ['image/abc123def456.png', '/signed/photo'],
  ]);
  const remote = {
    providerId: 'custom',
    store: fail,
    delete: fail,
    findByHash: fail,
    retrieve: fail,
    getUrl: async (key: string) => links.get(key) ?? null,
    exists: async () => true,
  };
  setMediaStorage(remote);
  for (const [key, url] of links) {
    await api.get(info + key).expect(200, { success: true, data: { key, exists: true, url } });
  }
  await get('stats').expect(200, { success: true, data: { providerId: 'custom' } });
  await get(audio).expect(500, { error: 'Failed to serve media' });
  const failing = { ...remote, exists: fail, getStats: fail };
  setMediaStorage(failing);
  await api.get(info + audio).expect(500, { error: 'Failed to get media info' });
  await get('stats').expect(500, { error: 'Failed to get storage stats' });
});

const byKey = (key: unknown) => api.get('/api/media').query({ key });
const pdf = Buffer.from('%PDF-1.7');
const privateCache = 'private, no-cache';

it('serves local PDF bytes by key or path without exposing private metadata', async () => {
  const { ref } = await storage.store(pdf, {
    mediaType: 'document',
    contentType: 'application/pdf',
    originalText: 'Private notes',
  });
  for (const key of ['hash-index.json', ref.key + '.meta.json']) {
    await byKey(key).expect(404, { error: 'Media not found' });
  }
  for (const request of [byKey(ref.key), get(ref.key)]) {
    const response = await request
      .expect(200)
      .expect('Content-Type', 'application/pdf')
      .expect('Cache-Control', privateCache);
    expect(response.body).toEqual(pdf);
  }
});

it('validates query keys before touching storage', async () => {
  const exists = vi.spyOn(storage, 'exists');
  for (const key of [
    undefined,
    '',
    'file\0.pdf',
    'a'.repeat(2049),
    ['a', 'b'],
    '../private.pdf',
    '/private.pdf',
    'document/./private.pdf',
    'document\\..\\private.pdf',
    'prefix\u2028/../../private.pdf',
    'prefix\u2029/../../private.pdf',
  ]) {
    await byKey(key).expect(400);
  }
  expect(exists).not.toHaveBeenCalled();
});

it('preserves opted-in opaque keys and respects metadata without disclosing provider errors', async () => {
  const retrieve = vi.fn().mockResolvedValue(pdf);
  const remote = {
    providerId: 'custom',
    allowOpaqueMediaKeys: true,
    exists: vi.fn().mockResolvedValue(true),
    retrieve,
    getUrl: vi.fn(),
    store: vi.fn(),
    delete: vi.fn(),
    findByHash: vi.fn(),
  };
  setMediaStorage(remote);
  for (const key of [
    'tenant/campaign/invoice.pdf',
    'document/' + 'a'.repeat(64) + '.pdf',
    'document/abcdef123456.pdf',
    'tenant/invoice ?#&%2F.pdf',
    'opaque',
  ]) {
    const response = await byKey(key)
      .expect(200)
      .expect('Content-Type', 'application/pdf')
      .expect('Cache-Control', privateCache)
      .expect('X-Content-Type-Options', 'nosniff');
    expect(response.body).toEqual(pdf);
    expect(retrieve).toHaveBeenLastCalledWith(key);
  }
  retrieve.mockRejectedValue(new Error('Private provider error'));
  await byKey('tenant/invoice').expect(500, { error: 'Failed to serve media' });
  remote.exists.mockResolvedValueOnce(false);
  await byKey('tenant/missing').expect(404);
  setMediaStorage({
    ...remote,
    hasImmutableKeys: true,
    retrieveWithMetadata: async () => ({ data, contentType: 'image/png' }),
  });
  await byKey('tenant/opaque')
    .expect(200)
    .expect('Content-Type', 'image/png')
    .expect('Cache-Control', privateCache);
  await get('image/abcdef123456.png')
    .expect(200)
    .expect('Cache-Control', 'public, max-age=31536000, immutable');
});

it.each([
  ['document/abcdef123456.pdf', '%PDF-1.7'],
  ['image/abcdef123456.png', '%PDF-1.7'],
  ['image/abcdef123456.png', 'PNG'],
  [audio, 'RIFF'],
])('revalidates mutable keys resembling hashes: %s (%s)', async (key, prefix) => {
  await writeLegacy(key);
  const first = await get(key).expect(200).expect('Cache-Control', privateCache);
  const replacement = Buffer.from(prefix + ' replacement');
  await writeFile(path.join(directory, key), replacement);
  const second = await get(key)
    .set('If-None-Match', first.headers.etag)
    .expect(200)
    .expect('Cache-Control', privateCache);
  expect(second.body).toEqual(replacement);
  expect(second.headers.etag).not.toBe(first.headers.etag);
  if (prefix === '%PDF-1.7') {
    expect(second.headers['content-type']).toBe('application/pdf');
  }
});

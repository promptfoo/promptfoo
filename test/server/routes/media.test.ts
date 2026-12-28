import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../../../src/server/server';
import { sendMediaBytes } from '../../../src/server/utils/downloadHelpers';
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

async function writeLegacy(key: string, bytes = data) {
  const file = path.join(directory, key);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bytes);
}

it.each([root, info])('validates %s paths before accessing storage', async (base) => {
  const target = 'image/abcdef123456.png';
  await writeLegacy(target);
  await api.get(base + target).expect(200);
  const exists = vi.spyOn(storage, 'exists');
  const sign = vi.spyOn(storage, 'getUrl');
  const read = vi.spyOn(storage, 'retrieve');
  for (const [key, field] of [
    ['document/abcdef123456.pdf', 'type'],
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

it.each([
  ['bytes=1-', 1, 2],
  ['bytes=-2', 1, 2],
  ['bytes=-20', 0, 2],
  ['bytes=2-99', 2, 2],
  ['bytes=0-0', 0, 0],
] as const)('serves %s from stored media', async (range, start, end) => {
  const { ref } = await storage.store(data, { contentType: 'audio/wav', mediaType: 'audio' });
  const res = await get(ref.key)
    .set('Range', range)
    .expect(206)
    .expect('Content-Length', String(end - start + 1))
    .expect('Content-Range', `bytes ${start}-${end}/3`)
    .expect('Content-Type', 'audio/wav')
    .expect('Accept-Ranges', 'bytes')
    .expect('X-Content-Type-Options', 'nosniff');
  expect(res.body).toEqual(data.subarray(start, end + 1));
});

it('handles legacy files, unsatisfiable offsets and full-response fallbacks', async () => {
  await writeLegacy(audio);
  const partial = await get(audio).set('Range', 'bytes=1-1').expect(206);
  expect(partial.body).toEqual(data.subarray(1, 2));
  for (const range of ['bytes=3-', 'bytes=-0', 'bytes=2-1']) {
    await get(audio).set('Range', range).expect(416).expect('Content-Range', 'bytes */3');
  }
  for (const range of ['bytes=0-0,2-2', 'items=0-1', 'bytes=-', 'bytes=junk']) {
    const full = await get(audio).set('Range', range).expect(200);
    expect(full.body).toEqual(data);
    expect(full.headers['content-range']).toBeUndefined();
  }
  await get(audio)
    .set('Range', 'bytes=0-0')
    .set('If-Range', '"stale"')
    .expect(200)
    .expect('Content-Length', '3');
  await api
    .head(root + audio)
    .set('Range', 'bytes=0-0')
    .expect(200)
    .expect('Content-Length', '3');
});

it('revalidates the whole file before deciding whether a range is satisfiable', async () => {
  await writeLegacy(audio);
  const { headers } = await get(audio).expect(200);
  await get(audio).set('Range', 'bytes=1-').expect(206).expect('ETag', headers.etag);
  for (const range of ['bytes=1-', 'bytes=99-']) {
    const res = await get(audio).set('Range', range).set('If-None-Match', headers.etag).expect(304);
    expect(res.headers['content-range']).toBeUndefined();
  }
});

it('preserves an existing validator and the bounds of a byte view', async () => {
  const bytes = new Uint8Array([99, ...data, 99]).subarray(1, 4);
  const server = request(
    express().get('/', (req, res) => {
      res.set('ETag', '"version"');
      sendMediaBytes(req, res.type('audio/wav'), bytes);
    }),
  );
  const full = await server.get('/').expect(200);
  expect(full.body).toEqual(data);
  const partial = await server.get('/').set('Range', 'bytes=1-').expect(206);
  expect(partial.headers.etag).toBe(full.headers.etag);
  expect(partial.body).toEqual(data.subarray(1));
  await server
    .get('/')
    .set('If-None-Match', full.headers.etag)
    .set('Range', 'bytes=9-')
    .expect(304);
});

it('returns an empty representation for a nonzero suffix of an empty file', async () => {
  await writeLegacy(audio, Buffer.alloc(0));
  await get(audio).set('Range', 'bytes=-1').expect(200).expect('Content-Length', '0');
  for (const range of ['bytes=-0', 'bytes=0-']) {
    await get(audio).set('Range', range).expect(416).expect('Content-Range', 'bytes */0');
  }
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
    .expect('Cache-Control', 'public, max-age=31536000, immutable');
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
  ['image', 'constructor', 'application/octet-stream'],
])('serves legacy %s .%s files as %s', async (type, ext, mime) => {
  const key = type + '/abcdef123456.' + ext;
  await writeLegacy(key);
  await get(key)
    .expect(200)
    .expect('Content-Type', mime)
    .expect('X-Content-Type-Options', 'nosniff');
  if (mime === 'application/octet-stream') {
    await get(key)
      .set('Range', 'bytes=0-0')
      .expect(206)
      .expect('Content-Disposition', 'attachment');
  }
});

it('supports providers without stats and hides private provider errors', async () => {
  const fail = async () => {
    throw new Error('private details');
  };
  const links = new Map([
    ['video/abc123def456.mp4', '/signed/clip'],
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

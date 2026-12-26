import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import express from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mediaRouter } from '../../../src/server/routes/media';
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

it('reads the exact mixed-case legacy file and denies both endpoints after deletion', async () => {
  await writeLegacy(audio);
  await get('stats').expect(200, {
    success: true,
    data: { providerId: 'local', fileCount: 1, totalSizeBytes: 3 },
  });
  const read = vi.spyOn(storage, 'retrieve');
  const url = vi.spyOn(storage, 'getUrl').mockResolvedValue(null);
  await api.get(info + audio).expect(200, {
    success: true,
    data: { key: audio, exists: true, url: null, apiUrl: root + audio },
  });
  const res = await get(audio)
    .expect(200)
    .expect('Content-Type', 'audio/wav')
    .expect('Content-Length', '3')
    .expect('Cache-Control', 'private, max-age=31536000, immutable');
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
    await api
      .get(info + key)
      .expect(200, { success: true, data: { key, exists: true, url, apiUrl: root + key } });
  }
  await get('stats').expect(200, { success: true, data: { providerId: 'custom' } });
  await get(audio).expect(500, { error: 'Failed to serve media' });
  const failing = { ...remote, exists: fail, getStats: fail };
  setMediaStorage(failing);
  await api.get(info + audio).expect(500, { error: 'Failed to get media info' });
  await get('stats').expect(500, { error: 'Failed to get storage stats' });
});

it.each([
  ['audio/abcdef123456.mp3', 'file:///private/legacy.mp3'],
  ['blob/' + 'a'.repeat(64), ' \tFi\nLe:/private/blob'],
])('replaces a local URL for %s with the fetchable API path', async (key, url) => {
  vi.spyOn(storage, 'exists').mockResolvedValue(true);
  vi.spyOn(storage, 'getUrl').mockResolvedValue(url);

  const response = await api.get(info + key).expect(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(response.body.data).toEqual({ key, exists: true, url: root + key, apiUrl: root + key });
});

const mounted = setupTestServer(() => express().use('/app/api/media', mediaRouter));

it('serves a legacy file at the mounted API path even if URL generation fails', async () => {
  await writeLegacy(audio);
  const apiUrl = '/app/api/media/' + audio;
  const infoPath = '/app/api/media/info/' + audio;
  await mounted.get(infoPath).expect(200, {
    success: true,
    data: { key: audio, exists: true, url: apiUrl, apiUrl },
  });

  vi.spyOn(storage, 'getUrl').mockRejectedValue(new Error('private signing details'));
  await mounted
    .get(infoPath)
    .expect('Cache-Control', 'private, no-store')
    .expect(200, {
      success: true,
      data: { key: audio, exists: true, url: null, apiUrl },
    });
  const response = await mounted
    .get(apiUrl)
    .expect(200)
    .expect('X-Content-Type-Options', 'nosniff');
  expect(response.body).toEqual(data);
});

it('returns a private JSON error for an unmatched media path', async () => {
  await api
    .get(info + audio + '/extra')
    .expect('Cache-Control', 'private, no-store')
    .expect('Content-Type', /json/)
    .expect(404, { error: 'Media route not found' });
});

it('keeps media errors private before route dispatch', async () => {
  await api
    .get(info + audio)
    .type('json')
    .send('{"invalid":')
    .expect('Cache-Control', 'private, no-store')
    .expect(400, { error: 'Bad Request' });
  await api
    .post(info + audio)
    .set('Sec-Fetch-Site', 'cross-site')
    .expect('Cache-Control', 'private, no-store')
    .expect(403);
});

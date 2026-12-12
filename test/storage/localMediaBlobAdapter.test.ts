import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetBlobStorageProvider, setBlobStorageProvider } from '../../src/blobs';
import { FilesystemBlobStorageProvider } from '../../src/blobs/filesystemProvider';
import { mediaRouter } from '../../src/server/routes/media';
import { getMediaStorage, resetMediaStorage, setMediaStorage, storeMedia } from '../../src/storage';
import { LocalFileSystemProvider } from '../../src/storage/localFileSystemProvider';
import { createTempDir, removeTempDir } from '../util/utils';

import type { MediaStorageProvider } from '../../src/storage/types';

let directory: string;
let provider: LocalFileSystemProvider;
const payload = Buffer.from('R0lGODlhAQABAIAAACTkjIsTAywAAAAAAQABAAACAkQBADs=', 'base64');
const hash = createHash('sha256').update(payload).digest('hex');
const key = `blob/${hash}`;
const metadata = { contentType: 'image/jpg', mediaType: 'image' as const, originalText: 'literal' };
const app = express().use('/api/media', mediaRouter);
const get = (key: string) => request(app).get('/api/media/' + key);

beforeEach(() => {
  directory = createTempDir('media with spaces #100%-');
  provider = new LocalFileSystemProvider({ basePath: directory });
  setMediaStorage(provider);
});

afterEach(() => {
  resetMediaStorage();
  resetBlobStorageProvider();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  removeTempDir(directory);
});

async function writeLegacy() {
  const legacyKey = `image/${hash.slice(0, 12)}.jpg`;
  await fs.mkdir(path.join(directory, 'image'), { recursive: true });
  await fs.writeFile(path.join(directory, legacyKey), payload);
  await fs.writeFile(
    path.join(directory, 'hash-index.json'),
    JSON.stringify({ [hash]: legacyKey }),
  );
  provider = new LocalFileSystemProvider({ basePath: directory });
  setMediaStorage(provider);
  return legacyKey;
}

describe('local media blob adapter', () => {
  async function expectReadableUrl(requestedKey: string, expectedKey: string) {
    const response = await get('info/' + requestedKey).expect(200);
    const { key, url } = response.body.data;
    expect(key).toBe(expectedKey);
    expect(url).toBe('/api/media/' + expectedKey);
    const download = await request(app).get(url).expect(200);
    expect(download.body).toEqual(payload);
    expect(download.headers['content-length']).toBe(String(payload.length));
    const localUrl = (await provider.getUrl(expectedKey))!;
    expect(localUrl).toContain('media%20with%20spaces%20%23100%25-');
    expect(await fs.readFile(fileURLToPath(localUrl))).toEqual(payload);
  }

  it('serves persisted blobs through uppercase media and info routes', async () => {
    const file = path.join(directory, 'blob-data', '25', '9f', hash);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, payload);
    await fs.writeFile(file + '.meta.json', '{"mimeType":"image/gif","sizeBytes":35}');

    const uppercaseKey = `blob/${hash.toUpperCase()}`;
    const response = await get(uppercaseKey).expect(200);
    expect(response.body).toEqual(payload);
    expect(response.headers['content-type']).toBe('image/gif');
    await expectReadableUrl(uppercaseKey, key);
  });

  it.each(['delete', 'stale lookup'] as const)(
    'preserves later legacy index entries during %s from an older snapshot',
    async (operation) => {
      const legacyKey = await writeLegacy();
      const laterPayload = Buffer.from('later legacy content');
      const laterHash = createHash('sha256').update(laterPayload).digest('hex');
      const laterKey = `image/${laterHash.slice(0, 12)}.jpg`;
      await fs.writeFile(path.join(directory, laterKey), laterPayload);
      const indexPath = path.join(directory, 'hash-index.json');
      const laterIndex = JSON.stringify({ [hash]: legacyKey, [laterHash]: laterKey });
      await fs.writeFile(indexPath, laterIndex);

      if (operation === 'delete') {
        await provider.delete(legacyKey);
      } else {
        await fs.unlink(path.join(directory, legacyKey));
        expect(await provider.findByHash(hash)).toBeNull();
      }

      expect(await fs.readFile(indexPath, 'utf8')).toBe(laterIndex);
      const restarted = new LocalFileSystemProvider({ basePath: directory });
      expect(await restarted.findByHash(laterHash)).toBe(laterKey);
      expect(await restarted.retrieve(laterKey)).toEqual(laterPayload);
      expect(await restarted.findByHash(hash)).toBeNull();
      const fresh = new LocalFileSystemProvider({ basePath: directory });
      const replacement = await fresh.store(payload, metadata);
      expect(await fresh.retrieve(replacement.ref.key)).toEqual(payload);
      expect(replacement.ref.key).toBe(key);
      expect(replacement.deduplicated).toBe(false);
      expect(await restarted.findByHash(hash)).toBe(key);
      expect(await fs.readFile(indexPath, 'utf8')).toBe(laterIndex);
    },
  );

  it('preserves the legacy index when deleting the data fails', async () => {
    const legacyKey = await writeLegacy();
    const indexPath = path.join(directory, 'hash-index.json');
    const originalIndex = await fs.readFile(indexPath, 'utf8');
    const legacyPath = path.join(directory, legacyKey);
    await fs.unlink(legacyPath);
    await fs.mkdir(legacyPath);

    await expect(provider.delete(legacyKey)).rejects.toMatchObject({
      code: expect.stringMatching(/^(EISDIR|EPERM)$/),
    });
    expect(await fs.readFile(indexPath, 'utf8')).toBe(originalIndex);
    expect((await fs.stat(legacyPath)).isDirectory()).toBe(true);
  });

  it('keeps colliding legacy prefixes distinct and deduplicates the same bytes after restart', async () => {
    // These one-pixel GIFs both used to be stored at image/259f0d08bfab.gif.
    const red = Buffer.from('R0lGODlhAQABAIAAAIcLF5RbiSwAAAAAAQABAAACAkQBADs=', 'base64');
    const gif = { ...metadata, contentType: 'image/gif' };
    const green = await storeMedia(payload, gif);
    const other = await storeMedia(red, gif);
    expect(green).toEqual({
      ref: {
        provider: 'local',
        key,
        contentHash: hash,
        metadata: { ...gif, sizeBytes: payload.length, contentHash: hash },
      },
      deduplicated: false,
    });
    const redResponse = await get(other.ref.key).expect(200).expect('Content-Type', 'image/gif');
    expect(redResponse.body).toEqual(red);
    await expect(fs.stat(path.join(directory, 'hash-index.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const restarted = new LocalFileSystemProvider({ basePath: directory });
    expect(await restarted.findByHash(hash)).toBe(key);
    const later = { contentType: 'video/mp4', mediaType: 'video' as const, evalId: 'later' };
    expect(await restarted.store(payload, later)).toEqual({
      ref: { provider: 'local', key, contentHash: hash, metadata: later },
      deduplicated: true,
    });
    setMediaStorage(restarted);
    const response = await get(key).expect(200).expect('Content-Type', 'image/gif');
    expect(response.body).toEqual(payload);
    expect(response.headers['content-disposition']).toBeUndefined();
  });

  it('retains legacy files, cross-MIME deduplication and readable info URLs', async () => {
    const legacyKey = await writeLegacy();
    const result = await provider.store(payload, { contentType: 'video/mp4', mediaType: 'video' });
    expect(result.ref.key).toBe(legacyKey);
    expect(result.deduplicated).toBe(true);
    expect(await provider.retrieve(legacyKey)).toEqual(payload);
    const response = await get(legacyKey).expect(200);
    expect(response.headers['content-type']).toBe('image/jpeg');
    expect(response.body).toEqual(payload);
    await expectReadableUrl(legacyKey, legacyKey);
  });

  it.each([
    ['audio/mp3', 'audio/mpeg', undefined],
    ['image/jpg', 'image/jpeg', undefined],
    ['video/webm', 'video/webm', undefined],
    ['video/ogg', 'video/ogg', undefined],
    ['text/html', 'text/html', 'attachment'],
    ['image/svg+xml', 'image/svg+xml', 'attachment'],
  ] as const)('serves %s with safe headers', async (contentType, mime, disposition) => {
    await provider.store(payload, { ...metadata, contentType });
    const response = await get(key).expect(200);
    expect(response.headers['content-type']).toContain(mime);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(response.headers['content-disposition']).toBe(disposition);
  });

  it('keeps new bytes under PROMPTFOO_MEDIA_PATH and ignores the global blob override', async () => {
    const globalBlob = new FilesystemBlobStorageProvider({
      basePath: path.join(directory, 'global'),
    });
    setBlobStorageProvider(globalBlob);
    vi.stubEnv('PROMPTFOO_MEDIA_PATH', path.join(directory, 'configured'));
    resetMediaStorage();
    const result = await storeMedia(payload, metadata);
    expect(result.ref.key).toBe(key);
    expect(fileURLToPath((await getMediaStorage().getUrl(key))!)).toContain(
      path.join(directory, 'configured', 'blob-data'),
    );
    expect(await globalBlob.exists(hash)).toBe(false);
  });

  it.each(['data', 'metadata'] as const)('propagates new %s deletion errors', async (target) => {
    await provider.store(payload, metadata);
    const filePath = fileURLToPath((await provider.getUrl(key))!);
    const failedPath = target === 'data' ? filePath : `${filePath}.meta.json`;
    await fs.unlink(failedPath);
    await fs.mkdir(failedPath);
    await expect(provider.delete(key)).rejects.toMatchObject({
      code: expect.stringMatching(/^(EISDIR|EPERM|EACCES)$/),
    });
  });

  it('refuses malformed blob keys including a traversal alias to an existing file', async () => {
    await provider.store(payload, metadata);
    const alias = hash.slice(0, 4) + '/../' + hash;
    for (const suffix of [alias, hash + '.png', 'abc', 'g'.repeat(64)]) {
      const invalid = 'blob/' + suffix;
      expect(await provider.exists(invalid)).toBe(false);
      await expect(provider.retrieve(invalid)).rejects.toThrow();
      expect(await provider.getUrl(invalid)).toBeNull();
      await get('blob/' + encodeURIComponent(suffix)).expect(400);
      await get('info/blob/' + encodeURIComponent(suffix)).expect(400);
    }
    await expect(provider.delete('blob/' + alias)).rejects.toThrow();
    expect(await provider.retrieve(key)).toEqual(payload);
  });

  it('uses a custom media owner for blob keys without requiring a new method', async () => {
    const custom = {
      providerId: 'custom',
      exists: async (requested: string) => requested === key,
      retrieve: async (requested: string) =>
        requested === key ? payload : Buffer.from('wrong item'),
    } as unknown as MediaStorageProvider;
    setMediaStorage(custom);
    const response = await get(key).expect(200);
    expect(response.body).toEqual(payload);
    expect(response.headers['content-type']).toBe('application/octet-stream');
    expect(response.headers['content-disposition']).toBe('attachment');
  });

  it('deduplicates concurrent instances to one file and retains the persisted MIME on later writes', async () => {
    const second = new LocalFileSystemProvider({ basePath: directory });
    const inputs = [
      metadata,
      { ...metadata, contentType: 'video/mp4', mediaType: 'video' as const },
    ];
    const refs = await Promise.all(
      inputs.map((value, index) => (index ? second : provider).store(payload, value)),
    );
    expect(refs.map((result) => result.ref.key)).toEqual([key, key]);
    expect(refs.map((result) => result.ref.metadata.originalText)).toEqual(['literal', 'literal']);
    const first = await provider.retrieveWithMetadata(key);
    expect(['image/jpeg', 'video/mp4']).toContain(first.contentType);
    expect(first.data).toEqual(payload);
    await new LocalFileSystemProvider({ basePath: directory }).store(payload, {
      ...metadata,
      contentType: 'text/html',
    });
    expect((await provider.retrieveWithMetadata(key)).contentType).toBe(first.contentType);
    expect(await provider.getStats()).toEqual({ fileCount: 1, totalSizeBytes: payload.length });
  });

  it('treats persisted MIME as untrusted and never follows a sidecar file path', async () => {
    await provider.store(payload, metadata);
    const filePath = fileURLToPath((await provider.getUrl(key))!);
    const protectedPath = path.join(directory, 'protected.txt');
    await fs.writeFile(protectedPath, 'retained');
    await fs.writeFile(
      `${filePath}.meta.json`,
      JSON.stringify({
        mimeType: 'image/png\r\nInjected: value',
        sizeBytes: 1,
        key: protectedPath,
      }),
    );
    const response = await get(key).expect(200);
    expect(response.headers['content-type']).toBe('application/octet-stream');
    expect(response.headers['content-length']).toBe(String(payload.length));
    expect(response.headers['content-disposition']).toBe('attachment');
    expect(fileURLToPath((await provider.getUrl(key))!)).toBe(filePath);
    await provider.delete(key);
    expect(await fs.readFile(protectedPath, 'utf8')).toBe('retained');
    expect(await provider.exists(key)).toBe(false);
    await expect(provider.delete(key)).resolves.toBeUndefined();
  });

  it.each([
    ['missing', null],
    ['malformed', 'not json'],
    ['incomplete', '{}'],
    ['empty MIME', '{"mimeType":""}'],
  ] as const)(
    'does not cache fallback headers before repairing %s metadata',
    async (state, contents) => {
      await provider.store(payload, metadata);
      const sidecar = fileURLToPath((await provider.getUrl(key))!) + '.meta.json';
      if (contents === null) {
        await fs.unlink(sidecar);
      } else {
        await fs.writeFile(sidecar, contents);
      }
      if (state === 'missing' || state === 'malformed') {
        expect((await provider.retrieveWithMetadata(key)).contentType).toBe(
          'application/octet-stream',
        );
      }
      const response = await get(key).expect(200);
      expect(response.headers['content-type']).toBe('application/octet-stream');
      expect(response.headers['content-disposition']).toBe('attachment');
      expect(response.headers['content-length']).toBe(String(payload.length));
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.body).toEqual(payload);

      const restarted = new LocalFileSystemProvider({ basePath: directory });
      expect((await restarted.store(payload, metadata)).deduplicated).toBe(false);
      const repaired = await get(key).expect(200);
      expect(repaired.headers['content-type']).toBe('image/jpeg');
      expect(repaired.headers['content-disposition']).toBeUndefined();
      expect(repaired.headers['cache-control']).toBe('private, max-age=31536000, immutable');
      expect(repaired.body).toEqual(payload);
    },
  );
});

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FilesystemBlobStorageProvider } from '../../src/blobs/filesystemProvider';
import logger from '../../src/logger';
import { LocalFileSystemProvider } from '../../src/storage/localFileSystemProvider';
import { createDeferred, createTempDir, removeTempDir } from '../util/utils';

vi.mock('node:fs/promises', async (load) => ({ ...(await load<typeof fs>()) }));
// Route the promise timer through Vitest's clock so a lock can expire mid-publication.
vi.mock('node:timers/promises', async (load) => ({
  ...(await load<typeof import('node:timers/promises')>()),
  setTimeout: (ms: number) => vi.advanceTimersByTimeAsync(ms),
}));

const { rename, writeFile } = fs;
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const data = Buffer.from('complete content-addressed media bytes');
const hash = createHash('sha256').update(data).digest('hex');
const key = 'blob/' + hash;
const metadata = { contentType: 'image/jpeg', mediaType: 'image' as const };

let directory: string;
let file: string;
const openBlobs = () =>
  new FilesystemBlobStorageProvider({ basePath: path.join(directory, 'blob-data') });
const openMedia = () => new LocalFileSystemProvider({ basePath: directory });
const error = (code: string) => Object.assign(new Error(code), { code });
const entries = () => fs.readdir(path.dirname(file));

beforeEach(() => {
  directory = createTempDir();
  file = openBlobs().getFilePath(hash);
});

afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform);
  vi.useRealTimers();
  vi.restoreAllMocks();
  removeTempDir(directory);
});

async function expectPublished(mimeType: string) {
  expect(await openBlobs().getByHash(hash)).toMatchObject({
    data,
    metadata: { mimeType, sizeBytes: data.length },
  });
  expect(await entries()).toHaveLength(2);
}

it('republishes after a concurrent delete left only the sidecar', async () => {
  vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
    await rename(...args);
    await openBlobs().deleteByHash(hash);
  });
  await openBlobs().store(data, 'image/jpeg');
  await expect(openBlobs().getByHash(hash)).rejects.toThrow('Blob not found');
  expect((await openBlobs().store(data, 'video/mp4')).deduplicated).toBe(false);
  await expectPublished('video/mp4');
});

it('hides a partial write from readers and preserves its staging files through a competing delete', async () => {
  const legacy = path.join(directory, 'image', hash + '.legacy');
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, 'kept.png'), data);

  const partial = createDeferred<void>();
  const release = createDeferred<void>();
  vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (target, _, options) => {
    await writeFile(target, data.subarray(0, 5), options);
    partial.resolve();
    await release.promise;
    await fs.appendFile(target, data.subarray(5));
  });
  const storing = openMedia().store(data, metadata);
  try {
    await partial.promise;
    const peer = openMedia();
    expect(await peer.exists(key)).toBe(false);
    await expect(peer.retrieve(key)).rejects.toThrow('Blob not found');
    const result = await peer.store(data, metadata);
    expect(await peer.retrieveWithMetadata(result.ref.key)).toEqual({
      data,
      contentType: 'image/jpeg',
    });
    expect(await peer.getStats()).toEqual({ fileCount: 2, totalSizeBytes: data.length * 2 });
    await peer.delete(result.ref.key);
    expect(await peer.getStats()).toEqual({ fileCount: 1, totalSizeBytes: data.length });
  } finally {
    release.resolve();
    await expect(storing).resolves.toMatchObject({ ref: { key } });
  }
  expect(await openMedia().retrieveWithMetadata(key)).toEqual({ data, contentType: 'image/jpeg' });
});

it('publishes readable metadata for simultaneous writers with different MIME lengths', async () => {
  const bothDataStarted = createDeferred<void>();
  const bothMetadataOpened = createDeferred<void>();
  const longerWritten = createDeferred<void>();
  let dataWriters = 0;
  let metadataWriters = 0;
  vi.spyOn(fs, 'writeFile').mockImplementation(async (target, value, options) => {
    if (Buffer.isBuffer(value) && value.equals(data)) {
      if (++dataWriters === 2) {
        bothDataStarted.resolve();
      }
      await bothDataStarted.promise;
      return writeFile(target, value, options);
    }
    // If the writers share a file, the shorter JSON leaves a trailing byte.
    const handle = await fs.open(target as string, 'w');
    try {
      if (++metadataWriters === 2) {
        bothMetadataOpened.resolve();
      }
      await bothMetadataOpened.promise;
      if (String(value).includes('video/mp4')) {
        await longerWritten.promise;
      }
      await handle.writeFile(value as string);
      longerWritten.resolve();
    } finally {
      await handle.close();
    }
  });
  await Promise.all([
    openMedia().store(data, metadata),
    openMedia().store(data, { contentType: 'video/mp4', mediaType: 'video' }),
  ]);
  const stored = await openMedia().retrieveWithMetadata(key);
  expect(stored.data).toEqual(data);
  expect(['image/jpeg', 'video/mp4']).toContain(stored.contentType);
});

it('removes staged bytes when the metadata write fails', async () => {
  const failure = error('EACCES');
  vi.spyOn(fs, 'writeFile').mockImplementationOnce(writeFile).mockRejectedValueOnce(failure);
  await expect(openBlobs().store(data, 'image/jpeg')).rejects.toBe(failure);
  expect(await entries()).toEqual([]);
});

it('repairs the fallback MIME left by a rejected sidecar rename', async () => {
  const failure = error('ENOSPC');
  vi.spyOn(fs, 'rename')
    .mockImplementationOnce(rename)
    .mockImplementationOnce(async () => {
      expect(await openMedia().getStats()).toEqual({ fileCount: 1, totalSizeBytes: data.length });
      throw failure;
    });
  await expect(openBlobs().store(data, 'image/jpeg')).rejects.toBe(failure);
  expect(await openBlobs().getByHash(hash)).toMatchObject({
    data,
    metadata: { mimeType: 'application/octet-stream' },
  });
  expect((await openBlobs().store(data, 'video/mp4')).deduplicated).toBe(false);
  await expectPublished('video/mp4');
});

function startClock(platform: string) {
  Object.defineProperty(process, 'platform', { value: platform });
  vi.useFakeTimers({ now: 0, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setTimerTickMode('nextTimerAsync');
}

function windowsDestination(stage: string) {
  startClock('win32');
  return stage === 'data' ? file : file + '.meta.json';
}

it.each(['data', 'metadata'])('publishes %s after transient Windows locks clear', async (stage) => {
  const destination = windowsDestination(stage);
  const locks = ['EPERM', 'EACCES', 'EBUSY'];
  const attempts: number[] = [];
  vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
    if (target === destination) {
      attempts.push(Date.now());
      if (Date.now() < 750) {
        throw error(locks.shift() ?? 'EPERM');
      }
    }
    return rename(source, target);
  });

  await expect(openBlobs().store(data, 'image/jpeg')).resolves.toMatchObject({
    deduplicated: false,
  });
  expect(attempts).toEqual([0, 50, 150, 300, 500, 750]);
  await expectPublished('image/jpeg');
});

it.each(['data', 'metadata'])(
  'bounds persistent Windows %s failures and preserves the competing writer',
  async (stage) => {
    const destination = windowsDestination(stage);
    const failure = error('EPERM');
    const locked: typeof rename = async (source, target) => {
      if (target === destination) {
        throw failure;
      }
      return rename(source, target);
    };
    const publish = vi.spyOn(fs, 'rename');
    if (stage === 'metadata') {
      publish.mockImplementationOnce(rename);
    }
    publish.mockImplementationOnce(async (source, target) => {
      await openBlobs().store(data, 'video/mp4');
      publish.mockImplementation(locked);
      return locked(source, target);
    });

    await expect(openBlobs().store(data, 'image/jpeg')).rejects.toBe(failure);
    expect(Date.now()).toBe(750);
    await expectPublished('video/mp4');
    expect(await openBlobs().store(data, 'image/jpeg')).toMatchObject({
      deduplicated: true,
      ref: { mimeType: 'video/mp4' },
    });
  },
);

it.each([
  ['linux', 'EPERM'],
  ['win32', 'ENOSPC'],
  ['win32', 'ENOENT'],
])('propagates %s publication error %s immediately', async (system, code) => {
  startClock(system);
  const failure = error(code);
  vi.spyOn(fs, 'rename').mockRejectedValueOnce(failure);
  await expect(openBlobs().store(data, 'image/jpeg')).rejects.toBe(failure);
  expect(Date.now()).toBe(0);
  expect(await entries()).toEqual([]);
});

it('reports the original disk error when cleanup fails, then retries after restart', async () => {
  const failure = error('ENOSPC');
  const cleanup = error('EACCES');
  const warning = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (target, _, options) => {
    await writeFile(target, data.subarray(0, 5), options);
    throw failure;
  });
  vi.spyOn(fs, 'rm').mockRejectedValueOnce(cleanup);
  await expect(openMedia().store(data, metadata)).rejects.toBe(failure);

  const restarted = openMedia();
  expect(await restarted.getStats()).toEqual({ fileCount: 0, totalSizeBytes: 0 });
  expect((await restarted.store(data, metadata)).deduplicated).toBe(false);
  expect(await restarted.retrieveWithMetadata(key)).toEqual({ data, contentType: 'image/jpeg' });
  expect(warning).toHaveBeenCalledWith(expect.stringMatching(/staging/i), { error: cleanup });
});

it('returns the committed bytes when temporary cleanup fails', async () => {
  const cleanup = error('EACCES');
  const warning = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  vi.spyOn(fs, 'rm').mockRejectedValueOnce(cleanup);
  expect((await openBlobs().store(data, 'image/jpeg')).deduplicated).toBe(false);
  expect((await openBlobs().getByHash(hash)).data).toEqual(data);
  expect(warning).toHaveBeenCalledWith(expect.stringMatching(/staging/i), { error: cleanup });
});

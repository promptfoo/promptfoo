import * as fs from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FilesystemBlobStorageProvider } from '../../src/blobs/filesystemProvider';
import { createTempDir, removeTempDir } from '../util/utils';

describe('FilesystemBlobStorageProvider', () => {
  let tempDir: string;
  let provider: FilesystemBlobStorageProvider;
  beforeEach(() => {
    tempDir = createTempDir();
    provider = new FilesystemBlobStorageProvider({ basePath: path.join(tempDir, 'blobs') });
  });
  afterEach(() => removeTempDir(tempDir));
  async function files() {
    const { ref } = await provider.store(Buffer.from('data'), 'text/plain');
    const filePath = provider.getFilePath(ref.hash);
    return { ref, filePath, metadataPath: filePath + '.meta.json' };
  }

  it('reads managed videos within a byte budget', async () => {
    const data = Buffer.from('video fixture');
    const { ref } = await provider.store(data, 'video/mp4');
    await expect(provider.getByHashBounded(ref.hash, data.length)).resolves.toMatchObject({ data });
    await expect(provider.getByHashBounded(ref.hash, data.length - 1)).rejects.toMatchObject({
      code: 'too-large',
    });
    await expect(provider.getByHash(ref.hash)).resolves.toMatchObject({ data });
  });

  it.each(['data', 'metadata'] as const)(
    'reports a real %s deletion error',
    async (failureTarget) => {
      const { ref, filePath, metadataPath } = await files();
      const failingPath = failureTarget === 'data' ? filePath : metadataPath;
      await fs.unlink(failingPath);
      await fs.mkdir(failingPath);

      await expect(provider.deleteByHash(ref.hash)).rejects.toMatchObject({
        code: expect.stringMatching(/^(EISDIR|EPERM|EACCES)$/),
      });
      expect((await fs.stat(failingPath)).isDirectory()).toBe(true);
      if (failureTarget === 'data') {
        expect(JSON.parse(await fs.readFile(metadataPath, 'utf8')).mimeType).toBe('text/plain');
      } else {
        await expect(fs.stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
      }
    },
  );

  it.each(['none', 'data', 'metadata'] as const)(
    'deletes remaining files when %s is already missing',
    async (missing) => {
      const { ref, filePath, metadataPath } = await files();
      if (missing !== 'none') {
        await fs.unlink(missing === 'data' ? filePath : metadataPath);
      }

      await expect(provider.deleteByHash(ref.hash)).resolves.toBeUndefined();
      await expect(fs.stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(metadataPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(provider.deleteByHash(ref.hash)).resolves.toBeUndefined();
    },
  );

  it('refuses reads and ignores deletes for invalid hashes', async () => {
    const protectedPath = path.join(tempDir, 'protected');
    await fs.writeFile(protectedPath, 'retained');

    for (const hash of [
      '../protected',
      protectedPath,
      '',
      'not-a-hash',
      'a'.repeat(63),
      'g'.repeat(64),
    ]) {
      await expect(provider.exists(hash)).resolves.toBe(false);
      await expect(provider.getByHash(hash)).rejects.toThrow(/invalid blob hash/i);
      await expect(provider.deleteByHash(hash)).resolves.toBeUndefined();
    }
    expect(await fs.readFile(protectedPath, 'utf8')).toBe('retained');
  });
});

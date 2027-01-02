import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as fsPromises from 'fs/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalFileSystemProvider } from '../../src/storage/localFileSystemProvider';
import { createTempDir, removeTempDir } from '../util/utils';

vi.mock('fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('fs/promises')>()),
}));

describe('LocalFileSystemProvider', () => {
  let tempDir: string;
  beforeEach(() => {
    tempDir = createTempDir();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    removeTempDir(tempDir);
  });

  it('rejects a traversal key even when the target exists', async () => {
    fs.writeFileSync(path.join(tempDir, 'outside.txt'), 'secret');
    const provider = new LocalFileSystemProvider({ basePath: path.join(tempDir, 'media') });
    await expect(provider.exists('../outside.txt')).resolves.toBe(false);
    await expect(provider.retrieve('../outside.txt')).rejects.toThrow(/path traversal/i);
    await expect(provider.delete('../outside.txt')).rejects.toThrow(/path traversal/i);
    expect(fs.readFileSync(path.join(tempDir, 'outside.txt'), 'utf8')).toBe('secret');
  });

  it.each(['file', 'directory', 'missing directory'] as const)(
    'rejects legacy media reached through a %s symlink',
    async (kind) => {
      const mediaPath = path.join(tempDir, 'media');
      const fixturePath = path.join(tempDir, 'fixture');
      const key = 'audio/abcdef123456.wav';
      fs.mkdirSync(fixturePath);
      const payloadPath = path.join(fixturePath, 'abcdef123456.wav');
      fs.writeFileSync(payloadPath, 'fixture bytes');
      fs.writeFileSync(`${payloadPath}.meta.json`, 'fixture metadata');
      const provider = new LocalFileSystemProvider({ basePath: mediaPath });
      if (kind === 'file') {
        fs.mkdirSync(path.join(mediaPath, 'audio'));
        fs.symlinkSync(payloadPath, path.join(mediaPath, key), 'file');
      } else {
        fs.symlinkSync(
          kind === 'directory' ? fixturePath : path.join(tempDir, 'missing'),
          path.join(mediaPath, 'audio'),
          'junction',
        );
      }

      await expect(provider.retrieve(key)).rejects.toThrow(/symbolic links/i);
      await expect(provider.retrieveWithMetadata(key)).rejects.toThrow(/symbolic links/i);
      await expect(provider.exists(key)).resolves.toBe(false);
      await expect(provider.getUrl(key)).resolves.toBeNull();
      await expect(provider.delete(key)).rejects.toThrow(/symbolic links/i);
      await expect(provider.getStats()).resolves.toEqual({ fileCount: 0, totalSizeBytes: 0 });
      expect(fs.readFileSync(payloadPath, 'utf8')).toBe('fixture bytes');
      expect(fs.readFileSync(`${payloadPath}.meta.json`, 'utf8')).toBe('fixture metadata');
    },
  );

  it('rejects symlinked legacy sidecars before deleting media', async () => {
    const mediaPath = path.join(tempDir, 'media');
    const fixturePath = path.join(tempDir, 'fixture.json');
    fs.writeFileSync(fixturePath, '{}');
    const provider = new LocalFileSystemProvider({ basePath: mediaPath });
    const key = 'legacy.json';
    fs.writeFileSync(path.join(mediaPath, key), 'media bytes');
    fs.symlinkSync(fixturePath, path.join(mediaPath, `${key}.meta.json`), 'file');

    await expect(provider.delete(key)).rejects.toThrow(/symbolic links/i);
    await expect(provider.retrieve(key)).resolves.toEqual(Buffer.from('media bytes'));
    expect(fs.readFileSync(fixturePath, 'utf8')).toBe('{}');
  });

  it('supports a configured root symlink and missing legacy media', async () => {
    const mediaPath = path.join(tempDir, 'media');
    const configuredPath = path.join(tempDir, 'configured');
    fs.mkdirSync(mediaPath);
    fs.symlinkSync(mediaPath, configuredPath, 'junction');
    const key = 'legacy.json';
    const payload = Buffer.from('{"message":"legacy content"}');
    fs.writeFileSync(path.join(mediaPath, key), payload);
    const provider = new LocalFileSystemProvider({ basePath: configuredPath });

    await expect(provider.retrieve(key)).resolves.toEqual(payload);
    await expect(provider.exists(key)).resolves.toBe(true);
    await expect(provider.getUrl(key)).resolves.toMatch(/^file:.*legacy\.json$/);
    await expect(provider.getStats()).resolves.toEqual({
      fileCount: 1,
      totalSizeBytes: payload.length,
    });
    await provider.delete(key);
    await expect(provider.retrieve(key)).rejects.toThrow('Media not found');
    await expect(provider.exists(key)).resolves.toBe(false);
    await expect(provider.getUrl(key)).resolves.toBeNull();
    await expect(provider.delete(key)).resolves.toBeUndefined();
    await expect(provider.delete('missing/nested.json')).resolves.toBeUndefined();
  });

  it('supports native path aliases such as Windows short directory names', async () => {
    const aliasPath = path.join(tempDir, 'MEDIA~1');
    const mediaPath = path.join(tempDir, 'media with spaces #100%');
    fs.mkdirSync(aliasPath);
    fs.mkdirSync(mediaPath);
    const canonicalRoot = fs.realpathSync.native(mediaPath);
    const key = 'legacy.json';
    const payload = Buffer.from('{"message":"legacy content"}');
    fs.writeFileSync(path.join(canonicalRoot, key), payload);

    // Model native short-name expansion without requiring a Windows filesystem.
    vi.spyOn(fs.realpathSync, 'native').mockReturnValueOnce(canonicalRoot);
    const realpath = fsPromises.realpath;
    vi.spyOn(fsPromises, 'realpath').mockImplementation(async (filePath, options) =>
      filePath === aliasPath && options === undefined ? canonicalRoot : realpath(filePath, options),
    );
    const provider = new LocalFileSystemProvider({ basePath: aliasPath });

    await expect(provider.exists(key)).resolves.toBe(true);
    await expect(provider.retrieve(key)).resolves.toEqual(payload);
    await expect(provider.getUrl(key)).resolves.toMatch(/^file:.*legacy\.json$/);
    await provider.delete(key);
    expect(fs.existsSync(path.join(canonicalRoot, key))).toBe(false);
  });

  it('counts legacy JSON content while excluding bookkeeping files and directories', async () => {
    const provider = new LocalFileSystemProvider({ basePath: tempDir });
    const payload = Buffer.from('{"message":"legacy content"}');
    fs.mkdirSync(path.join(tempDir, 'legacy'));
    for (const key of ['content.json', 'legacy/hash-index.json', 'legacy/content.txt']) {
      fs.writeFileSync(path.join(tempDir, key), payload);
      await expect(provider.retrieve(key)).resolves.toEqual(payload);
    }
    fs.writeFileSync(path.join(tempDir, 'hash-index.json'), '{}');
    fs.writeFileSync(path.join(tempDir, 'content.json.meta.json'), '{}');
    const sidecarDirectory = path.join(tempDir, 'directory.meta.json');
    fs.mkdirSync(sidecarDirectory);
    fs.writeFileSync(path.join(sidecarDirectory, 'unrelated.json'), payload);
    await provider.store(Buffer.from('blob bytes'), {
      contentType: 'audio/wav',
      mediaType: 'audio',
    });

    await expect(provider.getStats()).resolves.toEqual({
      fileCount: 4,
      totalSizeBytes: payload.length * 3 + Buffer.byteLength('blob bytes'),
    });
  });

  it.each(['audio/not-a-hash.wav', 'internal/abcdef123456.wav'])(
    'replaces a non-routable legacy index key %s even when its bytes match',
    async (key) => {
      const payload = Buffer.from('matching bytes');
      const contentHash = createHash('sha256').update(payload).digest('hex');
      fs.mkdirSync(path.dirname(path.join(tempDir, key)), { recursive: true });
      fs.writeFileSync(path.join(tempDir, key), payload);
      fs.writeFileSync(
        path.join(tempDir, 'hash-index.json'),
        JSON.stringify({ [contentHash]: key }),
      );
      const provider = new LocalFileSystemProvider({ basePath: tempDir });

      const stored = await provider.store(payload, {
        contentType: 'audio/wav',
        mediaType: 'audio',
      });

      expect(stored.ref.key).toBe(`blob/${contentHash}`);
      await expect(provider.retrieve(stored.ref.key)).resolves.toEqual(payload);
      expect(fs.readFileSync(path.join(tempDir, key))).toEqual(payload);
    },
  );

  it('ignores a legacy index entry whose bytes were overwritten', async () => {
    const original = Buffer.from('original bytes');
    const replacement = Buffer.from('different bytes');
    const contentHash = createHash('sha256').update(original).digest('hex');
    const key = 'image/123456789abc.png';
    fs.mkdirSync(path.join(tempDir, 'image'));
    fs.writeFileSync(path.join(tempDir, key), replacement);
    fs.writeFileSync(path.join(tempDir, 'hash-index.json'), JSON.stringify({ [contentHash]: key }));
    const provider = new LocalFileSystemProvider({ basePath: tempDir });
    const stored = await provider.store(original, {
      contentType: 'image/png',
      mediaType: 'image',
    });
    expect(stored.ref.key).toBe(`blob/${contentHash}`);
    await expect(provider.retrieve(stored.ref.key)).resolves.toEqual(original);
    await expect(provider.retrieve(key)).resolves.toEqual(replacement);
  });

  it.each(['file', 'directory'])(
    'preserves a legacy sidecar %s on deduplication and removes only a sidecar file on deletion',
    async (type) => {
      const payload = Buffer.from('legacy');
      const hash = createHash('sha256').update(payload).digest('hex');
      const key = 'audio/' + hash.slice(0, 12) + '.wav';
      const base = path.join(tempDir, key);
      const sidecar = base + '.meta.json';
      const marker = type === 'file' ? sidecar : path.join(sidecar, 'nested', 'unrelated.txt');
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(base, payload);
      fs.writeFileSync(marker, 'keep');
      fs.writeFileSync(path.join(tempDir, 'hash-index.json'), JSON.stringify({ [hash]: key }));
      const open = () => new LocalFileSystemProvider({ basePath: tempDir });
      const metadata = {
        mediaType: 'audio',
        contentType: 'audio/wav',
        evalId: 'eval',
        originalText: 'source',
      } as const;
      expect(await open().store(payload, metadata)).toMatchObject({
        deduplicated: true,
        ref: { provider: 'local', key, contentHash: hash, metadata },
      });
      expect(fs.readFileSync(marker, 'utf8')).toBe('keep');
      const reopened = open();
      expect(await reopened.getStats()).toEqual({ fileCount: 1, totalSizeBytes: 6 });
      expect(await reopened.findByHash(hash)).toBe(key);
      await reopened.delete(key);
      await reopened.delete(key);
      expect(fs.existsSync(base)).toBe(false);
      if (type === 'file') {
        expect(fs.existsSync(marker)).toBe(false);
      } else {
        expect(fs.readFileSync(marker, 'utf8')).toBe('keep');
      }
      expect(await reopened.findByHash(hash)).toBeNull();
      expect(await open().findByHash(hash)).toBeNull();
      expect(await reopened.getStats()).toEqual({ fileCount: 0, totalSizeBytes: 0 });
    },
  );

  it.each(['direct', 'symlinked'] as const)(
    'propagates legacy sidecar deletion failures with a %s root',
    async (rootType) => {
      const mediaPath = path.join(tempDir, 'media');
      fs.mkdirSync(mediaPath);
      const basePath = rootType === 'symlinked' ? path.join(tempDir, 'alias') : mediaPath;
      if (rootType === 'symlinked') {
        fs.symlinkSync(mediaPath, basePath, 'junction');
      }
      const provider = new LocalFileSystemProvider({ basePath });
      const key = 'audio/abcdef123456.wav';
      const filePath = path.join(basePath, key);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, 'legacy media');
      const sidecarPath = `${filePath}.meta.json`;
      fs.writeFileSync(sidecarPath, 'legacy metadata', 'utf8');
      const canonicalSidecarPath = fs.realpathSync.native(sidecarPath);
      const failure = Object.assign(new Error('Access denied'), { code: 'EACCES' });
      const unlink = fsPromises.unlink;
      vi.spyOn(fsPromises, 'unlink').mockImplementation(async (filePath) => {
        if (filePath === canonicalSidecarPath) {
          throw failure;
        }
        return unlink(filePath);
      });

      await expect(provider.delete(key)).rejects.toBe(failure);
      expect(fs.readFileSync(sidecarPath, 'utf8')).toBe('legacy metadata');
    },
  );
});

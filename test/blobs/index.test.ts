import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { eq } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getBlobByHash,
  getShareAuthorizedBlob,
  isBlobAllowedForShare,
  recordBlobReference,
  resetBlobStorageProvider,
  setBlobStorageProvider,
  storeBlob,
} from '../../src/blobs';
import { getDb } from '../../src/database';
import { blobAssetsTable, blobReferencesTable, evalsTable } from '../../src/database/tables';
import { runDbMigrations } from '../../src/migrate';
import { createDeferred } from '../util/utils';
import { prepareBlobStore } from './localStore';

import type { BlobStorageProvider } from '../../src/blobs';
import type { FilesystemBlobStorageProvider } from '../../src/blobs/filesystemProvider';

describe('blob persistence and authorization', () => {
  const data = Buffer.from('shared blob rollback fixture');
  const mimeType = 'application/octet-stream';
  const hash = createHash('sha256').update(data).digest('hex');
  const firstEvalId = 'local';
  const secondEvalId = 'other';
  const missingEvalId = 'missing';
  let provider: FilesystemBlobStorageProvider;
  let db: Awaited<ReturnType<typeof getDb>>;
  let transactionError: unknown;

  beforeAll(async () => {
    await runDbMigrations();
  });

  beforeEach(async () => {
    provider = await prepareBlobStore();
    db = await getDb();
    transactionError = undefined;
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation((callback, config) =>
      transaction(callback, config).catch((error: unknown) => {
        transactionError = error;
        throw error;
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function snapshotFiles() {
    const filePath = provider.getFilePath(hash);
    return {
      bytes: await readFile(filePath),
      metadata: await readFile(`${filePath}.meta.json`, 'utf8'),
    };
  }

  async function snapshotRows() {
    return {
      assets: await db.select().from(blobAssetsTable).where(eq(blobAssetsTable.hash, hash)),
      references: await db
        .select()
        .from(blobReferencesTable)
        .where(eq(blobReferencesTable.blobHash, hash)),
    };
  }

  async function expectOriginalPersistenceError(pending: Promise<unknown>) {
    const error = await pending.then(
      () => {
        throw new Error('Expected the real blob reference transaction to reject');
      },
      (rejection: unknown) => rejection,
    );
    expect(transactionError).toBeDefined();
    expect(error).toBe(transactionError);
  }

  it('requires the exact result coordinates when grading a stored blob', async () => {
    const result = { testIdx: 0, promptIdx: 1 };
    await storeBlob(data, 'video/mp4', {
      evalId: firstEvalId,
      ...result,
      kind: 'video',
      location: 'response.video',
    });
    await storeBlob(data, 'video/mp4', { evalId: secondEvalId, location: 'import' });
    await expect(isBlobAllowedForShare(hash, firstEvalId, result)).resolves.toBe(true);
    await expect(isBlobAllowedForShare(hash, firstEvalId, { ...result, testIdx: 1 })).resolves.toBe(
      false,
    );
    await expect(
      isBlobAllowedForShare(hash, firstEvalId, { ...result, promptIdx: 2 }),
    ).resolves.toBe(false);
    await expect(isBlobAllowedForShare(hash, secondEvalId, result)).resolves.toBe(false);
  });

  it('preserves already shared files when a later reference transaction fails', async () => {
    await storeBlob(data, mimeType, { evalId: firstEvalId, location: 'import' });
    const files = await snapshotFiles();
    const rows = await snapshotRows();

    await expectOriginalPersistenceError(storeBlob(data, mimeType, { evalId: missingEvalId }));

    expect(await snapshotRows()).toEqual(rows);
    expect(await provider.exists(hash)).toBe(true);
    expect(await snapshotFiles()).toEqual(files);
    expect((await getShareAuthorizedBlob(hash, firstEvalId))?.data).toEqual(data);
    await expect(isBlobAllowedForShare(hash, missingEvalId)).resolves.toBe(false);
  });

  it('preserves newly created files adopted before their first transaction fails', async () => {
    const created = createDeferred<boolean>();
    const release = createDeferred<void>();
    let firstStore = true;
    const gatedProvider: BlobStorageProvider = {
      providerId: provider.providerId,
      store: async (bytes, type) => {
        const pause = firstStore;
        firstStore = false;
        try {
          const result = await provider.store(bytes, type);
          if (pause) {
            created.resolve(result.deduplicated);
            await release.promise;
          }
          return result;
        } catch (error) {
          if (pause) {
            created.reject(error);
          }
          throw error;
        }
      },
      getByHash: (key) => provider.getByHash(key),
      exists: (key) => provider.exists(key),
      deleteByHash: (key) => provider.deleteByHash(key),
      getUrl: (key, expires) => provider.getUrl(key, expires),
    };
    setBlobStorageProvider(gatedProvider);
    // Attach the rejection observer before starting the other store.
    const failingStore = expectOriginalPersistenceError(
      storeBlob(data, mimeType, { evalId: missingEvalId }),
    );
    try {
      expect(await created.promise).toBe(false);
      const adopted = await storeBlob(data, mimeType, {
        evalId: secondEvalId,
        location: 'import',
      });
      expect(adopted.deduplicated).toBe(true);
      const files = await snapshotFiles();
      const rows = await snapshotRows();
      expect(rows.references).toHaveLength(1);
      expect(rows.references[0].evalId).toBe(secondEvalId);

      release.resolve();
      await failingStore;

      expect(await snapshotRows()).toEqual(rows);
      expect(await provider.exists(hash)).toBe(true);
      expect(await snapshotFiles()).toEqual(files);
      expect((await getShareAuthorizedBlob(hash, secondEvalId))?.data).toEqual(data);
    } finally {
      release.resolve();
      await failingStore;
    }
  });

  it('retains unreferenced files after failure and permits a later valid adoption', async () => {
    await expectOriginalPersistenceError(storeBlob(data, mimeType, { evalId: missingEvalId }));

    expect(await snapshotRows()).toEqual({ assets: [], references: [] });
    expect(await provider.exists(hash)).toBe(true);
    const files = await snapshotFiles();
    await expect(getShareAuthorizedBlob(hash, firstEvalId)).resolves.toBeNull();

    await expect(
      recordBlobReference(hash, { evalId: firstEvalId, location: 'import' }),
    ).resolves.toBeUndefined();
    expect(await snapshotRows()).toEqual({ assets: [], references: [] });
    expect(await snapshotFiles()).toEqual(files);
    await expect(getShareAuthorizedBlob(hash, firstEvalId)).resolves.toBeNull();

    const adopted = await storeBlob(data, mimeType, { evalId: firstEvalId, location: 'import' });

    expect(adopted.deduplicated).toBe(true);
    expect(await snapshotFiles()).toEqual(files);
    const rows = await snapshotRows();
    expect(rows.assets).toHaveLength(1);
    expect(rows.references).toHaveLength(1);
    expect((await getShareAuthorizedBlob(hash, firstEvalId))?.data).toEqual(data);
  });

  it('keeps the remaining eval authorized when one shared reference cascades away', async () => {
    const first = await storeBlob(data, mimeType, { evalId: firstEvalId, location: 'import' });
    const second = await storeBlob(data, mimeType, { evalId: secondEvalId, location: 'import' });
    const files = await snapshotFiles();
    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect((await snapshotRows()).assets).toHaveLength(1);
    expect((await snapshotRows()).references).toHaveLength(2);

    await db.delete(evalsTable).where(eq(evalsTable.id, firstEvalId));

    expect((await snapshotRows()).references).toHaveLength(1);
    await expect(getShareAuthorizedBlob(hash, firstEvalId)).resolves.toBeNull();
    expect((await getShareAuthorizedBlob(hash, secondEvalId))?.data).toEqual(data);
    expect(await snapshotFiles()).toEqual(files);
  });

  it('preserves a registered MIME type when another caller deduplicates the bytes', async () => {
    await storeBlob(data, 'image/png', { evalId: firstEvalId, location: 'import' });
    const files = await snapshotFiles();

    const stored = await storeBlob(data, 'audio/wav', { evalId: secondEvalId, location: 'import' });

    expect(stored.deduplicated).toBe(true);
    expect(stored.ref.mimeType).toBe('image/png');
    expect((await snapshotRows()).assets[0].mimeType).toBe('image/png');
    expect((await getShareAuthorizedBlob(hash, secondEvalId))?.metadata.mimeType).toBe('image/png');
    expect(await snapshotFiles()).toEqual(files);
  });

  it('uses provider metadata when registering newly created bytes', async () => {
    const store = provider.store.bind(provider);
    vi.spyOn(provider, 'store').mockImplementation((bytes) => store(bytes, 'image/png'));

    const stored = await storeBlob(data, 'application/octet-stream', {
      evalId: firstEvalId,
      location: 'import',
    });

    expect(stored.deduplicated).toBe(false);
    expect(stored.ref.mimeType).toBe('image/png');
    expect((await snapshotRows()).assets[0].mimeType).toBe('image/png');
  });

  it('upgrades repeated untrusted scans only on independent classification and retains it on later scans', async () => {
    await storeBlob(data, mimeType);
    const scan = () =>
      recordBlobReference(hash, { evalId: firstEvalId, location: 'response.output' });
    await scan();
    await scan();
    expect((await snapshotRows()).references).toMatchObject([{ kind: null }]);
    expect(await getShareAuthorizedBlob(hash, firstEvalId)).toBeNull();
    await recordBlobReference(hash, {
      evalId: firstEvalId,
      location: 'response.images[0].data',
      kind: 'image',
    });
    await scan();
    expect((await snapshotRows()).references).toMatchObject([{ kind: 'image' }]);
    expect((await getShareAuthorizedBlob(hash, firstEvalId))?.data).toEqual(data);
    await db.delete(blobReferencesTable).where(eq(blobReferencesTable.evalId, firstEvalId));
    expect(await getShareAuthorizedBlob(hash, firstEvalId)).toBeNull();
  });

  it('preserves asset-first import storage without granting unclassified access', async () => {
    const stored = await storeBlob(data, mimeType);
    const files = await snapshotFiles();
    expect(stored.ref.hash).toBe(hash);
    expect((await snapshotRows()).assets).toHaveLength(1);
    expect((await snapshotRows()).references).toHaveLength(0);
    await expect(getShareAuthorizedBlob(hash, firstEvalId)).resolves.toBeNull();

    // A registered asset does not make an invalid eval association safe to ignore.
    await expect(
      recordBlobReference(hash, { evalId: missingEvalId, location: 'import' }),
    ).rejects.toThrow();
    expect((await snapshotRows()).references).toHaveLength(0);

    await recordBlobReference(hash, { evalId: firstEvalId, location: 'response.output' });
    await expect(getShareAuthorizedBlob(hash, firstEvalId)).resolves.toBeNull();
    await recordBlobReference(hash, { evalId: firstEvalId, location: 'import' });

    expect((await snapshotRows()).references).toMatchObject([{ location: 'import' }]);
    expect((await getShareAuthorizedBlob(hash, firstEvalId))?.data).toEqual(data);
    await expect(getShareAuthorizedBlob(hash, secondEvalId)).resolves.toBeNull();
    expect(await snapshotFiles()).toEqual(files);
  });
});

describe('bounded blob provider capability', () => {
  afterEach(() => {
    resetBlobStorageProvider();
    vi.restoreAllMocks();
  });
  it('rejects substituted bytes from a bounded reader', async () => {
    const getByHashBounded = vi.fn().mockResolvedValue({ data: Buffer.from('wrong') });
    setBlobStorageProvider({
      providerId: 'custom',
      getByHashBounded,
    } as unknown as BlobStorageProvider);
    await expect(getBlobByHash('a'.repeat(64), 10)).rejects.toThrow('integrity');
    await expect(getBlobByHash('a'.repeat(64), 2)).rejects.toMatchObject({ code: 'too-large' });
  });

  it('does not fall back to an unbounded custom reader', async () => {
    const getByHash = vi.fn();
    setBlobStorageProvider({ providerId: 'custom', getByHash } as unknown as BlobStorageProvider);
    await expect(getBlobByHash('a'.repeat(64), 10)).rejects.toMatchObject({ code: 'unsupported' });
    expect(getByHash).not.toHaveBeenCalled();
  });
});

import { onTestFinished } from 'vitest';
import { resetBlobStorageProvider, setBlobStorageProvider } from '../../src/blobs';
import { FilesystemBlobStorageProvider } from '../../src/blobs/filesystemProvider';
import { getDb } from '../../src/database';
import { blobAssetsTable, blobReferencesTable, evalsTable } from '../../src/database/tables';
import { createTempDir, removeTempDir } from '../util/utils';

export async function prepareBlobStore() {
  const basePath = createTempDir();
  const provider = new FilesystemBlobStorageProvider({ basePath });
  setBlobStorageProvider(provider);
  onTestFinished(() => {
    resetBlobStorageProvider();
    removeTempDir(basePath);
  });
  const db = await getDb();
  await db.delete(blobReferencesTable);
  await db.delete(blobAssetsTable);
  await db
    .insert(evalsTable)
    .values([
      { id: 'local', config: {}, results: {} },
      { id: 'other', config: {}, results: {} },
    ])
    .onConflictDoNothing();
  return provider;
}

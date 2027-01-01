import { afterEach, expect, it, vi } from 'vitest';
import {
  clearExpiredThumbnails,
  deleteThumbnail,
  getThumbnail,
  setThumbnail,
} from './useThumbnailCache';

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

afterEach(() => vi.restoreAllMocks());

it('recovers from a version conflict and reads a saved version 1 frame', async () => {
  // Exercise cold opens in a separate module instance and an isolated database.
  const prefix = crypto.randomUUID();
  const name = prefix + 'promptfoo-media-cache';
  const open = indexedDB.open.bind(indexedDB);
  vi.spyOn(indexedDB, 'open').mockImplementation((db, version) => open(prefix + db, version));

  (await result(open(name, Number.MAX_SAFE_INTEGER))).close();
  expect(await getThumbnail('saved')).toBeNull();
  await Promise.all([
    setThumbnail('ignored', 'frame'),
    deleteThumbnail('ignored'),
    clearExpiredThumbnails(),
  ]);
  await result(indexedDB.deleteDatabase(name));

  const legacy = open(name, 1);
  legacy.onupgradeneeded = () => {
    const store = legacy.result.createObjectStore('thumbnails', { keyPath: 'hash' });
    store.createIndex('createdAt', 'createdAt');
    store.put({ hash: 'saved', dataUrl: 'frame A', createdAt: Date.now() });
  };
  (await result(legacy)).close();
  expect(await getThumbnail('saved')).toBe('frame A');

  await setThumbnail('neighbor', 'frame B');
  await setThumbnail('saved', 'replacement');
  expect(await getThumbnail('saved')).toBe('replacement');
  await deleteThumbnail('saved');
  expect(await getThumbnail('saved')).toBeNull();
  expect(await getThumbnail('neighbor')).toBe('frame B');
});

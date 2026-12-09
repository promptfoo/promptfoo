import { afterEach, expect, it, vi } from 'vitest';
import {
  clearExpiredThumbnails,
  deleteThumbnail,
  getThumbnail,
  setThumbnail,
} from './useThumbnailCache';

afterEach(() => vi.restoreAllMocks());

it('evicts stale reads and sweeps all week-old entries, preserving recent frames', async () => {
  const start = Date.UTC(2026, 9, 1);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  await Promise.all(['read', 'sweep-a', 'sweep-b'].map((key) => setThumbnail(key, key)));
  clock.mockReturnValue(Date.UTC(2026, 9, 2));
  await setThumbnail('recent', 'recent');

  clock.mockReturnValue(Date.UTC(2026, 9, 8, 0, 0, 1));
  expect(await getThumbnail('read')).toBeNull();
  clock.mockReturnValue(start);
  expect(await getThumbnail('read')).toBeNull();
  expect(await getThumbnail('sweep-a')).toBe('sweep-a');
  expect(await getThumbnail('sweep-b')).toBe('sweep-b');

  clock.mockReturnValue(Date.UTC(2026, 9, 8, 0, 0, 1));
  await clearExpiredThumbnails();
  expect(await getThumbnail('recent')).toBe('recent');
  clock.mockReturnValue(start);
  expect(await getThumbnail('sweep-a')).toBeNull();
  expect(await getThumbnail('sweep-b')).toBeNull();
});

function observeTransactions(onStart: (tx: IDBTransaction) => void) {
  const transact = IDBDatabase.prototype.transaction;
  return vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
    this: IDBDatabase,
    ...args
  ) {
    const tx = transact.apply(this, args);
    onStart(tx);
    return tx;
  });
}

it('reports failed writes and tolerates failures reading and removing cached frames', async () => {
  await setThumbnail('aborted', 'original');
  // Abort with requests pending, so the browser fires real request errors.
  const abort = observeTransactions((tx) => queueMicrotask(() => tx.abort()));
  await expect(setThumbnail('aborted', 'replacement')).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(await getThumbnail('aborted')).toBeNull();
  await deleteThumbnail('aborted');
  await clearExpiredThumbnails();
  abort.mockRestore();
  expect(await getThumbnail('aborted')).toBe('original');
});

it('finishes pending requests before returning from writes and a nonempty sweep', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 1));
  await setThumbnail('sweep-first', 'first');
  await setThumbnail('sweep-second', 'second');
  clock.mockReturnValue(Date.UTC(2026, 9, 10));
  const requests = new Set<IDBRequest>();
  observeTransactions((tx) => {
    tx.addEventListener('success', (event) => requests.add(event.target as IDBRequest), true);
  });
  for (const operation of [
    () => setThumbnail('completion', 'frame'),
    () => deleteThumbnail('completion'),
    clearExpiredThumbnails,
  ]) {
    requests.clear();
    await operation();
    expect(requests.size).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.readyState).toBe('done');
    }
  }
});

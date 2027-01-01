import logger from '../logger';
import type { Cache } from 'cache-manager';

// The CLI and separately bundled public API have distinct cache instances.
// Share only completion promises so either copy can flush before process exit.
const PENDING_WRITES = Symbol.for('promptfoo.scriptProvider.pendingCacheWrites.v1');
const processState = globalThis as typeof globalThis & {
  [PENDING_WRITES]?: Set<Promise<void>>;
};
const pending = (processState[PENDING_WRITES] ??= new Set<Promise<void>>());

interface ScriptWrite {
  cache: { set: (key: string, value: string) => unknown };
  key: string;
  value: string;
  providerLabel: string;
}

const writes: ScriptWrite[] = [];

async function publishBatches() {
  // KeyvFile reuses a pending save even after it serialized the file. Submit
  // writes arriving during that save together in the next snapshot.
  while (writes.length) {
    const batch = writes.slice();
    await Promise.all(
      batch.map(async ({ cache, key, value, providerLabel }) => {
        try {
          await cache.set(key, value);
        } catch {
          logger.warn(`${providerLabel} failed to cache result`);
        }
      }),
    );
    writes.splice(0, batch.length);
  }
}

export function publishScriptProviderCacheWrite(
  cache: ScriptWrite['cache'],
  key: string,
  value: string,
  providerLabel: string,
): void {
  writes.push({ cache, key, value, providerLabel });
  if (writes.length === 1) {
    const batch = publishBatches();
    pending.add(batch);
    void batch.finally(() => pending.delete(batch));
  }
}

/** A queued result can be replayed before the next disk snapshot starts. */
export async function readScriptProviderCache(cache: Cache, key: string) {
  return (
    (await cache.get(key)) ??
    writes.findLast((write) => write.cache === cache && write.key === key)?.value
  );
}

export async function flushPendingScriptProviderCacheWrites(): Promise<void> {
  while (pending.size) {
    await Promise.allSettled(pending);
  }
}

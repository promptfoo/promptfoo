// The CLI and separately bundled public API have distinct cache instances.
// Share only completion promises so either copy can flush before process exit.
const PENDING_WRITES = Symbol.for('promptfoo.scriptProvider.pendingCacheWrites.v1');
const processState = globalThis as typeof globalThis & {
  [PENDING_WRITES]?: Set<Promise<void>>;
};
const pending = (processState[PENDING_WRITES] ??= new Set<Promise<void>>());

export function trackScriptProviderCacheWrite(done: Promise<void>) {
  pending.add(done);
  void done.finally(() => pending.delete(done));
}

export async function flushPendingScriptProviderCacheWrites(): Promise<void> {
  // Wait for the batches already submitted. Unrelated later calls cannot starve a clear.
  await Promise.allSettled(pending);
}

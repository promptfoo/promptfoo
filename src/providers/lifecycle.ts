import { AsyncLocalStorage } from 'node:async_hooks';

import logger from '../logger';
import { providerRegistry } from './providerRegistry';

import type { ApiProvider } from '../types/providers';

interface ProviderScope {
  owned: Set<ApiProvider>;
  cleaned: WeakMap<ApiProvider, Promise<void>>;
  cleanup?: Promise<void>;
}

const providerScope = new AsyncLocalStorage<ProviderScope>();

export function cleanupProvider(provider: ApiProvider): Promise<void> {
  const cleaned = providerScope.getStore()?.cleaned;
  const pending = cleaned?.get(provider);
  if (pending) {
    return pending;
  }
  const release = providerRegistry.shutdown(provider);
  cleaned?.set(provider, release);
  return release;
}

/**
 * Own providers across calls, until terminal cleanup. Pending loads retain this
 * scope so they are disposed even if they finish after cleanup.
 */
export function createProviderCleanupScope() {
  const scope: ProviderScope = {
    owned: new Set(),
    cleaned: new WeakMap(),
  };
  return {
    async run<T>(operation: () => Promise<T>): Promise<T> {
      if (scope.cleanup) {
        throw new Error('Provider cleanup scope is closed');
      }
      const result = await providerScope.run(scope, operation);
      if (scope.cleanup) {
        throw new Error('Provider cleanup scope is closed');
      }
      return result;
    },
    cleanup(): Promise<void> {
      return (scope.cleanup ??= providerScope.run(scope, async () => {
        // Publish the terminal promise before invoking any provider callbacks.
        await Promise.resolve();
        const owned = [...scope.owned];
        scope.owned.clear();
        const results = await Promise.allSettled(owned.map(cleanupProvider));
        const failure = results.find((result) => result.status === 'rejected');
        if (failure) {
          throw failure.reason;
        }
      }));
    },
  };
}

/** Call sites explicitly enroll providers constructed for this operation. */
export async function withProviderCleanup<T>(operation: () => Promise<T>): Promise<T> {
  const scope = createProviderCleanupScope();
  let result: T;
  try {
    result = await scope.run(operation);
  } catch (error) {
    // A hung delegate must not prevent cancellation from reaching the caller.
    // Leave the release running and observe late failures.
    await drainProviderCalls([scope.cleanup().catch(logCleanupFailure)]);
    throw error;
  }
  await scope.cleanup();
  return result;
}

function logCleanupFailure(error: unknown) {
  logger.warn('Provider cleanup failed after evaluation error', { error });
}

export function trackProvider<T extends ApiProvider>(provider: T): T {
  const scope = providerScope.getStore();
  if (scope?.cleanup) {
    // A sibling may finish loading after a failed Promise.all.
    void cleanupProvider(provider).catch(logCleanupFailure);
  } else {
    scope?.owned.add(provider);
  }
  return provider;
}

/** Give in-flight work one second to settle after a failure without waiting forever. */
export async function drainProviderCalls(pending: Iterable<Promise<unknown>>) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timeout = setTimeout(resolve, 1000);
  });
  try {
    await Promise.race([Promise.allSettled(pending), deadline]);
  } finally {
    clearTimeout(timeout);
  }
}

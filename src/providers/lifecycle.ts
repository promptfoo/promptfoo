import logger from '../logger';
import { drainProviderCalls, providerRegistry } from './providerRegistry';

import type { ApiProvider } from '../types/providers';

export { drainProviderCalls };

export function cleanupProvider(provider: ApiProvider): Promise<void> {
  const cleaned = providerRegistry.cleanupScope.getStore()?.cleaned;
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
  const scope = {
    owned: new Set<ApiProvider>(),
    cleaned: new WeakMap<ApiProvider, Promise<void>>(),
    cleanup: undefined as Promise<void> | undefined,
  };
  return {
    async run<T>(operation: () => Promise<T>): Promise<T> {
      if (scope.cleanup) {
        throw new Error('Provider cleanup scope is closed');
      }
      const result = await providerRegistry.cleanupScope.run(scope, operation);
      if (scope.cleanup) {
        throw new Error('Provider cleanup scope is closed');
      }
      return result;
    },
    cleanup(): Promise<void> {
      return (scope.cleanup ??= providerRegistry.cleanupScope.run(scope, async () => {
        // Publish the terminal promise before invoking any provider callbacks.
        await Promise.resolve();
        const owned = [...scope.owned];
        scope.owned.clear();
        const results = await Promise.allSettled(owned.map(cleanupProvider));
        const failure = results.find((result) => result.status === 'rejected');
        if (failure?.status === 'rejected') {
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
  const scope = providerRegistry.cleanupScope.getStore();
  if (!scope) {
    providerRegistry.ownProvider(provider);
  } else if (scope.cleanup) {
    // A sibling may finish loading after a failed Promise.all.
    void cleanupProvider(provider).catch(logCleanupFailure);
  } else {
    scope.owned.add(provider);
  }
  return provider;
}

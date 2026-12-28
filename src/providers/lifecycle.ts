import logger from '../logger';
import { waitForSettled } from '../util/time';
import { providerRegistry } from './providerRegistry';

import type { ApiProvider } from '../types/providers';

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
    closed: false,
  };
  let cleanup: Promise<void> | undefined;
  return {
    async run<T>(operation: () => Promise<T>): Promise<T> {
      if (scope.closed) {
        throw new Error('Provider cleanup scope is closed');
      }
      const result = await providerRegistry.cleanupScope.run(scope, operation);
      if (scope.closed) {
        throw new Error('Provider cleanup scope is closed');
      }
      return result;
    },
    cleanup(): Promise<void> {
      scope.closed = true;
      return (cleanup ??= providerRegistry.cleanupScope.run(scope, async () => {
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
  const result = await scope.run(operation).catch(async (failure) => {
    // Shutdown can itself wait on a call that ignored cancellation.
    const cleanup = scope.cleanup().catch((error) => {
      logger.warn('Provider cleanup failed after evaluation error', { error });
    });
    await waitForSettled([cleanup], 1000);
    throw failure;
  });
  await scope.cleanup();
  return result;
}

export function trackProvider<T extends ApiProvider>(provider: T): T {
  const scope = providerRegistry.cleanupScope.getStore();
  if (!scope) {
    providerRegistry.ownProvider(provider);
    return provider;
  }
  if (!scope.closed) {
    scope.owned.add(provider);
    return provider;
  }
  // A sibling load may finish after a failed Promise.all has returned.
  void cleanupProvider(provider).catch((error) => {
    logger.warn('Provider cleanup failed after evaluation error', { error });
  });
  return provider;
}

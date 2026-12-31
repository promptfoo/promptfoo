import { hash } from 'node:crypto';

import { disableCache, enableCache, withCacheNamespace } from '../../cache';
import { getEnvBool } from '../../envars';
import { safeJsonStringify } from '../../util/json';

// setupEnv can load an explicit --env-file after the cache module was initialized.
export function configureGenerationCache(cache: boolean) {
  if (!cache || !getEnvBool('PROMPTFOO_CACHE_ENABLED', true)) {
    disableCache();
    return false;
  }
  enableCache();
  return true;
}

export function withAssertionCache<T>(defaults: unknown[] | undefined, generate: () => Promise<T>) {
  // --write appends to defaultTest.assert. Keep those checks in the cache
  // identity without copying their values into the generation prompt.
  const namespace = defaults?.length
    ? `generate-assertions:${hash('sha256', safeJsonStringify(defaults) ?? String(defaults.length))}`
    : undefined;
  return withCacheNamespace(namespace, generate);
}

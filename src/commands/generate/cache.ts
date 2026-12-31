import { hash } from 'node:crypto';

import { isCacheEnabled, withCacheEnabled, withCacheNamespace } from '../../cache';
import { safeJsonStringify } from '../../util/json';

export function withGenerationCache<T>(generate: () => Promise<T>, defaults?: unknown[]) {
  const enabled = isCacheEnabled();
  // --write appends to defaultTest.assert. Keep those checks in the local cache
  // identity without copying their values into the generation prompt.
  const namespace =
    enabled && defaults?.length
      ? `generate-assertions:${hash('sha256', safeJsonStringify(defaults) ?? String(defaults.length))}`
      : undefined;
  return withCacheEnabled(enabled, () => withCacheNamespace(namespace, generate));
}

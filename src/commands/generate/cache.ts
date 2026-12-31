import { hash } from 'node:crypto';

import { withCacheEnabled, withCacheNamespace } from '../../cache';
import cliState from '../../cliState';
import { getEnvBool } from '../../envars';
import logger from '../../logger';
import { safeJsonStringify } from '../../util/json';

import type { TestSuite } from '../../types/index';

export function withGenerationCache<T>(
  requested: boolean,
  env: TestSuite['env'],
  generate: () => Promise<T>,
  defaults?: unknown[],
) {
  return cliState.withEnv(env, () => {
    const enabled = requested && getEnvBool('PROMPTFOO_CACHE_ENABLED', true);
    if (!enabled) {
      logger.info('Cache is disabled.');
    }
    // --write appends to defaultTest.assert. Keep those checks in the local cache
    // identity without copying their values into the generation prompt.
    const namespace =
      enabled && defaults?.length
        ? `generate-assertions:${hash('sha256', safeJsonStringify(defaults) ?? String(defaults.length))}`
        : undefined;
    return withCacheEnabled(enabled, () => withCacheNamespace(namespace, generate));
  });
}

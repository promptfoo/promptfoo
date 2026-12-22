import { isApiProvider } from '../types/providers';
import { GRADING_PROVIDER_TYPE_KEYS, isProviderTypeMap } from './gradingProvider';
import { getTargetDefaults } from './json';
import { mapTestProviderRefs } from './sanitizer';

import type { AtomicTestCase } from '../types/index';

function removeBasePath(provider: unknown): unknown {
  if (!provider || typeof provider !== 'object' || isApiProvider(provider)) {
    return provider;
  }
  if (Array.isArray(provider)) {
    return provider.map(removeBasePath);
  }
  if (isProviderTypeMap(provider)) {
    return {
      ...provider,
      ...Object.fromEntries(
        GRADING_PROVIDER_TYPE_KEYS.filter((type) => type in provider).map((type) => [
          type,
          removeBasePath(provider[type]),
        ]),
      ),
    };
  }
  return 'config' in provider
    ? { ...provider, config: getTargetDefaults(provider.config) }
    : provider;
}

/** Remove the checkout directory that provider loading adds to each grader config. */
export function getAssertionsIdentity(assertions: AtomicTestCase['assert']) {
  return mapTestProviderRefs({ assert: assertions }, removeBasePath).assert;
}

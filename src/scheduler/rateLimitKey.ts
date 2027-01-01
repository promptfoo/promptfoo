import { createHash } from 'crypto';

import type { ApiProvider } from '../types/providers';

/**
 * Generate a rate limit key that identifies a unique rate limit pool.
 * Same provider with different API keys/regions get different keys.
 */
export function getRateLimitKey(provider: ApiProvider): string {
  const providerId = provider.id();

  const { apiKey, apiBaseUrl, region, organization } = provider.config ?? {};
  // Aliases can be ignored or overridden by the provider. Prefer its resolved route.
  const route = provider.getRateLimitContext?.() ?? { apiBaseUrl, region, organization };
  const configParts = Object.entries({ ...route, apiKey })
    .filter(([, value]) => typeof value === 'string' && value)
    .sort(([a], [b]) => a.localeCompare(b));
  if (configParts.length > 0) {
    // Encode boundaries before hashing so a value containing separators cannot mimic a field.
    const digest = createHash('sha256').update(JSON.stringify(configParts)).digest('hex');
    return `${providerId}[${digest.slice(0, 12)}]`;
  }

  return providerId;
}

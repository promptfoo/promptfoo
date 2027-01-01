import { createHmac, randomBytes } from 'node:crypto';

import type { ApiProvider } from '../types/providers';

// These keys appear in errors and metrics. Never emit a reusable fingerprint of a credential.
const poolSecret = randomBytes(32);

export function hashRateLimitPool(fields: Record<string, string | undefined>): string | undefined {
  // Preserve field boundaries even when a URL contains delimiters.
  const values = Object.entries(fields)
    .filter(([, value]) => typeof value === 'string' && value)
    .sort(([a], [b]) => a.localeCompare(b));
  if (values.length > 0) {
    return createHmac('sha256', poolSecret)
      .update(JSON.stringify(values))
      .digest('hex')
      .slice(0, 12);
  }
  return undefined;
}

/** Identify the model and quota pool shared by equivalent provider instances. */
export function getRateLimitKey(provider: ApiProvider): string {
  const id = provider.id();
  const { apiKey, apiBaseUrl, region, organization } = provider.config ?? {};
  // The effective route can differ from any individual config alias.
  const pool = provider.getRateLimitPoolId
    ? provider.getRateLimitPoolId()
    : hashRateLimitPool({ apiKey, apiBaseUrl, region, organization });
  return pool ? `${id}[${pool}]` : id;
}

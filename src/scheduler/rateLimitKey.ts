import { getApiRateLimitPool } from '../providers/rateLimitPool';

import type { ApiProvider } from '../types/providers';

/** Identify the model and quota pool shared by equivalent provider instances. */
export function getRateLimitKey(provider: ApiProvider): string {
  const id = provider.id();
  const pool = provider.getRateLimitPoolId
    ? provider.getRateLimitPoolId()
    : getApiRateLimitPool(provider.config ?? {}, id.startsWith('openai:'));
  return pool ? `${id}[${pool}]` : id;
}

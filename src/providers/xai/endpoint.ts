import { resolveProviderEnv } from '../env';

import type { EnvOverrides } from '../../types/env';

export const XAI_DEFAULT_API_URL = 'https://api.x.ai/v1';

export function getXAIRegionalUrl(region?: string): string {
  if (!region) {
    return XAI_DEFAULT_API_URL;
  }
  // A region may select a subdomain but must never redirect the API key to another host.
  if (!/^[a-z0-9-]+$/i.test(region)) {
    throw new Error('Invalid xAI region. Use apiBaseUrl for a custom endpoint.');
  }
  return `https://${region}.api.x.ai/v1`;
}

export function getXAIBaseUrl(
  config: { apiBaseUrl?: string; region?: string },
  env?: EnvOverrides,
) {
  return (
    config.apiBaseUrl ||
    resolveProviderEnv(env, ['XAI_API_BASE_URL'])?.value ||
    getXAIRegionalUrl(config.region)
  );
}

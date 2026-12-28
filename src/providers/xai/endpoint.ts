import { resolveProviderEnv } from '../env';

export const XAI_DEFAULT_API_URL = 'https://api.x.ai/v1';

function getXAIRegionalUrl(region?: string): string {
  if (!region) {
    return XAI_DEFAULT_API_URL;
  }
  // A region may select a subdomain but must never redirect the API key to another host.
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(region)) {
    throw new Error('Invalid xAI region. Use apiBaseUrl for a custom endpoint.');
  }
  return `https://${region}.api.x.ai/v1`;
}

export function getXAIBaseUrl(
  config: { apiBaseUrl?: string; region?: string },
  env: Parameters<typeof resolveProviderEnv>[0],
) {
  return (
    config.apiBaseUrl ||
    resolveProviderEnv(env, ['XAI_API_BASE_URL'])?.value ||
    getXAIRegionalUrl(config.region)
  );
}

// The OpenAI transport requires a nonempty endpoint to avoid falling back to OPENAI_* URLs.
export function getXAICompatibleUrl(config: {
  apiHost?: string;
  apiBaseUrl?: string;
  region?: string;
}) {
  return config.apiHost
    ? `https://${config.apiHost}/v1`
    : config.apiBaseUrl || getXAIRegionalUrl(config.region);
}

/** Keep the existing xai:<model> destination when switching protocols. */
export function isNativeXAIEndpoint(baseUrl: string) {
  const url = URL.parse(baseUrl);
  return (
    url?.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    /^(?:[\w-]+\.)?api\.(?:x\.ai|grok\.com)$/.test(url.host) &&
    /^\/v1\/?$/.test(url.pathname) &&
    !url.search &&
    !url.hash
  );
}

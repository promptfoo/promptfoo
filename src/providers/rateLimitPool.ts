import { createHmac, randomBytes } from 'node:crypto';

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

export const DEFAULT_OPENAI_URL = 'https://api.openai.com/v1';

// Native OpenAI providers and pass-through delegates share the default route.
// Other providers may send both a separate API key and a gateway authorization.
export function getApiRateLimitPool(
  config: {
    apiBaseUrl?: string;
    apiKey?: string;
    region?: string;
    organization?: string;
    headers?: Record<string, string>;
  },
  openAi: boolean,
) {
  const { apiKey, region, organization } = config;
  let { apiBaseUrl } = config;
  const url = typeof apiBaseUrl === 'string' && URL.parse(apiBaseUrl);
  if (url) {
    url.pathname = url.pathname.replace(/\/+$/, '');
    url.hash = '';
    if (url.href === DEFAULT_OPENAI_URL) {
      apiBaseUrl = undefined;
      openAi = true;
    } else if (openAi) {
      apiBaseUrl = url.href;
    }
  }
  const headers = openAi ? config.headers : undefined;
  const org = Object.entries(headers ?? {}).find(
    ([name]) => name.toLowerCase() === 'openai-organization',
  )?.[1];
  const bearer = typeof apiKey === 'string' && apiKey ? `Bearer ${apiKey}` : undefined;
  return hashRateLimitPool({
    apiBaseUrl,
    region,
    organization: org ?? organization,
    authorization: headers?.Authorization ?? bearer,
  });
}

import { fetchWithCache } from '../../cache';
import logger from '../../logger';
import { isSafeCost } from '../openai/util';
import { getRequestTimeoutMs, shouldBustProviderCache } from '../shared';

import type { CallApiContextParams } from '../../types/providers';

export function parseHyperbolicUrl(baseUrl: string, path = ''): URL {
  const url = URL.parse(baseUrl);
  // Fetch can include the entire URL, including its password, in transport errors.
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Set apiBaseUrl to an HTTP(S) endpoint without embedded credentials.');
  }
  const base = url.pathname;
  let end = base.length;
  while (end > 0 && base[end - 1] === '/') {
    end--;
  }
  url.pathname = base.slice(0, end) + path;
  return url;
}

export function getHyperbolicMediaUrl(baseUrl?: string, path = ''): string {
  const url = baseUrl && parseHyperbolicUrl(baseUrl, path);
  if (!url || /^api\.hyperbolic\.(?:xyz|ai)\.?$/.test(url.hostname)) {
    throw new Error(
      'Hyperbolic no longer hosts image generation or text-to-speech. Choose another provider or set config.apiBaseUrl to a compatible custom endpoint.',
    );
  }
  return url.href;
}

/** Media rates are per image or per input character. */
export function getHyperbolicMediaCost(cached: boolean, rate?: number, units = 1) {
  if (cached) {
    return 0;
  }
  if (!isSafeCost(rate)) {
    return undefined;
  }
  const cost = rate * units;
  return isSafeCost(cost) ? cost : undefined;
}

type JsonResult<T> =
  | { ok: true; data: T; cached: boolean; latencyMs?: number }
  | { ok: false; error: string };

// Model validation and media parsing remain in the provider classes.
export async function requestHyperbolicJson<T>(
  url: string,
  apiKey: string | undefined,
  body: Record<string, unknown>,
  context?: CallApiContextParams,
  signal?: AbortSignal,
  invalidPayloadError = 'Invalid JSON response from API',
): Promise<JsonResult<T>> {
  signal?.throwIfAborted();
  if (!apiKey) {
    throw new Error(
      'API key is not set. Set config.apiKey or config.apiKeyEnvar for the custom endpoint.',
    );
  }
  try {
    const { data, cached, status, statusText, latencyMs } = await fetchWithCache<unknown>(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        ...(signal && { signal }),
      },
      getRequestTimeoutMs(),
      'json',
      shouldBustProviderCache(context),
    );
    signal?.throwIfAborted();
    if (status < 200 || status >= 300) {
      return {
        ok: false,
        error: `API error: ${status} ${statusText}\n${typeof data === 'string' ? data : JSON.stringify(data)}`,
      };
    }
    if (!data || typeof data !== 'object') {
      return { ok: false, error: invalidPayloadError };
    }
    if ('error' in data && data.error) {
      return {
        ok: false,
        error: typeof data.error === 'string' ? data.error : JSON.stringify(data.error),
      };
    }
    return { ok: true, data: data as T, cached, latencyMs };
  } catch (error) {
    signal?.throwIfAborted();
    logger.error(`API call error: ${String(error)}`);
    return { ok: false, error: `API call error: ${String(error)}` };
  }
}

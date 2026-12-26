import { fetchWithCache } from '../../cache';
import logger from '../../logger';
import { getRequestTimeoutMs, shouldBustProviderCache } from '../shared';

import type { CallApiContextParams } from '../../types/providers';

export function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') {
    end--;
  }
  return url.slice(0, end);
}

export function getHyperbolicMediaUrl(apiBaseUrl?: string): string {
  if (
    !apiBaseUrl ||
    ['api.hyperbolic.xyz', 'api.hyperbolic.ai'].includes(new URL(apiBaseUrl).hostname)
  ) {
    throw new Error(
      'Hyperbolic no longer hosts image generation or text-to-speech. Choose another provider or set config.apiBaseUrl to a compatible custom endpoint.',
    );
  }
  return trimTrailingSlashes(apiBaseUrl);
}

type JsonResult<T> =
  | { ok: true; data: T; cached: boolean; latencyMs?: number }
  | { ok: false; error: string };

// Model validation, media parsing, and pricing remain in the provider classes.
export async function requestHyperbolicJson<T>(
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  context?: CallApiContextParams,
  signal?: AbortSignal,
  invalidPayloadError = 'Invalid JSON response from API',
): Promise<JsonResult<T>> {
  signal?.throwIfAborted();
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

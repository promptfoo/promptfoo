import { fetchWithCache } from '../../cache';
import { getEnvString, getProviderEnvString } from '../../envars';
import logger from '../../logger';
import { resolveConfiguredApiKey } from '../credentials';
import { getRequestTimeoutMs } from '../shared';

import type { CallApiContextParams } from '../../types/providers';

export function getHyperbolicApiKey(provider: Parameters<typeof resolveConfiguredApiKey>[0]) {
  return (
    resolveConfiguredApiKey(provider) ??
    getProviderEnvString(provider.env, 'HYPERBOLIC_API_KEY') ??
    getEnvString('HYPERBOLIC_API_KEY')
  );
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
  return apiBaseUrl.replace(/\/+$/, '');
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
      context?.bustCache ?? context?.debug ?? false,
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

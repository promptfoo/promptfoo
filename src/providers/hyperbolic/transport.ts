import logger from '../../logger';
import { fetchProviderApi } from '../fetch';
import {
  getRequestTimeoutMs,
  isCallerAbortError,
  isSafeCost,
  shouldBustProviderCache,
} from '../shared';
import { getTargetResponseHandler } from '../targetResponse';

import type { FetchWithCacheResult } from '../../cache';
import type { ApiProvider, CallApiContextParams, ProviderResponse } from '../../types/providers';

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

export type HyperbolicJsonResponse<T> = { data: T; cached: boolean; latencyMs?: number };

type JsonResult<T> = ({ ok: true } & HyperbolicJsonResponse<T>) | { ok: false; error: string };

function readJsonResult<T>(
  { data, cached, status, statusText, latencyMs }: FetchWithCacheResult<unknown>,
  invalidPayloadError: string,
): JsonResult<T> {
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
}

// Model validation, media parsing, and pricing remain in the provider classes.
export async function requestHyperbolicJson<T>(
  url: string,
  apiKey: string | undefined,
  body: Record<string, unknown>,
  context?: CallApiContextParams,
  signal?: AbortSignal,
  invalidPayloadError = 'Invalid JSON response from API',
  completion?: {
    provider: ApiProvider;
    prompt: string;
    toResponse: (result: HyperbolicJsonResponse<T>) => ProviderResponse;
  },
): Promise<JsonResult<T>> {
  signal?.throwIfAborted();
  if (!apiKey) {
    throw new Error(
      'API key is not set. Set config.apiKey or config.apiKeyEnvar for the custom endpoint.',
    );
  }
  const onCompletedTarget = completion && getTargetResponseHandler(completion.provider);
  let completedResponse: FetchWithCacheResult<unknown> | undefined;
  let observing = true;
  try {
    const response = await fetchProviderApi<unknown>(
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
      undefined,
      onCompletedTarget
        ? (prepared) => {
            if (observing) {
              completedResponse = prepared;
            }
          }
        : undefined,
    );
    completedResponse = response;
    signal?.throwIfAborted();
    return readJsonResult<T>(response, invalidPayloadError);
  } catch (error) {
    if (
      onCompletedTarget &&
      completion &&
      completedResponse &&
      isCallerAbortError(error, signal, { requireReasonMatch: true })
    ) {
      const result = readJsonResult<T>(completedResponse, invalidPayloadError);
      if (result.ok) {
        const response = completion.toResponse(result);
        if (!response.error) {
          onCompletedTarget(completion.prompt, response);
        }
      }
    }
    signal?.throwIfAborted();
    logger.error(`API call error: ${String(error)}`);
    return { ok: false, error: `API call error: ${String(error)}` };
  } finally {
    observing = false;
  }
}

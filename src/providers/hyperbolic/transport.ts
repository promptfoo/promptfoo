import { type FetchWithCacheResult, fetchWithCache } from '../../cache';
import { getEnvString, getProviderEnvString } from '../../envars';
import logger from '../../logger';
import { resolveConfiguredApiKey } from '../credentials';
import { getRequestTimeoutMs, isCallerAbortError } from '../shared';
import { getTargetResponseHandler } from '../targetResponse';

import type { ApiProvider, CallApiContextParams, ProviderResponse } from '../../types/providers';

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

export function getHyperbolicApiKey(provider: Parameters<typeof resolveConfiguredApiKey>[0]) {
  return (
    resolveConfiguredApiKey(provider) ??
    getProviderEnvString(provider.env, 'HYPERBOLIC_API_KEY') ??
    getEnvString('HYPERBOLIC_API_KEY')
  );
}

// Model validation, media parsing, and pricing remain in the provider classes.
export async function requestHyperbolicJson<T>(
  url: string,
  apiKey: string,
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
  const onCompletedTarget = completion && getTargetResponseHandler(completion.provider);
  let completedResponse: FetchWithCacheResult<unknown> | undefined;
  let observing = true;
  try {
    const response = await fetchWithCache<unknown>(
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

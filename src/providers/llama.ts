import { fetchWithCache } from '../cache';
import { decodeLlamaResponse, type LlamaCompletionResponse } from './decodeLlamaResponse';
import { resolveProviderEnv } from './env';
import {
  getRequestTimeoutMs,
  rethrowCallerAbort,
  shouldBustProviderCache,
  throwIfAborted,
  waitForPromiseWithAbort,
} from './shared';

import type { EnvOverrides } from '../contracts/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../types/index';

interface LlamaCompletionOptions {
  n_predict?: number;
  temperature?: number;
  top_k?: number;
  top_p?: number;
  n_keep?: number;
  stop?: string[];
  repeat_penalty?: number;
  repeat_last_n?: number;
  penalize_nl?: boolean;
  presence_penalty?: number;
  frequency_penalty?: number;
  mirostat?: 0 | 1 | 2 | boolean;
  mirostat_tau?: number;
  mirostat_eta?: number;
  seed?: number;
  ignore_eos?: boolean;
  logit_bias?: Record<string, number> | [string | number, number | false][];
}

function isCompletion(data: unknown): data is LlamaCompletionResponse {
  return (
    typeof data === 'object' &&
    data !== null &&
    'content' in data &&
    typeof data.content === 'string' &&
    (!('error' in data) || data.error == null)
  );
}

export class LlamaProvider implements ApiProvider {
  modelName: string;
  config?: LlamaCompletionOptions;
  env?: EnvOverrides;

  constructor(
    modelName: string,
    options: { config?: LlamaCompletionOptions; env?: EnvOverrides; id?: string } = {},
  ) {
    const { config, id, env } = options;
    this.env = env;
    this.modelName = modelName;
    this.config = config;
    this.id = id ? () => id : this.id;
  }

  id(): string {
    return `llama:${this.modelName}`;
  }

  toString(): string {
    return `[Llama Provider ${this.modelName}]`;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    throwIfAborted(signal);
    const body = {
      prompt,
      n_predict: this.config?.n_predict ?? 512,
      temperature: this.config?.temperature,
      top_k: this.config?.top_k,
      top_p: this.config?.top_p,
      n_keep: this.config?.n_keep,
      stop: this.config?.stop,
      repeat_penalty: this.config?.repeat_penalty,
      repeat_last_n: this.config?.repeat_last_n,
      penalize_nl: this.config?.penalize_nl,
      presence_penalty: this.config?.presence_penalty,
      frequency_penalty: this.config?.frequency_penalty,
      mirostat: this.config?.mirostat,
      mirostat_tau: this.config?.mirostat_tau,
      mirostat_eta: this.config?.mirostat_eta,
      seed: this.config?.seed,
      ignore_eos: this.config?.ignore_eos,
      logit_bias: this.config?.logit_bias,
    };

    const url = (
      resolveProviderEnv(this.env, ['LLAMA_BASE_URL'])?.value || 'http://localhost:8080'
    ).replace(/\/+$/, '');

    let response;
    try {
      response = await fetchWithCache<
        | (LlamaCompletionResponse & {
            error?: string | { message?: string };
            message?: string;
          })
        | string
      >(
        `${url}/completion`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          ...(signal && { signal }),
        },
        getRequestTimeoutMs(),
        'json',
        { bust: shouldBustProviderCache(context), canCacheResponse: isCompletion },
      );
    } catch (err) {
      rethrowCallerAbort(err, signal);
      return {
        error: `API call error: ${String(err)}`,
      };
    }

    const { data, status, statusText, cached, latencyMs } = response;
    const error = typeof data === 'string' ? undefined : data?.error;
    const reported = typeof error === 'string' ? error : error?.message;
    const message = typeof reported === 'string' ? reported : undefined;
    if (status < 200 || status >= 300) {
      const fallback = typeof data === 'string' ? data.trim() : data?.message;
      const detail = message ?? (typeof fallback === 'string' ? fallback : undefined);
      const httpStatus = `${status} ${statusText}`.trimEnd();
      return { error: `API error: ${httpStatus}${detail ? `: ${detail}` : ''}`, cached, latencyMs };
    }
    if (isCompletion(data)) {
      throwIfAborted(signal);
      return decodeLlamaResponse(data, cached, latencyMs);
    }

    // Only an older cache entry needs eviction. Fresh invalid responses were never published.
    if (cached && response.deleteFromCache) {
      await waitForPromiseWithAbort(
        response.deleteFromCache().catch(() => undefined),
        signal,
      );
      throwIfAborted(signal);
    }
    return {
      error:
        error == null
          ? 'API response error: Missing completion content'
          : `API error: ${message || 'Unknown llama.cpp error'}`,
      cached,
      latencyMs,
    };
  }
}

import { fetchWithCache } from '../cache';
import { isCallerAbortError } from '../util/fetch/requestSignal';
import { decodeLlamaResponse, type LlamaCompletionResponse } from './decodeLlamaResponse';
import { resolveProviderEnv } from './env';
import { getRequestTimeoutMs, shouldBustProviderCache, throwIfAborted } from './shared';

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

const LLAMA_COMPLETION_OPTION_KEYS = [
  'temperature',
  'top_k',
  'top_p',
  'n_keep',
  'stop',
  'repeat_penalty',
  'repeat_last_n',
  'penalize_nl',
  'presence_penalty',
  'frequency_penalty',
  'mirostat',
  'mirostat_tau',
  'mirostat_eta',
  'seed',
  'ignore_eos',
  'logit_bias',
] as const satisfies readonly (keyof LlamaCompletionOptions)[];

function isPromptConfig(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
    // Prompt configs also carry framework options. Only forward native keys,
    // in the same order used by existing request cache entries.
    const config: unknown = context?.prompt?.config;
    const overrides = isPromptConfig(config) ? config : undefined;
    const body: Record<string, unknown> = {
      prompt,
      n_predict: overrides?.n_predict ?? this.config?.n_predict ?? 512,
    };
    for (const key of LLAMA_COMPLETION_OPTION_KEYS) {
      body[key] = overrides?.[key] ?? this.config?.[key];
    }

    const url = (
      resolveProviderEnv(this.env, ['LLAMA_BASE_URL'])?.value || 'http://localhost:8080'
    ).replace(/\/+$/, '');

    let response;
    try {
      response = await fetchWithCache<
        | (LlamaCompletionResponse & {
            error?: string | { message?: string };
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
        shouldBustProviderCache(context),
      );
    } catch (err) {
      if (isCallerAbortError(err, signal)) {
        throwIfAborted(signal);
      }
      return {
        error: `API call error: ${String(err)}`,
      };
    }

    throwIfAborted(signal);
    const { data, status, statusText, cached, latencyMs } = response;
    const error = typeof data === 'string' ? undefined : data?.error;
    const message = typeof error === 'string' ? error : error?.message;
    if (status < 200 || status >= 300) {
      const detail = message ?? (typeof data === 'string' ? data.trim() : undefined);
      return { error: `API error: ${status} ${statusText}${detail ? `: ${detail}` : ''}` };
    }
    if (error != null) {
      return { error: `API error: ${message || 'Unknown llama.cpp error'}` };
    }
    if (typeof data === 'string' || typeof data?.content !== 'string') {
      return { error: 'API response error: Missing completion content' };
    }
    return decodeLlamaResponse(data, cached, latencyMs);
  }
}

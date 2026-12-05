import { fetchWithCache } from '../cache';
import { resolveProviderEnv } from './env';
import { getRequestTimeoutMs } from './shared';

import type { EnvOverrides } from '../contracts/env';
import type { ApiProvider, ProviderResponse } from '../types/index';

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

function extractLlamaErrorMessage(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null || !('error' in data)) {
    return undefined;
  }
  const { error } = data as { error: unknown };
  if (typeof error === 'string') {
    return error;
  }
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const { message } = error as { message: unknown };
    if (typeof message === 'string') {
      return message;
    }
  }
  return error == null ? undefined : JSON.stringify(error);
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

  async callApi(prompt: string): Promise<ProviderResponse> {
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

    interface LlamaCompletionResponse {
      content: string;
    }

    let data: LlamaCompletionResponse;
    let cached = false;
    let latencyMs: number | undefined;
    let status: number;
    let statusText: string;
    try {
      ({ data, cached, latencyMs, status, statusText } =
        await fetchWithCache<LlamaCompletionResponse>(
          `${url}/completion`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
          },
          getRequestTimeoutMs(),
        ));
    } catch (err) {
      return {
        error: `API call error: ${String(err)}`,
      };
    }

    const errorMessage = extractLlamaErrorMessage(data);
    if (status < 200 || status >= 300) {
      const rawData: unknown = data;
      const detail =
        errorMessage ??
        (typeof rawData === 'string'
          ? rawData.trim()
          : rawData == null
            ? ''
            : JSON.stringify(rawData));
      return {
        error: `API error: ${status} ${statusText}${detail ? `: ${detail}` : ''}`,
      };
    }
    if (errorMessage !== undefined) {
      return {
        error: `API error: ${errorMessage}`,
      };
    }

    try {
      return {
        output: data.content,
        cached,
        latencyMs,
      };
    } catch (err) {
      return {
        error: `API response error: ${String(err)}: ${JSON.stringify(data)}`,
      };
    }
  }
}

import { fetchWithCache } from '../cache';
import { resolveProviderEnv } from './env';
import { getRequestTimeoutMs, withResponseCacheMetadata } from './shared';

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

    const url = resolveProviderEnv(this.env, ['LLAMA_BASE_URL'])?.value || 'http://localhost:8080';

    interface LlamaCompletionResponse {
      content: string;
      stop_type?: string;
      tokens_evaluated?: number;
      tokens_predicted?: number;
    }

    let data: LlamaCompletionResponse;
    let cached = false;
    let latencyMs: number | undefined;
    try {
      ({ data, cached, latencyMs } = await fetchWithCache<LlamaCompletionResponse>(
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

    try {
      const response: ProviderResponse = { output: data.content, latencyMs };
      if (data.stop_type === 'limit') {
        response.finishReason = 'length';
      } else if (data.stop_type === 'eos' || data.stop_type === 'word') {
        response.finishReason = 'stop';
      }

      const { tokens_evaluated: promptTokens, tokens_predicted: completion } = data;
      if (typeof promptTokens === 'number') {
        response.tokenUsage = { prompt: promptTokens };
      }
      if (typeof completion === 'number') {
        response.tokenUsage ??= {};
        response.tokenUsage.completion = completion;
        if (typeof promptTokens === 'number') {
          response.tokenUsage.total = promptTokens + completion;
        }
      }
      return withResponseCacheMetadata(response, cached);
    } catch (err) {
      return {
        error: `API response error: ${String(err)}: ${JSON.stringify(data)}`,
      };
    }
  }
}

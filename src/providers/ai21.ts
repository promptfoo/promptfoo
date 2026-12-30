import { fetchWithCache } from '../cache';
import { getEnvString, getProviderEnvString } from '../envars';
import logger from '../logger';
import { resolveProviderEnv } from './env';
import {
  calculateCost,
  getRequestTimeoutMs,
  parseChatPrompt,
  rethrowCallerAbort,
  shouldBustProviderCache,
  throwIfAborted,
} from './shared';

import type { EnvVarKey } from '../envars';
import type { EnvOverrides } from '../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
  TokenUsage,
} from '../types/index';

const AI21_CHAT_MODELS = [
  ...['jamba-mini', 'jamba-mini-2', 'jamba-mini-2-2026-01'].map((id) => ({
    id,
    cost: {
      input: 0.2 / 1000000,
      output: 0.4 / 1000000,
    },
  })),
  ...['jamba-large', 'jamba-large-1.7', 'jamba-large-1.7-2025-07'].map((id) => ({
    id,
    cost: {
      input: 2 / 1000000,
      output: 8 / 1000000,
    },
  })),
];

interface AI21ChatCompletionOptions {
  apiKey?: string;
  apiKeyEnvar?: EnvVarKey;
  apiBaseUrl?: string;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  response_format?: { type: 'json_object' | 'text' };
  cost?: number;
  inputCost?: number;
  outputCost?: number;
}

function getCompletionContent(data: unknown): unknown {
  const response = data as { choices?: { message?: { content?: unknown } }[] } | null;
  return response?.choices?.[0]?.message?.content;
}

function getTokenUsage(data: any, cached: boolean): Partial<TokenUsage> {
  if (data.usage) {
    if (cached) {
      return { cached: data.usage.total_tokens, total: data.usage.total_tokens };
    } else {
      return {
        total: data.usage.total_tokens,
        prompt: data.usage.prompt_tokens || 0,
        completion: data.usage.completion_tokens || 0,
      };
    }
  }
  return {};
}

function calculateAI21Cost(
  modelName: string,
  config: AI21ChatCompletionOptions,
  promptTokens?: number,
  completionTokens?: number,
): number | undefined {
  return calculateCost(modelName, config, promptTokens, completionTokens, AI21_CHAT_MODELS);
}

export class AI21ChatCompletionProvider implements ApiProvider {
  modelName: string;
  config: AI21ChatCompletionOptions;
  env?: EnvOverrides;

  static AI21_CHAT_MODELS = AI21_CHAT_MODELS;
  static AI21_CHAT_MODELS_NAMES = AI21_CHAT_MODELS.map((model) => model.id);

  constructor(
    modelName: string,
    options: { id?: string; config?: AI21ChatCompletionOptions; env?: EnvOverrides } = {},
  ) {
    if (!AI21ChatCompletionProvider.AI21_CHAT_MODELS_NAMES.includes(modelName)) {
      logger.warn(`Using unknown AI21 chat model: ${modelName}`);
    }
    const { id, config, env } = options;
    this.env = env;
    this.modelName = modelName;
    this.id = id ? () => id : this.id;
    this.config = config || {};
  }

  id(): string {
    return `ai21:${this.modelName}`;
  }

  toString(): string {
    return `[AI21 Provider ${this.modelName}]`;
  }

  getApiUrlDefault(): string {
    return 'https://api.ai21.com/studio/v1';
  }

  getApiUrl(): string {
    return (
      this.config.apiBaseUrl ||
      resolveProviderEnv(this.env, ['AI21_API_BASE_URL'])?.value ||
      this.getApiUrlDefault()
    );
  }

  requiresApiKey(): boolean {
    return true;
  }

  getApiKey(): string | undefined {
    const namedKey = this.config.apiKeyEnvar
      ? (getProviderEnvString(this.env, this.config.apiKeyEnvar) ??
        getEnvString(this.config.apiKeyEnvar as EnvVarKey))
      : undefined;
    return (
      this.config.apiKey ||
      (namedKey ?? getProviderEnvString(this.env, 'AI21_API_KEY') ?? getEnvString('AI21_API_KEY'))
    );
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    throwIfAborted(signal);
    if (!this.getApiKey()) {
      throw new Error(
        'AI21 API key is not set. Set the AI21_API_KEY environment variable or add `apiKey` or `apiKeyEnvar` to the provider config.',
      );
    }

    // Merge configs from the provider and the prompt
    const config = {
      ...this.config,
      ...context?.prompt?.config,
    };

    const messages = parseChatPrompt(prompt, [{ role: 'user', content: prompt }]);

    const body = {
      model: this.modelName,
      messages,
      temperature: config?.temperature ?? 0.1,
      top_p: config?.top_p ?? 1,
      max_tokens: config?.max_tokens ?? 1024,
      n: 1,
      stop: [],
      response_format: config.response_format || { type: 'text' },
    };

    const url = `${this.getApiUrl()}/chat/completions`;

    let data,
      cached = false;

    try {
      ({ data, cached } = (await fetchWithCache(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.getApiKey()}`,
          },
          body: JSON.stringify(body),
          ...(signal && { signal }),
        },
        getRequestTimeoutMs(),
        'json',
        {
          bust: shouldBustProviderCache(context),
          canCacheResponse: (response) => typeof getCompletionContent(response) === 'string',
        },
      )) as unknown as { data: any; cached: boolean });
    } catch (err) {
      rethrowCallerAbort(err, signal);
      return {
        error: `API call error: ${String(err)}`,
      };
    }

    if (data?.error) {
      return {
        error: `API call error: ${data.error}`,
      };
    }

    const content = getCompletionContent(data);
    if (typeof content !== 'string') {
      return {
        error: `Malformed response data: ${JSON.stringify(data)}`,
      };
    }

    throwIfAborted(signal);
    return {
      output: content,
      tokenUsage: getTokenUsage(data, cached),
      cached,
      cost: calculateAI21Cost(
        this.modelName,
        config,
        data.usage?.prompt_tokens,
        data.usage?.completion_tokens,
      ),
    };
  }
}

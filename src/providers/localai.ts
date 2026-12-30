import { fetchWithCache } from '../cache';
import { getEnvFloat, parseEnvFloat } from '../envars';
import { resolveProviderEnv } from './env';
import {
  getRequestTimeoutMs,
  parseChatPrompt,
  shouldBustProviderCache,
  withResponseCacheMetadata,
} from './shared';

import type { EnvOverrides } from '../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderEmbeddingResponse,
  ProviderResponse,
} from '../types/index';

interface LocalAiCompletionOptions {
  apiBaseUrl?: string;
  temperature?: number;
}

class LocalAiGenericProvider implements ApiProvider {
  protected readonly operation?: string;
  modelName: string;
  apiBaseUrl: string;
  config: LocalAiCompletionOptions;
  env?: EnvOverrides;

  constructor(
    modelName: string,
    options: { config?: LocalAiCompletionOptions; id?: string; env?: EnvOverrides } = {},
  ) {
    const { id, config, env } = options;
    this.modelName = modelName;
    this.env = env;
    // Endpoints append `/chat/completions` etc., so a trailing slash would double it.
    this.apiBaseUrl = (
      config?.apiBaseUrl ||
      resolveProviderEnv(env, ['LOCALAI_BASE_URL'])?.value ||
      'http://localhost:8080/v1'
    ).replace(/\/+$/, '');
    this.config = config || {};
    this.id = id ? () => id : this.id;
  }

  // The endpoint can come from the environment, which the stored config does not contain.
  getFingerprintConfig() {
    return {
      ...this.config,
      modelName: this.modelName,
      operation: this.operation,
      apiBaseUrl: this.apiBaseUrl,
    };
  }

  id(): string {
    return `localai:${this.modelName}`;
  }

  toString(): string {
    return `[LocalAI Provider ${this.modelName}]`;
  }

  // @ts-ignore: Prompt is not used in this implementation
  async callApi(_prompt: string): Promise<ProviderResponse> {
    throw new Error('Not implemented');
  }
}

interface LocalAiChoice {
  message?: { content?: unknown };
  text?: unknown;
}

async function generate(
  provider: LocalAiGenericProvider,
  endpoint: 'chat/completions' | 'completions',
  prompt: string,
  context?: CallApiContextParams,
): Promise<ProviderResponse> {
  const chat = endpoint === 'chat/completions';
  const input = chat
    ? { messages: parseChatPrompt(prompt, [{ role: 'user', content: prompt }]) }
    : { prompt };
  const body = {
    model: provider.modelName,
    ...input,
    temperature:
      provider.config.temperature ??
      parseEnvFloat(provider.env?.LOCALAI_TEMPERATURE) ??
      getEnvFloat('LOCALAI_TEMPERATURE') ??
      0.7,
  };

  try {
    const { data, cached } = await fetchWithCache<{ choices: LocalAiChoice[] }>(
      `${provider.apiBaseUrl}/${endpoint}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      getRequestTimeoutMs(),
      'json',
      shouldBustProviderCache(context),
    );
    const choice = data?.choices?.[0];
    const output = chat ? choice?.message?.content : choice?.text;
    if (output === undefined || output === null) {
      return { error: `Malformed response data: ${JSON.stringify(data)}` };
    }
    return withResponseCacheMetadata({ output }, cached);
  } catch (err) {
    return { error: `API call error: ${String(err)}` };
  }
}

export class LocalAiChatProvider extends LocalAiGenericProvider {
  protected override readonly operation = 'chat';

  callApi(prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    return generate(this, 'chat/completions', prompt, context);
  }
}

export class LocalAiEmbeddingProvider extends LocalAiGenericProvider {
  readonly supportsEmbeddingCancellation = true;

  async callEmbeddingApi(
    text: string,
    _context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderEmbeddingResponse> {
    const body = {
      input: text,
      model: this.modelName,
    };
    let data;
    try {
      ({ data } = (await fetchWithCache(
        `${this.apiBaseUrl}/embeddings`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          ...(options?.abortSignal && { signal: options.abortSignal }),
        },
        getRequestTimeoutMs(),
      )) as unknown as any);
    } catch (err) {
      options?.abortSignal?.throwIfAborted();
      return {
        error: `API call error: ${String(err)}`,
      };
    }

    try {
      const embedding = data?.data?.[0]?.embedding;
      if (!embedding) {
        throw new Error('No embedding found in LocalAI embeddings API response');
      }
      return {
        embedding,
      };
    } catch (err) {
      return {
        error: `API response error: ${String(err)}: ${JSON.stringify(data)}`,
      };
    }
  }
}

export class LocalAiCompletionProvider extends LocalAiGenericProvider {
  protected override readonly operation = 'completion';

  callApi(prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    return generate(this, 'completions', prompt, context);
  }
}

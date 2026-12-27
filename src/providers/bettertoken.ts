import { getEnvString, getProviderEnvString } from '../envars';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { OpenAiCompletionProvider } from './openai/completion';
import { OpenAiEmbeddingProvider } from './openai/embedding';
import { OpenAiImageProvider } from './openai/image';

import type { EnvOverrides } from '../contracts/env';
import type { EnvVarKey } from '../envars';
import type { OpenAiCompletionOptions, OpenAiSharedOptions } from './openai/types';

const DEFAULT_BETTERTOKEN_BASE_URL = 'https://bettertoken.ai/v1';

/**
 * BetterToken Image Provider - extends OpenAI Image Provider for BetterToken's image generation models
 */
export class BetterTokenImageProvider extends OpenAiImageProvider {
  constructor(
    modelName: string,
    options: { config?: OpenAiSharedOptions; id?: string; env?: EnvOverrides } = {},
  ) {
    super(modelName, {
      ...options,
      config: {
        ...options.config,
        apiKeyEnvar: options.config?.apiKeyEnvar || 'BETTERTOKEN_API_KEY',
        apiBaseUrl: options.config?.apiBaseUrl || DEFAULT_BETTERTOKEN_BASE_URL,
      },
    });
  }

  getApiKey(): string | undefined {
    if (this.config?.apiKey !== undefined) {
      return this.config.apiKey;
    }
    const apiKeyEnvar = (this.config.apiKeyEnvar || 'BETTERTOKEN_API_KEY') as EnvVarKey;
    return getProviderEnvString(this.env, apiKeyEnvar) ?? getEnvString(apiKeyEnvar);
  }

  getApiUrlDefault(): string {
    return DEFAULT_BETTERTOKEN_BASE_URL;
  }
}

/**
 * Factory for creating BetterToken providers using OpenAI-compatible endpoints.
 */
export function createBetterTokenProvider(
  providerPath: string,
  options: { config?: OpenAiCompletionOptions; id?: string; env?: EnvOverrides } = {},
):
  | OpenAiChatCompletionProvider
  | OpenAiCompletionProvider
  | OpenAiEmbeddingProvider
  | BetterTokenImageProvider {
  const splits = providerPath.split(':');
  const type = splits[1];
  const modelName = splits.slice(2).join(':');

  const openaiOptions = {
    ...options,
    config: {
      ...(options.config || {}),
      apiBaseUrl: options.config?.apiBaseUrl || DEFAULT_BETTERTOKEN_BASE_URL,
      apiKeyEnvar: options.config?.apiKeyEnvar || 'BETTERTOKEN_API_KEY',
    },
  };

  if (type === 'chat') {
    return new OpenAiChatCompletionProvider(modelName, openaiOptions);
  } else if (type === 'completion') {
    return new OpenAiCompletionProvider(modelName, openaiOptions);
  } else if (type === 'embedding' || type === 'embeddings') {
    return new OpenAiEmbeddingProvider(modelName, openaiOptions);
  } else if (type === 'image') {
    return new BetterTokenImageProvider(modelName, openaiOptions);
  }

  // Default to chat provider when no type is specified
  const defaultModel = splits.slice(1).join(':');
  return new OpenAiChatCompletionProvider(defaultModel, openaiOptions);
}

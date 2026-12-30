import { resolveConfiguredApiKey } from './credentials';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { OpenAiCompletionProvider } from './openai/completion';
import { OpenAiEmbeddingProvider } from './openai/embedding';
import { OpenAiImageProvider } from './openai/image';

import type { OpenAiGenericProvider } from './openai';

const DEFAULT_BETTERTOKEN_BASE_URL = 'https://bettertoken.ai/v1';

type BetterTokenOptions = ConstructorParameters<typeof OpenAiGenericProvider>[1];
type BetterTokenProviderOptions = ConstructorParameters<typeof OpenAiCompletionProvider>[1];

function withBetterTokenDefaults(options: BetterTokenOptions = {}) {
  return {
    ...options,
    config: {
      ...options.config,
      apiBaseUrl: options.config?.apiBaseUrl || DEFAULT_BETTERTOKEN_BASE_URL,
      apiKeyEnvar: options.config?.apiKeyEnvar || 'BETTERTOKEN_API_KEY',
      // Do not forward an ambient OpenAI organization to the gateway.
      organization: options.config?.organization ?? '',
    },
  };
}

export class BetterTokenImageProvider extends OpenAiImageProvider {
  constructor(modelName: string, options: BetterTokenOptions = {}) {
    super(modelName, withBetterTokenDefaults(options));
  }

  getApiKey(): string | undefined {
    return resolveConfiguredApiKey(this);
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
  options: BetterTokenProviderOptions = {},
):
  | OpenAiChatCompletionProvider
  | OpenAiCompletionProvider
  | OpenAiEmbeddingProvider
  | BetterTokenImageProvider {
  const splits = providerPath.split(':');
  const type = splits[1];
  const modelName = splits.slice(2).join(':');

  if (type === 'image') {
    return new BetterTokenImageProvider(modelName, options);
  }

  const openaiOptions = withBetterTokenDefaults(options);
  if (type === 'chat') {
    return new OpenAiChatCompletionProvider(modelName, openaiOptions);
  } else if (type === 'completion') {
    return new OpenAiCompletionProvider(modelName, openaiOptions);
  } else if (type === 'embedding' || type === 'embeddings') {
    return new OpenAiEmbeddingProvider(modelName, openaiOptions);
  }

  // Default to chat provider when no type is specified
  const defaultModel = splits.slice(1).join(':');
  return new OpenAiChatCompletionProvider(defaultModel, openaiOptions);
}

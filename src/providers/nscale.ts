import { resolveProviderCreatorInput } from './creator';
import { resolveProviderApiKey } from './credentials';
import { createNscaleImageProvider } from './nscale/image';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { OpenAiCompletionProvider } from './openai/completion';
import { OpenAiEmbeddingProvider } from './openai/embedding';
import { CHAT_RESOLVED_OPTION_NAMES, splitLocalOptions } from './openai/localOptions';

import type { ApiProvider } from '../types/index';
import type { ProviderCreatorOptions } from './creator';
import type { OpenAiSharedOptions } from './openai/types';

function withNscaleCredentials(
  provider: OpenAiChatCompletionProvider | OpenAiCompletionProvider | OpenAiEmbeddingProvider,
): ApiProvider {
  return Object.assign(provider, {
    getApiKey(config: OpenAiSharedOptions = provider.config): string | undefined {
      return resolveProviderApiKey(config, provider.env, [
        'NSCALE_SERVICE_TOKEN',
        'NSCALE_API_KEY',
      ]);
    },
    getMissingApiKeyErrorMessage(config: OpenAiSharedOptions = provider.config): string {
      return `API key is not set. Set the ${config.apiKeyEnvar || 'NSCALE_SERVICE_TOKEN'} environment variable or add \`apiKey\` to the provider config.`;
    },
  });
}

/**
 * Creates an Nscale provider using OpenAI-compatible endpoints
 *
 * Nscale provides serverless AI inference with OpenAI-compatible API endpoints.
 * All parameters are automatically passed through to the Nscale API.
 *
 * Documentation: https://docs.nscale.com/
 */
export function createNscaleProvider(
  providerPath: string,
  options: ProviderCreatorOptions = {},
): ApiProvider {
  const providerOptions = resolveProviderCreatorInput(options);
  const splits = providerPath.split(':');

  const config = providerOptions.config || {};
  const type = splits[1];
  if (type === 'image') {
    return createNscaleImageProvider(providerPath, {
      config,
      id: providerOptions.id,
      env: providerOptions.env,
    });
  }

  const embedding = type === 'embedding' || type === 'embeddings';
  const chat = !embedding && type !== 'completion';
  const { localOptions, modelParameters } = splitLocalOptions(
    config,
    chat ? CHAT_RESOLVED_OPTION_NAMES : [],
  );
  const nscaleConfig = {
    ...providerOptions,
    config: {
      ...localOptions,
      apiBaseUrl: localOptions.apiBaseUrl || 'https://inference.api.nscale.com/v1',
      passthrough: { ...modelParameters, ...config.passthrough },
    },
  };

  // An unrecognized route segment is part of the default chat model name.
  const modelName = splits.slice(chat && type !== 'chat' ? 1 : 2).join(':');
  if (embedding) {
    return withNscaleCredentials(new OpenAiEmbeddingProvider(modelName, nscaleConfig));
  }
  if (chat) {
    return withNscaleCredentials(new OpenAiChatCompletionProvider(modelName, nscaleConfig));
  }
  return withNscaleCredentials(new OpenAiCompletionProvider(modelName, nscaleConfig));
}

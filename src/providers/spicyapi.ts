import { resolveProviderCreatorInput } from './creator';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { serializeProvider } from './serialization';

import type { ProviderCreatorOptions } from './creator';

const SPICYAPI_API_BASE = 'https://api.spicyapi.ai/v1';

type OpenAiChatProviderOptions = ConstructorParameters<typeof OpenAiChatCompletionProvider>[1];

export class SpicyApiProvider extends OpenAiChatCompletionProvider {
  constructor(modelName: string, providerOptions: OpenAiChatProviderOptions = {}) {
    super(modelName, {
      ...providerOptions,
      config: {
        ...providerOptions.config,
        apiBaseUrl: providerOptions.config?.apiBaseUrl || SPICYAPI_API_BASE,
        apiKeyEnvar: providerOptions.config?.apiKeyEnvar || 'SPICY_API_KEY',
      },
    });
  }

  id(): string {
    return `spicyapi:${this.modelName}`;
  }

  toString(): string {
    return `[SpicyAPI Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, 'spicyapi');
  }
}

export function createSpicyApiProvider(
  providerPath: string,
  options: ProviderCreatorOptions = {},
): SpicyApiProvider {
  const modelName = providerPath.split(':').slice(1).join(':');
  return new SpicyApiProvider(modelName, resolveProviderCreatorInput(options));
}

import { type EnvVarKey, getEnvString, getProviderEnvString } from '../envars';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { OpenAiImageProvider } from './openai/image';
import { serializeProvider } from './serialization';

import type { ApiProvider, ProviderOptions } from '../types/providers';

export const AINESTRA_DEFAULT_BASE_URL = 'https://api.ainestracloud.com/v1';

/**
 * Ainestra Cloud chat provider — OpenAI-compatible unified gateway (https://ainestracloud.com).
 *
 * Extends `OpenAiChatCompletionProvider` while isolating credentials and host routing from
 * generic `OPENAI_*` environment variables so users never accidentally leak an OpenAI key or
 * misroute requests to a separate OpenAI host.
 */
export class AinestraChatProvider extends OpenAiChatCompletionProvider {
  constructor(modelName: string, providerOptions: ProviderOptions = {}) {
    super(modelName, {
      ...providerOptions,
      config: {
        ...providerOptions.config,
        apiBaseUrl: providerOptions.config?.apiBaseUrl || AINESTRA_DEFAULT_BASE_URL,
        apiKeyEnvar: providerOptions.config?.apiKeyEnvar || 'AINESTRA_API_KEY',
      },
    });
  }

  id(): string {
    return `ainestra:${this.modelName}`;
  }

  toString(): string {
    return `[Ainestra Cloud Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, 'ainestra');
  }

  getApiKey(): string | undefined {
    const envar = this.config?.apiKeyEnvar || 'AINESTRA_API_KEY';
    return (
      this.config.apiKey ||
      getProviderEnvString(this.env, envar) ||
      getEnvString(envar as EnvVarKey)
    );
  }

  protected getMissingApiKeyErrorMessage(): string {
    return `API key is not set. Set the ${this.config.apiKeyEnvar || 'AINESTRA_API_KEY'} environment variable or add \`apiKey\` to the provider config.`;
  }

  getApiUrl(): string {
    return this.config.apiBaseUrl || AINESTRA_DEFAULT_BASE_URL;
  }

  getApiUrlDefault(): string {
    return AINESTRA_DEFAULT_BASE_URL;
  }

  protected getGenAISystem(): string {
    return 'ainestra';
  }
}

/**
 * Ainestra Cloud image provider — OpenAI-compatible Images API (`/v1/images/generations`).
 */
export class AinestraImageProvider extends OpenAiImageProvider {
  constructor(modelName: string, providerOptions: ProviderOptions = {}) {
    super(modelName, {
      ...providerOptions,
      config: {
        ...providerOptions.config,
        apiBaseUrl: providerOptions.config?.apiBaseUrl || AINESTRA_DEFAULT_BASE_URL,
        apiKeyEnvar: providerOptions.config?.apiKeyEnvar || 'AINESTRA_API_KEY',
      },
    });
  }

  id(): string {
    return `ainestra:image:${this.modelName}`;
  }

  toString(): string {
    return `[Ainestra Cloud Image Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, 'ainestra');
  }

  getApiKey(): string | undefined {
    const envar = this.config?.apiKeyEnvar || 'AINESTRA_API_KEY';
    return (
      this.config.apiKey ||
      getProviderEnvString(this.env, envar) ||
      getEnvString(envar as EnvVarKey)
    );
  }

  getApiUrl(): string {
    return this.config.apiBaseUrl || AINESTRA_DEFAULT_BASE_URL;
  }

  getApiUrlDefault(): string {
    return AINESTRA_DEFAULT_BASE_URL;
  }
}

/**
 * Factory for Ainestra Cloud providers:
 *   - `ainestra:<model>` (defaults to chat completions)
 *   - `ainestra:chat:<model>`
 *   - `ainestra:image:<model>`
 */
export function createAinestraProvider(
  providerPath: string,
  options: {
    config?: ProviderOptions;
    id?: string;
    env?: Record<string, string | undefined>;
  } = {},
): ApiProvider {
  const splits = providerPath.split(':');
  const firstSegment = splits[1];

  const providerOptions: ProviderOptions = options.config ? { ...options.config } : {};
  if (options.env && !providerOptions.env) {
    providerOptions.env = options.env as ProviderOptions['env'];
  }
  if (options.id && !providerOptions.id) {
    providerOptions.id = options.id;
  }

  if (firstSegment === 'chat' && splits.length >= 3) {
    const modelName = splits.slice(2).join(':');
    return new AinestraChatProvider(modelName, providerOptions);
  }

  if (firstSegment === 'image' && splits.length >= 3) {
    const modelName = splits.slice(2).join(':');
    return new AinestraImageProvider(modelName, providerOptions);
  }

  const modelName = splits.slice(1).join(':');
  return new AinestraChatProvider(modelName, providerOptions);
}

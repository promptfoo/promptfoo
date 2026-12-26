import { type EnvVarKey, getEnvString, getProviderEnvString } from '../envars';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { serializeProvider } from './serialization';

import type { ApiProvider, ProviderOptions } from '../types/providers';

const DEFAULT_API_BASE_URL = 'https://api.martllm.com/v1';
const DEFAULT_API_KEY_ENVAR = 'MARTLLM_API_KEY';

/**
 * MartLLM provider — OpenAI-compatible API marketplace (https://martllm.com).
 *
 * Thin overrides on top of OpenAiChatCompletionProvider: default base URL and
 * MARTLLM_API_KEY, no fallback to OPENAI_API_KEY, and no OPENAI_API_HOST
 * rerouting so traffic reaches api.martllm.com.
 */
export class MartLLMProvider extends OpenAiChatCompletionProvider {
  constructor(modelName: string, providerOptions: ProviderOptions) {
    super(modelName, {
      ...providerOptions,
      config: {
        ...providerOptions.config,
        apiBaseUrl: providerOptions.config?.apiBaseUrl || DEFAULT_API_BASE_URL,
        apiKeyEnvar: providerOptions.config?.apiKeyEnvar || DEFAULT_API_KEY_ENVAR,
        headers: {
          'HTTP-Referer': 'https://promptfoo.dev/',
          'X-Title': 'promptfoo',
          ...providerOptions.config?.headers,
        },
      },
    });
  }

  id(): string {
    return `martllm:${this.modelName}`;
  }

  toString(): string {
    return `[MartLLM Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, 'martllm');
  }

  getApiKey(): string | undefined {
    const envar = this.config?.apiKeyEnvar || DEFAULT_API_KEY_ENVAR;
    return (
      this.config.apiKey ||
      getProviderEnvString(this.env, envar) ||
      getEnvString(envar as EnvVarKey)
    );
  }

  protected getMissingApiKeyErrorMessage(): string {
    return `API key is not set. Set the ${this.config.apiKeyEnvar || DEFAULT_API_KEY_ENVAR} environment variable or add \`apiKey\` to the provider config.`;
  }

  getApiUrl(): string {
    return this.config.apiBaseUrl || DEFAULT_API_BASE_URL;
  }

  protected getGenAISystem(): string {
    return 'martllm';
  }
}

export function createMartLLMProvider(
  providerPath: string,
  options: {
    config?: ProviderOptions;
    id?: string;
    env?: Record<string, string | undefined>;
  } = {},
): ApiProvider {
  const splits = providerPath.split(':');
  const modelName = splits.slice(1).join(':');

  const providerOptions: ProviderOptions = options.config ? { ...options.config } : {};
  if (options.env && !providerOptions.env) {
    providerOptions.env = options.env as ProviderOptions['env'];
  }
  if (options.id && !providerOptions.id) {
    providerOptions.id = options.id;
  }

  return new MartLLMProvider(modelName, providerOptions);
}

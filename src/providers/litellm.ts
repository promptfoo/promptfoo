import {
  getProviderCallExecutionContext,
  withTargetProviderCall,
} from '../scheduler/providerCallExecutionContext';
import { resolveProviderCreatorInput } from './creator';
import { resolveProviderEnv } from './env';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { OpenAiCompletionProvider } from './openai/completion';
import { OpenAiEmbeddingProvider } from './openai/embedding';
import { hasOpenAiGatewayCredentials } from './openai/util';

import type {
  ApiEmbeddingProvider,
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderEmbeddingResponse,
  ProviderOptions,
  ProviderResponse,
} from '../types/providers';
import type { ProviderCreatorOptions } from './creator';
import type { OpenAiCompletionOptions } from './openai/types';

type LiteLLMCompletionOptions = OpenAiCompletionOptions;

/**
 * Base class for LiteLLM providers that maintains LiteLLM identity
 */
abstract class LiteLLMProviderWrapper implements ApiProvider {
  protected provider:
    | OpenAiChatCompletionProvider
    | OpenAiCompletionProvider
    | OpenAiEmbeddingProvider;
  protected providerType: string;

  constructor(provider: LiteLLMProviderWrapper['provider'], providerType: string, id?: string) {
    this.provider = provider;
    this.providerType = providerType;
    if (id !== undefined) {
      this.id = () => id;
    }
  }

  get modelName(): string {
    return this.provider.modelName;
  }

  get config(): any {
    return this.provider.config;
  }

  id(): string {
    const typePrefix = this.providerType === 'chat' ? '' : `:${this.providerType}`;
    return `litellm${typePrefix}:${this.modelName}`;
  }

  toString(): string {
    const typeStr = this.providerType === 'chat' ? '' : ` ${this.providerType}`;
    return `[LiteLLM Provider${typeStr} ${this.modelName}]`;
  }

  toJSON() {
    return {
      provider: 'litellm',
      model: this.modelName,
      type: this.providerType,
      config: {
        ...this.config,
        ...(this.getApiKey && this.getApiKey() && { apiKey: undefined }),
      },
    };
  }

  // Delegate all other methods to the wrapped provider
  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const headers =
      this.providerType === 'chat'
        ? (context?.prompt?.config?.headers ?? this.config.headers)
        : this.config.headers;
    const call = () => this.provider.callApi(prompt, context, options);
    // Forward only this target invocation through the transparent adapter.
    const response = await (getProviderCallExecutionContext()?.targetProvider === this
      ? withTargetProviderCall(this.provider, call)
      : call());
    return this.withAuthHint(response, headers);
  }

  protected withAuthHint<T extends { error?: string }>(
    response: T,
    headers: Record<string, string> | undefined = this.config.headers,
  ): T {
    if (
      !response.error ||
      this.getApiKey?.() ||
      hasOpenAiGatewayCredentials(headers, this.provider.getApiUrl()) ||
      !/\b(?:401|unauthorized|authentication error|auth_error|invalid_api_key)\b/i.test(
        response.error.split('\n', 1)[0],
      )
    ) {
      return response;
    }

    return {
      ...response,
      error: `${response.error}\nNo LiteLLM API key was configured. Set LITELLM_API_KEY or the provider's apiKey or apiKeyEnvar. OPENAI_API_KEY is not used by default.`,
    };
  }

  getApiKey?: () => string | undefined;
}

/**
 * LiteLLM Chat Provider
 */
class LiteLLMChatProvider extends LiteLLMProviderWrapper {
  constructor(modelName: string, options: ProviderOptions) {
    const provider = new OpenAiChatCompletionProvider(modelName, {
      ...options,
      bridgesGpt62ChatTools: true,
    });
    super(provider, 'chat', options.id);
    // Bind getApiKey if it exists
    if (provider.getApiKey) {
      this.getApiKey = provider.getApiKey.bind(provider);
    }
  }
}

/**
 * LiteLLM Completion Provider
 */
class LiteLLMCompletionProvider extends LiteLLMProviderWrapper {
  constructor(modelName: string, options: ProviderOptions) {
    const provider = new OpenAiCompletionProvider(modelName, options);
    super(provider, 'completion', options.id);
    if (provider.getApiKey) {
      this.getApiKey = provider.getApiKey.bind(provider);
    }
  }
}

/**
 * LiteLLM Embedding Provider
 */
class LiteLLMEmbeddingProvider extends LiteLLMProviderWrapper implements ApiEmbeddingProvider {
  readonly supportsEmbeddingCancellation = true;

  private embeddingProvider: OpenAiEmbeddingProvider;

  constructor(modelName: string, options: ProviderOptions) {
    const provider = new OpenAiEmbeddingProvider(modelName, options);
    super(provider, 'embedding', options.id);
    this.embeddingProvider = provider;
    if (provider.getApiKey) {
      this.getApiKey = provider.getApiKey.bind(provider);
    }
  }

  async callEmbeddingApi(
    text: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderEmbeddingResponse> {
    return this.withAuthHint(await this.embeddingProvider.callEmbeddingApi(text, context, options));
  }
}

// For backward compatibility, export the chat provider as LiteLLMProvider
export class LiteLLMProvider extends LiteLLMChatProvider {}

/**
 * Creates a LiteLLM provider using OpenAI-compatible endpoints
 *
 * LiteLLM supports chat, completion, and embedding models through its proxy server.
 * All parameters are automatically passed through to the LiteLLM API.
 *
 * @example
 * // Chat model (default)
 * createLiteLLMProvider('litellm:gpt-4')
 * createLiteLLMProvider('litellm:chat:gpt-4')
 *
 * // Completion model
 * createLiteLLMProvider('litellm:completion:gpt-3.5-turbo-instruct')
 *
 * // Embedding model
 * createLiteLLMProvider('litellm:embedding:text-embedding-3-large')
 */
export function createLiteLLMProvider(
  providerPath: string,
  options: ProviderCreatorOptions = {},
): ApiProvider {
  const providerOptions = resolveProviderCreatorInput({
    ...options,
    id: options.config?.id ?? options.id,
  });
  const splits = providerPath.split(':');
  const providerType = splits[1];

  // Extract model name based on provider type
  const modelName = ['chat', 'completion', 'embedding', 'embeddings'].includes(providerType)
    ? splits.slice(2).join(':')
    : splits.slice(1).join(':');

  // Prepare LiteLLM-specific configuration
  const config = providerOptions.config || {};

  // Resolve apiBaseUrl: config > provider env > context env > process env > default
  const resolvedApiBaseUrl =
    config.apiBaseUrl ||
    resolveProviderEnv(providerOptions.env, ['LITELLM_API_BASE'])?.value ||
    'http://0.0.0.0:4000';

  // Build the config object with proper defaults
  // omitDefaults: true ensures temperature/max_tokens are not sent unless explicitly
  // configured, allowing the LiteLLM proxy to apply its own model-specific defaults.
  const mergedConfig: LiteLLMCompletionOptions = {
    apiKeyEnvar: 'LITELLM_API_KEY',
    apiKeyRequired: false,
    apiBaseUrl: resolvedApiBaseUrl,
    omitDefaults: true,
  };

  // Merge configs, with explicit config values taking precedence
  // Only override properties that are actually defined and not null in config
  Object.keys(config).forEach((key) => {
    if (config[key] !== undefined && config[key] !== null) {
      (mergedConfig as any)[key] = config[key];
    }
  });

  // Construct the provider options
  const litellmConfig: ProviderOptions = {
    ...providerOptions,
    config: mergedConfig,
  };

  // Create the appropriate provider based on type
  switch (providerType) {
    case 'completion':
      return new LiteLLMCompletionProvider(modelName, litellmConfig);

    case 'embedding':
    case 'embeddings':
      return new LiteLLMEmbeddingProvider(modelName, litellmConfig);

    default:
      // Default to chat for backward compatibility (e.g., 'litellm:gpt-4')
      return new LiteLLMProvider(modelName, litellmConfig);
  }
}

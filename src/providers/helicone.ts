import { resolveProviderApiKey } from './credentials';
import { OpenAiChatCompletionProvider } from './openai/chat';

import type { ProviderOptions } from '../types/index';
import type { OpenAiCompletionOptions } from './openai/types';

export interface HeliconeGatewayOptions extends OpenAiCompletionOptions {
  /** Base URL for the Helicone AI Gateway instance (defaults to http://localhost:8080) */
  baseUrl?: string;
  /** Router name for custom routing (optional, uses /ai endpoint if not specified) */
  router?: string;
  /** Model name in provider/model format (e.g., openai/gpt-6.1-terra, anthropic/claude-sonnet-5) */
  model?: string;
}

/**
 * Helicone AI Gateway provider
 * Routes requests through a self-hosted Helicone AI Gateway instance
 * Uses OpenAI-compatible interface with automatic provider routing
 */
export class HeliconeGatewayProvider extends OpenAiChatCompletionProvider {
  private heliconeConfig: HeliconeGatewayOptions;

  constructor(
    modelName: string,
    options: ProviderOptions & { config?: HeliconeGatewayOptions } = {},
  ) {
    const config = options.config || {};

    // Default base URL to localhost Helicone AI Gateway
    const baseUrl = config.baseUrl || 'http://localhost:8080';

    // Determine endpoint based on router configuration
    let apiBaseUrl: string;
    if (config.router) {
      apiBaseUrl = `${baseUrl}/router/${config.router}`;
    } else {
      apiBaseUrl = `${baseUrl}/ai`;
    }

    // Use the model from config or the provided modelName
    const model = config.model || modelName;

    // Create the modified config for OpenAI provider
    const openAiConfig: OpenAiCompletionOptions = {
      ...config,
      apiBaseUrl,
    };

    // Call parent constructor with the model and modified config
    super(model, {
      ...options,
      config: openAiConfig,
    });

    // Store the original Helicone config after super() call
    this.heliconeConfig = config;
  }

  getApiKey(): string | undefined {
    const key = resolveProviderApiKey(this.config, this.env, ['HELICONE_API_KEY']);
    // A configured credential name must not silently select another credential
    // or the unauthenticated gateway placeholder.
    return key ?? (this.config.apiKeyEnvar ? undefined : 'placeholder-api-key');
  }

  id(): string {
    const router = this.heliconeConfig.router ? `:${this.heliconeConfig.router}` : '';
    return `helicone-gateway${router}:${this.modelName}`;
  }

  toString(): string {
    const baseUrl =
      this.config.apiBaseUrl || this.heliconeConfig.baseUrl || 'http://localhost:8080';
    return `[Helicone AI Gateway ${baseUrl}]`;
  }
}

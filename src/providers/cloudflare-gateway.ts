/**
 * Cloudflare AI Gateway Provider
 *
 * Routes requests to AI providers (OpenAI, Anthropic, etc.) through Cloudflare AI Gateway.
 * Provides caching, rate limiting, analytics, and cost tracking.
 *
 * Gateway URL format: https://gateway.ai.cloudflare.com/v1/{account_id}/{gateway_id}/{provider}
 *
 * Usage:
 *   cloudflare-gateway:openai:gpt-4o
 *   cloudflare-gateway:anthropic:claude-sonnet-5
 *   cloudflare-gateway:groq:llama-3.3-70b-versatile
 *
 * @see https://developers.cloudflare.com/ai-gateway/
 */
import { getEnvString, getProviderEnvString } from '../envars';
import logger from '../logger';
import invariant from '../util/invariant';
import { buildIsolatedAnthropicClientOptions } from './anthropic/generic';
import { AnthropicMessagesProvider } from './anthropic/messages';
import { resolveProviderApiKey } from './credentials';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { splitCredentialHeaders } from './providerLogging';
import type { ClientOptions } from '@anthropic-ai/sdk';

import type { EnvOverrides } from '../types/env';
import type { ApiProvider, ProviderOptions } from '../types/index';
import type { AnthropicMessageOptions } from './anthropic/types';
import type { OpenAiCompletionOptions, OpenAiSharedOptions } from './openai/types';

// Cloudflare AI Gateway base URL
const CLOUDFLARE_GATEWAY_BASE_URL = 'https://gateway.ai.cloudflare.com/v1';

/**
 * Configuration for Cloudflare AI Gateway providers
 */
interface CloudflareGatewaySettings {
  /** Cloudflare account ID */
  accountId?: string;
  /** Environment variable name for account ID (default: CLOUDFLARE_ACCOUNT_ID) */
  accountIdEnvar?: string;
  /** AI Gateway ID */
  gatewayId?: string;
  /** Environment variable name for gateway ID (default: CLOUDFLARE_GATEWAY_ID) */
  gatewayIdEnvar?: string;
  /** Optional Cloudflare AI Gateway authentication token for authenticated gateways */
  cfAigToken?: string;
  /** Environment variable name for cf-aig-authorization token (default: CF_AIG_TOKEN) */
  cfAigTokenEnvar?: string;

  // Azure OpenAI specific options
  /** Azure OpenAI resource name (required for azure-openai provider) */
  resourceName?: string;
  /** Azure OpenAI deployment name (required for azure-openai provider) */
  deploymentName?: string;
  /** Azure OpenAI API version (default: 2024-12-01-preview) */
  apiVersion?: string;
}

export type CloudflareGatewayConfig<T = OpenAiCompletionOptions> = T & CloudflareGatewaySettings;
export type CloudflareGatewayProviderOptions<T = OpenAiCompletionOptions> = ProviderOptions<
  CloudflareGatewayConfig<T>
>;

/**
 * Supported provider configurations for Cloudflare AI Gateway
 *
 * Note: Some providers have special URL requirements:
 * - azure-openai: Requires resourceName and deploymentName in config
 * - workers-ai: Model name is appended to URL path
 *
 * AWS Bedrock is NOT supported because it requires AWS request signing
 * which is incompatible with the gateway proxy approach.
 */
const PROVIDER_API_KEYS: Record<string, string> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  groq: 'GROQ_API_KEY',
  'perplexity-ai': 'PERPLEXITY_API_KEY',
  'google-ai-studio': 'GOOGLE_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  cohere: 'COHERE_API_KEY',
  'azure-openai': 'AZURE_OPENAI_API_KEY',
  'workers-ai': 'CLOUDFLARE_API_KEY',
  huggingface: 'HUGGINGFACE_API_KEY',
  replicate: 'REPLICATE_API_KEY',
  grok: 'XAI_API_KEY',
};

function getGatewayEnv(
  env: EnvOverrides | undefined,
  name: string,
  override?: string,
  label?: string,
): string | undefined {
  const read = (key: string) => getProviderEnvString(env, key) ?? getEnvString(key);
  const value = override ? read(override) : undefined;
  if (override && value === undefined && label) {
    logger.warn(
      `[CloudflareGateway] Custom ${label} environment variable '${override}' is not set. Falling back to ${name}.`,
    );
  }
  return value ?? read(name);
}

/**
 * Build the Cloudflare AI Gateway URL for a specific provider
 *
 * Most providers use: https://gateway.ai.cloudflare.com/v1/{account_id}/{gateway_id}/{provider}
 * Azure OpenAI uses: https://gateway.ai.cloudflare.com/v1/{account_id}/{gateway_id}/azure-openai/{resource_name}/{deployment_name}
 * Workers AI uses: https://gateway.ai.cloudflare.com/v1/{account_id}/{gateway_id}/workers-ai/{model_id}
 */
function buildGatewayUrl(
  accountId: string,
  gatewayId: string,
  provider: string,
  config: CloudflareGatewaySettings,
  modelName: string,
): string {
  const baseUrl = `${CLOUDFLARE_GATEWAY_BASE_URL}/${accountId}/${gatewayId}`;

  if (provider === 'azure-openai') {
    const { resourceName, deploymentName } = config;

    invariant(
      resourceName,
      'Azure OpenAI requires resourceName in config. Example: cloudflare-gateway:azure-openai:gpt-4 with config.resourceName set',
    );
    invariant(
      deploymentName,
      'Azure OpenAI requires deploymentName in config. Example: cloudflare-gateway:azure-openai:gpt-4 with config.deploymentName set',
    );

    const version = config.apiVersion || '2024-12-01-preview';
    return `${baseUrl}/azure-openai/${resourceName}/${deploymentName}?api-version=${version}`;
  }

  // Mistral's native gateway proxy retains the upstream /v1 path.
  if (provider === 'mistral') {
    return `${baseUrl}/mistral/v1`;
  }

  if (provider === 'workers-ai') {
    invariant(modelName, 'Workers AI requires a model name (e.g., @cf/meta/llama-3.1-8b-instruct)');
    return `${baseUrl}/workers-ai/${modelName}`;
  }

  return `${baseUrl}/${provider}`;
}

/** Build the proxy URL and headers while passing model settings to the native adapter. */
function buildGatewayConfig<
  T extends CloudflareGatewaySettings &
    Pick<OpenAiCompletionOptions, 'headers' | 'apiKey' | 'apiKeyEnvar' | 'apiHost'>,
>(provider: string, model: string, config: T, env?: EnvOverrides) {
  const {
    apiHost: _apiHost,
    accountId,
    accountIdEnvar,
    gatewayId,
    gatewayIdEnvar,
    cfAigToken,
    cfAigTokenEnvar,
    resourceName: _resourceName,
    deploymentName: _deploymentName,
    apiVersion: _apiVersion,
    ...modelConfig
  } = config;
  const account =
    accountId || getGatewayEnv(env, 'CLOUDFLARE_ACCOUNT_ID', accountIdEnvar, 'account ID');
  invariant(
    account,
    'Cloudflare account ID required. Supply it via config accountId or accountIdEnvar, or the CLOUDFLARE_ACCOUNT_ID environment variable',
  );
  const gateway =
    gatewayId || getGatewayEnv(env, 'CLOUDFLARE_GATEWAY_ID', gatewayIdEnvar, 'gateway ID');
  invariant(
    gateway,
    'Cloudflare AI Gateway ID required. Supply it via config gatewayId or gatewayIdEnvar, or the CLOUDFLARE_GATEWAY_ID environment variable',
  );

  const apiBaseUrl = buildGatewayUrl(account, gateway, provider, config, model);
  const token = cfAigToken || getGatewayEnv(env, 'CF_AIG_TOKEN', cfAigTokenEnvar);
  const headers = { ...config.headers };
  if (token) {
    headers['cf-aig-authorization'] = `Bearer ${token}`;
  }
  const apiKeyEnvar = config.apiKeyEnvar || PROVIDER_API_KEYS[provider];
  let auth: Pick<
    OpenAiSharedOptions,
    'apiKey' | 'apiKeyEnvar' | 'apiKeyRequired' | 'useDefaultApiKey'
  > = { apiKeyEnvar };
  if (provider === 'azure-openai') {
    const key = resolveProviderApiKey(config, env, [apiKeyEnvar]);
    invariant(
      key,
      'Azure OpenAI API key is required. Set the AZURE_OPENAI_API_KEY environment variable or add apiKey to the provider config.',
    );
    // Azure authenticates using the api-key header; the Chat transport can skip its bearer key.
    headers['api-key'] = key;
    auth = {
      apiKey: undefined,
      apiKeyEnvar: undefined,
      apiKeyRequired: false,
      useDefaultApiKey: false,
    };
  }

  logger.debug(`[CloudflareGateway] Configured ${provider}:${model}`, {
    gatewayUrl: apiBaseUrl,
    hasApiKey: !!config.apiKey,
    hasCfAigToken: !!token,
  });
  const { credentials, publicHeaders } = splitCredentialHeaders(headers);
  return {
    credentials,
    config: {
      ...modelConfig,
      apiBaseUrl,
      ...auth,
      headers: Object.keys(publicHeaders).length ? publicHeaders : undefined,
    },
  };
}

function serializeGatewayProvider<T extends { apiKey?: string }>(
  underlyingProvider: string,
  model: string,
  config: T,
) {
  return {
    provider: 'cloudflare-gateway',
    underlyingProvider,
    model,
    config: { ...config, apiKey: undefined },
  };
}

/**
 * Cloudflare AI Gateway provider for OpenAI-compatible APIs
 *
 * Routes requests to OpenAI, Groq, Perplexity, Mistral, etc. through Cloudflare AI Gateway
 */
export class CloudflareGatewayOpenAiProvider extends OpenAiChatCompletionProvider {
  readonly #credentialHeaders: Record<string, string>;
  private underlyingProvider: string;

  protected override getGenAISystem(): string {
    return this.underlyingProvider;
  }

  constructor(
    underlyingProvider: string,
    modelName: string,
    providerOptions: CloudflareGatewayProviderOptions,
  ) {
    const { config, credentials } = buildGatewayConfig(
      underlyingProvider,
      modelName,
      providerOptions.config ?? {},
      providerOptions.env,
    );
    super(modelName, { ...providerOptions, config });
    this.underlyingProvider = underlyingProvider;
    this.#credentialHeaders = credentials;
  }

  override getOpenAiRequestHeaders(headers?: Record<string, string>, config?: OpenAiSharedOptions) {
    return { ...this.#credentialHeaders, ...super.getOpenAiRequestHeaders(headers, config) };
  }

  id(): string {
    return `cloudflare-gateway:${this.underlyingProvider}:${this.modelName}`;
  }

  toString(): string {
    return `[Cloudflare AI Gateway ${this.underlyingProvider} Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeGatewayProvider(this.underlyingProvider, this.modelName, this.config);
  }
}

/**
 * Cloudflare AI Gateway provider for Anthropic
 *
 * Routes requests to Anthropic through Cloudflare AI Gateway
 */
export class CloudflareGatewayAnthropicProvider extends AnthropicMessagesProvider {
  static override readonly SUPPORTS_CLAUDE_CODE_OAUTH: boolean = false;
  readonly #credentialHeaders: Record<string, string>;

  constructor(
    modelName: string,
    providerOptions: CloudflareGatewayProviderOptions<AnthropicMessageOptions>,
  ) {
    const { config, credentials } = buildGatewayConfig(
      'anthropic',
      modelName,
      providerOptions.config ?? {},
      providerOptions.env,
    );
    super(modelName, { ...providerOptions, config });
    this.#credentialHeaders = credentials;
  }

  protected override sanitizeRequestHeaders(headers: Record<string, string>) {
    return { ...this.#credentialHeaders, ...headers };
  }

  protected override buildAnthropicClientOptions(options: ClientOptions): ClientOptions {
    return buildIsolatedAnthropicClientOptions(options, this.env, this.apiKey);
  }

  protected override hasCustomHeaders(): boolean {
    return Object.keys(this.#credentialHeaders).length > 0;
  }

  protected override allowsClaudeGenerationFallback(): boolean {
    // The dedicated Anthropic gateway forwards canonical model IDs to Anthropic unchanged.
    return true;
  }

  id(): string {
    return `cloudflare-gateway:anthropic:${this.modelName}`;
  }

  toString(): string {
    return `[Cloudflare AI Gateway Anthropic Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeGatewayProvider('anthropic', this.modelName, this.config);
  }
}

/**
 * Create a Cloudflare AI Gateway provider from a provider path
 *
 * @param providerPath - Provider path in format cloudflare-gateway:{provider}:{model}
 * @param options - Provider options including config and environment
 * @returns Configured provider instance
 *
 * @example
 * ```yaml
 * providers:
 *   - id: cloudflare-gateway:openai:gpt-4o
 *     config:
 *       accountId: ${CLOUDFLARE_ACCOUNT_ID}
 *       gatewayId: ${CLOUDFLARE_GATEWAY_ID}
 *       temperature: 0.7
 * ```
 */
export function createCloudflareGatewayProvider(
  providerPath: string,
  options?: CloudflareGatewayProviderOptions<AnthropicMessageOptions | OpenAiCompletionOptions>,
): ApiProvider;
export function createCloudflareGatewayProvider(
  providerPath: string,
  options: ProviderOptions = {},
): ApiProvider {
  // Parse: cloudflare-gateway:openai:gpt-4o
  const splits = providerPath.split(':');

  if (splits.length < 3) {
    throw new Error(
      `Invalid cloudflare-gateway provider path: "${providerPath}". ` +
        'Expected format: cloudflare-gateway:{provider}:{model} ' +
        '(e.g., cloudflare-gateway:openai:gpt-4o)',
    );
  }

  const underlyingProvider = splits[1];
  const modelName = splits.slice(2).join(':');

  invariant(modelName, 'Model name is required for cloudflare-gateway provider');

  if (!Object.prototype.hasOwnProperty.call(PROVIDER_API_KEYS, underlyingProvider)) {
    throw new Error(
      `Unsupported Cloudflare AI Gateway provider: "${underlyingProvider}". ` +
        `Supported providers: ${Object.keys(PROVIDER_API_KEYS).join(', ')}`,
    );
  }

  // Route to appropriate provider class based on API type
  if (underlyingProvider === 'anthropic') {
    return new CloudflareGatewayAnthropicProvider(modelName, options);
  }

  // All other providers use OpenAI-compatible API through the gateway
  return new CloudflareGatewayOpenAiProvider(underlyingProvider, modelName, options);
}

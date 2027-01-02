import { getEnvString } from '../../envars';
import { resolveProviderApiKey } from '../credentials';
import { resolveProviderEnv } from '../env';
import { isOpenAiGpt5Model, isOpenAiReasoningModel } from './routing';

import type { EnvOverrides } from '../../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';
import type { FetchOptions } from '../../util/fetch/types';
import type { ResponseProcessingOptions } from '../responses/types';
import type { OpenAiSharedOptions } from './types';

export const OPENAI_ORIGINATOR_HEADER = 'X-OpenAI-Originator';
export const OPENAI_ORGANIZATION_HEADER = 'OpenAI-Organization';
export const DEFAULT_OPENAI_ORIGINATOR = 'promptfoo';

export type OpenAiRequestAuthentication = FetchOptions['getAuthHeaders'];

/**
 * Whether `customHeaders` contains a case-insensitive override for `headerName`.
 * A differently-cased duplicate would otherwise survive an object spread and be
 * sent as two header values, so callers use this to suppress the default they
 * would otherwise inject (or the SDK option that produces the same header).
 */
export function hasHeaderOverride(
  customHeaders: Record<string, string> | undefined,
  headerName: string,
): boolean {
  const target = headerName.toLowerCase();
  return Object.keys(customHeaders ?? {}).some((key) => key.toLowerCase() === target);
}

export function resolveOpenAiApiUrl(
  config: OpenAiSharedOptions = {},
  env?: EnvOverrides,
  defaultUrl = 'https://api.openai.com/v1',
): string {
  if (config.apiHost) {
    return `https://${config.apiHost}/v1`;
  }
  if (config.apiBaseUrl) {
    return config.apiBaseUrl;
  }
  const endpoint = resolveProviderEnv(env, [
    'OPENAI_API_HOST',
    'OPENAI_API_BASE_URL',
    'OPENAI_BASE_URL',
  ]);
  return endpoint
    ? endpoint.name === 'OPENAI_API_HOST'
      ? `https://${endpoint.value}/v1`
      : endpoint.value
    : defaultUrl;
}

export class OpenAiGenericProvider implements ApiProvider {
  modelName: string;

  config: OpenAiSharedOptions;
  env?: EnvOverrides;

  constructor(
    modelName: string,
    options: { config?: OpenAiSharedOptions; id?: string; env?: EnvOverrides } = {},
  ) {
    const { config, id, env } = options;
    this.env = env;
    this.modelName = modelName;
    this.config = config ? { ...config } : {};
    this.id = id ? () => id : this.id;
  }

  protected getResponseProcessingOptions(
    _model: string,
    _data: unknown,
  ): ResponseProcessingOptions {
    return {};
  }

  /** API operation for adapters that share a provider ID. */
  protected getFingerprintOperation(): string | undefined {
    return undefined;
  }

  /** Custom headers for one row. Most adapters let the row config replace the provider headers. */
  protected getRowHeaders(promptConfig?: OpenAiSharedOptions): OpenAiSharedOptions['headers'] {
    return { ...this.config, ...promptConfig }.headers;
  }

  /** Settings that a request takes from the environment, because the config leaves them out. */
  protected getEnvironmentSettings(
    _promptConfig?: OpenAiSharedOptions,
  ): Record<string, unknown> | undefined {
    return undefined;
  }

  getFingerprintConfig(context?: { promptConfig?: OpenAiSharedOptions }) {
    // Resolve target settings with request precedence. Never include the environment itself.
    const apiBaseUrl = this.getApiUrl();
    const headers = this.getRowHeaders(context?.promptConfig);
    const organization = hasHeaderOverride(headers, OPENAI_ORGANIZATION_HEADER)
      ? undefined
      : this.getOrganization();
    return {
      ...this.config,
      modelName: this.modelName,
      operation: this.getFingerprintOperation(),
      ...(apiBaseUrl !== this.getApiUrlDefault() && { apiBaseUrl }),
      ...(organization && { organization }),
      ...this.getEnvironmentSettings(context?.promptConfig),
    };
  }

  id(): string {
    return this.config.apiHost || this.config.apiBaseUrl
      ? this.modelName
      : `openai:${this.modelName}`;
  }

  /** Keep the actual backend separate from a customer-configured provider label. */
  protected getGenAISystem(): string {
    const providerPrototype = Object.getPrototypeOf(this) as OpenAiGenericProvider;
    const defaultId = providerPrototype.id;
    if (defaultId === OpenAiGenericProvider.prototype.id) {
      return 'openai';
    }

    const providerId = defaultId.call(this);
    return providerId.includes(':') ? providerId.split(':', 1)[0] : 'openai';
  }

  toString(): string {
    return `[OpenAI Provider ${this.modelName}]`;
  }

  getOrganization(config: OpenAiSharedOptions = this.config): string | undefined {
    // OpenAI-Organization is OpenAI's header; keep it off other vendors that reuse this client.
    if (this.getGenAISystem() !== 'openai' || config.organization === '') {
      return undefined;
    }
    return (
      config.organization || this.env?.OPENAI_ORGANIZATION || getEnvString('OPENAI_ORGANIZATION')
    );
  }

  /** Pass a prompt-merged config to derive that call's endpoint-dependent defaults. */
  getOpenAiRequestHeaders(
    customHeaders: Record<string, string> | undefined = this.config.headers,
    config: OpenAiSharedOptions = this.config,
  ): Record<string, string> {
    let sendsToOpenAiApi = false;
    try {
      sendsToOpenAiApi =
        new URL(this.getApiUrl(config)).hostname.toLowerCase() === 'api.openai.com';
    } catch {
      // Leave malformed custom URLs to the request path to validate.
    }

    // Custom headers win over both injected defaults. The override checks are
    // case-insensitive because a differently-cased duplicate key would survive
    // the spread and be sent as two header values (e.g. "test-org, custom").
    const hasOriginatorOverride = hasHeaderOverride(customHeaders, OPENAI_ORIGINATOR_HEADER);
    const hasOrganizationOverride = hasHeaderOverride(customHeaders, OPENAI_ORGANIZATION_HEADER);

    const sendOriginatorDefault = !hasOriginatorOverride && sendsToOpenAiApi;
    const organization = hasOrganizationOverride ? undefined : this.getOrganization(config);

    return {
      ...(sendOriginatorDefault ? { [OPENAI_ORIGINATOR_HEADER]: DEFAULT_OPENAI_ORIGINATOR } : {}),
      ...(organization ? { [OPENAI_ORGANIZATION_HEADER]: organization } : {}),
      ...customHeaders,
    };
  }

  getApiUrlDefault(): string {
    return 'https://api.openai.com/v1';
  }

  getApiUrl(config: OpenAiSharedOptions = this.config): string {
    return resolveOpenAiApiUrl(config, this.env, this.getApiUrlDefault());
  }

  /** Pass a prompt-merged config to resolve that call's credential. */
  getApiKey(config: OpenAiSharedOptions = this.config): string | undefined {
    return resolveProviderApiKey(
      config,
      this.env,
      config.useDefaultApiKey === false ? [] : ['OPENAI_API_KEY'],
    );
  }

  requiresApiKey(): boolean {
    return this.config.apiKeyRequired ?? true;
  }

  /**
   * Optional HTTP-attempt authentication, including retries, polling, and cancellation.
   * Static-key providers use getApiKey(). Adapters opting in must separately define cache
   * isolation via shouldBustCache(); authentication alone does not establish a cache identity.
   */
  protected getRequestAuthentication(): OpenAiRequestAuthentication {
    return undefined;
  }

  /**
   * Model id used for OpenAI capability and billing lookups. Subclasses can strip a vendor
   * prefix while retaining the real request model in {@link modelName}.
   */
  protected getCapabilityModelName(): string {
    return this.modelName;
  }

  /** Normalize capability checks without rewriting the request model. */
  protected normalizeCapabilityModelName(modelName: string): string {
    return modelName;
  }

  protected isGPT5Model(modelName = this.getCapabilityModelName()): boolean {
    return isOpenAiGpt5Model(modelName);
  }

  protected isReasoningModel(modelName = this.getCapabilityModelName()): boolean {
    return isOpenAiReasoningModel(modelName, (model) => this.isGPT5Model(model));
  }

  protected supportsTemperature(modelName = this.getCapabilityModelName()): boolean {
    return !this.isReasoningModel(modelName);
  }

  protected getBillingModelName(_config: OpenAiSharedOptions): string {
    return this.getCapabilityModelName();
  }

  protected shouldBustCache(context?: CallApiContextParams): boolean | undefined {
    return context?.bustCache ?? context?.debug;
  }

  protected getMissingApiKeyErrorMessage(config: OpenAiSharedOptions = this.config): string {
    return `API key is not set. Set the ${config.apiKeyEnvar || 'OPENAI_API_KEY'} environment variable or add \`apiKey\` to the provider config.`;
  }

  // @ts-ignore: Params are not used in this implementation
  async callApi(
    _prompt: string,
    _context?: CallApiContextParams,
    _callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    throw new Error('Not implemented');
  }
}

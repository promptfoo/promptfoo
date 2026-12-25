import { buildIsolatedAnthropicClientOptions } from './anthropic/generic';
import { AnthropicMessagesProvider } from './anthropic/messages';
import { resolveProviderCreatorInput } from './creator';
import { resolveProviderApiKey } from './credentials';
import { resolveProviderEnv } from './env';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { OpenAiResponsesProvider } from './openai/responses';
import { serializeProvider } from './serialization';
import type { ClientOptions } from '@anthropic-ai/sdk';

import type { ProviderCreatorOptions } from './creator';
import type { OpenAiSharedOptions } from './openai/types';

type XiuAiChatOptions = NonNullable<ConstructorParameters<typeof OpenAiChatCompletionProvider>[1]>;
type XiuAiResponsesOptions = NonNullable<ConstructorParameters<typeof OpenAiResponsesProvider>[1]>;
type XiuAiAnthropicOptions = NonNullable<
  ConstructorParameters<typeof AnthropicMessagesProvider>[1]
>;

export type XiuAiProvider =
  | XiuAiChatProvider
  | XiuAiResponsesProvider
  | XiuAiAnthropicMessagesProvider;

const XIUAI_DEFAULT_ORIGIN = 'https://router-api.xiu.ai';
export const XIUAI_DEFAULT_API_BASE_URL = `${XIUAI_DEFAULT_ORIGIN}/v1`;
export const XIUAI_API_KEY_ENV_VAR = 'XIUAI_API_KEY';
export const XIUAI_API_BASE_URL_ENV_VAR = 'XIUAI_API_BASE_URL';

const XIUAI_ROUTE_FORMAT =
  'xiuai:<model>, xiuai:chat:<model>, xiuai:responses:<model>, or xiuai:messages:<model>';

const UNSUPPORTED_XIUAI_SUBTYPES = new Set([
  'audio',
  'batch',
  'completion',
  'completions',
  'embedding',
  'embeddings',
  'image',
  'images',
  'live',
  'moderation',
  'realtime',
  'stt',
  'transcription',
  'tts',
  'video',
  'videos',
]);

function normalizeApiBaseUrl(url?: string): string | undefined {
  let trimmed = url?.trim();
  if (!trimmed) {
    return undefined;
  }
  while (trimmed.endsWith('/')) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed || undefined;
}

function resolveExplicitApiHost(apiHost?: string): string | undefined {
  const host = normalizeApiBaseUrl(apiHost);
  if (!host) {
    return undefined;
  }
  const lower = host.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    return host;
  }
  return `https://${host}/v1`;
}

function resolveXiuAiOpenAiBaseUrl(
  config: { apiBaseUrl?: string; apiHost?: string } | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
  defaultBaseUrl = XIUAI_DEFAULT_API_BASE_URL,
): string {
  return (
    resolveExplicitApiHost(config?.apiHost) ??
    normalizeApiBaseUrl(config?.apiBaseUrl) ??
    normalizeApiBaseUrl(resolveProviderEnv(env, [XIUAI_API_BASE_URL_ENV_VAR])?.value) ??
    defaultBaseUrl
  );
}

/**
 * Anthropic's SDK appends `/v1/messages` to `baseURL`. Strip a single trailing
 * `/v1` so users can share one `XIUAI_API_BASE_URL` (default
 * `https://router-api.xiu.ai/v1`) across OpenAI and Anthropic protocols without
 * producing `/v1/v1/messages`.
 */
function resolveXiuAiAnthropicBaseUrl(
  config: { apiBaseUrl?: string; apiHost?: string } | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
): string {
  const baseUrl = resolveXiuAiOpenAiBaseUrl(config, env);
  return baseUrl.endsWith('/v1') ? baseUrl.slice(0, -3) : baseUrl;
}

function getMissingXiuAiApiKeyErrorMessage(apiKeyEnvar?: string): string {
  return `XiuAI API key is not set. Set the ${apiKeyEnvar || XIUAI_API_KEY_ENV_VAR} environment variable or add \`apiKey\` to the provider config.`;
}

/**
 * XiuAI native OpenAI Chat Completions provider (`xiuai:<model>` / `xiuai:chat:<model>`).
 */
export class XiuAiChatProvider extends OpenAiChatCompletionProvider {
  constructor(modelName: string, providerOptions: XiuAiChatOptions = {}) {
    super(modelName, {
      ...providerOptions,
      config: {
        ...providerOptions.config,
        apiBaseUrl: resolveXiuAiOpenAiBaseUrl(providerOptions.config, providerOptions.env),
        apiKeyEnvar: providerOptions.config?.apiKeyEnvar || XIUAI_API_KEY_ENV_VAR,
      },
    });
  }

  override id(): string {
    return `xiuai:${this.modelName}`;
  }

  override toString(): string {
    return `[XiuAI Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, 'xiuai');
  }

  override getApiKey(config: OpenAiSharedOptions = this.config): string | undefined {
    return resolveProviderApiKey(config, this.env, [XIUAI_API_KEY_ENV_VAR]);
  }

  override getApiUrl(config: OpenAiSharedOptions = this.config): string {
    return resolveXiuAiOpenAiBaseUrl(config, this.env);
  }

  protected override getMissingApiKeyErrorMessage(
    config: OpenAiSharedOptions = this.config,
  ): string {
    return getMissingXiuAiApiKeyErrorMessage(config.apiKeyEnvar);
  }

  protected override getGenAISystem(): string {
    return 'xiuai';
  }
}

/**
 * XiuAI native OpenAI Responses API provider (`xiuai:responses:<model>`).
 */
export class XiuAiResponsesProvider extends OpenAiResponsesProvider {
  constructor(modelName: string, providerOptions: XiuAiResponsesOptions = {}) {
    super(modelName, {
      ...providerOptions,
      config: {
        ...providerOptions.config,
        apiBaseUrl: resolveXiuAiOpenAiBaseUrl(providerOptions.config, providerOptions.env),
        apiKeyEnvar: providerOptions.config?.apiKeyEnvar || XIUAI_API_KEY_ENV_VAR,
      },
    });
  }

  override id(): string {
    return `xiuai:responses:${this.modelName}`;
  }

  override toString(): string {
    return `[XiuAI Responses Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, 'xiuai');
  }

  override getApiKey(config: OpenAiSharedOptions = this.config): string | undefined {
    return resolveProviderApiKey(config, this.env, [XIUAI_API_KEY_ENV_VAR]);
  }

  override getApiUrl(config: OpenAiSharedOptions = this.config): string {
    return resolveXiuAiOpenAiBaseUrl(config, this.env);
  }

  protected override getMissingApiKeyErrorMessage(
    config: OpenAiSharedOptions = this.config,
  ): string {
    return getMissingXiuAiApiKeyErrorMessage(config.apiKeyEnvar);
  }

  protected override getGenAISystem(): string {
    return 'xiuai';
  }
}

/**
 * XiuAI native Anthropic Messages API provider (`xiuai:messages:<model>`).
 *
 * Keeps `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`,
 * and Claude Code OAuth sessions strictly isolated from XiuAI traffic.
 */
export class XiuAiAnthropicMessagesProvider extends AnthropicMessagesProvider {
  // Claude Code subscription OAuth is scoped to api.anthropic.com, not XiuAI.
  static override readonly SUPPORTS_CLAUDE_CODE_OAUTH: boolean = false;

  constructor(modelName: string, providerOptions: XiuAiAnthropicOptions = {}) {
    super(modelName, {
      ...providerOptions,
      config: {
        ...providerOptions.config,
        // Snapshots replay this config. Strip the version only in getApiBaseUrl().
        apiBaseUrl: resolveXiuAiOpenAiBaseUrl(
          providerOptions.config,
          providerOptions.env,
          XIUAI_DEFAULT_ORIGIN,
        ),
        apiKeyEnvar: providerOptions.config?.apiKeyEnvar || XIUAI_API_KEY_ENV_VAR,
      },
    });
  }

  override id(): string {
    return `xiuai:messages:${this.modelName}`;
  }

  override toString(): string {
    return `[XiuAI Messages Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, 'xiuai');
  }

  override requiresApiKey(): boolean {
    return this.config.apiKeyRequired ?? true;
  }

  override getApiKey(): string | undefined {
    return resolveProviderApiKey(this.config, this.env, [XIUAI_API_KEY_ENV_VAR]);
  }

  override getApiBaseUrl(): string {
    return resolveXiuAiAnthropicBaseUrl(this.config, this.env);
  }

  protected override buildAnthropicClientOptions(options: ClientOptions): ClientOptions {
    return buildIsolatedAnthropicClientOptions(options, this.env, this.apiKey);
  }

  protected override sanitizeRequestHeaders(
    headers: Record<string, string>,
  ): Record<string, string> {
    const hasExplicitVersion = Object.keys(headers).some(
      (name) => name.toLowerCase() === 'anthropic-version',
    );
    return {
      ...headers,
      // The SDK merges per-request headers after the null defaults used to
      // suppress ambient ANTHROPIC_CUSTOM_HEADERS, so restore the required
      // protocol version unless the provider config explicitly overrides it.
      ...(hasExplicitVersion ? {} : { 'anthropic-version': '2023-06-01' }),
    };
  }

  protected override hasCustomHeaders(): boolean {
    return Object.keys(this.config.headers ?? {}).length > 0;
  }

  protected override getGenAISystem(): string {
    return 'xiuai';
  }

  protected override validateAuthentication(): void {
    if (this.requiresApiKey() && !this.apiKey) {
      throw new Error(getMissingXiuAiApiKeyErrorMessage(this.config.apiKeyEnvar));
    }
  }
}

export function createXiuAiProvider(
  providerPath: string,
  options: ProviderCreatorOptions = {},
): XiuAiProvider {
  const resolved = resolveProviderCreatorInput(options);
  const providerOptions = {
    ...resolved,
    id: resolved.id ?? options.id,
    env: resolved.env ?? options.env,
  };
  const splits = providerPath.split(':');
  const subtype = splits[1];

  if (subtype === 'chat' || subtype === 'responses' || subtype === 'messages') {
    const modelName = splits.slice(2).join(':').trim();
    if (!modelName) {
      throw new Error(`XiuAI provider requires a model name. Use format: ${XIUAI_ROUTE_FORMAT}`);
    }
    if (subtype === 'responses') {
      return new XiuAiResponsesProvider(modelName, providerOptions);
    }
    if (subtype === 'messages') {
      return new XiuAiAnthropicMessagesProvider(modelName, providerOptions);
    }
    return new XiuAiChatProvider(modelName, providerOptions);
  }

  if (subtype && UNSUPPORTED_XIUAI_SUBTYPES.has(subtype)) {
    throw new Error(
      `Unsupported XiuAI provider route "${providerPath}". Use format: ${XIUAI_ROUTE_FORMAT}`,
    );
  }

  const modelName = splits.slice(1).join(':').trim();
  if (!modelName) {
    throw new Error(`XiuAI provider requires a model name. Use format: ${XIUAI_ROUTE_FORMAT}`);
  }

  return new XiuAiChatProvider(modelName, providerOptions);
}

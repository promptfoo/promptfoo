import { getAnthropicEnvHeaderSuppressions } from './anthropic/generic';
import { AnthropicMessagesProvider } from './anthropic/messages';
import { resolveProviderApiKey } from './credentials';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { prepareOpenAiReasoning } from './openai/prepare';
import { OpenAiResponsesProvider } from './openai/responses';
import { serializeProvider } from './serialization';
import type { ClientOptions } from '@anthropic-ai/sdk';

import type { AnthropicMessageOptions } from './anthropic/types';
import type { ProviderCreatorOptions } from './creator';
import type { OpenAiCompletionOptions } from './openai/types';

export const KIE_OPENAI_RESPONSES_BASE_URL = 'https://api.kie.ai/openai/v1';
export const KIE_XAI_RESPONSES_BASE_URL = 'https://api.kie.ai/xai/v1';
// The Anthropic SDK appends /v1/messages to baseURL itself.
export const KIE_ANTHROPIC_MESSAGES_BASE_URL = 'https://api.kie.ai/anthropic';
export const KIE_CHAT_COMPLETIONS_BASE_URL = 'https://api.kie.ai/v1';
export const KIE_API_KEY_ENVAR = 'KIE_API_KEY';

const SUPPORTED_KIE_SUBTYPES = new Set(['responses', 'messages', 'xai', 'chat']);
const UNSUPPORTED_KIE_SUBTYPES = new Set([
  'assistant',
  'audio',
  'completion',
  'embedding',
  'embeddings',
  'image',
  'moderation',
  'realtime',
  'transcription',
  'video',
]);

type ProviderOptions = NonNullable<ProviderCreatorOptions['providerOptions']>;
type KieKeyConfig = {
  apiKey?: string;
  apiKeyEnvar?: string;
  apiBaseUrl?: string;
};

type KieOpenAiConfig = OpenAiCompletionOptions & KieKeyConfig;
type KieMessagesConfig = AnthropicMessageOptions & KieKeyConfig;

type KieOpenAiProviderOptions = Omit<ProviderOptions, 'config'> & {
  config?: KieOpenAiConfig;
};

type KieMessagesProviderOptions = Omit<ProviderOptions, 'config'> & {
  config?: KieMessagesConfig;
};

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
}

/**
 * Normalize an Anthropic Messages base URL for `@anthropic-ai/sdk`, which appends
 * `/v1/messages` automatically. Strips a trailing `/v1` if the caller supplied
 * `https://api.kie.ai/anthropic/v1` so requests do not double `/v1/v1/messages`.
 */
export function normalizeKieAnthropicBaseUrl(rawUrl?: string): string {
  const base = trimTrailingSlashes(rawUrl || KIE_ANTHROPIC_MESSAGES_BASE_URL);
  return base.endsWith('/v1') ? base.slice(0, -3) : base;
}

/**
 * Resolve Kie AI credentials strictly from `config.apiKey` or `KIE_API_KEY` (or
 * a custom `config.apiKeyEnvar`) without falling back to `OPENAI_API_KEY` or
 * `ANTHROPIC_API_KEY`, preventing accidental credential leakage to a third-party host.
 */
export function resolveKieApiKey(
  config: KieKeyConfig,
  env: ProviderOptions['env'],
): string | undefined {
  if (config.apiKey !== undefined) {
    return config.apiKey || undefined;
  }
  return resolveProviderApiKey(config, env, [KIE_API_KEY_ENVAR]);
}

function missingKieApiKeyMessage(config: KieKeyConfig): string {
  return (
    `Kie AI API key is not set. Set the ${config.apiKeyEnvar || KIE_API_KEY_ENVAR} ` +
    'environment variable or add `apiKey` to the provider config.'
  );
}

function inferKieSubTypeFromModel(modelName: string): 'responses' | 'messages' | 'xai' | 'chat' {
  const lower = modelName.toLowerCase();
  if (lower.startsWith('claude-')) {
    return 'messages';
  }
  if (lower.startsWith('grok-')) {
    return 'xai';
  }
  if (
    lower.startsWith('gpt-') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4') ||
    lower.startsWith('codex-')
  ) {
    return 'responses';
  }
  return 'chat';
}

/**
 * Kie AI OpenAI Responses transport (`https://api.kie.ai/openai/v1` and `https://api.kie.ai/xai/v1`).
 */
export class KieResponsesProvider extends OpenAiResponsesProvider {
  config: KieOpenAiConfig;
  private readonly providerPrefix: 'kie:responses' | 'kie:xai';

  constructor(
    modelName: string,
    providerOptions: KieOpenAiProviderOptions = {},
    surface: 'openai' | 'xai' = 'openai',
  ) {
    const defaultBaseUrl =
      surface === 'xai' ? KIE_XAI_RESPONSES_BASE_URL : KIE_OPENAI_RESPONSES_BASE_URL;
    const rawConfig = providerOptions.config ?? {};
    const resolvedConfig: KieOpenAiConfig = {
      ...rawConfig,
      apiKeyEnvar: rawConfig.apiKeyEnvar || KIE_API_KEY_ENVAR,
      apiBaseUrl: trimTrailingSlashes(rawConfig.apiBaseUrl || defaultBaseUrl),
      // Kie streams when omitted. Request JSON unless the caller opts into SSE.
      stream: rawConfig.stream ?? false,
    };
    super(modelName, {
      ...providerOptions,
      config: resolvedConfig,
    });
    this.config = resolvedConfig;
    this.providerPrefix = surface === 'xai' ? 'kie:xai' : 'kie:responses';
  }

  override getApiKey(): string | undefined {
    return resolveKieApiKey(this.config, this.env);
  }

  protected override shouldBustCache(): boolean {
    // The fetch cache fingerprints Authorization. Kie has no separate account ID.
    return true;
  }

  protected override getMissingApiKeyErrorMessage(): string {
    return missingKieApiKeyMessage(this.config);
  }

  protected override getGenAISystem(): string {
    return 'kie';
  }

  override id(): string {
    return `${this.providerPrefix}:${this.modelName}`;
  }

  override toString(): string {
    return `[Kie AI Responses Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(
      { modelName: this.modelName, config: this.config },
      this.providerPrefix,
    );
  }

  override async getOpenAiBody(
    ...args: Parameters<OpenAiResponsesProvider['getOpenAiBody']>
  ): ReturnType<OpenAiResponsesProvider['getOpenAiBody']> {
    const result = await super.getOpenAiBody(...args);
    // The OpenAI model catalog doesn't identify Kie's Grok aliases as reasoning models.
    if (
      this.providerPrefix === 'kie:xai' &&
      result.config.reasoning !== undefined &&
      result.body.reasoning === undefined
    ) {
      result.body.reasoning = prepareOpenAiReasoning(result.config.reasoning, args[1]?.vars);
    }
    if (result.config.stream === false && result.body.stream === undefined) {
      (result.body as Record<string, unknown>).stream = false;
    }
    return result;
  }
}

/**
 * Kie AI Anthropic Messages transport (`https://api.kie.ai/anthropic/v1/messages`).
 * Authenticates via `Authorization: Bearer <KIE_API_KEY>` rather than bare `x-api-key`.
 */
export class KieMessagesProvider extends AnthropicMessagesProvider {
  static override readonly SUPPORTS_CLAUDE_CODE_OAUTH: boolean = false;
  static override readonly WARNS_ON_UNKNOWN_MODEL: boolean = false;

  constructor(modelName: string, providerOptions: KieMessagesProviderOptions = {}) {
    const rawConfig = providerOptions.config ?? {};
    const resolvedConfig: KieMessagesConfig = {
      ...rawConfig,
      apiKeyEnvar: rawConfig.apiKeyEnvar || KIE_API_KEY_ENVAR,
      apiBaseUrl: normalizeKieAnthropicBaseUrl(rawConfig.apiBaseUrl),
    };
    super(modelName, {
      ...providerOptions,
      config: resolvedConfig,
    });
  }

  protected override buildAnthropicClientOptions(options: ClientOptions): ClientOptions {
    const suppressedEnvHeaders = {
      ...getAnthropicEnvHeaderSuppressions(this.env),
      'x-api-key': null,
    };
    const suppressedNames = new Set(
      Object.keys(suppressedEnvHeaders).map((name) => name.toLowerCase()),
    );
    const safeDefaultHeaders = Object.fromEntries(
      Object.entries(options.defaultHeaders ?? {}).filter(
        ([name]) => !suppressedNames.has(name.toLowerCase()),
      ),
    );
    const authorizationHeaders = Object.fromEntries(
      Object.keys(suppressedEnvHeaders)
        .filter((name) => name.toLowerCase() === 'authorization')
        .map((name) => [name, `Bearer ${this.apiKey}`]),
    );
    const baseFetch = options.fetch ?? globalThis.fetch;
    // Kie AI's /anthropic/v1/messages endpoint can omit the response Content-Type
    // header on non-streaming 200 responses, which would otherwise make the
    // Anthropic SDK return an unparsed text string instead of a Message object.
    const normalizedFetch: NonNullable<ClientOptions['fetch']> = async (url, init) => {
      const res = await baseFetch(url, init);
      if (res.headers.get('content-type') || res.status === 204) {
        return res;
      }
      const isStreamReq = typeof init?.body === 'string' && JSON.parse(init.body)?.stream === true;
      const headers = new Headers(res.headers);
      headers.set('content-type', isStreamReq ? 'text/event-stream' : 'application/json');
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    };

    return {
      ...options,
      apiKey: null,
      authToken: this.apiKey ?? null,
      fetch: normalizedFetch,
      defaultHeaders: {
        ...safeDefaultHeaders,
        ...suppressedEnvHeaders,
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}`, ...authorizationHeaders } : {}),
      },
    };
  }

  override getApiKey(): string | undefined {
    return resolveKieApiKey(this.config as KieMessagesConfig, this.env);
  }

  override getApiBaseUrl(): string {
    return this.config.apiBaseUrl ?? KIE_ANTHROPIC_MESSAGES_BASE_URL;
  }

  protected override sanitizeRequestHeaders(
    headers: Record<string, string>,
  ): Record<string, string> {
    // The SDK's default version header can be suppressed by ambient Anthropic headers.
    return Object.keys(headers).some((name) => name.toLowerCase() === 'anthropic-version')
      ? headers
      : { ...headers, 'anthropic-version': '2023-06-01' };
  }

  protected override getPersistentCacheLabel(): undefined {
    // A display label can be shared across Kie accounts. Reuse this instance's replies only.
    return undefined;
  }

  protected override hasCustomHeaders(): boolean {
    return Object.keys(this.config.headers ?? {}).length > 0;
  }

  protected override getGenAISystem(): string {
    return 'kie';
  }

  override id(): string {
    return `kie:messages:${this.modelName}`;
  }

  override toString(): string {
    return `[Kie AI Messages Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider({ modelName: this.modelName, config: this.config }, 'kie:messages');
  }

  protected override validateAuthentication(): void {
    if (!this.apiKey) {
      throw new Error(missingKieApiKeyMessage(this.config as KieMessagesConfig));
    }
  }
}

/**
 * Kie AI OpenAI Chat Completions transport (`https://api.kie.ai/v1`).
 */
export class KieChatProvider extends OpenAiChatCompletionProvider {
  config: KieOpenAiConfig;

  constructor(modelName: string, providerOptions: KieOpenAiProviderOptions = {}) {
    const rawConfig = providerOptions.config ?? {};
    const resolvedConfig: KieOpenAiConfig = {
      ...rawConfig,
      apiKeyEnvar: rawConfig.apiKeyEnvar || KIE_API_KEY_ENVAR,
      apiBaseUrl: trimTrailingSlashes(rawConfig.apiBaseUrl || KIE_CHAT_COMPLETIONS_BASE_URL),
    };
    super(modelName, {
      ...providerOptions,
      config: resolvedConfig,
    });
    this.config = resolvedConfig;
  }

  override getApiKey(): string | undefined {
    return resolveKieApiKey(this.config, this.env);
  }

  protected override shouldBustCache(): boolean {
    // The fetch cache fingerprints Authorization. Kie has no separate account ID.
    return true;
  }

  protected override getMissingApiKeyErrorMessage(): string {
    return missingKieApiKeyMessage(this.config);
  }

  protected override getGenAISystem(): string {
    return 'kie';
  }

  override id(): string {
    return `kie:chat:${this.modelName}`;
  }

  override toString(): string {
    return `[Kie AI Chat Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider({ modelName: this.modelName, config: this.config }, 'kie:chat');
  }
}

export function createKieProvider(providerPath: string, options: ProviderOptions = {}) {
  const rest = providerPath.split(':').slice(1);

  if (rest.length === 0 || (rest.length === 1 && !rest[0].trim())) {
    throw new Error(
      'Kie AI model name is required. Use kie:<model>, kie:responses:<model>, kie:messages:<model>, kie:xai:<model>, or kie:chat:<model>.',
    );
  }

  if (UNSUPPORTED_KIE_SUBTYPES.has(rest[0])) {
    throw new Error(
      `Kie AI provider does not support the "${rest[0]}" sub-type in "${providerPath}". ` +
        'Use kie:<model>, kie:responses:<model>, kie:messages:<model>, kie:xai:<model>, or kie:chat:<model>.',
    );
  }

  let subType: 'responses' | 'messages' | 'xai' | 'chat';
  let modelName: string;

  if (SUPPORTED_KIE_SUBTYPES.has(rest[0])) {
    subType = rest[0] as 'responses' | 'messages' | 'xai' | 'chat';
    modelName = rest.slice(1).join(':').trim();
    if (!modelName) {
      throw new Error(
        `Kie AI model name is required in "${providerPath}". Use kie:${subType}:<model>.`,
      );
    }
  } else if (rest.length > 1) {
    throw new Error(
      `Unknown Kie AI provider sub-type "${rest[0]}" in "${providerPath}". ` +
        'Use kie:<model>, kie:responses:<model>, kie:messages:<model>, kie:xai:<model>, or kie:chat:<model>.',
    );
  } else {
    modelName = rest[0].trim();
    subType = inferKieSubTypeFromModel(modelName);
  }

  switch (subType) {
    case 'messages':
      return new KieMessagesProvider(modelName, options as KieMessagesProviderOptions);
    case 'xai':
      return new KieResponsesProvider(modelName, options as KieOpenAiProviderOptions, 'xai');
    case 'chat':
      return new KieChatProvider(modelName, options as KieOpenAiProviderOptions);
    case 'responses':
    default:
      return new KieResponsesProvider(modelName, options as KieOpenAiProviderOptions, 'openai');
  }
}

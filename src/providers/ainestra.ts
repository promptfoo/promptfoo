import { type EnvVarKey, getEnvString, getProviderEnvString } from '../envars';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { OpenAiImageProvider } from './openai/image';
import { serializeProvider } from './serialization';

export const AINESTRA_DEFAULT_BASE_URL = 'https://api.ainestracloud.com/v1';

const UNSUPPORTED_AINESTRA_SUBTYPES = new Set([
  'assistant',
  'assistants',
  'audio',
  'batch',
  'completion',
  'completions',
  'embedding',
  'embeddings',
  'live',
  'moderation',
  'realtime',
  'responses',
  'speech',
  'transcription',
  'tts',
  'video',
]);

type ChatConstructorOptions = NonNullable<
  ConstructorParameters<typeof OpenAiChatCompletionProvider>[1]
>;
type ImageConstructorOptions = NonNullable<ConstructorParameters<typeof OpenAiImageProvider>[1]>;

export function resolveAinestraApiUrl(
  config: { apiHost?: string; apiBaseUrl?: string } = {},
): string {
  if (config.apiHost) {
    return `https://${config.apiHost}/v1`;
  }
  if (config.apiBaseUrl) {
    return config.apiBaseUrl;
  }
  return AINESTRA_DEFAULT_BASE_URL;
}

function buildDefaultConfig<
  T extends { apiHost?: string; apiBaseUrl?: string; apiKeyEnvar?: string },
>(config?: T): T {
  const next = {
    ...config,
    apiKeyEnvar: config?.apiKeyEnvar || 'AINESTRA_API_KEY',
  } as T;
  if (!next.apiHost && !next.apiBaseUrl) {
    next.apiBaseUrl = AINESTRA_DEFAULT_BASE_URL;
  }
  return next;
}

/**
 * Ainestra Cloud chat provider — OpenAI-compatible unified gateway (https://ainestracloud.com).
 *
 * Extends `OpenAiChatCompletionProvider` while isolating credentials and host routing from
 * generic `OPENAI_*` environment variables so users never accidentally leak an OpenAI key or
 * misroute requests to a separate OpenAI host.
 */
export class AinestraChatProvider extends OpenAiChatCompletionProvider {
  constructor(modelName: string, providerOptions: ChatConstructorOptions = {}) {
    super(modelName, {
      ...providerOptions,
      config: buildDefaultConfig(providerOptions.config),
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
    return resolveAinestraApiUrl(this.config);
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
  constructor(modelName: string, providerOptions: ImageConstructorOptions = {}) {
    super(modelName, {
      ...providerOptions,
      config: buildDefaultConfig(providerOptions.config),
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
    return resolveAinestraApiUrl(this.config);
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
    config?: ChatConstructorOptions;
    id?: string;
    env?: Record<string, string | undefined>;
  } = {},
): AinestraChatProvider | AinestraImageProvider {
  const splits = providerPath.split(':');
  const firstSegment = splits[1] ?? '';

  if (!firstSegment) {
    throw new Error(
      `Model name is required for Ainestra Cloud provider "${providerPath}". Use ainestra:<model>, ainestra:chat:<model>, or ainestra:image:<model>.`,
    );
  }

  if (UNSUPPORTED_AINESTRA_SUBTYPES.has(firstSegment)) {
    throw new Error(
      `Unsupported Ainestra Cloud provider subtype "${firstSegment}" in "${providerPath}". Supported routes are ainestra:<model>, ainestra:chat:<model>, and ainestra:image:<model>.`,
    );
  }

  const providerOptions: ChatConstructorOptions = options.config ? { ...options.config } : {};
  if (options.env && !providerOptions.env) {
    providerOptions.env = options.env as ChatConstructorOptions['env'];
  }
  if (options.id && !providerOptions.id) {
    providerOptions.id = options.id;
  }

  if (firstSegment === 'chat') {
    const modelName = splits.slice(2).join(':');
    if (!modelName) {
      throw new Error(
        `Model name is required for Ainestra Cloud chat route "${providerPath}". Use ainestra:chat:<model>.`,
      );
    }
    return new AinestraChatProvider(modelName, providerOptions);
  }

  if (firstSegment === 'image') {
    const modelName = splits.slice(2).join(':');
    if (!modelName) {
      throw new Error(
        `Model name is required for Ainestra Cloud image route "${providerPath}". Use ainestra:image:<model>.`,
      );
    }
    return new AinestraImageProvider(modelName, providerOptions as ImageConstructorOptions);
  }

  const modelName = splits.slice(1).join(':');
  return new AinestraChatProvider(modelName, providerOptions);
}

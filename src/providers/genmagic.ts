import { resolveProviderCreatorInput } from './creator';
import { resolveProviderApiKey } from './credentials';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { OpenAiImageProvider } from './openai/image';

import type { ProviderCreatorOptions } from './creator';
import type { OpenAiCompletionOptions, OpenAiSharedOptions } from './openai/types';

type EnvOverrides = NonNullable<
  NonNullable<ConstructorParameters<typeof OpenAiChatCompletionProvider>[1]>['env']
>;
type CallApiArgs = Parameters<OpenAiChatCompletionProvider['callApi']>;
type CallApiResult = ReturnType<OpenAiChatCompletionProvider['callApi']>;

const GENMAGIC_API_BASE_URL = 'https://genmagic.co/api/v1';
const GENMAGIC_API_KEY_ENV_VAR = 'GENMAGIC_API_KEY';
const GENMAGIC_SUBTYPES = new Set(['chat', 'image']);

type GenMagicChatOptions = {
  config?: OpenAiCompletionOptions;
  id?: string;
  env?: EnvOverrides;
};

type GenMagicImageProviderOptions = NonNullable<
  ConstructorParameters<typeof OpenAiImageProvider>[1]
>;
type GenMagicImageConfig = NonNullable<GenMagicImageProviderOptions['config']>;

function getGenMagicApiKey(
  config: OpenAiSharedOptions,
  env: EnvOverrides | undefined,
): string | undefined {
  if (config.apiKey !== undefined) {
    return config.apiKey;
  }
  return resolveProviderApiKey(
    config,
    env as Readonly<Record<string, string | undefined>> | undefined,
    [GENMAGIC_API_KEY_ENV_VAR],
  );
}

function getGenMagicConfig<T extends OpenAiSharedOptions>(config: T | undefined): T {
  return {
    ...config,
    apiBaseUrl: config?.apiBaseUrl ?? GENMAGIC_API_BASE_URL,
    apiKeyEnvar: config?.apiKeyEnvar ?? GENMAGIC_API_KEY_ENV_VAR,
  } as T;
}

function getGenMagicMissingApiKeyErrorMessage(config: OpenAiSharedOptions): string {
  return `GenMagic API key is not set. Set the ${config.apiKeyEnvar ?? GENMAGIC_API_KEY_ENV_VAR} environment variable or add \`apiKey\` to the provider config.`;
}

function parseGenMagicCostCents(headers: Record<string, string> | undefined): number | undefined {
  if (!headers) {
    return undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'x-cost-cents') {
      const trimmed = String(value).trim();
      if (!trimmed) {
        return undefined;
      }
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed;
      }
      return undefined;
    }
  }
  return undefined;
}

function hasExplicitCostConfig(config: {
  cost?: number;
  inputCost?: number;
  outputCost?: number;
}): boolean {
  return (
    config.cost !== undefined || config.inputCost !== undefined || config.outputCost !== undefined
  );
}

export class GenMagicChatCompletionProvider extends OpenAiChatCompletionProvider {
  constructor(modelName: string, options: GenMagicChatOptions = {}) {
    super(modelName, {
      ...options,
      config: getGenMagicConfig(options.config),
    });
  }

  override id(): string {
    return `genmagic:chat:${this.modelName}`;
  }

  override getApiKey(): string | undefined {
    return getGenMagicApiKey(this.config, this.env);
  }

  override getApiUrl(): string {
    return this.config.apiBaseUrl ?? GENMAGIC_API_BASE_URL;
  }

  protected override getMissingApiKeyErrorMessage(): string {
    return getGenMagicMissingApiKeyErrorMessage(this.config);
  }

  override async callApi(
    prompt: CallApiArgs[0],
    context?: CallApiArgs[1],
    callApiOptions?: CallApiArgs[2],
  ): CallApiResult {
    const response = await super.callApi(prompt, context, callApiOptions);
    if (response.error) {
      return response;
    }

    const headers = response.metadata?.http?.headers as Record<string, string> | undefined;
    const costCents = parseGenMagicCostCents(headers);
    if (costCents === undefined) {
      return response;
    }

    const promptConfig = context?.prompt?.config as
      | { cost?: number; inputCost?: number; outputCost?: number }
      | undefined;
    const hasCostOverride =
      hasExplicitCostConfig(this.config) ||
      (promptConfig !== undefined && hasExplicitCostConfig(promptConfig));

    return {
      ...response,
      ...(hasCostOverride ? {} : { cost: costCents / 100 }),
      metadata: {
        ...response.metadata,
        genmagic: { costCents },
      },
    };
  }
}

export class GenMagicImageProvider extends OpenAiImageProvider {
  constructor(modelName: string, options: GenMagicImageProviderOptions = {}) {
    super(modelName, {
      ...options,
      config: getGenMagicConfig(options.config),
    });
  }

  override id(): string {
    return `genmagic:image:${this.modelName}`;
  }

  override getApiKey(): string | undefined {
    return getGenMagicApiKey(this.config, this.env);
  }

  override getApiUrl(): string {
    return this.config.apiBaseUrl ?? GENMAGIC_API_BASE_URL;
  }
}

export function createGenMagicProvider(
  providerPath: string,
  options: ProviderCreatorOptions = {},
): GenMagicChatCompletionProvider | GenMagicImageProvider {
  const providerOptions = resolveProviderCreatorInput(options);
  const splits = providerPath.split(':');
  const type = splits[1];
  const isTypedProvider = GENMAGIC_SUBTYPES.has(type);

  // Reject `genmagic:<unknown-subtype>:<model>` while allowing model IDs with
  // a `:free` or `:tee` suffix such as `genmagic:google/gemma-4-31b-it:free`
  // (where splits[1] contains `/` or `.`).
  if (!isTypedProvider && splits.length >= 3 && /^[a-z][a-z0-9_-]*$/i.test(type)) {
    throw new Error(
      `Unknown GenMagic provider sub-type "${type}". ` +
        'Use `genmagic:<model>` for chat, or `genmagic:chat:<model>` / `genmagic:image:<model>` for an explicit sub-type.',
    );
  }

  const modelName = isTypedProvider ? splits.slice(2).join(':') : splits.slice(1).join(':');
  if (!modelName) {
    throw new Error(
      'GenMagic model name is required. Use `genmagic:<model-name>`, `genmagic:chat:<model-name>`, or `genmagic:image:<model-name>`.',
    );
  }

  const id = providerOptions.id;
  const env = providerOptions.env;
  if (type === 'image') {
    const config = providerOptions.config as GenMagicImageConfig | undefined;
    return new GenMagicImageProvider(modelName, { config, id, env });
  }

  const config = providerOptions.config as OpenAiCompletionOptions | undefined;
  return new GenMagicChatCompletionProvider(modelName, { config, id, env });
}

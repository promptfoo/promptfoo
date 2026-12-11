import { getEnvString, getProviderEnvString } from '../envars';
import { renderVarsInObject } from '../util/render';
import { resolveProviderEnv } from './env';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { serializeProvider } from './serialization';

import type { EnvVarKey } from '../envars';
import type { EnvOverrides } from '../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
} from '../types/index';

const VUTO_API_BASE_URL = 'https://vuto.ai/v2';
const VUTO_API_BASE_URL_ENV_VAR = 'VUTO_API_BASE_URL';

function normalizeApiBaseUrl(apiBaseUrl?: string): string | undefined {
  const trimmedApiBaseUrl = apiBaseUrl?.trim();
  return trimmedApiBaseUrl ? trimmedApiBaseUrl : undefined;
}

export class VutoProvider extends OpenAiChatCompletionProvider {
  constructor(modelName: string, providerOptions: ProviderOptions = {}) {
    super(modelName, {
      ...providerOptions,
      config: {
        ...providerOptions.config,
        apiBaseUrl:
          normalizeApiBaseUrl(providerOptions.config?.apiBaseUrl) ??
          normalizeApiBaseUrl(
            resolveProviderEnv(providerOptions.env, [VUTO_API_BASE_URL_ENV_VAR])?.value,
          ) ??
          VUTO_API_BASE_URL,
        apiKeyEnvar: providerOptions.config?.apiKeyEnvar ?? 'VUTO_API_KEY',
        showThinking: providerOptions.config?.showThinking ?? false,
      },
    });
  }

  override getApiKey(): string | undefined {
    const apiKeyEnvar = this.config.apiKeyEnvar as EnvVarKey | undefined;
    return (
      this.config.apiKey ||
      (apiKeyEnvar
        ? getProviderEnvString(this.env, apiKeyEnvar) || getEnvString(apiKeyEnvar)
        : undefined)
    );
  }

  override getApiUrl(): string {
    return this.config.apiBaseUrl || VUTO_API_BASE_URL;
  }

  protected override getMissingApiKeyErrorMessage(): string {
    return `Vuto API key is not set. Set the ${this.config.apiKeyEnvar || 'VUTO_API_KEY'} environment variable or pass apiKey in the provider config.`;
  }

  protected override getGenAISystem(): string {
    return 'vuto';
  }

  override async getOpenAiBody(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ) {
    const { body, config } = await super.getOpenAiBody(prompt, context, callApiOptions);

    // The shared provider only forwards reasoning_effort for recognized OpenAI
    // model names. All Vuto models support it while retaining max_tokens.
    if (!Object.prototype.hasOwnProperty.call(config.passthrough ?? {}, 'reasoning_effort')) {
      const reasoningEffort = renderVarsInObject(config.reasoning_effort, context?.vars);
      if (reasoningEffort) {
        body.reasoning_effort = reasoningEffort;
      }
    }

    return { body, config };
  }

  id(): string {
    return `vuto:${this.modelName}`;
  }

  toString(): string {
    return `[Vuto Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, 'vuto');
  }
}

export function createVutoProvider(
  providerPath: string,
  options: {
    providerOptions?: ProviderOptions;
    /** @deprecated Use `providerOptions` instead. */
    config?: ProviderOptions;
    id?: string;
    env?: EnvOverrides;
  } = {},
): ApiProvider {
  const splits = providerPath.split(':');
  const modelName = splits[1] === 'chat' ? splits.slice(2).join(':') : splits.slice(1).join(':');

  if (!modelName) {
    throw new Error(
      'Vuto provider requires a model name. Use format: vuto:<model_name> or vuto:chat:<model_name>',
    );
  }

  const providerOptions = options.providerOptions ?? options.config ?? {};

  return new VutoProvider(modelName, {
    ...providerOptions,
    id: options.id ?? providerOptions.id,
    env: providerOptions.env ?? options.env,
  });
}

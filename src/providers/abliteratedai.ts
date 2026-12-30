import { getEnvString, getProviderEnvString } from '../envars';
import { renderVarsInObject } from '../util/render';
import { resolveProviderEnv } from './env';
import { OpenAiChatCompletionProvider } from './openai/chat';

import type { EnvOverrides } from '../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
} from '../types/index';

const ABLITERATEDAI_API_BASE_URL = 'https://api.abliteratedai.io/v1';
const ABLITERATEDAI_API_BASE_URL_ENV_VAR = 'ABLITERATEDAI_API_BASE_URL';

function normalizeApiBaseUrl(apiBaseUrl?: string): string | undefined {
  const trimmedApiBaseUrl = apiBaseUrl?.trim();
  return trimmedApiBaseUrl ? trimmedApiBaseUrl : undefined;
}

export class AbliteratedAIProvider extends OpenAiChatCompletionProvider {
  constructor(modelName: string, providerOptions: ProviderOptions = {}) {
    super(modelName, {
      ...providerOptions,
      config: {
        ...providerOptions.config,
        apiBaseUrl:
          normalizeApiBaseUrl(providerOptions.config?.apiBaseUrl) ??
          normalizeApiBaseUrl(
            resolveProviderEnv(providerOptions.env, [ABLITERATEDAI_API_BASE_URL_ENV_VAR])?.value,
          ) ??
          ABLITERATEDAI_API_BASE_URL,
        apiKeyEnvar: providerOptions.config?.apiKeyEnvar ?? 'ABLITERATEDAI_API_KEY',
        showThinking: providerOptions.config?.showThinking ?? false,
      },
    });
  }

  override getApiKey(): string | undefined {
    const apiKeyEnvar = this.config.apiKeyEnvar;
    return (
      this.config.apiKey ||
      (apiKeyEnvar
        ? getProviderEnvString(this.env, apiKeyEnvar) || getEnvString(apiKeyEnvar)
        : undefined)
    );
  }

  override async getOpenAiBody(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ) {
    const { body, config } = await super.getOpenAiBody(prompt, context, callApiOptions);

    // The shared provider only forwards reasoning_effort for recognized OpenAI
    // model names. AbliteratedAI exposes reasoning controls on Chat Completions;
    // forward an explicitly configured effort without imposing one on other models.
    if (!Object.prototype.hasOwnProperty.call(config.passthrough ?? {}, 'reasoning_effort')) {
      const reasoningEffort = renderVarsInObject(config.reasoning_effort, context?.vars);
      if (reasoningEffort) {
        body.reasoning_effort = reasoningEffort;
      }
    }

    return { body, config };
  }

  id(): string {
    return `abliteratedai:${this.modelName}`;
  }

  toString(): string {
    return `[AbliteratedAI Provider ${this.modelName}]`;
  }

  toJSON() {
    return {
      provider: 'abliteratedai',
      model: this.modelName,
      config: {
        ...this.config,
        apiKey: undefined,
      },
    };
  }
}

export function createAbliteratedAIProvider(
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
      'AbliteratedAI provider requires a model name. Use format: abliteratedai:<model_name> or abliteratedai:chat:<model_name>',
    );
  }

  const providerOptions = options.providerOptions ?? options.config ?? {};

  return new AbliteratedAIProvider(modelName, {
    ...providerOptions,
    id: options.id ?? providerOptions.id,
    env: providerOptions.env ?? options.env,
  });
}

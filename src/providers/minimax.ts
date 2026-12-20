import { resolveConfiguredApiKey } from './credentials';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { prepareOpenAiReasoningEffort } from './openai/prepare';
import { getOpenAICompletionTokenDetails } from './openai/util';
import { serializeProvider } from './serialization';
import { calculateCachedTokenCost } from './shared';

import type { EnvOverrides } from '../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
} from '../types/index';
import type { OpenAiChatCompletionCostData } from './openai/chat';
import type { OpenAiCompletionOptions } from './openai/types';

const MINIMAX_API_BASE_URL = 'https://api.minimax.io/v1';
const MINIMAX_API_KEY_ENV_VAR = 'MINIMAX_API_KEY';

type MiniMaxConfig = OpenAiCompletionOptions & {
  cacheReadCost?: number;
};

type MiniMaxModelCost = {
  input: number;
  output: number;
  cache_read: number;
  longContext?: {
    threshold: number;
    input: number;
    output: number;
    cache_read: number;
  };
};

type MiniMaxModel = {
  id: string;
  cost: MiniMaxModelCost;
  supportsReasoningEffort?: boolean;
  usHostingPremium?: boolean;
};

type MiniMaxProviderOptions = Omit<ProviderOptions, 'config'> & {
  config?: {
    config?: MiniMaxConfig;
    id?: string;
    env?: EnvOverrides;
  };
};

// Pay-as-you-go rates: https://platform.minimax.io/docs/pricing/overview
export const MINIMAX_CHAT_MODELS: MiniMaxModel[] = [
  {
    id: 'MiniMax-M4',
    cost: { input: 0.8 / 1e6, output: 3.1 / 1e6, cache_read: 0.05 / 1e6 },
    supportsReasoningEffort: true,
    usHostingPremium: true,
  },
  {
    id: 'MiniMax-M4-Highspeed',
    cost: { input: 1.6 / 1e6, output: 6.2 / 1e6, cache_read: 0.1 / 1e6 },
    supportsReasoningEffort: true,
    usHostingPremium: true,
  },
  {
    id: 'MiniMax-M3.1-Flash',
    cost: { input: 0.15 / 1e6, output: 0.6 / 1e6, cache_read: 0.015 / 1e6 },
    supportsReasoningEffort: true,
  },
  {
    id: 'DeepSeek-Flash',
    cost: { input: 0.3 / 1e6, output: 1.2 / 1e6, cache_read: 0.006 / 1e6 }, // Peak
    supportsReasoningEffort: true,
  },
  {
    id: 'MiniMax-M3',
    cost: {
      input: 0.3 / 1e6,
      output: 1.2 / 1e6,
      cache_read: 0.06 / 1e6,
      longContext: {
        threshold: 512_000,
        input: 0.6 / 1e6,
        output: 2.4 / 1e6,
        cache_read: 0.12 / 1e6,
      },
    },
  },
  {
    id: 'MiniMax-M2.7',
    cost: {
      input: 0.3 / 1e6,
      output: 1.2 / 1e6,
      cache_read: 0.06 / 1e6,
    },
  },
  {
    id: 'MiniMax-M2.7-highspeed',
    cost: {
      input: 0.6 / 1e6,
      output: 2.4 / 1e6,
      cache_read: 0.06 / 1e6,
    },
  },
];

/**
 * Calculate MiniMax cost based on model name and token usage
 */
export function calculateMiniMaxCost(
  modelName: string,
  config: MiniMaxConfig,
  promptTokens?: number,
  completionTokens?: number,
  cachedTokens?: number,
): number | undefined {
  const model = MINIMAX_CHAT_MODELS.find((m) => m.id === modelName);
  const longContext = model?.cost.longContext;
  const rates =
    longContext && (promptTokens ?? 0) > longContext.threshold ? longContext : model?.cost;
  const priority = modelName === 'MiniMax-M3' && config.service_tier === 'priority';
  const usHosting =
    model?.usHostingPremium && URL.parse(config.apiBaseUrl ?? '')?.hostname === 'api-us.minimax.io';
  const multiplier = usHosting || priority ? 1.5 : 1;

  return calculateCachedTokenCost(
    rates && { input: rates.input * multiplier, output: rates.output * multiplier },
    // MiniMax keeps its published cache rate even with a custom input price.
    { ...config, cacheReadCost: config.cacheReadCost ?? (rates && rates.cache_read * multiplier) },
    promptTokens,
    completionTokens,
    cachedTokens,
  );
}

class MiniMaxProvider extends OpenAiChatCompletionProvider {
  declare config: MiniMaxConfig;

  constructor(modelName: string, providerOptions: MiniMaxProviderOptions) {
    const minimaxConfig = providerOptions.config?.config ?? {};

    super(modelName, {
      id: providerOptions.config?.id ?? providerOptions.id,
      env: providerOptions.config?.env ?? providerOptions.env,
      config: {
        ...minimaxConfig,
        apiKeyEnvar: minimaxConfig.apiKeyEnvar ?? MINIMAX_API_KEY_ENV_VAR,
        apiBaseUrl: minimaxConfig.apiBaseUrl ?? MINIMAX_API_BASE_URL,
      },
    });
  }

  override getApiKey(): string | undefined {
    return resolveConfiguredApiKey(this);
  }

  override getApiUrl(): string {
    return this.config.apiBaseUrl ?? MINIMAX_API_BASE_URL;
  }

  protected override getMissingApiKeyErrorMessage(): string {
    return (
      `MiniMax API key is not set. Set the ${this.config.apiKeyEnvar ?? MINIMAX_API_KEY_ENV_VAR} ` +
      'environment variable or add `apiKey` to the provider config.'
    );
  }

  id(): string {
    return `minimax:${this.modelName}`;
  }

  toString(): string {
    return `[MiniMax Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, 'minimax');
  }

  override async getOpenAiBody(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ) {
    const result = await super.getOpenAiBody(prompt, context, callApiOptions);
    const { body, config } = result;

    if (body.function_call !== undefined) {
      throw new Error(
        'MiniMax does not support function_call. Use tools and tool_choice for tool calling instead.',
      );
    }

    // The base provider forwards reasoning_effort only for models it recognizes.
    if (
      config.reasoning_effort != null &&
      body.reasoning_effort === undefined &&
      MINIMAX_CHAT_MODELS.some((model) => model.id === body.model && model.supportsReasoningEffort)
    ) {
      body.reasoning_effort = prepareOpenAiReasoningEffort(config.reasoning_effort, context?.vars);
    }

    // Normalize explicit token limits without letting a provider-level alias
    // override a prompt-level limit. Passthrough wins within each layer.
    const promptConfig = (context?.prompt?.config ?? {}) as OpenAiCompletionOptions;
    const promptPassthrough = promptConfig.passthrough as
      | { max_completion_tokens?: unknown; max_tokens?: unknown }
      | undefined;
    const maxCompletionTokens =
      promptPassthrough?.max_completion_tokens ??
      promptPassthrough?.max_tokens ??
      promptConfig.max_completion_tokens ??
      promptConfig.max_tokens ??
      config.passthrough?.max_completion_tokens ??
      config.passthrough?.max_tokens ??
      config.max_completion_tokens ??
      config.max_tokens;
    if (maxCompletionTokens === undefined) {
      delete body.max_completion_tokens;
    } else {
      body.max_completion_tokens = maxCompletionTokens;
    }
    delete body.max_tokens;

    // Leave sampling to MiniMax unless configured, even if OPENAI_* defaults are set.
    for (const key of ['temperature', 'top_p', 'presence_penalty', 'frequency_penalty'] as const) {
      if (config[key] === undefined && config.passthrough?.[key] === undefined) {
        delete body[key];
      }
    }

    return result;
  }

  protected override calculateResponseCost(
    data: OpenAiChatCompletionCostData,
    config: OpenAiCompletionOptions,
    cached: boolean,
  ): number | undefined {
    if (cached) {
      return 0;
    }
    return calculateMiniMaxCost(
      this.getBillingModelName(config),
      {
        ...config,
        apiBaseUrl: this.getApiUrl(),
        service_tier:
          (data.service_tier ?? config.service_tier) === 'priority' ? 'priority' : undefined,
      },
      data.usage?.prompt_tokens,
      data.usage?.completion_tokens,
      getOpenAICompletionTokenDetails(data.usage ?? {})?.cacheReadInputTokens,
    );
  }
}

export function createMiniMaxProvider(
  providerPath: string,
  options: MiniMaxProviderOptions = {},
): ApiProvider {
  const splits = providerPath.split(':');
  const modelName = splits.slice(1).join(':') || 'MiniMax-M3';
  return new MiniMaxProvider(modelName, options);
}

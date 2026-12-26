import logger from '../logger';
import { resolveConfiguredApiKey } from './credentials';
import { applyExplicitChatParameters, OpenAiChatCompletionProvider } from './openai/chat';
import { getOpenAICompletionTokenDetails } from './openai/util';
import { serializeProvider } from './serialization';
import { clampCachedTokens } from './shared';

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
};

type MiniMaxProviderOptions = Omit<ProviderOptions, 'config'> & {
  config?: {
    config?: MiniMaxConfig;
    id?: string;
    env?: EnvOverrides;
  };
};

export const MINIMAX_CHAT_MODELS: MiniMaxModel[] = [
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
  if (!Number.isFinite(promptTokens) || !Number.isFinite(completionTokens)) {
    return undefined;
  }

  const model = MINIMAX_CHAT_MODELS.find((m) => m.id === modelName);
  const billableCachedTokens = clampCachedTokens(cachedTokens, promptTokens!);
  const uncachedPromptTokens = promptTokens! - billableCachedTokens;
  const modelCost =
    model?.cost.longContext && promptTokens! > model.cost.longContext.threshold
      ? model.cost.longContext
      : model?.cost;
  const tierMultiplier = modelName === 'MiniMax-M3' && config.service_tier === 'priority' ? 1.5 : 1;
  const inputCost =
    config.inputCost ?? config.cost ?? (modelCost && modelCost.input * tierMultiplier);
  const outputCost =
    config.outputCost ?? config.cost ?? (modelCost && modelCost.output * tierMultiplier);
  // Explicit rates also price private deployment aliases without a model-table entry.
  if (inputCost === undefined || outputCost === undefined) {
    return undefined;
  }
  const cacheReadCost =
    config.cacheReadCost ?? (modelCost && modelCost.cache_read * tierMultiplier) ?? inputCost;

  const inputCostTotal = inputCost * uncachedPromptTokens;
  const cacheReadCostTotal = cacheReadCost * billableCachedTokens;
  const outputCostTotal = outputCost * completionTokens!;

  logger.debug(
    `MiniMax cost calculation for ${modelName}: ` +
      `promptTokens=${promptTokens}, completionTokens=${completionTokens}, ` +
      `cachedTokens=${billableCachedTokens}, ` +
      `inputCost=${inputCostTotal}, cacheReadCost=${cacheReadCostTotal}, outputCost=${outputCostTotal}`,
  );

  return inputCostTotal + cacheReadCostTotal + outputCostTotal;
}

class MiniMaxProvider extends OpenAiChatCompletionProvider {
  config: MiniMaxConfig;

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

    this.config = {
      ...minimaxConfig,
      apiKeyEnvar: minimaxConfig.apiKeyEnvar ?? MINIMAX_API_KEY_ENV_VAR,
      apiBaseUrl: minimaxConfig.apiBaseUrl ?? MINIMAX_API_BASE_URL,
    };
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
    if (result.body.function_call !== undefined) {
      throw new Error(
        'MiniMax does not support function_call. Use tools and tool_choice for tool calling instead.',
      );
    }

    applyExplicitChatParameters(result, context?.prompt?.config, true);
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
    const passthroughModel = (config.passthrough as { model?: unknown } | undefined)?.model;
    const modelName = typeof passthroughModel === 'string' ? passthroughModel : this.modelName;
    return calculateMiniMaxCost(
      modelName,
      {
        ...config,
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

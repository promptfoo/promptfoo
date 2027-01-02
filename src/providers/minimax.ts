import { resolveConfiguredApiKey } from './credentials';
import { applyExplicitChatParameters, OpenAiChatCompletionProvider } from './openai/chat';
import { prepareOpenAiReasoningEffort } from './openai/prepare';
import { getOpenAICacheReadInputTokens } from './openai/util';
import { serializeProvider } from './serialization';
import { calculateCachedTokenCost, tokenRates } from './shared';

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

type MiniMaxRates = ReturnType<typeof tokenRates>;
type MiniMaxModel = {
  id: string;
  cost: MiniMaxRates & { longContext?: MiniMaxRates & { threshold: number } };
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
    cost: tokenRates(0.8, 0.05, 3.1),
    supportsReasoningEffort: true,
    usHostingPremium: true,
  },
  {
    id: 'MiniMax-M4-Highspeed',
    cost: tokenRates(1.6, 0.1, 6.2),
    supportsReasoningEffort: true,
    usHostingPremium: true,
  },
  {
    id: 'MiniMax-M3.1-Flash',
    cost: tokenRates(0.15, 0.015, 0.6),
    supportsReasoningEffort: true,
  },
  {
    id: 'DeepSeek-Flash',
    cost: tokenRates(0.3, 0.006, 1.2), // Peak
    supportsReasoningEffort: true,
  },
  {
    id: 'MiniMax-M3',
    cost: {
      ...tokenRates(0.3, 0.06, 1.2),
      longContext: { threshold: 512_000, ...tokenRates(0.6, 0.12, 2.4) },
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
    // A flat price covers all tokens. An input-only override keeps the published cache rate.
    {
      ...config,
      cacheReadCost:
        config.cacheReadCost ?? config.cost ?? (rates && rates.cachedInput * multiplier),
    },
    promptTokens,
    completionTokens,
    cachedTokens,
  );
}

function getReasoningEffort(config?: { passthrough?: object; reasoning_effort?: unknown }) {
  const value = (config?.passthrough as { reasoning_effort?: unknown } | undefined)
    ?.reasoning_effort;
  // Only undefined falls through. An explicit null clears the inherited value.
  return value === undefined ? config?.reasoning_effort : value;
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
    if (result.body.function_call !== undefined) {
      throw new Error(
        'MiniMax does not support function_call. Use tools and tool_choice for tool calling instead.',
      );
    }

    const { body } = result;
    // Use the final model after applying prompt overrides, not the provider ID.
    if (
      MINIMAX_CHAT_MODELS.some((model) => model.id === body.model && model.supportsReasoningEffort)
    ) {
      const override = getReasoningEffort(context?.prompt?.config);
      const effort = override === undefined ? getReasoningEffort(this.config) : override;
      if (effort == null) {
        delete body.reasoning_effort;
      } else {
        body.reasoning_effort = prepareOpenAiReasoningEffort(effort, context?.vars);
      }
    }

    if (body.model === 'MiniMax-M3.1-Flash' || body.model === 'MiniMax-M4') {
      delete body.service_tier;
    }

    applyExplicitChatParameters(result, context?.prompt?.config, true);
    return result;
  }

  protected override calculateResponseCost(
    data: OpenAiChatCompletionCostData,
    config: OpenAiCompletionOptions,
  ): number | undefined {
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
      getOpenAICacheReadInputTokens(data.usage),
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

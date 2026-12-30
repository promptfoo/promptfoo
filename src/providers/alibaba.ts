import { OpenAiChatCompletionProvider } from './openai/chat';
import { OpenAiEmbeddingProvider } from './openai/embedding';

import type { CallApiContextParams, CallApiOptionsParams, ProviderOptions } from '../types/index';

const API_BASE_URL = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1';

function getAlibabaProviderOptions(modelName: string, options: ProviderOptions) {
  if (!modelName) {
    throw new Error('Alibaba modelName is required');
  }
  return {
    ...options,
    config: {
      ...options.config,
      apiBaseUrl: options.config?.apiBaseUrl ?? API_BASE_URL,
      apiKeyEnvar: 'DASHSCOPE_API_KEY',
    },
  };
}

/**
 * Models that count reasoning toward max_tokens by default, like Qwen4.
 * https://www.alibabacloud.com/help/en/model-studio/api-compatibility-upgrade-notice
 * https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions
 */
const SHARED_OUTPUT_LIMIT_MODELS = new Set([
  'deepseek-v4.1-flash',
  'deepseek-v4-pro',
  'deepseek-v4-pro-0813',
  'deepseek-v4-flash-0731',
  'glm-5.3',
  'glm-5.2',
]);

function countsReasoningInMaxTokens(modelName: string): boolean {
  return /^qwen4(?:[.-]|$)/.test(modelName) || SHARED_OUTPUT_LIMIT_MODELS.has(modelName);
}

// The aliases compete across layers. An explicit null clears an inherited limit.
function requestedTokenLimit(...layers: unknown[]) {
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') {
      continue;
    }
    for (const field of ['max_completion_tokens', 'max_tokens'] as const) {
      const value = (layer as Record<string, unknown>)[field];
      if (value !== undefined) {
        return { field, value };
      }
    }
  }
  return undefined;
}

export class AlibabaChatCompletionProvider extends OpenAiChatCompletionProvider {
  protected override getGenAISystem(): string {
    return 'alibaba';
  }

  constructor(modelName: string, options: ProviderOptions = {}) {
    super(modelName, getAlibabaProviderOptions(modelName, options));
  }

  // These models think by default. Treating them as reasoning models forwards
  // reasoning_effort and max_completion_tokens, and skips the base max_tokens
  // default (1024), which would also cap the reasoning.
  protected override isReasoningModel(modelName = this.getCapabilityModelName()): boolean {
    return countsReasoningInMaxTokens(modelName) || super.isReasoningModel(modelName);
  }

  protected override isReasoningCapabilityModel(modelName: string): boolean {
    return countsReasoningInMaxTokens(modelName) || super.isReasoningCapabilityModel(modelName);
  }

  // They accept temperature in thinking mode.
  protected override supportsTemperature(modelName = this.getCapabilityModelName()): boolean {
    return countsReasoningInMaxTokens(modelName) || super.supportsTemperature(modelName);
  }

  protected override supportsTemperatureForCapabilityModel(modelName: string): boolean {
    return (
      countsReasoningInMaxTokens(modelName) ||
      super.supportsTemperatureForCapabilityModel(modelName)
    );
  }

  override async getOpenAiBody(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ) {
    const result = await super.getOpenAiBody(prompt, context, callApiOptions);
    const { body } = result;
    if (typeof body.model !== 'string' || !countsReasoningInMaxTokens(body.model)) {
      return result;
    }

    const promptConfig = context?.prompt?.config;
    const limit = requestedTokenLimit(
      promptConfig?.passthrough,
      promptConfig,
      this.config.passthrough,
      this.config,
    );
    if (!limit) {
      return result;
    }

    // With a separate thinking budget, GLM-5.2's max_tokens caps only the answer.
    const answerOnly =
      body.model === 'glm-5.2' && body.thinking_budget != null && limit.field === 'max_tokens';
    delete body.max_tokens;
    delete body.max_completion_tokens;
    if (limit.value !== null) {
      body[answerOnly ? 'max_tokens' : 'max_completion_tokens'] = limit.value;
    }
    return result;
  }
}

export class AlibabaEmbeddingProvider extends OpenAiEmbeddingProvider {
  constructor(modelName: string, options: ProviderOptions = {}) {
    super(modelName, getAlibabaProviderOptions(modelName, options));
  }
}

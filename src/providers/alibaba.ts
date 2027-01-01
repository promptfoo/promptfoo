import { OpenAiChatCompletionProvider } from './openai/chat';
import { OpenAiEmbeddingProvider } from './openai/embedding';

import type { ProviderOptions } from '../types/index';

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

export class AlibabaChatCompletionProvider extends OpenAiChatCompletionProvider {
  protected override getGenAISystem(): string {
    return 'alibaba';
  }

  constructor(modelName: string, options: ProviderOptions = {}) {
    super(modelName, getAlibabaProviderOptions(modelName, options));
  }
}

export class AlibabaEmbeddingProvider extends OpenAiEmbeddingProvider {
  constructor(modelName: string, options: ProviderOptions = {}) {
    super(modelName, getAlibabaProviderOptions(modelName, options));
  }
}

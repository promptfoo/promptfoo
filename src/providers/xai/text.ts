import invariant from '../../util/invariant';
import { createXAIProvider, getXAIChatApiUrl } from './chat';
import { XAIResponsesProvider } from './responses';
import { canUseXAIResponses } from './shorthand';

import type { ApiProvider, ProviderOptions } from '../../types/providers';

export function createXAITextProvider(
  modelName: string,
  options: ProviderOptions = {},
): ApiProvider {
  invariant(modelName, 'Model name is required');
  // XAI_API_BASE_URL is a setting of the explicit Responses provider. Preserve
  // the original endpoint and credential namespace of shorthand IDs and graders.
  const config = {
    ...options.config,
    apiKeyEnvar: 'XAI_API_KEY',
    apiBaseUrl: getXAIChatApiUrl(options.config),
  };
  if (canUseXAIResponses(modelName, { ...options, config })) {
    return new XAIResponsesProvider(modelName, {
      ...options,
      config: { ...config, apiBaseUrl: config.apiBaseUrl.replace(/\/$/, '') },
      preserveChatDefaults: true,
    });
  }
  return createXAIProvider(`xai:${modelName}`, {
    ...options,
    config: { config: options.config },
  });
}

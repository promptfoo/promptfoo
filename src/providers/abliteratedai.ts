import { type ProviderCreatorOptions, resolveProviderCreatorInput } from './creator';
import { OpenAiGatewayChatProvider } from './openai/gateway';

import type { ApiProvider, ProviderOptions } from '../types/providers';

class AbliteratedAIProvider extends OpenAiGatewayChatProvider {
  constructor(model: string, options: ProviderOptions) {
    super(
      model,
      {
        ...options,
        config: { ...options.config, showThinking: options.config?.showThinking ?? false },
      },
      'AbliteratedAI',
      ['https://api.abliteratedai.io'],
    );
  }
}

export function createAbliteratedAIProvider(
  providerPath: string,
  options: ProviderCreatorOptions = {},
): ApiProvider {
  const [, first, ...rest] = providerPath.split(':');
  const model = first === 'chat' ? rest.join(':') : [first, ...rest].join(':');
  if (!model.trim() || model.startsWith(':')) {
    throw new Error(
      'AbliteratedAI provider requires a model name. Use format: abliteratedai:<model_name> or abliteratedai:chat:<model_name>',
    );
  }
  return new AbliteratedAIProvider(model, resolveProviderCreatorInput(options));
}

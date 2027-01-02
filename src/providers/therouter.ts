import { type ProviderCreatorOptions, resolveProviderCreatorInput } from './creator';
import { hasHeaderOverride } from './openai';
import { OpenAiGatewayChatProvider } from './openai/gateway';
import { modelNameFromProviderPath } from './shared';

import type { ApiProvider, ProviderOptions } from '../types/providers';

const globalOrigin = 'https://api.therouter.ai';
const apacOrigin = 'https://hk-api.therouter.ai';
const THEROUTER_APAC_API_BASE_URL = `${apacOrigin}/v1`;

export class TheRouterProvider extends OpenAiGatewayChatProvider {
  constructor(model: string, options: ProviderOptions) {
    const { config = {} } = options;
    const { headers } = config;
    super(
      model,
      {
        ...options,
        config: {
          ...config,
          apiBaseUrl:
            config.apiBaseUrl?.trim() ||
            (config.region === 'apac' ? THEROUTER_APAC_API_BASE_URL : undefined),
          headers: {
            ...(!hasHeaderOverride(headers, 'HTTP-Referer') && {
              'HTTP-Referer': 'https://promptfoo.dev/',
            }),
            ...(!hasHeaderOverride(headers, 'X-Title') && { 'X-Title': 'promptfoo' }),
            ...headers,
          },
        },
      },
      'TheRouter',
      [globalOrigin, apacOrigin],
    );
  }
}

export function createTheRouterProvider(
  providerPath: string,
  options: ProviderCreatorOptions = {},
): ApiProvider {
  const model = modelNameFromProviderPath(providerPath, 1);
  if (!model.trim() || model.startsWith(':')) {
    throw new Error('Invalid therouter provider path. Expected therouter:<model>.');
  }
  return new TheRouterProvider(model, resolveProviderCreatorInput(options));
}

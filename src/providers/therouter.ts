import { type ProviderCreatorOptions, resolveProviderCreatorInput } from './creator';
import { hasHeaderOverride } from './openai';
import { OpenAiGatewayChatProvider } from './openai/gateway';
import {
  applyGpt6SamplingRules,
  getGpt6ChatReasoningEffort,
  getGpt6Variant,
  isGpt6Model,
} from './openai/gpt6';
import { prepareOpenAiReasoningEffort } from './openai/prepare';
import { modelNameFromProviderPath } from './shared';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
} from '../types/providers';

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

  override async getOpenAiBody(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ) {
    const result = await super.getOpenAiBody(prompt, context, callApiOptions);
    const { body } = result;
    // Chat handles the primary. GPT-6 fallbacks share its request, including sampling controls.
    const variants = Array.isArray(body.models)
      ? body.models.map(getGpt6Variant).filter((variant) => variant !== undefined)
      : [];
    if (variants.length && !isGpt6Model(body.model)) {
      body.reasoning_effort =
        getGpt6ChatReasoningEffort(this.config, context?.prompt?.config, (value) =>
          prepareOpenAiReasoningEffort(value, context?.vars),
        ) || undefined;
    }
    for (const variant of variants) {
      applyGpt6SamplingRules(body, variant, body.reasoning_effort);
    }
    return result;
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

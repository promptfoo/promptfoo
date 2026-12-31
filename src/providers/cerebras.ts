import { resolveProviderCreatorInput } from './creator';
import { calculateCustomUsageCost, extractOpenAIBillingUsage } from './openai/billing';
import { type OpenAiChatCompletionCostData, OpenAiChatCompletionProvider } from './openai/chat';
import { CHAT_RESOLVED_OPTION_NAMES, splitLocalOptions } from './openai/localOptions';
import { getReportedChatUsage } from './openai/util';

import type { ApiProvider, CallApiContextParams, CallApiOptionsParams } from '../types/index';
import type { ProviderCreatorOptions } from './creator';
import type { OpenAiCompletionOptions } from './openai/types';

const HOSTED_API = 'https://api.cerebras.ai/v1';
// Developer tier rates from https://www.cerebras.ai/pricing.
const TEXT_RATES = new Map([
  ['gpt-oss-120b', { input: 0.35e-6, output: 0.75e-6 }],
  ['qwen-3.8-27b', { input: 0.99e-6, output: 1.49e-6 }],
  ['inkling-2-small', { input: 0.19e-6, output: 1.5e-6 }],
]);

class CerebrasProvider extends OpenAiChatCompletionProvider {
  override getOrganization(): string | undefined {
    return this.config.organization;
  }

  override async getOpenAiBody(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ) {
    const { body, config } = await super.getOpenAiBody(prompt, context, callApiOptions);

    // Cerebras API doesn't support both max_tokens and max_completion_tokens
    if (body.max_completion_tokens != null) {
      delete body.max_tokens;
    }

    // Explicit passthrough can also contain credentials and local billing options.
    for (const key of Object.keys(splitLocalOptions(body).localOptions)) {
      delete body[key];
    }

    return { body, config };
  }

  protected override calculateResponseCost(
    data: OpenAiChatCompletionCostData,
    config: OpenAiCompletionOptions,
    cached: boolean,
  ): number | undefined {
    if (cached) {
      return 0;
    }

    if (!data.usage) {
      return undefined;
    }
    const { prompt_tokens: input, completion_tokens: output, total_tokens: total } = data.usage;
    if (
      [input, output, total].some(
        (n) => typeof n === 'number' && (!Number.isSafeInteger(n) || n < 0),
      )
    ) {
      return undefined;
    }
    const rates = { ...config.passthrough, ...config };
    // Catalog prices require both meters and apply only to text. Never guess the
    // input/output split or charge an unpriced audio token at the text rate.
    const report = getReportedChatUsage(data.usage);
    if (report?.valid && report.complete && this.getApiUrl().replace(/\/$/, '') === HOSTED_API) {
      const catalog = TEXT_RATES.get(this.getBillingModelName(config));
      rates.inputCost ??= rates.cost ?? catalog?.input;
      rates.outputCost ??= rates.cost ?? catalog?.output;
    }
    return calculateCustomUsageCost(extractOpenAIBillingUsage(data.usage), rates, false);
  }
}

export function createCerebrasProvider(
  providerPath: string,
  options: ProviderCreatorOptions = {},
): ApiProvider {
  const providerOptions = resolveProviderCreatorInput(options);
  const modelName = providerPath.split(':').slice(1).join(':');

  const config = providerOptions.config || {};
  // Only genuine model parameters belong in the request body; promptfoo's own settings
  // (credentials, headers, cost overrides, basePath) stay local. Options the chat provider
  // resolves itself stay at the top level, where it finds them.
  const { localOptions, modelParameters } = splitLocalOptions(config, CHAT_RESOLVED_OPTION_NAMES);

  return new CerebrasProvider(modelName, {
    ...providerOptions,
    config: {
      ...localOptions,
      apiBaseUrl: localOptions.apiBaseUrl || HOSTED_API,
      apiKeyEnvar: localOptions.apiKeyEnvar || 'CEREBRAS_API_KEY',
      passthrough: { ...modelParameters, ...config.passthrough },
    },
  });
}

import { type ProviderCreatorOptions, resolveProviderCreatorInput } from './creator';
import { hasHeaderOverride } from './openai';
import { calculateCustomUsageCost, extractOpenAIBillingUsage } from './openai/billing';
import { OpenAiGatewayChatProvider } from './openai/gateway';
import {
  getReportedChatUsage,
  normalizeOpenAiBillingModelName,
  OPENAI_BILLING_MODELS,
} from './openai/util';
import { modelNameFromProviderPath } from './shared';

import type { ApiProvider, ProviderOptions } from '../types/providers';
import type { OpenAiChatCompletionCostData } from './openai/chat';
import type { OpenAiBillingConfig } from './openai/config';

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

  protected override calculateResponseCost(
    data: OpenAiChatCompletionCostData & { model?: unknown },
    config: OpenAiBillingConfig & { models?: unknown; passthrough?: { models?: unknown } },
    cached: boolean,
  ): number | undefined {
    const models = config.models ?? config.passthrough?.models;
    // The request has already rendered any routing callback. Never invoke it again for billing.
    const hasFallbacks = Array.isArray(models) ? models.length > 0 : typeof models === 'function';
    if (!hasFallbacks) {
      return super.calculateResponseCost(data, config, cached);
    }

    const report = getReportedChatUsage(data.usage);
    if (!report?.valid || !report.complete) {
      return undefined;
    }

    // Only a known response model can select catalog rates or a search surcharge.
    const model =
      typeof data.model === 'string'
        ? normalizeOpenAiBillingModelName(data.model.trim())
        : undefined;
    if (!OPENAI_BILLING_MODELS.some(({ id }) => id === model)) {
      return calculateCustomUsageCost(extractOpenAIBillingUsage(report.usage), config, cached);
    }
    return super.calculateResponseCost(
      data,
      { ...config, passthrough: { ...config.passthrough, model } },
      cached,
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

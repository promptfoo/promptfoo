import { resolveProviderApiKey } from '../credentials';
import { prepareOpenAiResponsesInput } from '../openai/prepare';
import { OpenAiResponsesProvider } from '../openai/responses';
import { OpenAiChatOnlyRequestError, sharedChatOnlyOptions } from '../openai/routing';
import { validateFunctionCall } from '../openai/util';
import { serializeProvider } from '../serialization';
import { withResponseCacheMetadata } from '../shared';
import {
  assertXAIServiceTier,
  calculateXAIUsageCost,
  createXAIProvider,
  GROK_5_BETA,
  getXAIChatApiUrl,
  getXAIOutputLimit,
  getXAIReasoningOption,
  getXAIRequestModel,
  getXAIRequestSettings,
  isNativeXAIEndpoint,
  normalizeXAIConfig,
  omitUnsupportedXAISampling,
  XAI_CHAT_MODELS,
} from './chat';
import { resolveXAIReasoning } from './responses';

import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
} from '../../types/index';
import type { OpenAiChatCompletionProvider } from '../openai/chat';
import type { OpenAiBillingConfig } from '../openai/config';

const responsesModels = new Set(
  XAI_CHAT_MODELS.filter((model) => model.responses).flatMap((model) => [
    model.id,
    ...(model.aliases ?? []),
  ]),
);
const chatOptions = [...sharedChatOnlyOptions, 'search_parameters', 'top_logprobs', 'organization'];
// The beta only accepts a single sample. Validate n locally without forcing Chat.
const grok5ChatOptions = chatOptions.filter((key) => key !== 'n');

function canUseResponses(modelName: string, config: Record<string, any>) {
  const options = modelName === GROK_5_BETA ? grok5ChatOptions : chatOptions;
  return (
    responsesModels.has(modelName) &&
    isNativeXAIEndpoint(config.apiBaseUrl ?? 'https://api.x.ai/v1') &&
    !config.mcp?.enabled &&
    config.apiKeyRequired !== false &&
    config.passthrough?.response_format === undefined &&
    !options.some((key) => config[key] !== undefined || config.passthrough?.[key] !== undefined)
  );
}

function containsCustomTools(items: unknown) {
  return (
    Array.isArray(items) &&
    items.some((item) => item?.type === 'custom' || item?.type === 'custom_tool_call')
  );
}

/** Request and pricing differences for xAI on the OpenAI-compatible Responses transport. */
export class XAITextProvider extends OpenAiResponsesProvider {
  private readonly endpoint = getXAIChatApiUrl(this.modelName, this.config);

  getApiUrl() {
    return this.config.apiBaseUrl ?? this.endpoint;
  }

  getApiKey() {
    return resolveProviderApiKey(this.config, this.env, ['XAI_API_KEY']);
  }

  id() {
    return `xai:${this.modelName}`;
  }

  toString() {
    return `[xAI Responses Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, 'xai');
  }

  getOrganization() {
    return undefined;
  }

  validateFunctionToolCall(output: string | object, vars?: CallApiContextParams['vars']) {
    validateFunctionCall(output, undefined, vars);
  }

  protected getShorthandOutputLimit(
    defaultLimit: number | undefined,
    context?: CallApiContextParams,
  ) {
    const settings = getXAIRequestSettings(this.modelName, this.config, context);
    return getXAIOutputLimit(settings, defaultLimit);
  }

  protected prepareResponsesInput(prompt: string) {
    return prepareOpenAiResponsesInput(prompt, true);
  }

  protected createChatFallback(): OpenAiChatCompletionProvider {
    const config: ProviderOptions['config'] = { ...this.config, apiBaseUrl: this.getApiUrl() };
    return createXAIProvider(`xai:${this.modelName}`, {
      id: this.id(),
      env: this.env,
      config,
    });
  }

  async getOpenAiBody(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ) {
    const settings = getXAIRequestSettings(this.modelName, this.config, context);
    const { config, model } = settings;
    if (options?.includeLogProbs || !canUseResponses(model, config)) {
      throw new OpenAiChatOnlyRequestError();
    }

    const reasoning = resolveXAIReasoning(model, getXAIReasoningOption(settings), context?.vars);

    const request = await super.getOpenAiBody(prompt, context, options);
    const { body } = request;
    if (!body.previous_response_id) {
      body.store ??= false;
    }
    if (containsCustomTools(body.tools) || containsCustomTools(body.input)) {
      throw new OpenAiChatOnlyRequestError();
    }
    assertXAIServiceTier(body.service_tier);
    body.reasoning = reasoning as typeof body.reasoning;
    delete body.reasoning_effort;
    omitUnsupportedXAISampling(model, body);
    return request;
  }

  protected applyBilling(
    result: ProviderResponse,
    data: any,
    config: OpenAiBillingConfig,
    cached: boolean,
  ) {
    if (cached) {
      return withResponseCacheMetadata({ ...result, cost: 0 }, true);
    }
    return {
      ...result,
      cost: calculateXAIUsageCost(this.modelName, config, data, this.getApiUrl()),
    };
  }

  async callApi(prompt: string, context?: CallApiContextParams, options?: CallApiOptionsParams) {
    try {
      return await super.callApi(prompt, context, options);
    } catch (error) {
      if (options?.abortSignal?.aborted) {
        throw error;
      }
      return {
        error: `xAI request error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}

export function createXAITextProvider(
  modelName: string,
  options: ProviderOptions = {},
): XAITextProvider | OpenAiChatCompletionProvider {
  const config = normalizeXAIConfig(modelName, options.config);
  if (modelName && canUseResponses(getXAIRequestModel(modelName, config), config)) {
    return new XAITextProvider(modelName, { ...options, config, preserveChatDefaults: true });
  }
  return createXAIProvider(`xai:${modelName}`, options);
}

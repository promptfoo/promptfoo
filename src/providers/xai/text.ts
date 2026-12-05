import { resolveProviderApiKey } from '../credentials';
import { prepareOpenAiResponsesInput } from '../openai/prepare';
import { OpenAiResponsesProvider } from '../openai/responses';
import { OpenAiChatOnlyRequestError, sharedChatOnlyOptions } from '../openai/routing';
import { validateFunctionCall } from '../openai/util';
import { serializeProvider } from '../serialization';
import {
  getOpenAIChatOutputLimitFromEnv,
  getOpenAICompletionTokenLimitFromEnv,
  withResponseCacheMetadata,
} from '../shared';
import {
  assertXAIServiceTier,
  calculateXAIUsageCost,
  createXAIProvider,
  GROK_REASONING_EFFORT_MODELS,
  GROK_REASONING_MODELS,
  getXAIChatApiUrl,
  getXAIRequestModel,
  getXAIRequestOption,
  normalizeXAIConfig,
  omitUnsupportedXAISampling,
  usesXAIChatLimitAliases,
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

function canUseResponses(modelName: string, config: Record<string, any>) {
  const url = URL.parse(config.apiBaseUrl ?? 'https://api.x.ai/v1');
  return (
    responsesModels.has(getXAIRequestModel(modelName, config)) &&
    url?.protocol === 'https:' &&
    /^(?:[\w-]+\.)?api\.x\.ai$/.test(url.host) &&
    /^\/v1\/?$/.test(url.pathname) &&
    !url.search &&
    !url.hash &&
    !config.mcp?.enabled &&
    config.apiKeyRequired !== false &&
    config.passthrough?.response_format === undefined &&
    !chatOptions.some((key) => config[key] !== undefined || config.passthrough?.[key] !== undefined)
  );
}

/** Request and pricing differences for xAI on the OpenAI-compatible Responses transport. */
export class XAITextProvider extends OpenAiResponsesProvider {
  private readonly endpoint = getXAIChatApiUrl(this.config);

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
    const config = { ...this.config, ...context?.prompt?.config };
    const model = getXAIRequestModel(this.modelName, config);
    const scopes = [context?.test?.options, context?.prompt?.config, this.config];
    if (usesXAIChatLimitAliases(model, config)) {
      return (
        getXAIRequestOption(
          ['max_output_tokens', 'max_completion_tokens', 'max_tokens'],
          ...scopes,
        ) ?? getOpenAIChatOutputLimitFromEnv()
      );
    }
    // Older models selected a single Chat limit based on reasoning support.
    const reasoning = GROK_REASONING_MODELS.includes(model);
    const primary = reasoning ? 'max_completion_tokens' : 'max_tokens';
    const fallback = reasoning ? 'max_tokens' : 'max_completion_tokens';
    return (
      getXAIRequestOption(['max_output_tokens', primary], ...scopes) ??
      getXAIRequestOption(fallback, ...scopes) ??
      (reasoning ? getOpenAICompletionTokenLimitFromEnv() : defaultLimit)
    );
  }

  protected prepareResponsesInput(prompt: string) {
    return prepareOpenAiResponsesInput(prompt, true, false);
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
    const config = { ...this.config, ...context?.prompt?.config };
    if (options?.includeLogProbs || !canUseResponses(this.modelName, config)) {
      throw new OpenAiChatOnlyRequestError();
    }

    const model = getXAIRequestModel(this.modelName, config);
    const scopes = [context?.test?.options, context?.prompt?.config, this.config];
    const effort = getXAIRequestOption(
      GROK_REASONING_EFFORT_MODELS.includes(model)
        ? ['reasoning', 'reasoning_effort']
        : 'reasoning',
      ...scopes,
    );
    const reasoning = resolveXAIReasoning(model, effort, context?.vars);

    const request = await super.getOpenAiBody(prompt, context, options);
    const { body } = request;
    if (!body.previous_response_id) {
      body.store ??= false;
    }
    if (Array.isArray(body.tools) && body.tools.some((tool) => tool.type === 'custom')) {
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
  const config = normalizeXAIConfig(options.config);
  if (modelName && canUseResponses(modelName, config)) {
    return new XAITextProvider(modelName, { ...options, config, preserveChatDefaults: true });
  }
  return createXAIProvider(`xai:${modelName}`, options);
}

import { getEnvInt } from '../../envars';
import {
  calculateOpenAIUsageCost,
  getBedrockGptInferenceProfile,
  hasValidOpenAITokenBreakdown,
} from '../openai/billing';
import { isGpt6Model } from '../openai/gpt6';
import {
  getOpenAICacheWriteInputTokens,
  getReportedChatUsage,
  getTokenUsage,
} from '../openai/util';
import { getResponsesTokenUsage } from '../responses/processor';
import { BedrockChatStreamError, collectBedrockChatStream } from './chatStream';
import { resolveBedrockMantleRegion } from './mantle';
import { BedrockMantleChatProvider } from './mantleChat';
import { getBedrockCapabilityModelName } from './openaiModels';
import { BedrockOpenAiResponsesProvider } from './openaiResponses';
import {
  calculateBedrockCost,
  calculateBedrockInvokeModelCost,
  getBedrockRuntimeBillingRegion,
} from './pricing';
import { assertBedrockModelRoute, isBedrockErgoProfile } from './routing';
import { ERGO_EMPTY_LENGTH_ERROR, omitErgoUnsupportedFields } from './util';

import type { ProviderOptions, ProviderResponse } from '../../types/providers';
import type { OpenAiChatCompletionCostData } from '../openai/chat';
import type {
  OpenAiBillingConfig,
  OpenAiChatConfig,
  OpenAiResponsesConfig,
} from '../openai/config';
import type { ResponseProcessingOptions } from '../responses/types';
import type { BedrockTokenProviderConfig } from './tokenProvider';

type RuntimeOptions<Config> = Pick<
  ProviderOptions<Config & BedrockTokenProviderConfig & { apiKey?: string; region?: string }>,
  'config' | 'env' | 'id'
>;

function runtimeOptions<Config extends { apiBaseUrl?: string }>(options: RuntimeOptions<Config>) {
  const region = resolveBedrockMantleRegion(options.config ?? {}, options.env, 'us-east-1');
  if (!/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region)) {
    throw new Error(`Invalid AWS region "${region}" for Bedrock Runtime`);
  }
  const suffix = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
  return {
    ...options,
    config: {
      omitDefaults: true,
      ...options.config,
      region,
      apiBaseUrl:
        options.config?.apiBaseUrl || `https://bedrock-runtime.${region}.${suffix}/openai/v1`,
    },
  };
}

function capabilityName(model: string): string {
  return getBedrockCapabilityModelName(
    model
      .replace(/^arn:[^:]+:bedrock:[^:]+:[^:]*:(?:foundation-model|inference-profile)\//, '')
      .replace(/^(?:us-gov|us|eu|apac|global|jp|au|in|ca)\./, ''),
  );
}

const REASONING_PROFILES_WITH_LEGACY_TOKEN_CAP = new Set([
  'zai.glm-5.4',
  'amazon.ergo-1.0',
  'zai.glm-5.3',
  'moonshotai.kimi-k3',
  'moonshotai.kimi-k3.1',
]);

function flexibleReasoningModel(model: string): boolean {
  const name = capabilityName(model);
  return REASONING_PROFILES_WITH_LEGACY_TOKEN_CAP.has(name) || /^(?:grok-|gpt-oss-)/.test(name);
}

function runtimeResponseOptions(model: string, data: any): ResponseProcessingOptions {
  if (!isBedrockErgoProfile(model)) {
    return {};
  }
  // Keep citation offsets aligned with the answer and search activity in raw.output.
  const searched =
    Array.isArray(data.output) &&
    data.output.some((item: { type: string }) => item?.type === 'web_search_call');
  return {
    emptyLengthError: ERGO_EMPTY_LENGTH_ERROR,
    suppressWebSearchOutput: true,
    ...((searched || data.status === 'incomplete') && { suppressReasoningOutput: true }),
  };
}

function runtimeCost(
  modelName: string,
  usage: any,
  config: OpenAiBillingConfig,
  serviceTier: string | null | undefined,
  configuredRegion: string,
  apiUrl: string,
  cached: boolean,
  createdAt: number | undefined,
): number | undefined {
  // Complete manual rates remain authoritative. Do not fall back to first-party vendor prices.
  if (
    config.cost !== undefined ||
    config.inputCost !== undefined ||
    config.outputCost !== undefined
  ) {
    const manualCost = calculateOpenAIUsageCost('bedrock-runtime-custom', config, usage, {
      cachedResponse: cached,
    });
    if (manualCost !== undefined) {
      return manualCost;
    }
  }
  const region = getBedrockRuntimeBillingRegion(configuredRegion, apiUrl);
  const gptProfile = getBedrockGptInferenceProfile(modelName, region);
  if (gptProfile) {
    return calculateOpenAIUsageCost(gptProfile.model, config, usage, {
      cachedResponse: cached,
      apiUrl,
      provider: 'bedrock',
      region,
      bedrockProfile: gptProfile.scope,
      serviceTier,
      createdAt,
    });
  }
  if (!['default', 'priority', 'flex', 'reserved'].includes(serviceTier ?? 'default')) {
    return undefined;
  }
  const input = usage?.input_tokens ?? usage?.prompt_tokens;
  const output = usage?.output_tokens ?? usage?.completion_tokens;
  const cacheRead =
    usage?.input_tokens_details?.cached_tokens ?? usage?.prompt_tokens_details?.cached_tokens ?? 0;
  const cacheWrite = getOpenAICacheWriteInputTokens(usage) ?? 0;
  const uncachedInput = typeof input === 'number' ? input - cacheRead - cacheWrite : undefined;
  const model = capabilityName(modelName);
  // GPT OSS has no verified cache rates in the Bedrock catalog.
  if (
    model.startsWith('gpt-oss-') &&
    config.inputCost === undefined &&
    (cacheRead > 0 || cacheWrite > 0)
  ) {
    return undefined;
  }
  // An explicit input rate covers all input tokens, including cache reads/writes.
  // Keep their total in the catalog lookup so output long-context tiers still apply.
  const catalogInput = config.inputCost === undefined ? uncachedInput : input;
  const catalogRead = config.inputCost === undefined ? cacheRead : 0;
  const catalogWrite = config.inputCost === undefined ? cacheWrite : 0;
  // These profiles have verified cache rates that the native Invoke path cannot normalize yet.
  // Other models must pass its verified-rate gate instead of using stale legacy catalog matches.
  if (
    model !== 'zai.glm-5.3' &&
    model !== 'moonshotai.kimi-k3' &&
    model !== 'moonshotai.kimi-k3.1' &&
    calculateBedrockInvokeModelCost(
      modelName,
      catalogInput,
      output,
      catalogRead,
      catalogWrite,
      region,
    ) === undefined
  ) {
    return undefined;
  }
  // Grok 4.6's native calculator covers Standard; its HTTP APIs also support Priority/Flex.
  const httpTier =
    /(?:^|:inference-profile\/)(?:us|global)\.xai\.grok-4\.6$/i.test(modelName) &&
    (serviceTier === 'priority' || serviceTier === 'flex');
  const tierMultiplier = httpTier ? (serviceTier === 'priority' ? 1.75 : 0.5) : 1;
  const catalogCost = (completionTokens?: number) => {
    const cost = calculateBedrockCost(
      modelName,
      catalogInput,
      completionTokens,
      catalogRead,
      catalogWrite,
      region,
      {
        type: (httpTier ? 'default' : (serviceTier ?? 'default')) as
          | 'default'
          | 'priority'
          | 'flex'
          | 'reserved',
      },
    );
    return cost === undefined ? undefined : cost * tierMultiplier;
  };
  let cost = catalogCost(output);
  if (cost !== undefined && (config.inputCost !== undefined || config.outputCost !== undefined)) {
    const catalogInputCost = catalogCost(0);
    if (catalogInputCost === undefined) {
      return undefined;
    }
    cost =
      (config.inputCost === undefined ? catalogInputCost : input * config.inputCost) +
      (config.outputCost === undefined ? cost - catalogInputCost : output * config.outputCost);
  }
  return cost === undefined ? undefined : cached ? 0 : cost;
}

/** OpenAI-compatible Chat Completions on Bedrock Runtime, with Runtime model IDs. */
export class BedrockRuntimeChatProvider extends BedrockMantleChatProvider {
  constructor(
    modelName: string,
    options: RuntimeOptions<OpenAiChatConfig & { stream?: boolean }> = {},
  ) {
    super(modelName, runtimeOptions(options));
  }

  protected normalizeCapabilityModelName(model: string): string {
    return capabilityName(model);
  }

  protected isReasoningModel(): boolean {
    return flexibleReasoningModel(this.modelName) || super.isReasoningModel();
  }

  protected isReasoningCapabilityModel(model: string): boolean {
    return flexibleReasoningModel(model) || super.isReasoningCapabilityModel(model);
  }

  protected supportsTemperature(): boolean {
    return flexibleReasoningModel(this.modelName) || super.supportsTemperature();
  }

  protected supportsTemperatureForCapabilityModel(model: string): boolean {
    return flexibleReasoningModel(model) || super.supportsTemperatureForCapabilityModel(model);
  }

  async getOpenAiBody(...args: Parameters<BedrockMantleChatProvider['getOpenAiBody']>) {
    const config = { ...this.config, ...args[1]?.prompt?.config };
    if (config.serviceTier !== undefined || config.passthrough?.serviceTier !== undefined) {
      throw new Error(
        'Amazon Bedrock Runtime Chat uses service_tier. Replace serviceTier with service_tier ' +
          'to select an inference tier.',
      );
    }
    const result = await super.getOpenAiBody(...args);
    assertBedrockModelRoute('runtime-chat', result.body.model);
    if (isBedrockErgoProfile(result.body.model)) {
      omitErgoUnsupportedFields(result.body);
    }
    if (capabilityName(result.body.model).startsWith('grok-')) {
      delete result.body.presence_penalty;
      delete result.body.frequency_penalty;
      delete result.body.stop;
    }
    if (REASONING_PROFILES_WITH_LEGACY_TOKEN_CAP.has(capabilityName(result.body.model))) {
      // Reasoning-model normalization removes max_tokens. Retain explicit legacy caps
      // using the Runtime completion field, with passthrough overrides first.
      const passthrough = result.config.passthrough as
        | { max_tokens?: number | null; max_completion_tokens?: number | null }
        | undefined;
      const cap = [
        passthrough?.max_completion_tokens,
        passthrough?.max_tokens,
        result.config.max_completion_tokens,
        result.config.max_tokens,
        result.body.max_completion_tokens,
        getEnvInt('OPENAI_MAX_TOKENS'),
      ].find((value) => value !== undefined);
      if (cap !== undefined) {
        result.body.max_completion_tokens = cap;
      }
    }
    // Runtime accepts the OpenAI completion cap even when a new model is not in the
    // shared reasoning catalog. Preserve an explicit cap rather than silently omit it.
    if (
      !isGpt6Model(result.body.model) &&
      result.config.max_completion_tokens !== undefined &&
      result.body.max_completion_tokens === undefined &&
      (result.config.passthrough as { max_tokens?: unknown } | undefined)?.max_tokens === undefined
    ) {
      result.body.max_completion_tokens = result.config.max_completion_tokens;
      delete result.body.max_tokens;
    }
    if (result.body.stream === undefined ? config.stream : result.body.stream) {
      result.body.stream = true;
      const options = result.body.stream_options;
      result.body.stream_options = {
        include_usage: true,
        ...(typeof options === 'object' && options),
      };
    }
    return result;
  }

  protected getChatResponseFormat(body: Record<string, any>): 'json' | 'text' {
    return body.stream ? 'text' : 'json';
  }

  protected parseChatResponse(data: any, body: Record<string, any>): any {
    return body.stream && typeof data === 'string' ? collectBedrockChatStream(data) : data;
  }

  protected getResponseProcessingOptions = runtimeResponseOptions;

  protected getChatResponseErrorAccounting(
    error: unknown,
    config: OpenAiBillingConfig,
    response?: OpenAiChatCompletionCostData,
  ) {
    const data = error instanceof BedrockChatStreamError ? error.response : response;
    const report = getReportedChatUsage(data?.usage);
    if (!data || !report) {
      return undefined;
    }
    // Runtime inherits Mantle's unconditional response-cache bypass.
    const cost =
      report.valid && hasValidOpenAITokenBreakdown(report.billingUsage)
        ? this.calculateResponseCost(data, config, false, report.billingUsage)
        : undefined;
    return {
      tokenUsage: getTokenUsage(report, false),
      cached: false,
      ...(cost === undefined ? {} : { cost }),
    };
  }

  protected calculateResponseCost(
    data: OpenAiChatCompletionCostData,
    config: OpenAiBillingConfig,
    cached: boolean,
    usage: unknown = data.usage,
  ): number | undefined {
    const override = (config.passthrough as { model?: unknown } | undefined)?.model;
    const model = typeof override === 'string' ? override : this.modelName;
    return runtimeCost(
      model,
      usage,
      config,
      data.service_tier ?? config.service_tier,
      this.getBillingRegion(),
      this.getApiUrl(),
      cached,
      data.created,
    );
  }
}

/** OpenAI-compatible Responses on Runtime; Mantle routing and tier restrictions do not apply. */
export class BedrockRuntimeResponsesProvider extends BedrockOpenAiResponsesProvider {
  hasWebSearchCapability(): boolean {
    return false;
  }

  constructor(modelName: string, options: RuntimeOptions<OpenAiResponsesConfig> = {}) {
    super(modelName, runtimeOptions(options));
  }

  protected usesRuntimeApi(): boolean {
    return true;
  }

  protected requiresResponsesStreamTerminalEvent(): boolean {
    return true;
  }

  protected getResponseProcessingOptions = runtimeResponseOptions;

  protected normalizeCapabilityModelName(model: string): string {
    return capabilityName(model);
  }

  protected isReasoningModel(): boolean {
    return flexibleReasoningModel(this.modelName) || super.isReasoningModel();
  }

  protected isReasoningCapabilityModel(model: string): boolean {
    return flexibleReasoningModel(model) || super.isReasoningCapabilityModel(model);
  }

  protected supportsTemperature(): boolean {
    return flexibleReasoningModel(this.modelName) || super.supportsTemperature();
  }

  protected supportsTemperatureForCapabilityModel(model: string): boolean {
    return flexibleReasoningModel(model) || super.supportsTemperatureForCapabilityModel(model);
  }

  async getOpenAiBody(...args: Parameters<BedrockOpenAiResponsesProvider['getOpenAiBody']>) {
    const result = await super.getOpenAiBody(...args);
    const body = result.body as Record<string, any>;
    if (body.background === true) {
      throw new Error(
        'Bedrock Runtime Responses does not support background=true. Use a Mantle Responses provider for background inference.',
      );
    }
    assertBedrockModelRoute('runtime-responses', body.model);
    const topP = this.getConfiguredTopP(result.config);
    if (flexibleReasoningModel(body.model) && topP !== undefined && body.top_p === undefined) {
      body.top_p = topP;
    }
    const serverTools = new Set([
      'web_search',
      'web_search_preview',
      'file_search',
      'code_interpreter',
      'image_generation',
      'mcp',
    ]);
    if (isBedrockErgoProfile(body.model)) {
      omitErgoUnsupportedFields(body);
      serverTools.delete('web_search');
    }
    if (
      Array.isArray(body.tools) &&
      body.tools.some(
        (tool: { type?: string }) =>
          serverTools.has(tool.type ?? '') || tool.type?.startsWith('web_search_'),
      )
    ) {
      throw new Error(
        'This Bedrock Runtime Responses provider does not support the requested server-side tools. Check the supported tools for the selected model.',
      );
    }
    return result;
  }

  protected applyBilling(
    result: ProviderResponse,
    data: any,
    config: OpenAiBillingConfig,
    cached: boolean,
  ): ProviderResponse {
    const override = (config.passthrough as { model?: unknown } | undefined)?.model;
    const model = typeof override === 'string' ? override : this.modelName;
    const cost = runtimeCost(
      model,
      data.usage,
      config,
      data.service_tier ?? config.service_tier,
      this.getBillingRegion(),
      this.getApiUrl(),
      cached,
      data.created_at,
    );
    const { cost: _previousCost, ...unbilled } = result;
    return {
      ...unbilled,
      ...(result.error && !result.tokenUsage && data.usage
        ? { tokenUsage: getResponsesTokenUsage(data, cached), cached }
        : {}),
      ...(cost === undefined ? {} : { cost }),
    };
  }
}

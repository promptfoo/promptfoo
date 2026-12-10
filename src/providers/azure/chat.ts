import { FetchResponseParseError, type FetchWithCacheResult, fetchWithCache } from '../../cache';
import { getEnvFloat, getEnvInt, getEnvString } from '../../envars';
import logger from '../../logger';
import {
  type GenAISpanContext,
  type GenAISpanResult,
  withGenAISpan,
} from '../../tracing/genaiTracer';
import { FetchDiagnosticError, HttpRateLimitError } from '../../util/fetch/errors';
import { FINISH_REASON_MAP, normalizeFinishReason } from '../../util/finishReason';
import {
  maybeLoadFromExternalFileWithVars,
  maybeLoadResponseFormatFromExternalFile,
  maybeLoadToolsFromExternalFile,
  renderVarsInObject,
} from '../../util/index';
import invariant from '../../util/invariant';
import {
  isForcedToolChoiceUnsupportedClaudeModel,
  isSamplingParamsDeprecatedClaudeModel,
} from '../anthropic/util';
import { FunctionCallbackHandler } from '../functionCallbackUtils';
import { McpClientSession } from '../mcp/session';
import { transformMCPToolsToOpenAi } from '../mcp/transform';
import {
  applyGpt6RequestRules,
  getGpt6ChatReasoningEffort,
  getGpt6Variant,
  isGpt6Model,
  resolveGpt6ChatOutputCap,
} from '../openai/gpt6';
import { getOpenAICacheWriteInputTokens } from '../openai/util';
import { getRequestTimeoutMs, parseChatPrompt, transformTools } from '../shared';
import { DEFAULT_AZURE_API_VERSION } from './defaults';
import { AzureGenericProvider } from './generic';
import { calculateAzureCost } from './util';

import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';
import type { MCPClient } from '../mcp/client';
import type { AzureChatResponsesOptions, AzureProviderOptions } from './types';

const SAFE_MESSAGE_ROLES = new Set([
  'assistant',
  'developer',
  'function',
  'system',
  'tool',
  'user',
]);
const SAFE_RESPONSE_FORMAT_TYPES = new Set(['json_object', 'json_schema', 'text']);
const SAFE_AUDIO_FORMATS = new Set(['aac', 'flac', 'mp3', 'opus', 'pcm16', 'wav']);
const SAFE_FINISH_REASONS = new Set([
  FINISH_REASON_MAP.stop,
  FINISH_REASON_MAP.length,
  FINISH_REASON_MAP.tool_calls,
  FINISH_REASON_MAP.content_filter,
]);
const SAFE_AZURE_ERROR_CODES = new Set([
  'content_filter',
  'insufficient_quota',
  'rate_limit_exceeded',
  'unsupported_parameter',
]);
const SAFE_AZURE_ERROR_PARAMS = new Set(['max_completion_tokens', 'max_tokens', 'temperature']);
const FILTERED_PROMPT_OUTPUT = 'Azure content filtering blocked the prompt.';
const SAFE_FILTERED_PROMPT_OUTPUTS = new Set([
  "The response was filtered due to the prompt triggering Azure OpenAI's content management policy.",
  "The response was filtered due to the prompt triggering Azure OpenAI's content management policy. Please modify your prompt and retry. To learn more about our content filtering policies please read our documentation: https://go.microsoft.com/fwlink/?linkid=2198766",
]);

function getFilteredPromptOutput(message: unknown): string {
  return typeof message === 'string' && SAFE_FILTERED_PROMPT_OUTPUTS.has(message)
    ? message
    : FILTERED_PROMPT_OUTPUT;
}

function getSafeErrorType(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'unknown';
  }
  return ['AbortError', 'Error', 'TypeError'].includes(error.name) ? error.name : 'Error';
}

function getAzureChatRefusal(message: unknown): string | undefined {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return undefined;
  }
  const refusal = (message as Record<string, unknown>).refusal;
  return typeof refusal === 'string' && refusal.length > 0 ? refusal : undefined;
}

function getSafeAzureAudioFormat(format: unknown): string | undefined {
  return typeof format === 'string' && SAFE_AUDIO_FORMATS.has(format) ? format : undefined;
}

function getSafeAzureTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function getSafeAzureFinishReason(value: unknown): string | undefined {
  const normalized = typeof value === 'string' ? normalizeFinishReason(value) : undefined;
  return normalized && SAFE_FINISH_REASONS.has(normalized) ? normalized : undefined;
}

function asAzureRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function getAzureChatTokenUsage(usage: unknown, cached: boolean): ProviderResponse['tokenUsage'] {
  const record = asAzureRecord(usage) ?? {};
  const total = getSafeAzureTokenCount(record.total_tokens);
  if (cached) {
    return {
      ...(total === undefined ? {} : { cached: total, total }),
    };
  }

  const prompt = getSafeAzureTokenCount(record.prompt_tokens);
  const completion = getSafeAzureTokenCount(record.completion_tokens);
  const details = asAzureRecord(record.completion_tokens_details ?? record.output_tokens_details);
  const cachedPrompt = getSafeAzureTokenCount(
    asAzureRecord(record.prompt_tokens_details)?.cached_tokens,
  );
  const cacheRead =
    cachedPrompt ??
    getSafeAzureTokenCount(
      asAzureRecord(record.input_tokens_details)?.cached_tokens ?? record.cached_tokens,
    );
  const cacheWrite = getSafeAzureTokenCount(getOpenAICacheWriteInputTokens(record));
  const reasoning = getSafeAzureTokenCount(details?.reasoning_tokens);
  const acceptedPrediction = getSafeAzureTokenCount(details?.accepted_prediction_tokens);
  const rejectedPrediction = getSafeAzureTokenCount(details?.rejected_prediction_tokens);
  const completionDetails = {
    ...(cacheRead ? { cacheReadInputTokens: cacheRead } : {}),
    ...(cacheWrite === undefined ? {} : { cacheCreationInputTokens: cacheWrite }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(acceptedPrediction === undefined ? {} : { acceptedPrediction }),
    ...(rejectedPrediction === undefined ? {} : { rejectedPrediction }),
  };

  return {
    ...(total === undefined ? {} : { total }),
    ...(prompt === undefined ? {} : { prompt }),
    ...(cachedPrompt === undefined ? {} : { cached: cachedPrompt }),
    ...(completion === undefined ? {} : { completion }),
    ...(Object.keys(completionDetails).length > 0 ? { completionDetails } : {}),
  };
}

function isAzureChatUsageCacheable(usage: unknown): boolean {
  if (usage == null) {
    return true;
  }
  if (typeof usage !== 'object' || Array.isArray(usage)) {
    return false;
  }

  const record = usage as Record<string, unknown>;
  const tokenFields = [
    'total_tokens',
    'prompt_tokens',
    'completion_tokens',
    'cached_tokens',
    'cache_write_input_tokens',
  ] as const;
  if (
    tokenFields.some(
      (field) => field in record && getSafeAzureTokenCount(record[field]) === undefined,
    )
  ) {
    return false;
  }

  const hasSafeDetails = (details: unknown, fields: readonly string[]) => {
    if (details == null) {
      return true;
    }
    if (typeof details !== 'object' || Array.isArray(details)) {
      return false;
    }
    const detailRecord = details as Record<string, unknown>;
    return fields.every(
      (field) =>
        detailRecord[field] == null || getSafeAzureTokenCount(detailRecord[field]) !== undefined,
    );
  };

  const media = ['audio_tokens', 'image_tokens'];
  const input = [...media, 'cached_tokens', 'cache_write_tokens'];
  const output = [
    ...media,
    'reasoning_tokens',
    'accepted_prediction_tokens',
    'rejected_prediction_tokens',
  ];
  return (
    [record.prompt_tokens_details, record.input_tokens_details, record.input_token_details].every(
      (details) =>
        hasSafeDetails(details, input) &&
        hasSafeDetails(asAzureRecord(details)?.cached_tokens_details, media),
    ) &&
    [record.completion_tokens_details, record.output_tokens_details].every((details) =>
      hasSafeDetails(details, output),
    )
  );
}

function getAzureChatAudio(
  message: unknown,
  requestedFormat?: unknown,
): ProviderResponse['audio'] | undefined {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return undefined;
  }
  const audio = (message as Record<string, unknown>).audio;
  if (!audio || typeof audio !== 'object' || Array.isArray(audio)) {
    return undefined;
  }
  const record = audio as Record<string, unknown>;
  if (
    typeof record.id !== 'string' ||
    typeof record.data !== 'string' ||
    typeof record.transcript !== 'string' ||
    typeof record.expires_at !== 'number' ||
    !Number.isSafeInteger(record.expires_at) ||
    record.expires_at < 0
  ) {
    return undefined;
  }
  const format = getSafeAzureAudioFormat(record.format) ?? getSafeAzureAudioFormat(requestedFormat);
  return {
    id: record.id,
    data: record.data,
    transcript: record.transcript,
    expiresAt: record.expires_at,
    ...(format ? { format } : {}),
  };
}

function hasNamedStringPayload(
  value: unknown,
  payloadKey: 'arguments' | 'input',
  allowMissing: boolean,
): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.name === 'string' &&
    record.name.trim().length > 0 &&
    (typeof record[payloadKey] === 'string' || (allowMissing && record[payloadKey] === undefined))
  );
}

function getAzureChatToolCalls(value: unknown): Record<string, unknown>[] | undefined {
  const isValidToolCall = (call: unknown) => {
    if (!call || typeof call !== 'object' || Array.isArray(call)) {
      return false;
    }
    const record = call as Record<string, unknown>;
    const hasFunction = record.function != null;
    const hasCustom = record.custom != null;
    if (hasFunction === hasCustom) {
      return false;
    }
    const expectedType = hasFunction ? 'function' : 'custom';
    if (record.type !== undefined && record.type !== expectedType) {
      return false;
    }
    if (record.id !== undefined && typeof record.id !== 'string') {
      return false;
    }
    return hasFunction
      ? hasNamedStringPayload(record.function, 'arguments', true)
      : hasNamedStringPayload(record.custom, 'input', false);
  };

  if (!Array.isArray(value) || value.length === 0 || !value.every(isValidToolCall)) {
    return undefined;
  }
  return value as Record<string, unknown>[];
}

function getAzureChatFunctionCall(value: unknown): Record<string, unknown> | undefined {
  return hasNamedStringPayload(value, 'arguments', true)
    ? (value as Record<string, unknown>)
    : undefined;
}

function getAzureChatCalls(
  message: unknown,
): { toolCalls?: Record<string, unknown>[]; functionCall?: Record<string, unknown> } | undefined {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return undefined;
  }
  const record = message as Record<string, unknown>;
  const toolCalls = getAzureChatToolCalls(record.tool_calls);
  if (toolCalls) {
    return { toolCalls };
  }
  const functionCall = getAzureChatFunctionCall(record.function_call);
  return functionCall ? { functionCall } : undefined;
}

function isAzureChatAlternatePayloadCacheable(message: unknown): boolean {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return false;
  }
  const record = message as Record<string, unknown>;
  const audio = record.audio;
  const audioFormat =
    audio && typeof audio === 'object' && !Array.isArray(audio)
      ? (audio as Record<string, unknown>).format
      : undefined;
  const toolCalls = record.tool_calls;
  return (
    (record.content == null || typeof record.content === 'string') &&
    (audio == null ||
      (getAzureChatAudio(message) !== undefined &&
        (audioFormat == null || getSafeAzureAudioFormat(audioFormat) !== undefined))) &&
    (toolCalls == null ||
      (Array.isArray(toolCalls) &&
        (toolCalls.length === 0 || getAzureChatToolCalls(toolCalls) !== undefined))) &&
    (record.function_call == null || getAzureChatFunctionCall(record.function_call) !== undefined)
  );
}

function getAzureChatLogProbs(choice: Record<string, any> | null): number[] | undefined {
  const content = choice?.logprobs?.content;
  if (!Array.isArray(content)) {
    return undefined;
  }
  const logProbs = content.map((entry) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? (entry as Record<string, unknown>).logprob
      : undefined,
  );
  return logProbs.every(
    (value): value is number => typeof value === 'number' && Number.isFinite(value),
  )
    ? logProbs
    : undefined;
}

function isAzureChatLogProbsCacheable(choice: Record<string, any> | null): boolean {
  const logProbs = choice?.logprobs;
  if (logProbs == null) {
    return true;
  }
  if (typeof logProbs !== 'object' || Array.isArray(logProbs)) {
    return false;
  }
  const content = logProbs.content;
  return content == null || getAzureChatLogProbs(choice) !== undefined;
}

function isAzureChatRefusalCacheable(message: unknown): boolean {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return true;
  }
  const record = message as Record<string, unknown>;
  if (record.refusal == null || record.refusal === '') {
    return true;
  }
  if (getAzureChatRefusal(message) === undefined) {
    return false;
  }

  const toolCalls = record.tool_calls;
  const hasToolCalls = toolCalls != null && (!Array.isArray(toolCalls) || toolCalls.length > 0);
  return (
    (record.content == null || record.content === '') &&
    record.audio == null &&
    !hasToolCalls &&
    record.function_call == null
  );
}

function getAzureChatChoice(data: unknown, requireAssistant: boolean): Record<string, any> | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }
  const response = data as Record<string, any>;
  if (!Array.isArray(response.choices)) {
    return null;
  }
  const choice = requireAssistant
    ? response.choices.find((candidate) => candidate?.message?.role === 'assistant')
    : response.choices[0];
  return choice && typeof choice === 'object' ? choice : null;
}

// Azure can charge prompt tokens without producing an assistant choice.
// Keep that usage visible, but never cache an incomplete response or accept malformed choices.
function isBilledEmptyResponse(data: unknown, requireAssistant: boolean): boolean {
  const response = asAzureRecord(data);
  const usage = asAzureRecord(response?.usage);
  if (
    getSafeAzureTokenCount(usage?.prompt_tokens) === undefined ||
    !isAzureChatUsageCacheable(usage)
  ) {
    return false;
  }
  const choices = response?.choices;
  return (
    choices === undefined ||
    (Array.isArray(choices) &&
      choices.every(
        (candidate) =>
          requireAssistant &&
          candidate?.message?.role === 'tool' &&
          typeof candidate.message.content === 'string',
      ))
  );
}

// Legacy MCP responses can encode arguments as an object. Normalize only for a
// discovered tool, after the cache check, and never forward unrelated sibling fields.
function normalizeDiscoveredMcpCall(
  choice: Record<string, any> | null,
  mcp: MCPClient | null,
): Record<string, any> | null {
  const message = choice?.message;
  const call = message?.function_call;
  if (
    !mcp ||
    message?.tool_calls != null ||
    typeof call?.name !== 'string' ||
    !asAzureRecord(call.arguments) ||
    !mcp.getAllTools().some((tool) => tool.name === call.name)
  ) {
    return choice;
  }
  return {
    ...choice,
    message: {
      ...message,
      function_call: { name: call.name, arguments: JSON.stringify(call.arguments) },
    },
  };
}

function isAzureChatChoiceProcessable(choice: Record<string, any> | null): boolean {
  const message = choice?.message;
  return Boolean(
    message &&
      typeof message === 'object' &&
      (typeof message.content === 'string' ||
        (message.content === null &&
          getSafeAzureFinishReason(choice?.finish_reason) === FINISH_REASON_MAP.content_filter) ||
        getAzureChatRefusal(message) !== undefined ||
        getAzureChatAudio(message) !== undefined ||
        (message.content == null && getAzureChatCalls(message) !== undefined)),
  );
}

function isAzureChatChoiceCacheable(choice: Record<string, any> | null): boolean {
  const message = choice?.message;
  const finishReason = getSafeAzureFinishReason(choice?.finish_reason);
  return (
    finishReason !== undefined &&
    finishReason !== FINISH_REASON_MAP.content_filter &&
    isAzureChatAlternatePayloadCacheable(message) &&
    isAzureChatRefusalCacheable(message) &&
    isAzureChatLogProbsCacheable(choice) &&
    isAzureChatChoiceProcessable(choice)
  );
}

function hasAzureContentFilterSystemError(response: Record<string, any>): boolean {
  const choiceError =
    Array.isArray(response.choices) &&
    response.choices.some((choice: any) => choice?.content_filter_results?.error);
  const promptError =
    Array.isArray(response.prompt_filter_results) &&
    response.prompt_filter_results.some((result: any) => result?.content_filter_results?.error);
  return choiceError || promptError;
}

function isAzureChatResponseCacheable(data: unknown, requireAssistant: boolean): boolean {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return false;
  }
  const response = data as Record<string, any>;
  const choice = getAzureChatChoice(response, requireAssistant);
  return Boolean(
    !response.error &&
      Array.isArray(response.choices) &&
      !hasAzureContentFilterSystemError(response) &&
      isAzureChatUsageCacheable(response.usage) &&
      response.choices.every((candidate: any) => isAzureChatChoiceCacheable(candidate)) &&
      isAzureChatChoiceProcessable(choice),
  );
}

const isAzureDefaultChatResponseCacheable = (data: unknown) =>
  isAzureChatResponseCacheable(data, false);
const isAzureDataSourcesChatResponseCacheable = (data: unknown) =>
  isAzureChatResponseCacheable(data, true);

async function evictAzureChatResponse(deleteFromCache?: () => Promise<void>): Promise<void> {
  try {
    await deleteFromCache?.();
  } catch (error) {
    logger.debug('[Azure Chat] Failed to evict response from cache', {
      errorType: getSafeErrorType(error),
    });
  }
}

function getAzureChatRateLimitResponse(error: HttpRateLimitError): ProviderResponse {
  const resetAt =
    typeof error.resetAt === 'number' && Number.isFinite(error.resetAt) ? error.resetAt : undefined;
  const retryAfterMs =
    typeof error.retryAfterMs === 'number' &&
    Number.isFinite(error.retryAfterMs) &&
    error.retryAfterMs >= 0
      ? error.retryAfterMs
      : resetAt === undefined
        ? undefined
        : Math.max(resetAt - Date.now(), 0);
  const retryDetail =
    error.kind === 'rate_limit' && retryAfterMs !== undefined
      ? ` [retry after ${Math.round(retryAfterMs / 1000)}s]`
      : '';
  const codeDetail =
    error.code === 'insufficient_quota' || error.code === 'rate_limit_exceeded'
      ? ` (code: ${error.code})`
      : '';
  const statusDetail = error.status === 429 ? 'HTTP 429 Too Many Requests' : `HTTP ${error.status}`;
  return {
    error:
      error.kind === 'quota'
        ? `Quota exceeded: ${statusDetail}${codeDetail}. Retries will not help — check your billing or daily quota.`
        : error.status === 429
          ? `Rate limit exceeded: ${statusDetail}${codeDetail}${retryDetail}`
          : `Rate limit indicated by response headers (HTTP ${error.status})${retryDetail}`,
    metadata: {
      rateLimitKind: error.kind,
      http: {
        status: error.status,
        statusText: error.status === 429 ? 'Too Many Requests' : 'Rate Limited',
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        ...(resetAt === undefined ? {} : { resetAt }),
        ...(retryAfterMs === undefined
          ? {}
          : { headers: { 'retry-after-ms': String(retryAfterMs) } }),
      },
    },
  };
}

function getAzureChatRequestMetadata(body: any) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const messageRoleCounts: Record<string, number> = {};

  for (const message of messages) {
    const role =
      typeof message?.role === 'string' && SAFE_MESSAGE_ROLES.has(message.role)
        ? message.role
        : 'other';
    messageRoleCounts[role] = (messageRoleCounts[role] ?? 0) + 1;
  }

  const responseFormatType =
    typeof body?.response_format?.type === 'string' ? body.response_format.type : undefined;
  const maxTokens = body?.max_tokens ?? body?.max_completion_tokens;

  return {
    messageCount: messages.length,
    messageRoleCounts,
    messageContentLengths: messages.map((message: any) =>
      typeof message?.content === 'string' ? message.content.length : undefined,
    ),
    toolCount: Array.isArray(body?.tools) ? body.tools.length : undefined,
    hasResponseFormat: Boolean(body?.response_format),
    responseFormatType:
      responseFormatType && SAFE_RESPONSE_FORMAT_TYPES.has(responseFormatType)
        ? responseFormatType
        : responseFormatType
          ? 'custom'
          : undefined,
    maxTokens: typeof maxTokens === 'number' ? maxTokens : undefined,
  };
}

function getAzureChatResponseMetadata(data: unknown, status?: number) {
  if (typeof data === 'string') {
    return {
      status,
      responseType: 'string',
      responseLength: data.length,
    };
  }

  if (!data || typeof data !== 'object') {
    return {
      status,
      responseType: typeof data,
    };
  }

  const response = data as Record<string, any>;
  const errorCode =
    typeof response.error?.code === 'string' && SAFE_AZURE_ERROR_CODES.has(response.error.code)
      ? response.error.code
      : undefined;
  const errorParam =
    typeof response.error?.param === 'string' && SAFE_AZURE_ERROR_PARAMS.has(response.error.param)
      ? response.error.param
      : undefined;

  return {
    status,
    responseType: Array.isArray(data) ? 'array' : 'object',
    responseKeyCount: Object.keys(response).length,
    hasError: Boolean(response.error),
    hasErrorCode: typeof response.error?.code === 'string',
    errorCode,
    errorParam,
    choiceCount: Array.isArray(response.choices) ? response.choices.length : undefined,
    hasUsage: Boolean(response.usage),
  };
}

export class AzureChatCompletionProvider extends AzureGenericProvider {
  declare config: AzureChatResponsesOptions;

  private mcpClient: MCPClient | null = null;
  private mcpSession?: McpClientSession;
  private functionCallbackHandler: FunctionCallbackHandler;

  constructor(
    deploymentName: string,
    options: AzureProviderOptions<AzureChatResponsesOptions> = {},
  ) {
    super(deploymentName, options);

    // Initialize callback handler immediately (will be replaced if MCP is enabled)
    this.functionCallbackHandler = new FunctionCallbackHandler();

    void this.initializeMCP().catch(() => undefined);
  }

  private async initializeMCP(signal?: AbortSignal): Promise<void> {
    if (!this.config.mcp?.enabled) {
      return;
    }
    this.mcpSession ??= new McpClientSession(this.config.mcp);
    this.mcpClient = await this.mcpSession.initialize(signal);

    // Initialize callback handler with MCP client
    this.functionCallbackHandler = new FunctionCallbackHandler(this.mcpClient);
  }

  async ensureInitialized(signal?: AbortSignal): Promise<void> {
    await Promise.all([super.ensureInitialized(), this.initializeMCP(signal)]);
  }

  async cleanup(): Promise<void> {
    try {
      await this.mcpSession?.cleanup();
    } finally {
      this.mcpClient = this.mcpSession?.client ?? null;
    }
  }

  /**
   * Check if the current deployment is configured as a reasoning model.
   * Reasoning models use max_completion_tokens instead of max_tokens,
   * don't support temperature, and may support configurable reasoning effort.
   */
  protected isReasoningModel(modelName = this.config.modelName ?? this.deploymentName): boolean {
    // Check explicit config flags first
    if (this.config.isReasoningModel || this.config.o1) {
      return true;
    }

    // Auto-detect reasoning models by deployment name (case-insensitive)
    // Supports both direct names (o1-preview) and prefixed names (prod-o1-mini)
    const lowerName = modelName.toLowerCase();
    return (
      // OpenAI reasoning models
      lowerName.startsWith('o1') ||
      lowerName.includes('-o1') ||
      lowerName.startsWith('o3') ||
      lowerName.includes('-o3') ||
      lowerName.startsWith('o4') ||
      lowerName.includes('-o4') ||
      // GPT-5 series (reasoning by default)
      lowerName.startsWith('gpt-5') ||
      lowerName.includes('-gpt-5') ||
      lowerName === 'gpt-chat-latest' ||
      lowerName.startsWith('gpt-chat-latest-') ||
      isGpt6Model(lowerName) ||
      // DeepSeek reasoning models
      lowerName.includes('deepseek-r1') ||
      lowerName.includes('deepseek_r1') ||
      // Microsoft Phi reasoning models
      lowerName.includes('phi-4-reasoning') ||
      lowerName.includes('phi-4-mini-reasoning') ||
      // Microsoft MAI reasoning models (MAI-Thinking-1, MAI-DS-R1 / DeepSeek-R1
      // lineage). MAI-Code-* are fast coding models and use the standard chat
      // surface, so they're intentionally excluded here.
      lowerName.includes('mai-thinking') ||
      lowerName.includes('mai-ds-r1') ||
      lowerName.includes('mai-reasoning') ||
      // xAI Grok reasoning models
      (lowerName.includes('grok') && lowerName.includes('reasoning'))
    );
  }

  /**
   * Grok 4 and newer reject `presence_penalty`, `frequency_penalty`, and `stop` — the
   * deployment returns HTTP 400 for any request that sets them. promptfoo sends the two
   * penalties by default (they fall back to `0`, not `undefined`), so without this guard every
   * Grok 4+ deployment on Azure AI Foundry fails out of the box even with no user config.
   *
   * Verified live 2026-09-01 against an Azure AI Foundry `grok-4.6` GlobalStandard deployment:
   * `max_tokens`, `max_completion_tokens`, `temperature`, and `reasoning_effort: low` are all
   * accepted; `presence_penalty`, `stop`, and `reasoning_effort: none` are rejected. The direct
   * xAI provider strips the same three parameters for its GROK_4_MODELS list.
   *
   * Matched on the deployment name, like the other Azure model heuristics. Grok 3 and
   * grok-code-fast accept these parameters, so only Grok 4 and newer are matched — the
   * two-or-more-digit alternative keeps a future `grok-10` on the restricted path rather
   * than silently regressing it to the failing default.
   */
  protected isGrok4OrNewerModel(): boolean {
    return /grok-(?:[4-9]|\d{2,})/.test(this.deploymentName.toLowerCase());
  }

  /**
   * Claude Opus 4.7 and 4.8 deprecate manual sampling controls at the model
   * level — the deployment returns 400 for any request that pins `temperature`
   * or `top_p`. These models keep the standard `max_tokens` field (not
   * `max_completion_tokens`) and do not accept `reasoning_effort`, so we only
   * strip the sampling params here and leave the rest of the chat body intact.
   */
  protected isSamplingParamsDeprecatedClaudeModel(config = this.config): boolean {
    return (
      Boolean(config.isClaudeOpus47OrLater) ||
      isSamplingParamsDeprecatedClaudeModel(config.modelName ?? this.deploymentName, {
        allowGenerationFallback: false,
      })
    );
  }

  async getOpenAiBody(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<Record<string, any>> {
    const config = {
      ...this.config,
      ...context?.prompt?.config,
    };

    // Parse chat prompt
    let messages = parseChatPrompt(prompt, [{ role: 'user', content: prompt }], {
      redactErrors: true,
    });

    // Inject system prompt if configured
    if (config.systemPrompt) {
      // Check if there's already a system message
      const existingSystemMessageIndex = messages.findIndex((msg: any) => msg.role === 'system');

      if (existingSystemMessageIndex >= 0) {
        // Replace existing system message
        messages[existingSystemMessageIndex] = {
          role: 'system',
          content: config.systemPrompt,
        };
      } else {
        // Prepend new system message
        messages = [
          {
            role: 'system',
            content: config.systemPrompt,
          },
          ...messages,
        ];
      }
    }

    // Response format with variable rendering (handles nested schema loading)
    const responseFormat = config.response_format
      ? {
          response_format: maybeLoadResponseFormatFromExternalFile(
            config.response_format,
            context?.vars,
          ),
        }
      : {};

    // Check if this is configured as a reasoning model
    const passthroughModel = (config.passthrough as { model?: unknown } | undefined)?.model;
    const capabilityModelName = (
      typeof passthroughModel === 'string'
        ? passthroughModel
        : (config.modelName ?? this.deploymentName)
    ).toLowerCase();
    const isReasoningModel = this.isReasoningModel(capabilityModelName);
    const isFixedReasoningModel = /^gpt-chat-latest(?:-|$)/.test(capabilityModelName);
    const gpt6Variant = getGpt6Variant(capabilityModelName);
    const useModelDefaults = gpt6Variant !== undefined && gpt6Variant !== 'astra';
    const samplingParamsDeprecated = this.isSamplingParamsDeprecatedClaudeModel(config);
    const grokSamplingRestricted = this.isGrok4OrNewerModel();

    // Get max tokens based on model type
    const maxTokensDefault =
      config.omitDefaults || useModelDefaults
        ? getEnvString('OPENAI_MAX_TOKENS') === undefined
          ? undefined
          : getEnvInt('OPENAI_MAX_TOKENS')
        : getEnvInt('OPENAI_MAX_TOKENS', 1024);
    const maxTokens = config.max_tokens ?? maxTokensDefault;
    const maxCompletionTokens =
      config.max_completion_tokens ?? getEnvInt('OPENAI_MAX_COMPLETION_TOKENS') ?? maxTokens;

    const temperatureDefault = config.omitDefaults
      ? getEnvString('OPENAI_TEMPERATURE') === undefined
        ? undefined
        : getEnvFloat('OPENAI_TEMPERATURE')
      : getEnvFloat('OPENAI_TEMPERATURE', 0);
    const temperature = config.temperature ?? temperatureDefault;

    const topP = config.omitDefaults
      ? (config.top_p ?? getEnvFloat('OPENAI_TOP_P'))
      : (config.top_p ?? getEnvFloat('OPENAI_TOP_P', 1));
    const presencePenalty = config.omitDefaults
      ? (config.presence_penalty ?? getEnvFloat('OPENAI_PRESENCE_PENALTY'))
      : (config.presence_penalty ?? getEnvFloat('OPENAI_PRESENCE_PENALTY', 0));
    const frequencyPenalty = config.omitDefaults
      ? (config.frequency_penalty ?? getEnvFloat('OPENAI_FREQUENCY_PENALTY'))
      : (config.frequency_penalty ?? getEnvFloat('OPENAI_FREQUENCY_PENALTY', 0));

    // Get reasoning effort for reasoning models
    const configuredGpt6Effort = gpt6Variant
      ? getGpt6ChatReasoningEffort(this.config, context?.prompt?.config, (value) =>
          renderVarsInObject(value, context?.vars),
        )
      : undefined;
    const defaultReasoningEffort = config.omitDefaults || useModelDefaults ? undefined : 'medium';
    const reasoningEffort = isFixedReasoningModel
      ? undefined
      : gpt6Variant
        ? configuredGpt6Effort === undefined
          ? defaultReasoningEffort
          : configuredGpt6Effort
        : (config.reasoning_effort ?? defaultReasoningEffort);
    const renderedReasoningEffort = isReasoningModel
      ? gpt6Variant
        ? reasoningEffort
        : renderVarsInObject(reasoningEffort, context?.vars)
      : undefined;

    // --- MCP tool injection logic ---
    const mcpTools = this.mcpClient ? transformMCPToolsToOpenAi(this.mcpClient.getAllTools()) : [];
    const loadedTools = config.tools
      ? (await maybeLoadToolsFromExternalFile(config.tools, context?.vars)) || []
      : [];
    // Transform tools to OpenAI format if needed
    const fileTools = transformTools(loadedTools, 'openai') as typeof loadedTools;
    const allTools = [...mcpTools, ...fileTools];
    // --- End MCP tool injection logic ---

    // Build the request body
    const body = {
      model: this.deploymentName,
      messages,
      ...(isReasoningModel
        ? {
            ...(renderedReasoningEffort === undefined
              ? {}
              : { reasoning_effort: renderedReasoningEffort }),
            ...(maxCompletionTokens === undefined
              ? {}
              : { max_completion_tokens: maxCompletionTokens }),
            ...(isGpt6Model(capabilityModelName) && temperature !== undefined
              ? { temperature }
              : {}),
          }
        : {
            ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
            ...(temperature === undefined || samplingParamsDeprecated ? {} : { temperature }),
          }),
      // Grok accepts reasoning_effort (low/medium/high) but is not classified as a reasoning
      // model here — it keeps max_tokens and temperature, unlike o-series/GPT-5. Forward an
      // explicitly configured value so it is not silently dropped; the default is left alone.
      ...(grokSamplingRestricted && !isReasoningModel && config.reasoning_effort !== undefined
        ? { reasoning_effort: renderVarsInObject(config.reasoning_effort, context?.vars) }
        : {}),
      ...(topP === undefined || samplingParamsDeprecated ? {} : { top_p: topP }),
      ...(presencePenalty === undefined || grokSamplingRestricted
        ? {}
        : { presence_penalty: presencePenalty }),
      ...(frequencyPenalty === undefined || grokSamplingRestricted
        ? {}
        : { frequency_penalty: frequencyPenalty }),
      ...(config.seed === undefined ? {} : { seed: config.seed }),
      ...(config.functions
        ? {
            functions: maybeLoadFromExternalFileWithVars(config.functions, context?.vars),
          }
        : {}),
      ...(config.function_call ? { function_call: config.function_call } : {}),
      ...(gpt6Variant && config.verbosity ? { verbosity: config.verbosity } : {}),
      ...(config.prompt_cache_key === undefined
        ? {}
        : { prompt_cache_key: config.prompt_cache_key }),
      ...(config.prompt_cache_options ? { prompt_cache_options: config.prompt_cache_options } : {}),
      ...(allTools.length > 0 ? { tools: allTools } : {}),
      ...(config.tool_choice ? { tool_choice: config.tool_choice } : {}),
      ...(config.deployment_id ? { deployment_id: config.deployment_id } : {}),
      ...(config.dataSources ? { dataSources: config.dataSources } : {}), // legacy support for versions < 2024-02-15-preview
      ...(config.data_sources ? { data_sources: config.data_sources } : {}),
      ...responseFormat,
      ...(callApiOptions?.includeLogProbs ? { logprobs: callApiOptions.includeLogProbs } : {}),
      ...(config.stop && !grokSamplingRestricted ? { stop: config.stop } : {}),
      ...(config.passthrough || {}),
    };

    if (
      isForcedToolChoiceUnsupportedClaudeModel(config.modelName ?? this.deploymentName) &&
      body.tool_choice &&
      body.tool_choice !== 'auto' &&
      body.tool_choice !== 'none'
    ) {
      logger.warn(
        `Forced tool choice is not supported on ${this.deploymentName} and will be omitted. Use 'auto' or 'none' instead.`,
      );
      delete body.tool_choice;
    }

    if (isFixedReasoningModel) {
      delete body.reasoning_effort;
    }

    if (gpt6Variant) {
      if (renderedReasoningEffort === undefined) {
        delete body.reasoning_effort;
      } else {
        body.reasoning_effort = renderedReasoningEffort;
      }
    }
    if (useModelDefaults) {
      const outputCap = resolveGpt6ChatOutputCap(this.config, context?.prompt?.config, false, {
        maxCompletionTokens: getEnvInt('OPENAI_MAX_COMPLETION_TOKENS'),
        maxTokens: getEnvInt('OPENAI_MAX_TOKENS'),
      });
      if (outputCap === undefined) {
        delete body.max_completion_tokens;
      } else {
        body.max_completion_tokens = outputCap;
      }
    }
    applyGpt6RequestRules(body, capabilityModelName, 'chat', { isAzure: true });

    return {
      body,
      config:
        typeof passthroughModel === 'string'
          ? { ...config, modelName: capabilityModelName }
          : config,
    };
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    await this.ensureInitialized(callApiOptions?.abortSignal);
    invariant(this.authHeaders, 'auth headers are not initialized');

    if (!this.getApiBaseUrl()) {
      throw new Error('Azure API host must be set.');
    }

    // Set up tracing context
    const spanContext: GenAISpanContext = {
      system: 'azure',
      operationName: 'chat',
      model: this.deploymentName,
      providerId: this.id(),
      // Optional request parameters
      maxTokens: this.config.max_tokens,
      temperature: this.config.temperature,
      topP: this.config.top_p,
      stopSequences: typeof this.config.stop === 'string' ? [this.config.stop] : this.config.stop,
      frequencyPenalty: this.config.frequency_penalty,
      presencePenalty: this.config.presence_penalty,
      // Promptfoo context from test case if available
      testIndex: context?.testIdx ?? (context?.test?.vars?.__testIdx as number | undefined),
      promptLabel: context?.prompt?.label,
      // W3C Trace Context for linking to evaluation trace
      traceparent: context?.traceparent,
    };

    // Result extractor to set response attributes on the span
    const resultExtractor = (response: ProviderResponse): GenAISpanResult => {
      const result: GenAISpanResult = {};

      if (response.tokenUsage) {
        result.tokenUsage = {
          prompt: response.tokenUsage.prompt,
          completion: response.tokenUsage.completion,
          total: response.tokenUsage.total,
          cached: response.tokenUsage.cached,
          completionDetails: {
            reasoning: response.tokenUsage.completionDetails?.reasoning,
            acceptedPrediction: response.tokenUsage.completionDetails?.acceptedPrediction,
            rejectedPrediction: response.tokenUsage.completionDetails?.rejectedPrediction,
          },
        };
      }

      // Extract finish reason if available
      if (response.finishReason) {
        result.finishReasons = [response.finishReason];
      }

      return result;
    };

    // Wrap the API call in a span
    return withGenAISpan(
      spanContext,
      () => this.callApiInternal(prompt, context, callApiOptions),
      resultExtractor,
    );
  }

  /**
   * Internal implementation of callApi without tracing wrapper.
   */
  private async callApiInternal(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const { body, config } = await this.getOpenAiBody(prompt, context, callApiOptions);

    let data: any;
    let fetchResult!: FetchWithCacheResult<any>;

    try {
      const hasDataSources = !!config.dataSources || !!config.data_sources;
      const variant = getGpt6Variant(config.modelName ?? this.deploymentName);
      const useV1 =
        config.apiVersion === 'v1' || (!config.apiVersion && variant?.startsWith('6.2-'));
      const chatPath = config.dataSources ? 'extensions/chat/completions' : 'chat/completions';
      const url =
        useV1 && !config.dataSources
          ? `${this.getApiBaseUrl()}/openai/v1/chat/completions`
          : `${this.getApiBaseUrl()}/openai/deployments/${this.deploymentName}/${chatPath}?api-version=${config.apiVersion || DEFAULT_AZURE_API_VERSION}`;
      const headers = new Headers({
        'Content-Type': 'application/json',
        ...this.authHeaders,
        ...this.config.headers,
      });
      headers.set('x-promptfoo-silent', 'true');

      fetchResult = await fetchWithCache(
        url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        },
        getRequestTimeoutMs(),
        'json',
        {
          bust: context?.bustCache ?? context?.debug,
          isResponseCacheable: hasDataSources
            ? isAzureDataSourcesChatResponseCacheable
            : isAzureDefaultChatResponseCacheable,
        },
      );

      data = fetchResult.data;
    } catch (err) {
      if (err instanceof FetchResponseParseError) {
        const responseMetadata = {
          status: err.status,
          responseType: 'string',
          responseLength: err.responseLength,
        };
        return {
          error: `API returned invalid JSON response (status ${err.status})\n\nResponse metadata: ${JSON.stringify(responseMetadata, null, 2)}\n\nRequest metadata: ${JSON.stringify(getAzureChatRequestMetadata(body), null, 2)}`,
        };
      }
      // Preserve the structured rate-limit signal so the scheduler honors
      // the transport-layer fail-fast contract (no retry on hard quotas).
      if (err instanceof HttpRateLimitError) {
        return getAzureChatRateLimitResponse(err);
      }
      if (err instanceof FetchDiagnosticError) {
        return { error: `API call error (${err.message})` };
      }
      return {
        error: `API call error (${getSafeErrorType(err)})`,
      };
    }

    // Inputs and outputs can be flagged by content filters.
    // See https://learn.microsoft.com/en-us/azure/ai-foundry/openai/concepts/content-filter
    let flaggedInput = false;
    let flaggedOutput = false;
    let output: any = '';
    let logProbs: any;
    let finishReason: string | undefined;
    let isRefusal = false;
    let audio: ProviderResponse['audio'];

    try {
      const isContentFilterError =
        data?.error?.status === 400 && data.error.code === FINISH_REASON_MAP.content_filter;
      if ((fetchResult.status < 200 || fetchResult.status >= 300) && !isContentFilterError) {
        await evictAzureChatResponse(fetchResult.deleteFromCache);
        return {
          error: `API response error (status ${fetchResult.status})\n\nResponse metadata: ${JSON.stringify(getAzureChatResponseMetadata(data, fetchResult.status), null, 2)}`,
        };
      }

      if (data?.error) {
        await evictAzureChatResponse(fetchResult.deleteFromCache);
        // Was the input prompt deemed inappropriate?
        if (isContentFilterError) {
          flaggedInput = true;
          output = getFilteredPromptOutput(data.error.message);
          finishReason = FINISH_REASON_MAP.content_filter;
        } else {
          return {
            error: `API response error (status ${fetchResult.status})\n\nResponse metadata: ${JSON.stringify(getAzureChatResponseMetadata(data, fetchResult.status), null, 2)}`,
          };
        }
      } else {
        const hasDataSources = !!config.dataSources || !!config.data_sources;
        const choice = normalizeDiscoveredMcpCall(
          getAzureChatChoice(data, hasDataSources),
          this.mcpClient,
        );
        if (!isAzureChatChoiceProcessable(choice) && !isBilledEmptyResponse(data, hasDataSources)) {
          throw new Error('Azure chat response did not contain a processable choice');
        }

        const message = choice?.message;

        // NOTE: The `n` parameter is currently (250709) not supported; if and when it is, `finish_reason` must be
        // checked on all choices; in other words, if n>1 responses are requested, n>1 responses can trigger filters.
        finishReason = getSafeAzureFinishReason(choice?.finish_reason);

        const isFilteredCompletion = finishReason === FINISH_REASON_MAP.content_filter;
        const refusal = isFilteredCompletion ? undefined : getAzureChatRefusal(message);
        const requestedAudioFormat = (body as { audio?: { format?: unknown } }).audio?.format;
        audio =
          isFilteredCompletion || refusal
            ? undefined
            : getAzureChatAudio(message, requestedAudioFormat);
        isRefusal = refusal !== undefined;
        output = isFilteredCompletion
          ? typeof message?.content === 'string'
            ? message.content
            : null
          : (refusal ?? audio?.transcript ?? message?.content);
        flaggedOutput = isRefusal;

        // Check for errors indicating that the content filters did not run on the completion.
        if (choice?.content_filter_results?.error) {
          logger.warn('Azure content filtering system could not complete the request', {
            hasCode: typeof choice.content_filter_results.error.code === 'string',
            hasMessage: typeof choice.content_filter_results.error.message === 'string',
          });
        } else {
          // Was the completion filtered?
          flaggedOutput ||= finishReason === FINISH_REASON_MAP.content_filter;
        }

        if (
          !isRefusal &&
          !audio &&
          output == null &&
          finishReason === FINISH_REASON_MAP.content_filter
        ) {
          // Return the same empty block the evaluator recognizes, without exposing alternate payloads.
          output = '';
        } else if (!isRefusal && !audio && output == null) {
          // Handle tool_calls and function_call
          const { toolCalls, functionCall } = getAzureChatCalls(message) ?? {};

          // Process function/tool calls if callbacks are configured or MCP is available
          if (
            (config.functionToolCallbacks && (toolCalls || functionCall)) ||
            (this.mcpClient && (toolCalls || functionCall))
          ) {
            // Combine all calls into a single array for processing
            const allCalls = [];
            if (toolCalls) {
              allCalls.push(...(Array.isArray(toolCalls) ? toolCalls : [toolCalls]));
            }
            if (functionCall) {
              allCalls.push(functionCall);
            }

            output = await this.functionCallbackHandler.processCalls(
              allCalls.length === 1 ? allCalls[0] : allCalls,
              config.functionToolCallbacks,
            );
          } else {
            // No callbacks configured, return raw tool/function calls
            output = toolCalls ?? functionCall;
          }
        } else if (
          !isRefusal &&
          !audio &&
          (config.response_format?.type === 'json_schema' ||
            config.response_format?.type === 'json_object')
        ) {
          try {
            output = JSON.parse(output);
          } catch (err) {
            logger.error('Failed to parse JSON output', {
              errorType: err instanceof Error ? err.constructor.name : typeof err,
              outputType: typeof output,
              outputLength: typeof output === 'string' ? output.length : undefined,
            });
          }
        }

        logProbs = getAzureChatLogProbs(choice);
      }

      const tokenUsage = data?.error
        ? undefined
        : getAzureChatTokenUsage(data?.usage, fetchResult.cached);

      return {
        output,
        tokenUsage,
        cached: fetchResult.cached,
        latencyMs: fetchResult.latencyMs,
        logProbs,
        finishReason,
        cost: data?.error
          ? undefined
          : calculateAzureCost(
              config.modelName ?? this.deploymentName,
              config,
              getSafeAzureTokenCount(data?.usage?.prompt_tokens),
              getSafeAzureTokenCount(data?.usage?.completion_tokens),
              getSafeAzureTokenCount(data?.usage?.prompt_tokens_details?.cached_tokens),
              getSafeAzureTokenCount(data?.usage?.prompt_tokens_details?.audio_tokens),
              getSafeAzureTokenCount(data?.usage?.completion_tokens_details?.audio_tokens),
              getSafeAzureTokenCount(data?.usage?.prompt_tokens_details?.image_tokens),
              getSafeAzureTokenCount(
                data?.usage?.prompt_tokens_details?.cached_tokens_details?.audio_tokens,
              ),
              getSafeAzureTokenCount(
                data?.usage?.prompt_tokens_details?.cached_tokens_details?.image_tokens,
              ),
              getSafeAzureTokenCount(data?.usage?.completion_tokens_details?.image_tokens),
            ),
        ...(isRefusal ? { isRefusal: true } : {}),
        ...(audio ? { audio } : {}),
        guardrails: {
          flagged: flaggedInput || flaggedOutput || isRefusal,
          flaggedInput,
          flaggedOutput,
        },
      };
    } catch (err) {
      await evictAzureChatResponse(fetchResult.deleteFromCache);
      logger.debug('[Azure Chat] Failed to process response', {
        errorType: getSafeErrorType(err),
      });
      return {
        error: `API response error (status ${fetchResult.status})\n\nResponse metadata: ${JSON.stringify(getAzureChatResponseMetadata(data, fetchResult.status), null, 2)}`,
      };
    }
  }
}

import crypto from 'crypto';
import path from 'path';

import Clone from 'rfdc';
import { z } from 'zod';
import { InvalidToolCallError } from '../../contracts/providers';
import logger from '../../logger';
import { extractBase64FromDataUrl, isDataUrl, parseDataUrl } from '../../util/dataUrl';
import {
  getLoadedFileMimeType,
  maybeLoadFromExternalFile,
  maybeLoadToolsFromExternalFile,
} from '../../util/file';
import { isJavascriptFile } from '../../util/fileExtensions';
import { parseFileUrl } from '../../util/functions/loadFunction';
import { renderVarsInObject } from '../../util/index';
import { getAjv } from '../../util/json';
import { isSafeCost } from '../../util/numeric';
import { getNunjucksEngine } from '../../util/templates';
import { resolveProviderApiKey } from '../credentials';
import { resolveProviderEnv } from '../env';
import { encodePcmToWav } from '../pcm';
import {
  clampCachedTokens,
  type ProviderConfig,
  parseChatPrompt,
  parseToolCallArguments,
  transformToolChoice,
  transformTools,
} from '../shared';
import { InvalidToolSchemaError } from '../toolSchemaError';
import { loadCredentials } from './auth';
import { GEMINI_4_MODELS, GEMINI_4_XHIGH_MODELS, GEMINI_FLASH_MODELS } from './modelCatalog';
import { GOOGLE_MODELS, type GoogleModel, type GoogleModelCost } from './shared';
import { VALID_SCHEMA_TYPES } from './types';
import type { AnySchema } from 'ajv';

import type { VarValue } from '../../types/shared';
import type { CompletionOptions, Content, FunctionCall, Part, Schema, Tool } from './types';

/**
 * Normalizes safety settings to use the correct Google API field name `threshold`.
 * Accepts the legacy `probability` field for backwards compatibility and maps it to `threshold`.
 */
export function normalizeSafetySettings(
  safetySettings: CompletionOptions['safetySettings'],
): { category: string; threshold: string }[] | undefined {
  if (!safetySettings) {
    return undefined;
  }
  return safetySettings.map(({ category, threshold, probability }) => ({
    category,
    threshold: threshold || probability || '',
  }));
}

type GoogleToolConfig = NonNullable<CompletionOptions['toolConfig']>;

type GoogleServiceTier = 'standard' | 'priority' | 'flex';

/** Normalize supported tier names, including legacy prefixed configuration values. */
export function normalizeGoogleServiceTier(serviceTier: unknown): string | undefined {
  if (typeof serviceTier !== 'string') {
    return undefined;
  }

  const normalized = serviceTier.toLowerCase().replace(/^service_tier_/, '');
  if (normalized !== 'standard' && normalized !== 'priority' && normalized !== 'flex') {
    return serviceTier;
  }

  return normalized;
}

/** Add the documented Vertex PayGo tier without overriding an explicit custom header. */
export function getVertexServiceTierHeaders(
  serviceTier: unknown,
  headers: Record<string, string> = {},
): Record<string, string> {
  const headerName = 'X-Vertex-AI-LLM-Shared-Request-Type';
  if (Object.keys(headers).some((name) => name.toLowerCase() === headerName.toLowerCase())) {
    return headers;
  }
  const normalized = normalizeGoogleServiceTier(serviceTier);
  return normalized === 'priority' || normalized === 'flex'
    ? { [headerName]: normalized, ...headers }
    : headers;
}

/** Read the actual processing tier before estimating costs for a downgraded request. */
export function getGoogleResponseServiceTier(
  headers: unknown,
  usageMetadata?: unknown,
  vertexai = false,
): GoogleServiceTier | undefined {
  let headerValue: unknown;
  if (headers && typeof headers === 'object') {
    const headerCollection = headers as {
      get?: (name: string) => string | null;
      [key: string]: unknown;
    };
    headerValue =
      typeof headerCollection.get === 'function'
        ? headerCollection.get('x-gemini-service-tier')
        : Object.entries(headerCollection).find(
            ([name]) => name.toLowerCase() === 'x-gemini-service-tier',
          )?.[1];
  }

  const metadata = usageMetadata as
    | { serviceTier?: unknown; service_tier?: unknown; trafficType?: unknown }
    | undefined;
  // Preserve explicit response-header precedence. Vertex reports the processed PayGo
  // tier separately from provisioned, unspecified, or future traffic classifications.
  if (headerValue == null && vertexai && metadata?.trafficType !== undefined) {
    switch (metadata.trafficType) {
      case 'ON_DEMAND':
        return 'standard';
      case 'ON_DEMAND_PRIORITY':
        return 'priority';
      case 'ON_DEMAND_FLEX':
        return 'flex';
      default:
        return undefined;
    }
  }
  const normalized = normalizeGoogleServiceTier(
    headerValue ?? metadata?.serviceTier ?? metadata?.service_tier,
  );

  return normalized === 'standard' || normalized === 'priority' || normalized === 'flex'
    ? normalized
    : undefined;
}

function normalizeGoogleToolMode(
  mode: unknown,
): NonNullable<NonNullable<GoogleToolConfig['functionCallingConfig']>['mode']> | undefined {
  if (typeof mode !== 'string') {
    return undefined;
  }

  switch (mode.toUpperCase()) {
    case 'MODE_UNSPECIFIED':
    case 'AUTO':
    case 'VALIDATED':
    case 'ANY':
    case 'NONE':
      return mode.toUpperCase() as NonNullable<
        NonNullable<GoogleToolConfig['functionCallingConfig']>['mode']
      >;
    default:
      return undefined;
  }
}

function normalizeCamelCaseGoogleToolConfig(
  config: GoogleToolConfig,
): GoogleToolConfig | undefined {
  const { functionCallingConfig: rawFunctionCallingConfig, ...restToolConfig } = config;
  const normalizedToolConfig: GoogleToolConfig = { ...restToolConfig };

  if (rawFunctionCallingConfig) {
    const {
      mode: rawMode,
      allowedFunctionNames,
      ...restFunctionCallingConfig
    } = rawFunctionCallingConfig;
    const mode = normalizeGoogleToolMode(rawMode);
    const functionCallingConfig = {
      ...restFunctionCallingConfig,
      ...(mode ? { mode } : {}),
      ...(allowedFunctionNames?.length ? { allowedFunctionNames } : {}),
    };
    if (Object.keys(functionCallingConfig).length > 0) {
      normalizedToolConfig.functionCallingConfig = functionCallingConfig;
    }
  }

  return Object.keys(normalizedToolConfig).length > 0 ? normalizedToolConfig : undefined;
}

function normalizeSnakeCaseGoogleToolConfig(
  config: NonNullable<CompletionOptions['tool_config']>,
): GoogleToolConfig | undefined {
  const {
    function_calling_config: rawFunctionCallingConfig,
    retrieval_config: retrievalConfig,
    include_server_side_tool_invocations: includeServerSideToolInvocations,
  } = config;
  const normalizedToolConfig: GoogleToolConfig = {
    ...(retrievalConfig
      ? {
          retrievalConfig: {
            ...(retrievalConfig.lat_lng ? { latLng: retrievalConfig.lat_lng } : {}),
            ...(retrievalConfig.language_code
              ? { languageCode: retrievalConfig.language_code }
              : {}),
          },
        }
      : {}),
    ...(includeServerSideToolInvocations === undefined ? {} : { includeServerSideToolInvocations }),
  };

  if (rawFunctionCallingConfig) {
    const {
      mode: rawMode,
      allowed_function_names: allowedFunctionNames,
      stream_function_call_arguments: streamFunctionCallArguments,
    } = rawFunctionCallingConfig;
    const mode = normalizeGoogleToolMode(rawMode);
    const functionCallingConfig = {
      ...(mode ? { mode } : {}),
      ...(allowedFunctionNames?.length ? { allowedFunctionNames } : {}),
      ...(streamFunctionCallArguments === undefined ? {} : { streamFunctionCallArguments }),
    };
    if (Object.keys(functionCallingConfig).length > 0) {
      normalizedToolConfig.functionCallingConfig = functionCallingConfig;
    }
  }

  return Object.keys(normalizedToolConfig).length > 0 ? normalizedToolConfig : undefined;
}

function normalizeGoogleToolConfig(
  config: Pick<CompletionOptions, 'toolConfig' | 'tool_config'>,
): GoogleToolConfig | undefined {
  if (config.toolConfig) {
    return normalizeCamelCaseGoogleToolConfig(config.toolConfig);
  }

  return config.tool_config ? normalizeSnakeCaseGoogleToolConfig(config.tool_config) : undefined;
}

export function resolveGoogleToolConfig(config: CompletionOptions): {
  toolConfig?: GoogleToolConfig;
  toolsDisabled: boolean;
} {
  const explicitConfig = normalizeGoogleToolConfig(config);
  const passthrough = config.passthrough as
    | Pick<CompletionOptions, 'toolConfig' | 'tool_config'>
    | undefined;
  const passthroughConfig = passthrough ? normalizeGoogleToolConfig(passthrough) : undefined;
  const transformedToolChoice = transformToolChoice(config.tool_choice, 'google');
  const toolChoiceConfig =
    transformedToolChoice && typeof transformedToolChoice === 'object'
      ? (transformedToolChoice as GoogleToolConfig)
      : undefined;
  const toolConfig = {
    ...toolChoiceConfig,
    ...explicitConfig,
    ...passthroughConfig,
  };
  const functionCallingConfig = {
    ...toolChoiceConfig?.functionCallingConfig,
    ...explicitConfig?.functionCallingConfig,
    ...passthroughConfig?.functionCallingConfig,
  };
  if (Object.keys(functionCallingConfig).length > 0) {
    toolConfig.functionCallingConfig = functionCallingConfig;
  }

  return {
    ...(Object.keys(toolConfig).length > 0 ? { toolConfig } : {}),
    toolsDisabled: functionCallingConfig.mode === 'NONE',
  };
}

export function splitGenerateContentPassthrough(config: CompletionOptions) {
  const {
    service_tier,
    serviceTier,
    tools: passthroughTools,
    // Already resolved by resolveGoogleToolConfig. Spreading either option again could
    // restore mode ANY after disabling functions and stripping the declarations.
    toolConfig: _toolConfig,
    tool_config: _toolConfigSnakeCase,
    ...passthrough
  } = config.passthrough || {};
  return {
    passthrough,
    passthroughTools,
    serviceTier: normalizeGoogleServiceTier(service_tier ?? serviceTier ?? config.service_tier),
  };
}

/** Merge configured tools with single-object or array passthrough tools. */
export function mergeGoogleRequestTools(
  configuredTools: Tool[],
  passthroughTools: unknown,
): unknown[] | undefined {
  if (passthroughTools === undefined) {
    return configuredTools.length > 0 ? configuredTools : undefined;
  }

  return [
    ...configuredTools,
    ...(Array.isArray(passthroughTools) ? passthroughTools : [passthroughTools]),
  ];
}

export function getNativeGeminiApiKey(
  config: { apiKey?: string; apiKeyEnvar?: string },
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const key = resolveProviderApiKey(config, env, [
    'GOOGLE_API_KEY',
    'GEMINI_API_KEY',
    'PALM_API_KEY',
    'GOOGLE_GENERATIVE_AI_API_KEY',
  ]);
  return key ? getNunjucksEngine().renderString(key, {}) : undefined;
}

/** Resolve native Gemini endpoints consistently across text and image adapters. */
export function getGoogleApiBaseUrl(
  config: CompletionOptions,
  env?: Readonly<Record<string, string | undefined>>,
): string {
  // Callers append `/${apiVersion}/...`, so a trailing slash would double it.
  return resolveGoogleApiBaseUrl(config, env).replace(/\/+$/, '');
}

function googleUrlFromHost(host: string): string {
  const rendered = getNunjucksEngine().renderString(host, {});
  return /^https?:\/\//i.test(rendered) ? rendered : `https://${rendered}`;
}

function resolveGoogleApiBaseUrl(
  config: CompletionOptions,
  env?: Readonly<Record<string, string | undefined>>,
): string {
  if (config.apiHost) {
    return googleUrlFromHost(config.apiHost);
  }
  if (config.apiBaseUrl) {
    return config.apiBaseUrl;
  }
  const endpoint = resolveProviderEnv(env, [
    'GOOGLE_API_HOST',
    'PALM_API_HOST',
    'GOOGLE_API_BASE_URL',
  ]);
  if (endpoint?.name === 'GOOGLE_API_BASE_URL') {
    return endpoint.value;
  }
  return googleUrlFromHost(endpoint?.value || 'generativelanguage.googleapis.com');
}

function nonFunctionToolConfig(config: CompletionOptions) {
  const { functionCallingConfig: _, ...settings } = normalizeGoogleToolConfig(config) ?? {};
  return Object.keys(settings).length ? settings : undefined;
}

export function mergeGoogleCompletionOptions(
  baseConfig: CompletionOptions,
  promptConfig?: Partial<CompletionOptions>,
): CompletionOptions {
  const mergedConfig = {
    ...baseConfig,
    ...promptConfig,
  };

  // When the prompt explicitly sets any tool-policy field, replace the entire
  // base policy so semantics from base (e.g. allowedFunctionNames) don't leak
  // through under a different field name. We treat `undefined` as "not set" so
  // a defaulted variable like `{ tool_choice: undefined }` doesn't blank the base.
  const promptHasToolChoice = promptConfig?.tool_choice !== undefined;
  const promptHasToolConfig = promptConfig?.toolConfig !== undefined;
  const promptHasSnakeToolConfig = promptConfig?.tool_config !== undefined;

  if (promptHasToolChoice || promptHasToolConfig || promptHasSnakeToolConfig) {
    delete mergedConfig.tool_choice;
    delete mergedConfig.toolConfig;
    delete mergedConfig.tool_config;

    if (promptHasToolChoice) {
      mergedConfig.tool_choice = promptConfig!.tool_choice;
    }
    if (promptHasToolConfig) {
      mergedConfig.toolConfig = promptConfig!.toolConfig;
    }
    if (promptHasSnakeToolConfig) {
      mergedConfig.tool_config = promptConfig!.tool_config;
    }

    if (promptHasToolChoice && !promptHasToolConfig && !promptHasSnakeToolConfig) {
      const baseToolConfig = nonFunctionToolConfig(baseConfig);
      if (baseToolConfig) {
        mergedConfig.toolConfig = baseToolConfig;
      }
    }

    // A provider-level passthrough policy must not override a prompt's tool choice.
    // Preserve unrelated passthrough fields and non-function tool settings.
    if (promptConfig?.passthrough === undefined && baseConfig.passthrough) {
      const passthrough = { ...baseConfig.passthrough };
      const inheritedToolConfig = nonFunctionToolConfig(passthrough);
      delete passthrough.toolConfig;
      delete passthrough.tool_config;
      if (inheritedToolConfig) {
        passthrough.toolConfig = inheritedToolConfig;
      }
      mergedConfig.passthrough = passthrough;
    }
  }

  return mergedConfig;
}

export function removeGoogleFunctionDeclarations(tools: unknown): Tool[] {
  const toolList = Array.isArray(tools) ? tools : [tools];
  return toolList.flatMap((rawTool) => {
    if (!rawTool || typeof rawTool !== 'object' || Array.isArray(rawTool)) {
      return [];
    }
    const { functionDeclarations, function_declarations, ...tool } = rawTool as Tool & {
      function_declarations?: unknown;
    };
    return (functionDeclarations || function_declarations) && Object.keys(tool).length === 0
      ? []
      : [tool as Tool];
  });
}

export function getGoogleTtsGenerationConfig(
  provider: { modelName: string },
  config: CompletionOptions,
) {
  if (!provider.modelName.includes('-tts')) {
    return undefined;
  }
  return {
    response_modalities: undefined,
    responseModalities: config.generationConfig?.responseModalities ??
      config.generationConfig?.response_modalities?.map((modality) => modality.toUpperCase()) ?? [
        'AUDIO',
      ],
    speechConfig: config.generationConfig?.speechConfig ?? {
      voiceConfig: provider.modelName.startsWith('gemini-3.8-')
        ? { voice: 'Kore' }
        : { prebuiltVoiceConfig: { voiceName: 'Kore' } },
    },
  };
}

// Check the effective model after resolving redirects or Interactions model overrides.
export function getGeminiThinkingError(
  modelName: string,
  thinkingLevel: unknown,
  hasBudget = false,
  requestedModelName = modelName,
): string | undefined {
  const isGemini4 = GEMINI_4_MODELS.some(({ id }) => modelName.startsWith(id));
  if (
    !isGemini4 &&
    !modelName.startsWith('gemini-3.8-flash') &&
    !modelName.startsWith('gemini-3.7-flash') &&
    modelName !== 'gemini-flash-latest'
  ) {
    return undefined;
  }
  const supportsXhigh = GEMINI_4_XHIGH_MODELS.some((id) => modelName.startsWith(id));
  const supportsMinimal = modelName === 'gemini-helium';
  const levels = supportsXhigh
    ? `${supportsMinimal ? 'MINIMAL, ' : ''}LOW, MEDIUM, HIGH, or XHIGH`
    : 'LOW, MEDIUM, or HIGH';
  if (hasBudget) {
    return `${requestedModelName} does not support thinkingBudget. Use thinkingLevel (${levels}).`;
  }
  const level = typeof thinkingLevel === 'string' ? thinkingLevel.toUpperCase() : undefined;
  if ((level === 'MINIMAL' && !supportsMinimal) || (level === 'XHIGH' && !supportsXhigh)) {
    return `${requestedModelName} does not support ${level} thinking. Use ${levels}.`;
  }
  return undefined;
}

/**
 * Gemini 4 and current Gemini Flash models ignore sampling parameters and reject penalties
 * and candidate counts. Remove typed and passthrough spellings.
 */
export function removeDeprecatedGeminiGenerationParams<T>(
  modelName: string,
  generationConfig: T,
  requestedModelName = modelName,
): T {
  const isGemini4 = GEMINI_4_MODELS.some(({ id }) => modelName.startsWith(id));
  if (
    !isGemini4 &&
    !GEMINI_FLASH_MODELS.some(({ id }) => modelName.startsWith(id)) &&
    modelName !== 'gemini-flash-latest' &&
    modelName !== 'gemini-flash-lite-latest'
  ) {
    return generationConfig;
  }

  if (
    !generationConfig ||
    typeof generationConfig !== 'object' ||
    Array.isArray(generationConfig)
  ) {
    return generationConfig;
  }

  const sanitized = { ...generationConfig } as Record<string, unknown>;
  for (const field of [
    'temperature',
    'topP',
    'top_p',
    'topK',
    'top_k',
    'candidateCount',
    'candidate_count',
    'presencePenalty',
    'presence_penalty',
    'frequencyPenalty',
    'frequency_penalty',
  ]) {
    delete sanitized[field];
  }

  for (const config of [sanitized.thinkingConfig, sanitized.thinking_config]) {
    if (!config || typeof config !== 'object') {
      continue;
    }
    const thinking = config as Record<string, unknown>;
    const error = getGeminiThinkingError(
      modelName,
      thinking.thinkingLevel ?? thinking.thinking_level,
      thinking.thinkingBudget !== undefined || thinking.thinking_budget !== undefined,
      requestedModelName,
    );
    if (error) {
      throw new Error(error);
    }
  }

  return sanitized as T;
}

function stripExecutableToolFileReferencesFromValue(tools: unknown): unknown {
  if (typeof tools === 'string' && tools.startsWith('file://')) {
    const { filePath } = parseFileUrl(tools);
    if (filePath.endsWith('.py') || isJavascriptFile(filePath)) {
      return undefined;
    }
  }
  if (Array.isArray(tools)) {
    return tools.flatMap((tool) => {
      const strippedTool = stripExecutableToolFileReferencesFromValue(tool);
      return strippedTool === undefined ? [] : [strippedTool];
    });
  }
  return tools;
}

export function stripExecutableToolFileReferences(
  tools: unknown,
  vars?: Record<string, VarValue>,
): unknown {
  return stripExecutableToolFileReferencesFromValue(renderVarsInObject(tools, vars));
}

/** Load and normalize configured tools using the shared file and variable handling. */
export async function loadGoogleTools(
  tools: unknown,
  vars?: Record<string, VarValue>,
  options: { skipExecutableToolFiles?: boolean; abortSignal?: AbortSignal } = {},
): Promise<Tool[]> {
  const requestTools = options.skipExecutableToolFiles
    ? stripExecutableToolFileReferences(tools, vars)
    : tools;
  const loadedTools = requestTools
    ? await maybeLoadToolsFromExternalFile(
        requestTools,
        options.skipExecutableToolFiles ? undefined : vars,
        options.abortSignal,
      )
    : [];
  const transformedTools = Array.isArray(loadedTools)
    ? (transformTools(loadedTools, 'google') as Tool[])
    : loadedTools
      ? [loadedTools]
      : [];
  return normalizeTools(transformedTools);
}

function getServiceTierCacheRead(
  modelCost: GoogleModelCost,
  serviceTier: unknown,
  modality: 'default' | 'audio' = 'default',
): number | undefined {
  if (serviceTier === 'priority') {
    return modality === 'audio'
      ? (modelCost.priorityCacheReadAudio ?? modelCost.priorityCacheRead)
      : modelCost.priorityCacheRead;
  }
  if (serviceTier === 'flex') {
    return modality === 'audio'
      ? (modelCost.flexCacheReadAudio ?? modelCost.flexCacheRead)
      : modelCost.flexCacheRead;
  }
  return undefined;
}

function resolveServiceTierCacheCost(
  defaultCost: number,
  exactTierCost: number | undefined,
  serviceTierMultiplier: number,
): number {
  return exactTierCost === undefined ? defaultCost : exactTierCost / serviceTierMultiplier;
}

function resolveGoogleServiceTierCosts(
  modelCost: GoogleModelCost,
  serviceTier: unknown,
  cachedInputCost: number,
  cachedAudioInputCost: number,
  cachedImageInputCost: number,
  audioInputCost: number,
): {
  serviceTierMultiplier: number;
  serviceTierCachedInputCost: number;
  serviceTierCachedAudioInputCost: number;
  serviceTierCachedImageInputCost: number;
  serviceTierAudioInputCost: number;
} {
  let serviceTierMultiplier = 1;
  if (serviceTier === 'priority') {
    serviceTierMultiplier = modelCost.priorityMultiplier ?? 1;
  } else if (serviceTier === 'flex') {
    serviceTierMultiplier = modelCost.flexMultiplier ?? 1;
  }

  const tierCacheRead = getServiceTierCacheRead(modelCost, serviceTier);
  const tierAudioCacheRead = getServiceTierCacheRead(modelCost, serviceTier, 'audio');
  const serviceTierCachedInputCost = resolveServiceTierCacheCost(
    cachedInputCost,
    tierCacheRead,
    serviceTierMultiplier,
  );
  const serviceTierCachedAudioInputCost = resolveServiceTierCacheCost(
    cachedAudioInputCost,
    tierAudioCacheRead,
    serviceTierMultiplier,
  );
  const serviceTierCachedImageInputCost = resolveServiceTierCacheCost(
    cachedImageInputCost,
    tierCacheRead,
    serviceTierMultiplier,
  );

  let serviceTierAudioInputCost = audioInputCost;
  if (serviceTier === 'priority' && modelCost.priorityAudioInput !== undefined) {
    serviceTierAudioInputCost = modelCost.priorityAudioInput / serviceTierMultiplier;
  } else if (serviceTier === 'flex' && modelCost.flexAudioInput !== undefined) {
    serviceTierAudioInputCost = modelCost.flexAudioInput / serviceTierMultiplier;
  }

  return {
    serviceTierMultiplier,
    serviceTierCachedInputCost,
    serviceTierCachedAudioInputCost,
    serviceTierCachedImageInputCost,
    serviceTierAudioInputCost,
  };
}

function applyGoogleRegionalPremium(
  modelCost: GoogleModelCost,
  multiplier: number,
): GoogleModelCost {
  const scale = (value: number | undefined) =>
    value === undefined ? undefined : value * multiplier;
  return {
    ...modelCost,
    input: modelCost.input * multiplier,
    output: modelCost.output * multiplier,
    cacheRead: scale(modelCost.cacheRead),
    cacheReadAudio: scale(modelCost.cacheReadAudio),
    cacheReadImage: scale(modelCost.cacheReadImage),
    audioInput: scale(modelCost.audioInput),
    audioOutput: scale(modelCost.audioOutput),
    imageInput: scale(modelCost.imageInput),
    videoInputPerSecond: scale(modelCost.videoInputPerSecond),
    videoOutput: scale(modelCost.videoOutput),
    priorityCacheRead: scale(modelCost.priorityCacheRead),
    priorityCacheReadAudio: scale(modelCost.priorityCacheReadAudio),
    priorityAudioInput: scale(modelCost.priorityAudioInput),
    flexCacheRead: scale(modelCost.flexCacheRead),
    flexCacheReadAudio: scale(modelCost.flexCacheReadAudio),
    flexAudioInput: scale(modelCost.flexAudioInput),
  };
}

// Google keeps these Gemini API IDs callable while changing the model that serves them.
// Vertex has a separate lifecycle. https://ai.google.dev/gemini-api/docs/changelog
const GEMINI_API_REDIRECTS = [
  { id: 'gemini-4-argon', target: 'gemini-4-carbon', from: Date.UTC(2026, 11, 15) },
  { id: 'gemini-3.5-flash', target: 'gemini-3.6-flash', from: Date.UTC(2026, 9, 8) },
  { id: 'gemini-3.7-flash', target: 'gemini-3.8-flash', from: Date.UTC(2026, 9, 8) },
  { id: 'gemini-2.5-pro', target: 'gemini-3.8-flash', from: Date.UTC(2026, 11, 1) },
  { id: 'gemini-2.5-flash', target: 'gemini-3.5-flash-lite', from: Date.UTC(2026, 11, 1) },
  { id: 'gemini-omni-1.1-flash', target: 'gemini-omni-1.2-flash', from: Date.UTC(2026, 11, 10) },
];

export function getEffectiveGeminiApiModel(modelName: string, timestamp = Date.now()): string {
  return (
    GEMINI_API_REDIRECTS.find(({ id, from }) => id === modelName && timestamp >= from)?.target ??
    modelName
  );
}

function getGoogleCatalogCost(
  model: GoogleModel | undefined,
  promptTokens: number,
  isVertexMode: boolean | undefined,
  usesNonGlobalVertexEndpoint: boolean | undefined,
): GoogleModelCost | undefined {
  if (model?.tieredCost && promptTokens > model.tieredCost.threshold) {
    return model.tieredCost.above;
  }
  if (usesNonGlobalVertexEndpoint && model?.vertexRegionalCost) {
    return model.vertexRegionalCost;
  }
  if (isVertexMode && model?.vertexCost) {
    return model.vertexCost;
  }
  return model?.cost;
}

/**
 * Prices a model that has no catalog price. Each modality is billed at its configured rate,
 * cached tokens included. A modality with no tokens needs no rate and is not billed.
 */
function calculateUnlistedGoogleCost(
  config: ProviderConfig,
  [textInput, audioInput, imageInput, textOutput, audioOutput, videoOutput]: number[],
): number | undefined {
  const input = config.inputCost ?? config.cost;
  const output = config.outputCost ?? config.cost;
  const charges: [tokens: number, rate: number | undefined][] = [
    [textInput, input],
    [audioInput, config.audioInputCost ?? config.audioCost ?? input],
    [imageInput, config.imageInputCost ?? input],
    [textOutput, output],
    [audioOutput, config.audioOutputCost ?? config.audioCost ?? output],
    [videoOutput, config.videoOutputCost ?? output],
  ];
  if (
    charges.every(([, rate]) => rate === undefined) ||
    charges.some(([tokens, rate]) => tokens < 0 || (tokens > 0 && !isSafeCost(rate)))
  ) {
    return undefined;
  }
  const total = charges.reduce((sum, [tokens, rate]) => sum + (tokens && tokens * (rate ?? 0)), 0);
  return isSafeCost(total) ? total : undefined;
}

/**
 * Calculates the cost for a Google API call.
 *
 * Handles tiered pricing for models where cost varies by prompt size.
 * For example, Gemini Pro models have higher rates for prompts >200k tokens.
 * Some models (e.g. Gemini 2.0 Flash) have different pricing on Vertex AI.
 *
 * @param modelName - The name of the model used
 * @param config - Provider configuration (may contain custom cost override)
 * @param promptTokens - Number of tokens in the prompt
 * @param completionTokens - Number of tokens in the completion
 * @param isVertexMode - Whether the call was made via Vertex AI (uses Vertex pricing when available)
 * @param audioPromptTokens - Number of audio tokens included in the prompt token count
 * @param audioCompletionTokens - Number of audio tokens included in the completion token count
 * @param videoCompletionTokens - Number of video tokens included in the completion token count
 * @param imagePromptTokens - Number of image tokens included in the prompt token count
 * @param cachedPromptTokens - Number of cached tokens included in the prompt token count
 * @param cachedAudioPromptTokens - Number of cached audio tokens included in the prompt token count
 * @param cachedImagePromptTokens - Number of cached image tokens included in the prompt token count
 * @returns The calculated cost in dollars, or undefined if it cannot be calculated
 */
export function calculateGoogleCost(
  modelName: string,
  config: ProviderConfig & { region?: string },
  promptTokens?: number,
  completionTokens?: number,
  isVertexMode?: boolean,
  audioPromptTokens?: number,
  audioCompletionTokens?: number,
  videoCompletionTokens?: number,
  imagePromptTokens?: number,
  cachedPromptTokens?: number,
  cachedAudioPromptTokens?: number,
  cachedImagePromptTokens?: number,
  actualServiceTier?: GoogleServiceTier,
  vertexRegion?: string,
  requestedServiceTier?: unknown,
  pricingTime = Date.now(),
): number | undefined {
  const timestamp = Number.isFinite(pricingTime) ? pricingTime : Date.now();
  const pricingModelName = isVertexMode
    ? modelName
    : getEffectiveGeminiApiModel(modelName, timestamp);
  const model = GOOGLE_MODELS.find((m) => m.id === pricingModelName);

  if (
    typeof promptTokens !== 'number' ||
    typeof completionTokens !== 'number' ||
    !Number.isFinite(promptTokens) ||
    !Number.isFinite(completionTokens)
  ) {
    return undefined;
  }

  const effectiveVertexRegion = vertexRegion ?? config.region;
  const usesNonGlobalVertexEndpoint =
    isVertexMode && effectiveVertexRegion !== undefined && effectiveVertexRegion !== 'global';
  const baseModelCost = getGoogleCatalogCost(
    model,
    promptTokens,
    isVertexMode,
    usesNonGlobalVertexEndpoint,
  );
  const audioInputTokens = clampCachedTokens(audioPromptTokens, promptTokens);
  const imageInputTokens = clampCachedTokens(
    imagePromptTokens,
    Math.max(promptTokens - audioInputTokens, 0),
  );
  const textInputTokens = Math.max(promptTokens - audioInputTokens - imageInputTokens, 0);
  const audioOutputTokens = clampCachedTokens(audioCompletionTokens, completionTokens);
  const videoOutputTokens = clampCachedTokens(
    videoCompletionTokens,
    Math.max(completionTokens - audioOutputTokens, 0),
  );

  if (!baseModelCost) {
    return calculateUnlistedGoogleCost(config, [
      promptTokens - audioInputTokens - imageInputTokens,
      audioInputTokens,
      imageInputTokens,
      completionTokens - audioOutputTokens - videoOutputTokens,
      audioOutputTokens,
      videoOutputTokens,
    ]);
  }

  const vertexRegionalMultiplier =
    usesNonGlobalVertexEndpoint &&
    model?.vertexRegionalCost === undefined &&
    model?.vertexRegionalPremium !== undefined
      ? model.vertexRegionalPremium
      : 1;
  const introductoryMultiplier =
    model?.introductoryPricing && timestamp < model.introductoryPricing.expiresAt
      ? model.introductoryPricing.multiplier
      : 1;
  const catalogMultiplier = introductoryMultiplier;
  const applyCatalogMultiplier = (rate?: number) =>
    rate === undefined ? undefined : rate * catalogMultiplier;
  const modelCost =
    vertexRegionalMultiplier === 1
      ? baseModelCost
      : applyGoogleRegionalPremium(baseModelCost, vertexRegionalMultiplier);

  const serviceTier = normalizeGoogleServiceTier(
    actualServiceTier ??
      (isVertexMode ? requestedServiceTier : undefined) ??
      (config.passthrough as { service_tier?: unknown } | undefined)?.service_tier ??
      (config.passthrough as { serviceTier?: unknown } | undefined)?.serviceTier ??
      config.service_tier,
  );
  const catalogInputCost = modelCost.input * catalogMultiplier;
  const catalogOutputCost = modelCost.output * catalogMultiplier;
  const catalogAudioInputCost = applyCatalogMultiplier(modelCost.audioInput) ?? catalogInputCost;
  const catalogImageInputCost = applyCatalogMultiplier(modelCost.imageInput) ?? catalogInputCost;
  const catalogCacheRead = applyCatalogMultiplier(modelCost.cacheRead);
  const tierCosts = resolveGoogleServiceTierCosts(
    applyGoogleRegionalPremium(modelCost, catalogMultiplier),
    serviceTier,
    catalogCacheRead ?? catalogInputCost,
    applyCatalogMultiplier(modelCost.cacheReadAudio) ?? catalogCacheRead ?? catalogAudioInputCost,
    applyCatalogMultiplier(modelCost.cacheReadImage) ?? catalogCacheRead ?? catalogImageInputCost,
    catalogAudioInputCost,
  );
  const multiplier = tierCosts.serviceTierMultiplier;
  const inputCost = config.inputCost ?? config.cost ?? catalogInputCost * multiplier;
  const outputCost = config.outputCost ?? config.cost ?? catalogOutputCost * multiplier;
  const cachedTokens = clampCachedTokens(cachedPromptTokens, promptTokens);
  let cachedAudioTokens = clampCachedTokens(
    cachedAudioPromptTokens,
    Math.min(cachedTokens, audioInputTokens),
  );
  let cachedImageTokens = clampCachedTokens(
    cachedImagePromptTokens,
    Math.min(Math.max(cachedTokens - cachedAudioTokens, 0), imageInputTokens),
  );
  if (cachedAudioTokens === 0 && cachedImageTokens === 0) {
    const cachedNonTextTokens = Math.max(cachedTokens - textInputTokens, 0);
    if (imageInputTokens === 0) {
      cachedAudioTokens = Math.min(cachedNonTextTokens, audioInputTokens);
    } else if (audioInputTokens === 0) {
      cachedImageTokens = Math.min(cachedNonTextTokens, imageInputTokens);
    }
  }
  const cachedTextTokens = Math.min(
    Math.max(cachedTokens - cachedAudioTokens - cachedImageTokens, 0),
    textInputTokens,
  );
  const audioInputCost =
    config.audioInputCost ??
    config.audioCost ??
    config.inputCost ??
    config.cost ??
    tierCosts.serviceTierAudioInputCost * multiplier;
  const audioOutputCost =
    config.audioOutputCost ??
    config.audioCost ??
    config.outputCost ??
    config.cost ??
    (applyCatalogMultiplier(modelCost.audioOutput) ?? catalogOutputCost) * multiplier;
  const videoOutputCost =
    config.videoOutputCost ??
    config.outputCost ??
    config.cost ??
    (applyCatalogMultiplier(modelCost.videoOutput) ?? catalogOutputCost) * multiplier;
  const imageInputCost =
    config.imageInputCost ?? config.inputCost ?? config.cost ?? catalogImageInputCost * multiplier;
  const cachedInputCost =
    config.inputCost ?? config.cost ?? tierCosts.serviceTierCachedInputCost * multiplier;
  const cachedAudioInputCost =
    config.audioInputCost ??
    config.audioCost ??
    config.inputCost ??
    config.cost ??
    tierCosts.serviceTierCachedAudioInputCost * multiplier;
  const cachedImageInputCost =
    config.imageInputCost ??
    config.inputCost ??
    config.cost ??
    tierCosts.serviceTierCachedImageInputCost * multiplier;
  return (
    (textInputTokens - cachedTextTokens) * inputCost +
    cachedTextTokens * cachedInputCost +
    (audioInputTokens - cachedAudioTokens) * audioInputCost +
    cachedAudioTokens * cachedAudioInputCost +
    (imageInputTokens - cachedImageTokens) * imageInputCost +
    cachedImageTokens * cachedImageInputCost +
    (completionTokens - audioOutputTokens - videoOutputTokens) * outputCost +
    audioOutputTokens * audioOutputCost +
    videoOutputTokens * videoOutputCost
  );
}

export function getReportedGoogleModalityTokenCount(
  details: unknown,
  modalities: string[],
): number | undefined {
  if (!Array.isArray(details)) {
    return undefined;
  }
  let total: number | undefined;
  for (const detail of details) {
    const count = detail?.tokenCount ?? detail?.token_count;
    if (modalities.includes(detail?.modality) && Number.isFinite(count)) {
      total = (total ?? 0) + Math.max(count, 0);
    }
  }
  return total;
}

export const getGoogleModalityTokenCount = (details: unknown, modalities: string[]): number =>
  getReportedGoogleModalityTokenCount(details, modalities) ?? 0;

export function calculateGoogleCostFromUsage(
  modelName: string,
  config: ProviderConfig & { region?: string },
  promptTokens: number | undefined,
  completionTokens: number | undefined,
  isVertexMode: boolean,
  usageMetadata: any,
  responseServiceTier?: unknown,
  vertexRegion?: string,
  requestedServiceTier?: unknown,
  pricingTime?: number,
): number | undefined {
  const promptDetails = usageMetadata?.promptTokensDetails ?? usageMetadata?.prompt_tokens_details;
  const toolPromptDetails =
    usageMetadata?.toolUsePromptTokensDetails ?? usageMetadata?.tool_use_prompt_tokens_details;
  const responseDetails =
    usageMetadata?.candidatesTokensDetails ??
    usageMetadata?.responseTokensDetails ??
    usageMetadata?.candidates_tokens_details ??
    usageMetadata?.response_tokens_details;
  const cacheDetails = usageMetadata?.cacheTokensDetails ?? usageMetadata?.cache_tokens_details;
  const toolPromptTokens =
    usageMetadata?.toolUsePromptTokenCount ?? usageMetadata?.tool_use_prompt_token_count ?? 0;
  const promptTokensForCost =
    typeof promptTokens === 'number' &&
    typeof toolPromptTokens === 'number' &&
    Number.isFinite(toolPromptTokens)
      ? promptTokens + Math.max(toolPromptTokens, 0)
      : promptTokens;
  const audioPromptTokens =
    getGoogleModalityTokenCount(promptDetails, ['AUDIO']) +
    getGoogleModalityTokenCount(toolPromptDetails, ['AUDIO']);
  const imagePromptTokens =
    getGoogleModalityTokenCount(promptDetails, ['IMAGE', 'VIDEO', 'DOCUMENT']) +
    getGoogleModalityTokenCount(toolPromptDetails, ['IMAGE', 'VIDEO', 'DOCUMENT']);

  return calculateGoogleCost(
    modelName,
    config,
    promptTokensForCost,
    completionTokens,
    isVertexMode,
    audioPromptTokens,
    getGoogleModalityTokenCount(responseDetails, ['AUDIO']),
    getGoogleModalityTokenCount(responseDetails, ['VIDEO']),
    imagePromptTokens,
    usageMetadata?.cachedContentTokenCount ?? usageMetadata?.cached_content_token_count,
    getGoogleModalityTokenCount(cacheDetails, ['AUDIO']),
    getGoogleModalityTokenCount(cacheDetails, ['IMAGE', 'VIDEO', 'DOCUMENT']),
    getGoogleResponseServiceTier(
      responseServiceTier ? { 'x-gemini-service-tier': responseServiceTier } : undefined,
      usageMetadata,
      isVertexMode,
    ),
    vertexRegion,
    requestedServiceTier,
    pricingTime,
  );
}

const clone = Clone();

type Probability = 'NEGLIGIBLE' | 'LOW' | 'MEDIUM' | 'HIGH';

interface SafetyRating {
  category:
    | 'HARM_CATEGORY_HARASSMENT'
    | 'HARM_CATEGORY_HATE_SPEECH'
    | 'HARM_CATEGORY_SEXUALLY_EXPLICIT'
    | 'HARM_CATEGORY_DANGEROUS_CONTENT';
  probability: Probability;
  blocked: boolean;
}

interface Candidate {
  content: Content;
  finishReason?:
    | 'BLOCKLIST'
    | 'FINISH_REASON_UNSPECIFIED'
    | 'MALFORMED_FUNCTION_CALL'
    | 'MAX_TOKENS'
    | 'OTHER'
    | 'PROHIBITED_CONTENT'
    | 'RECITATION'
    | 'SAFETY'
    | 'SPII'
    | 'STOP';
  groundingChunks?: Record<string, any>[];
  groundingMetadata?: Record<string, any>;
  groundingSupports?: Record<string, any>[];
  safetyRatings: SafetyRating[];
  webSearchQueries?: string[];
}

interface GeminiUsageMetadata {
  promptTokenCount: number;
  candidatesTokenCount?: number;
  totalTokenCount: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
  toolUsePromptTokenCount?: number;
  promptTokensDetails?: Array<{ modality: string; tokenCount: number }>;
  toolUsePromptTokensDetails?: Array<{ modality: string; tokenCount: number }>;
  candidatesTokensDetails?: Array<{ modality: string; tokenCount: number }>;
  responseTokensDetails?: Array<{ modality: string; tokenCount: number }>;
  cacheTokensDetails?: Array<{ modality: string; tokenCount: number }>;
  serviceTier?: string;
  service_tier?: string;
  trafficType?: string;
}

export interface GeminiErrorResponse {
  error: {
    code: number;
    message: string;
    status: string;
  };
}

export interface GeminiResponseData {
  candidates: Candidate[];
  usageMetadata?: GeminiUsageMetadata;
  promptFeedback?: {
    safetyRatings: Array<{ category: string; probability: string }>;
    blockReason: any;
    /** Message explaining why content was blocked (e.g., by Model Armor) */
    blockReasonMessage?: string;
  };
}

interface GeminiPromptFeedback {
  blockReason?: 'PROHIBITED_CONTENT';
}

interface GeminiBlockedResponse {
  promptFeedback: GeminiPromptFeedback;
  usageMetadata: GeminiUsageMetadata;
}

export type GeminiApiResponse = (
  | GeminiResponseData
  | GeminiErrorResponse
  | GeminiBlockedResponse
)[];

export interface Palm2ApiResponse {
  error?: {
    code: string;
    message: string;
  };
  predictions?: [
    {
      candidates: [
        {
          content: string;
        },
      ];
    },
  ];
}

const PartSchema = z
  .object({
    text: z.string().optional(),
    inline_data: z
      .object({
        mime_type: z.string(),
        data: z.string(),
      })
      .optional(),
  })
  .passthrough();

const ContentSchema = z.object({
  role: z.enum(['user', 'model']).optional(),
  parts: z.array(PartSchema),
});

const GeminiFormatSchema = z.array(ContentSchema);

export type GeminiFormat = { role?: 'user' | 'model'; parts: Part[] }[];

function isGeminiMessageArray(contents: unknown): boolean {
  return (
    Array.isArray(contents) &&
    contents.every(
      (item) => item?.role || typeof item?.content === 'string' || Array.isArray(item?.parts),
    )
  );
}

function isGeminiPrompt(value: unknown): boolean {
  return (
    typeof value === 'string' ||
    (value !== null &&
      typeof value === 'object' &&
      ('parts' in value || 'system_instruction' in value)) ||
    isGeminiMessageArray(value)
  );
}

export function maybeCoerceToGeminiFormat(
  contents: any,
  options?: { useAssistantRole?: boolean },
): {
  contents: GeminiFormat;
  coerced: boolean;
  systemInstruction: { parts: [Part, ...Part[]] } | undefined;
} {
  let coerced = false;
  const parseResult = GeminiFormatSchema.safeParse(contents);

  if (parseResult.success) {
    // Check for native Gemini system_instruction format
    let systemInst = undefined;
    if (typeof contents === 'object' && 'system_instruction' in contents) {
      systemInst = contents.system_instruction;
      coerced = true;
    }

    return {
      contents: parseResult.data,
      coerced,
      systemInstruction: systemInst,
    };
  }

  let coercedContents: GeminiFormat;

  // Handle native Gemini format with system_instruction
  if (
    typeof contents === 'object' &&
    contents !== null &&
    !Array.isArray(contents) &&
    'system_instruction' in contents
  ) {
    const systemInst = contents.system_instruction;

    if ('contents' in contents) {
      coercedContents = contents.contents;
    } else {
      // If contents field is not present, use an empty array
      coercedContents = [];
    }

    return {
      contents: coercedContents,
      coerced: true,
      systemInstruction: systemInst,
    };
  }

  if (typeof contents === 'string') {
    coercedContents = [
      {
        parts: [{ text: contents }],
      },
    ];
    coerced = true;
  } else if (isGeminiMessageArray(contents)) {
    const targetRole = options?.useAssistantRole ? 'assistant' : 'model';
    const toolNames = new Map<string, string>();
    coercedContents = [];
    for (const item of contents) {
      if (item.role === 'tool' || item.tool_call_id != null) {
        const name = toolNames.get(item.tool_call_id) ?? item.name;
        if (
          typeof item.tool_call_id !== 'string' ||
          !item.tool_call_id ||
          typeof name !== 'string' ||
          !name ||
          (item.name && name !== item.name)
        ) {
          throw new Error('Tool result requires a tool_call_id and matching function name');
        }
        const part = {
          functionResponse: {
            id: item.tool_call_id,
            name,
            response: { result: item.content ?? '' },
          },
        };
        const previous = coercedContents[coercedContents.length - 1];
        if (
          previous?.role === 'user' &&
          previous.parts.length &&
          previous.parts.every((part) => part.functionResponse)
        ) {
          previous.parts.push(part);
        } else {
          coercedContents.push({ role: 'user', parts: [part] });
        }
        continue;
      }
      const role = (
        item.role === 'assistant' ? targetRole : item.role === 'developer' ? 'system' : item.role
      ) as 'user' | 'model';
      const parts: Part[] =
        item.parts?.slice() ??
        (Array.isArray(item.content)
          ? item.content.map((part: any) =>
              typeof part === 'string'
                ? { text: part }
                : part.type === 'text'
                  ? { text: part.text }
                  : part,
            )
          : typeof item.content === 'object' && item.content !== null
            ? [item.content]
            : item.content == null || (item.tool_calls?.length && item.content === '')
              ? []
              : [{ text: item.content }]);
      for (const call of item.tool_calls ?? []) {
        if (
          typeof call?.function?.name !== 'string' ||
          !call.function.name ||
          (call.id !== undefined && (typeof call.id !== 'string' || !call.id))
        ) {
          throw new Error('Tool call requires a function name and a valid id when provided');
        }
        if (call.id) {
          toolNames.set(call.id, call.function.name);
        }
        parts.push({
          functionCall: {
            ...(call.id ? { id: call.id } : {}),
            name: call.function.name,
            args: parseToolCallArguments(call.function.arguments),
          },
          // Preserve Gemini signatures, or mark imported synthetic/cross-model history.
          thoughtSignature:
            call.extra_content?.google?.thought_signature ?? 'skip_thought_signature_validator',
        });
      }
      coercedContents.push({ role, parts });
    }
    coerced = true;
  } else if (typeof contents === 'object' && contents !== null && 'parts' in contents) {
    // This might be a single content object
    coercedContents = [contents as z.infer<typeof ContentSchema>];
    coerced = true;
  } else {
    logger.warn(`Unknown format for Gemini: ${JSON.stringify(contents)}`);
    // Ensure we always return an array, even for unknown formats
    // This prevents "contents.map is not a function" errors downstream
    // For arrays that don't match known formats, we still return them as-is
    // since they're already arrays and won't cause .map() errors
    const fallbackContents: GeminiFormat = Array.isArray(contents) ? contents : [];
    return { contents: fallbackContents, coerced: false, systemInstruction: undefined };
  }

  let systemPromptParts: { text: string }[] = [];
  coercedContents = coercedContents.filter((message) => {
    if (message.role === ('system' as any) && message.parts.length > 0) {
      systemPromptParts.push(
        ...message.parts.filter(
          (part): part is { text: string } => 'text' in part && typeof part.text === 'string',
        ),
      );
      return false;
    }
    return true;
  });

  // Convert system-only prompts to user messages
  // Gemini does not support execution with systemInstruction only
  if (coercedContents.length === 0 && systemPromptParts.length > 0) {
    coercedContents = [
      {
        role: 'user',
        parts: systemPromptParts,
      },
    ];
    coerced = true;
    systemPromptParts = [];
  }

  return {
    contents: coercedContents,
    coerced,
    systemInstruction:
      systemPromptParts.length > 0 ? { parts: systemPromptParts as [Part, ...Part[]] } : undefined,
  };
}

// Re-export auth functions from auth.ts for backward compatibility
// These were previously implemented here but are now centralized in auth.ts
export {
  clearCachedAuth,
  determineGoogleVertexMode,
  getGoogleApiKey,
  getGoogleClient,
  hasGoogleDefaultCredentials,
  loadCredentials,
  resolveProjectId,
} from './auth';

// Separate cached auth client for Generative Language API with specific scopes
let cachedGenerativeLanguageAuth: InstanceType<
  typeof import('google-auth-library').GoogleAuth
> | null = null;

/**
 * Gets an OAuth2 access token for Google APIs.
 * Used by providers that need to authenticate via OAuth2 instead of API keys.
 * @param credentials - Optional credentials JSON string or file:// path
 * @param scopes - Optional scopes to use. Defaults to cloud-platform + generative-language scopes
 * @returns The access token string, or undefined if authentication fails
 */
export async function getGoogleAccessToken(credentials?: string): Promise<string | undefined> {
  try {
    // Try with generative-language scopes first (required for Live API)
    if (!cachedGenerativeLanguageAuth) {
      let GoogleAuth;
      try {
        const importedModule = await import('google-auth-library');
        GoogleAuth = importedModule.GoogleAuth;
        cachedGenerativeLanguageAuth = new GoogleAuth({
          scopes: [
            'https://www.googleapis.com/auth/cloud-platform',
            'https://www.googleapis.com/auth/generative-language.retriever',
            'https://www.googleapis.com/auth/generative-language.tuning',
          ],
        });
      } catch {
        throw new Error(
          'The google-auth-library package is required as a peer dependency. Please install it in your project or globally.',
        );
      }
    }

    const processedCredentials = loadCredentials(credentials);

    let client;
    if (processedCredentials) {
      client = await cachedGenerativeLanguageAuth.fromJSON(JSON.parse(processedCredentials));
    } else {
      client = await cachedGenerativeLanguageAuth.getClient();
    }

    const tokenResponse = await client.getAccessToken();
    return tokenResponse.token || undefined;
  } catch (error) {
    logger.debug('[GoogleAuth] Could not get access token', {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

export function getCandidate(data: GeminiResponseData): Candidate {
  if (!data || !data.candidates || data.candidates.length < 1) {
    // Check if the prompt was blocked
    let errorDetails = 'No candidates returned in API response.';

    if (data?.promptFeedback?.blockReason) {
      errorDetails = `Response blocked: ${data.promptFeedback.blockReason}`;
      if (data.promptFeedback.safetyRatings) {
        const flaggedCategories = data.promptFeedback.safetyRatings
          .filter((rating) => rating.probability !== 'NEGLIGIBLE')
          .map((rating) => `${rating.category}: ${rating.probability}`);
        if (flaggedCategories.length > 0) {
          errorDetails += ` (Safety ratings: ${flaggedCategories.join(', ')})`;
        }
      }
    } else if (data?.promptFeedback?.safetyRatings) {
      const flaggedCategories = data.promptFeedback.safetyRatings
        .filter((rating) => rating.probability !== 'NEGLIGIBLE')
        .map((rating) => `${rating.category}: ${rating.probability}`);
      if (flaggedCategories.length > 0) {
        errorDetails = `Response may have been blocked due to safety filters: ${flaggedCategories.join(', ')}`;
      }
    }

    errorDetails += `\n\nGot response: ${JSON.stringify(data)}`;

    throw new Error(errorDetails);
  }
  if (data.candidates.length > 1) {
    logger.debug(
      `Expected one candidate in AI Studio API response, but got ${data.candidates.length}: ${JSON.stringify(data)}`,
    );
  }
  const candidate = data.candidates[0];
  if (!candidate) {
    throw new Error(
      `No candidates returned in API response.\n\nGot response: ${JSON.stringify(data)}`,
    );
  }
  return candidate;
}

export function isNonCandidateStreamChunk(datum: GeminiResponseData): boolean {
  return (
    !datum.candidates?.length &&
    ((Boolean(datum.usageMetadata) && !datum.promptFeedback) ||
      (Boolean(datum.promptFeedback?.safetyRatings) && !datum.promptFeedback?.blockReason))
  );
}

export function getLastPromptSafetyRatings(
  data: GeminiResponseData[],
): NonNullable<GeminiResponseData['promptFeedback']>['safetyRatings'] | undefined {
  let safetyRatings: NonNullable<GeminiResponseData['promptFeedback']>['safetyRatings'] | undefined;

  for (const datum of data) {
    if (datum.promptFeedback?.safetyRatings) {
      safetyRatings = datum.promptFeedback.safetyRatings;
    }
  }

  return safetyRatings;
}

/** Normalize Google's prompt and candidate ratings for guardrails assertions. */
export function getGoogleGuardrails(
  promptSafetyRatings: ReadonlyArray<{ probability: string }> | undefined,
  candidateSafetyRatings: ReadonlyArray<{ probability: string }> | undefined,
) {
  if (!promptSafetyRatings && !candidateSafetyRatings) {
    return undefined;
  }
  const flaggedInput = promptSafetyRatings?.some((rating) => rating.probability !== 'NEGLIGIBLE');
  const flaggedOutput = candidateSafetyRatings?.some(
    (rating) => rating.probability !== 'NEGLIGIBLE',
  );
  return { flaggedInput, flaggedOutput, flagged: flaggedInput || flaggedOutput };
}

export function collectThoughtSignatures(data: GeminiResponseData[]): string[] {
  return data.flatMap((datum) =>
    (datum.candidates ?? []).flatMap((candidate) =>
      (candidate.content?.parts ?? []).flatMap((part) =>
        typeof part.thoughtSignature === 'string' ? [part.thoughtSignature] : [],
      ),
    ),
  );
}

export interface CollectedGroundingMetadata {
  groundingMetadata?: Record<string, any>;
  groundingChunks?: Record<string, any>[];
  groundingSupports?: Record<string, any>[];
  webSearchQueries?: string[];
}

// Aggregate grounding signals across every candidate-bearing chunk. Gemini's
// streaming contract distributes grounding state across chunks: groundingChunks
// only carries new references not in previous responses, groundingSupports
// indices span the whole stream, and webSearchQueries can arrive on a chunk
// distinct from the one that carries searchEntryPoint. Concatenating preserves
// the full citation graph; for the nested groundingMetadata object we keep
// last-wins for scalar/object fields (e.g. searchEntryPoint, retrievalMetadata)
// since those are typically refined as the stream progresses.
// https://ai.google.dev/api/generate-content#v1beta.Candidate
export function collectGroundingMetadata(data: GeminiResponseData[]): CollectedGroundingMetadata {
  const candidates = data.filter((d) => d.candidates?.length).map((d) => getCandidate(d));

  const flatChunks = candidates.flatMap((c) => c.groundingChunks ?? []);
  const flatSupports = candidates.flatMap((c) => c.groundingSupports ?? []);
  const flatQueries = candidates.flatMap((c) => c.webSearchQueries ?? []);

  const metas = candidates
    .map((c) => c.groundingMetadata)
    .filter((m): m is Record<string, any> => Boolean(m));

  let groundingMetadata: Record<string, any> | undefined;
  if (metas.length === 1) {
    groundingMetadata = metas[0];
  } else if (metas.length > 1) {
    const merged: Record<string, any> = {};
    // Last-wins for scalar/object fields like searchEntryPoint, retrievalMetadata.
    for (const m of metas) {
      for (const [key, value] of Object.entries(m)) {
        if (
          key === 'groundingChunks' ||
          key === 'groundingSupports' ||
          key === 'webSearchQueries'
        ) {
          continue;
        }
        if (value !== undefined) {
          merged[key] = value;
        }
      }
    }
    const innerChunks = metas.flatMap(
      (m) => (m.groundingChunks as Record<string, any>[] | undefined) ?? [],
    );
    const innerSupports = metas.flatMap(
      (m) => (m.groundingSupports as Record<string, any>[] | undefined) ?? [],
    );
    const innerQueries = metas.flatMap((m) => (m.webSearchQueries as string[] | undefined) ?? []);
    if (innerChunks.length) {
      merged.groundingChunks = innerChunks;
    }
    if (innerSupports.length) {
      merged.groundingSupports = innerSupports;
    }
    if (innerQueries.length) {
      merged.webSearchQueries = innerQueries;
    }
    groundingMetadata = merged;
  }

  return {
    ...(groundingMetadata && { groundingMetadata }),
    ...(flatChunks.length > 0 && { groundingChunks: flatChunks }),
    ...(flatSupports.length > 0 && { groundingSupports: flatSupports }),
    ...(flatQueries.length > 0 && { webSearchQueries: flatQueries }),
  };
}

export function formatCandidateContents(candidate: Candidate) {
  // Check if the candidate was blocked or stopped for safety reasons
  if (
    candidate.finishReason &&
    ['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'].includes(
      candidate.finishReason,
    )
  ) {
    let errorMessage = `Response was blocked with finish reason: ${candidate.finishReason}`;

    if (candidate.safetyRatings) {
      const flaggedCategories = candidate.safetyRatings
        .filter((rating) => rating.probability !== 'NEGLIGIBLE' || rating.blocked)
        .map(
          (rating) =>
            `${rating.category}: ${rating.probability}${rating.blocked ? ' (BLOCKED)' : ''}`,
        );
      if (flaggedCategories.length > 0) {
        errorMessage += `\nSafety ratings: ${flaggedCategories.join(', ')}`;
      }
    }

    if (candidate.finishReason === 'RECITATION') {
      errorMessage +=
        "\n\nThis typically occurs when the response is too similar to content from the model's training data.";
    } else if (candidate.finishReason === 'SAFETY') {
      errorMessage +=
        '\n\nThe response was blocked due to safety filters. Consider adjusting safety settings or modifying your prompt.';
    }

    throw new Error(errorMessage);
  }

  if (candidate.content?.parts) {
    let output = '';
    let is_text = true;
    for (const part of candidate.content.parts) {
      if ('text' in part) {
        output += part.text;
      } else {
        is_text = false;
      }
    }
    if (is_text) {
      return output;
    } else {
      return candidate.content.parts;
    }
  } else {
    throw new Error(`No output found in response: ${JSON.stringify(candidate)}`);
  }
}

export function mergeParts(parts1: Part[] | string | undefined, parts2: Part[] | string) {
  if (parts1 === undefined) {
    // Detach the accumulator from the raw multipart response before appending later chunks.
    return typeof parts2 === 'string' ? parts2 : [...parts2];
  }

  if (typeof parts1 === 'string' && typeof parts2 === 'string') {
    return parts1 + parts2;
  }

  const array1: Part[] = typeof parts1 === 'string' ? [{ text: parts1 }] : parts1;

  const array2: Part[] = typeof parts2 === 'string' ? [{ text: parts2 }] : parts2;

  array1.push(...array2);

  return array1;
}

export function normalizeGeminiAudio(output: Part[] | string | undefined) {
  if (!Array.isArray(output)) {
    return undefined;
  }

  const audioParts = output.filter((part) => part.inlineData?.mimeType?.startsWith('audio/'));
  if (audioParts.length === 0) {
    return undefined;
  }

  const mimeType = audioParts[0].inlineData!.mimeType;
  const audioData = Buffer.concat(
    audioParts.map((part) => Buffer.from(part.inlineData!.data, 'base64')),
  );
  if (!/^audio\/(?:L16|pcm)(?:;|$)/i.test(mimeType)) {
    return {
      data: audioData.toString('base64'),
      format: mimeType.split(/[;/]/)[1],
    };
  }

  const sampleRate = Number(mimeType.match(/(?:^|;)\s*rate=(\d+)/i)?.[1] ?? 24_000);
  return {
    data: encodePcmToWav(audioData, sampleRate).toString('base64'),
    format: 'wav',
    sampleRate,
    channels: 1,
  };
}

function normalizeBuiltInToolAliases(tool: Tool): Tool {
  const { code_execution, google_search, google_search_retrieval, ...normalizedTool } = tool;
  if (normalizedTool.codeExecution === undefined && code_execution !== undefined) {
    normalizedTool.codeExecution = code_execution;
  }
  if (normalizedTool.googleSearch === undefined && google_search !== undefined) {
    normalizedTool.googleSearch = google_search;
  }
  if (normalizedTool.googleSearchRetrieval === undefined && google_search_retrieval !== undefined) {
    normalizedTool.googleSearchRetrieval = google_search_retrieval;
  }
  return normalizedTool;
}

export function hasGoogleSearchTool(config?: CompletionOptions): boolean {
  const tools = config?.tools;
  const declarations = Array.isArray(tools) ? tools : tools ? [tools] : [];
  return (
    mergeGoogleRequestTools(declarations, config?.passthrough?.tools)?.some((tool) => {
      if (!tool || typeof tool !== 'object') {
        return false;
      }
      const { googleSearch, googleSearchRetrieval } = normalizeBuiltInToolAliases(tool);
      return Boolean(googleSearch || googleSearchRetrieval);
    }) ?? false
  );
}

/**
 * Normalizes and sanitizes tools configuration for Gemini API compatibility.
 * - Canonicalizes snake_case aliases to camelCase for backwards compatibility
 * - Sanitizes function declaration schemas to remove unsupported JSON Schema properties
 *   (e.g., additionalProperties, $schema, default) that Gemini doesn't support
 */
export function normalizeTools(tools: Tool[]): Tool[] {
  // Canonical declarations take precedence even when a legacy alias appears in
  // an earlier tool entry. For duplicates using the same spelling, the first wins.
  const canonicalNames = new Set(
    tools.flatMap((tool) => tool.functionDeclarations?.map(({ name }) => name) ?? []),
  );
  const seenNames = new Set<string>();

  return tools.flatMap((tool) => {
    const normalizedTool = normalizeBuiltInToolAliases(tool);

    // Normalize declarations before sanitizing their schemas. Merge both aliases
    // without mutating the caller's tools or retaining duplicate wire fields.
    if (tool.functionDeclarations || tool.function_declarations) {
      normalizedTool.functionDeclarations = [
        ...(tool.functionDeclarations ?? []),
        ...(tool.function_declarations ?? []).filter(({ name }) => !canonicalNames.has(name)),
      ].filter(({ name }) => {
        if (seenNames.has(name)) {
          return false;
        }
        seenNames.add(name);
        return true;
      });
      delete normalizedTool.function_declarations;

      // Removing duplicates must not leave an empty function tool on the wire.
      // Keep any built-in tools sharing the entry, and leave existing empty inputs alone.
      if (
        normalizedTool.functionDeclarations.length === 0 &&
        (tool.functionDeclarations?.length || tool.function_declarations?.length)
      ) {
        delete normalizedTool.functionDeclarations;
        if (Object.keys(normalizedTool).length === 0) {
          return [];
        }
      }
    }

    // Sanitize function declarations to remove unsupported schema properties
    // This fixes issues like GitHub #6902 where additionalProperties causes API errors
    if (normalizedTool.functionDeclarations) {
      normalizedTool.functionDeclarations = normalizedTool.functionDeclarations.map((fd) => ({
        ...fd,
        parameters: fd.parameters ? (sanitizeSchemaForGemini(fd.parameters) as Schema) : undefined,
      }));
    }

    return [normalizedTool];
  });
}

export function loadFile(
  config_var: Tool[] | string | undefined,
  context_vars: Record<string, VarValue> | undefined,
) {
  // Ensures that files are loaded correctly. Files may be defined in multiple ways:
  // 1. Directly in the provider:
  //    config_var will be the file path, which will be loaded here in maybeLoadFromExternalFile.
  // 2. In a test variable that is used in the provider via a nunjucks:
  //    context_vars will contain a string of the contents of the file with whitespace.
  //    This will be inserted into the nunjucks in contfig_tools and the output needs to be parsed.
  const fileContents = maybeLoadFromExternalFile(renderVarsInObject(config_var, context_vars));
  if (typeof fileContents === 'string') {
    try {
      const parsedContents = JSON.parse(fileContents);
      return Array.isArray(parsedContents) ? normalizeTools(parsedContents) : parsedContents;
    } catch (err) {
      logger.debug(`ERROR: failed to convert file contents to JSON:\n${JSON.stringify(err)}`);
      return fileContents;
    }
  }

  // If fileContents is already an array of tools, normalize them
  if (Array.isArray(fileContents)) {
    return normalizeTools(fileContents);
  }

  return fileContents;
}

function getMimeTypeFromFtypBrand(brand: string): string | undefined {
  if (['avif', 'avis', 'crx '].includes(brand)) {
    return undefined;
  }
  if (['M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B '].includes(brand)) {
    return 'audio/mp4';
  } else if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) {
    return 'image/heic';
  } else if (['mif1', 'msf1'].includes(brand)) {
    return 'image/heif';
  } else if (brand === 'qt  ') {
    return 'video/quicktime';
  } else if (brand.startsWith('3g')) {
    return 'video/3gpp';
  }

  return 'video/mp4';
}

const ASF_HEADER_GUID = Buffer.from('3026b2758e66cf11a6d900aa0062ce6c', 'hex');
const ASF_STREAM_PROPERTIES_GUID = Buffer.from('9107dcb7b7a9cf118ee600c00c205365', 'hex');
const ASF_AUDIO_STREAM_GUID = Buffer.from('409e69f84d5bcf11a8fd00805f5c442b', 'hex');
const ASF_VIDEO_STREAM_GUID = Buffer.from('c0ef19bc4d5bcf11a8fd00805f5c442b', 'hex');
const EBML_DOCTYPE_ID = Buffer.from([0x42, 0x82]);
const MAX_MEDIA_SNIFF_BYTES = 65_536;
const SUPPORTED_INLINE_MEDIA_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'audio/wav',
  'audio/mpeg',
  'audio/aiff',
  'audio/aac',
  'audio/ogg',
  'audio/flac',
  'audio/mp4',
  'video/mp4',
  'video/mpeg',
  'video/quicktime',
  'video/avi',
  'video/x-flv',
  'video/webm',
  'video/wmv',
  'video/3gpp',
]);

function getAsfMimeType(bytes: Buffer): string | undefined {
  let streamOffset = bytes.indexOf(ASF_STREAM_PROPERTIES_GUID, ASF_HEADER_GUID.length);
  let hasAudio = false;

  while (streamOffset !== -1) {
    const streamTypeOffset = streamOffset + ASF_STREAM_PROPERTIES_GUID.length + 8;
    const streamType = bytes.subarray(streamTypeOffset, streamTypeOffset + 16);
    if (streamType.equals(ASF_VIDEO_STREAM_GUID)) {
      return 'video/wmv';
    }
    if (streamType.equals(ASF_AUDIO_STREAM_GUID)) {
      hasAudio = true;
    }
    streamOffset = bytes.indexOf(ASF_STREAM_PROPERTIES_GUID, streamTypeOffset);
  }

  return hasAudio ? 'audio/x-ms-wma' : undefined;
}

function getEbmlMimeType(bytes: Buffer): string | undefined {
  const doctypeOffset = bytes.indexOf(EBML_DOCTYPE_ID, 4);
  if (doctypeOffset < 0) {
    return undefined;
  }

  const sizeOffset = doctypeOffset + EBML_DOCTYPE_ID.length;
  const encodedLength = bytes[sizeOffset];
  if (encodedLength === undefined || encodedLength === 0) {
    return undefined;
  }

  let width = 1;
  let marker = 0x80;
  while ((encodedLength & marker) === 0) {
    marker >>= 1;
    width++;
  }
  if (sizeOffset + width > bytes.length) {
    return undefined;
  }

  let doctypeLength = encodedLength & (marker - 1);
  for (let index = 1; index < width; index++) {
    doctypeLength = doctypeLength * 256 + bytes[sizeOffset + index];
    // Only the exact four-byte WebM DocType is supported. This also rejects
    // unknown sizes before large VINT values can exceed safe integer precision.
    if (doctypeLength > 4) {
      return undefined;
    }
  }
  const doctypeOffsetStart = sizeOffset + width;
  if (doctypeLength !== 4 || doctypeOffsetStart + doctypeLength > bytes.length) {
    return undefined;
  }
  const doctype = bytes.subarray(doctypeOffsetStart, doctypeOffsetStart + doctypeLength);

  return doctype.equals(Buffer.from('webm')) ? 'video/webm' : undefined;
}

function getOggMimeType(bytes: Buffer): string | undefined {
  let offset = 0;
  let hasAudio = false;

  // Inspect only identification packets on beginning-of-stream pages. Comment
  // and compressed-data packets can contain codec names without identifying it.
  while (offset + 27 <= bytes.length) {
    if (bytes.toString('utf8', offset, offset + 4) !== 'OggS' || bytes[offset + 4] !== 0) {
      return undefined;
    }
    const flags = bytes[offset + 5];
    if ((flags & 2) === 0) {
      return hasAudio ? 'audio/ogg' : undefined;
    }
    const segmentCount = bytes[offset + 26];
    const payloadOffset = offset + 27 + segmentCount;
    if ((flags & 1) !== 0 || segmentCount === 0 || payloadOffset > bytes.length) {
      return undefined;
    }

    const segments = bytes.subarray(offset + 27, payloadOffset);
    const packetEnd = segments.findIndex((length) => length < 255);
    if (packetEnd < 0) {
      return undefined;
    }
    const packetLength = segments
      .subarray(0, packetEnd + 1)
      .reduce((sum, length) => sum + length, 0);
    const pageEnd = payloadOffset + segments.reduce((sum, length) => sum + length, 0);
    if (pageEnd > bytes.length) {
      return undefined;
    }
    const packet = bytes.subarray(payloadOffset, payloadOffset + packetLength);
    // Skeleton's identification header is at least 64 bytes and carries no media.
    if (packet.length >= 64 && packet.subarray(0, 8).equals(Buffer.from('fishead\0'))) {
      offset = pageEnd;
      continue;
    }
    if (packet.subarray(0, 7).equals(Buffer.from('\x80theora', 'latin1'))) {
      return 'video/ogg';
    }
    const audioHeaders = ['OpusHead', '\x01vorbis', 'Speex   ', '\x7fFLAC'];
    if (
      !audioHeaders.some((header) => packet.subarray(0, header.length).equals(Buffer.from(header)))
    ) {
      return undefined;
    }
    hasAudio = true;
    offset = pageEnd;
  }

  return offset === bytes.length && hasAudio ? 'audio/ogg' : undefined;
}

function getMimeTypeFromMediaBytes(bytes: Buffer): string | undefined {
  const riffType = bytes.subarray(8, 12).toString('ascii');
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF') {
    if (riffType === 'WEBP') {
      return 'image/webp';
    } else if (riffType === 'WAVE') {
      return 'audio/wav';
    } else if (riffType === 'AVI ') {
      return 'video/avi';
    }
  } else if (
    bytes.subarray(0, 4).toString('ascii') === 'FORM' &&
    ['AIFF', 'AIFC'].includes(riffType)
  ) {
    return 'audio/aiff';
  } else if (bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    return getMimeTypeFromFtypBrand(bytes.subarray(8, 12).toString('ascii'));
  } else if (['moov', 'mdat', 'wide'].includes(bytes.subarray(4, 8).toString('ascii'))) {
    return 'video/quicktime';
  } else if (bytes.subarray(0, 4).toString('hex') === '1a45dfa3') {
    return getEbmlMimeType(bytes);
  } else if (['000001ba', '000001b3'].includes(bytes.subarray(0, 4).toString('hex'))) {
    return 'video/mpeg';
  } else if (bytes.subarray(0, 3).toString('ascii') === 'FLV') {
    return 'video/x-flv';
  } else if (bytes.subarray(0, ASF_HEADER_GUID.length).equals(ASF_HEADER_GUID)) {
    return getAsfMimeType(bytes);
  } else if (bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) {
    return 'audio/aac';
  } else if (
    bytes.subarray(0, 3).toString('ascii') === 'ID3' ||
    (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
  ) {
    return 'audio/mpeg';
  } else if (bytes.subarray(0, 4).toString('ascii') === 'fLaC') {
    return 'audio/flac';
  } else if (bytes.subarray(0, 4).toString('ascii') === 'OggS') {
    return getOggMimeType(bytes);
  }

  return undefined;
}

function getMimeTypeFromBase64(data: string): string | undefined {
  const parsed = parseDataUrl(data);
  const base64Data = parsed ? parsed.base64Data : data;

  if (!base64Data || base64Data.length < 20 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64Data)) {
    return undefined;
  }

  if (parsed) {
    const normalizedMimeType = parsed.mimeType.toLowerCase();
    const mimeType =
      (
        {
          'audio/mp3': 'audio/mpeg',
          'audio/m4a': 'audio/mp4',
          'video/mpg': 'video/mpeg',
          'video/mov': 'video/quicktime',
        } as Record<string, string>
      )[normalizedMimeType] ?? normalizedMimeType;
    return SUPPORTED_INLINE_MEDIA_MIME_TYPES.has(mimeType) ? mimeType : undefined;
  }

  if (base64Data.startsWith('/9j/')) {
    return 'image/jpeg';
  } else if (base64Data.startsWith('iVBORw0KGgo')) {
    return 'image/png';
  } else if (base64Data.startsWith('JVBER')) {
    return 'application/pdf';
  }

  const sniffBase64Length = Math.ceil(MAX_MEDIA_SNIFF_BYTES / 3) * 4;
  const inferredMimeType = getMimeTypeFromMediaBytes(
    Buffer.from(base64Data.slice(0, sniffBase64Length), 'base64'),
  );
  return inferredMimeType && SUPPORTED_INLINE_MEDIA_MIME_TYPES.has(inferredMimeType)
    ? inferredMimeType
    : undefined;
}

function processImagesInContents(
  contents: GeminiFormat,
  contextVars?: Record<string, VarValue>,
): GeminiFormat {
  if (!contextVars) {
    return contents;
  }

  // Guard: ensure contents is an array
  if (!Array.isArray(contents)) {
    logger.warn('[Google] contents is not an array in processImagesInContents', {
      contentsType: typeof contents,
      contentsValue: contents,
    });
    // Return empty array as fallback to prevent .map() error
    return [];
  }

  const base64ToMimeType = new Map<string, string>();

  for (const value of Object.values(contextVars)) {
    if (typeof value === 'string') {
      let mimeType = getMimeTypeFromBase64(value);
      // Generic MP4 brands need audio provenance bound to the current loaded bytes.
      if (
        mimeType === 'video/mp4' &&
        !isDataUrl(value) &&
        getLoadedFileMimeType(contextVars, value) === 'audio/mp4'
      ) {
        mimeType = 'audio/mp4';
      }
      // An alias of the same raw bytes must not downgrade known M4A audio provenance.
      if (mimeType && (mimeType !== 'video/mp4' || base64ToMimeType.get(value) !== 'audio/mp4')) {
        base64ToMimeType.set(value, mimeType);
      }
    }
  }

  return contents.map((content) => {
    if (content.parts) {
      const newParts: Part[] = [];

      for (const part of content.parts) {
        if (part.text) {
          const lines = part.text.split('\n');
          let foundValidMedia = false;
          let currentTextBlock = '';
          const processedParts: Part[] = [];

          // First pass: check if any line is valid base64 media from context variables
          for (const line of lines) {
            const trimmedLine = line.trim();

            const mimeType = base64ToMimeType.get(trimmedLine);
            if (mimeType) {
              foundValidMedia = true;

              // Add any accumulated text as a text part
              if (currentTextBlock.length > 0) {
                processedParts.push({
                  text: currentTextBlock,
                });
                currentTextBlock = '';
              }

              // Extract raw base64 data (Google expects raw base64, not data URLs)
              const base64Data = isDataUrl(trimmedLine)
                ? extractBase64FromDataUrl(trimmedLine)
                : trimmedLine;
              processedParts.push({
                inlineData: {
                  mimeType,
                  data: base64Data,
                },
              });
            } else {
              // Accumulate text, preserving original formatting including newlines
              if (currentTextBlock.length > 0) {
                currentTextBlock += '\n';
              }
              currentTextBlock += line;
            }
          }

          // Add any remaining text block
          if (currentTextBlock.length > 0) {
            processedParts.push({
              text: currentTextBlock,
            });
          }

          // If we found valid media, use the processed parts; otherwise, keep the original part
          if (foundValidMedia) {
            newParts.push(...processedParts);
          } else {
            newParts.push(part);
          }
        } else {
          // Keep non-text parts as is
          newParts.push(part);
        }
      }

      return {
        ...content,
        parts: newParts,
      };
    }
    return content;
  });
}

/**
 * Parses and processes config-level systemInstruction.
 * Handles file loading, string-to-Content conversion, and Nunjucks template rendering.
 *
 * @param configSystemInstruction - The systemInstruction from config (can be string, Content, or undefined)
 * @param contextVars - Variables for Nunjucks template rendering
 * @param basePath - Optional base directory for resolving relative instruction file references
 * @returns Processed Content object or undefined
 */
export function parseConfigSystemInstruction(
  configSystemInstruction: Content | string | undefined,
  contextVars?: Record<string, VarValue>,
  basePath?: string,
): Content | undefined {
  if (!configSystemInstruction) {
    return undefined;
  }

  // Make a copy to avoid mutating the original
  let configInstruction = clone(configSystemInstruction);
  let renderInstructionParts = true;

  // Load systemInstruction from file if it's a file path
  if (typeof configSystemInstruction === 'string') {
    const renderedInstruction = renderVarsInObject(configSystemInstruction, contextVars);
    const instructionReference = resolveGoogleConfigFileReference(renderedInstruction, basePath);
    // The reference is already rendered; do not expand inline text again while loading.
    configInstruction = loadFile(instructionReference, undefined);
    renderInstructionParts = instructionReference.startsWith('file://');
  }

  // Convert string to Content structure
  if (typeof configInstruction === 'string') {
    configInstruction = { parts: [{ text: configInstruction }] };
  }

  // Inline strings were already rendered; only objects and file contents need rendering.
  if (renderInstructionParts && contextVars && configInstruction) {
    const nunjucks = getNunjucksEngine();
    for (const part of configInstruction.parts) {
      if (part.text) {
        try {
          part.text = nunjucks.renderString(part.text, contextVars);
        } catch (err) {
          throw new Error(`Unable to render nunjucks in systemInstruction: ${err}`);
        }
      }
    }
  }

  return configInstruction;
}

/**
 * Loads, parses, and renders a config-level response schema.
 *
 * @param configResponseSchema - Inline JSON or a reference to an external schema file
 * @param contextVars - Variables for template rendering
 * @param basePath - Optional base directory for resolving relative schema file references
 * @returns The parsed and rendered response schema
 */
export function parseConfigResponseSchema(
  configResponseSchema: string | object,
  contextVars?: Record<string, VarValue>,
  basePath?: string,
): unknown {
  const renderedSchema = renderVarsInObject(configResponseSchema, contextVars);
  const schemaReference =
    typeof renderedSchema === 'string'
      ? resolveGoogleConfigFileReference(renderedSchema, basePath)
      : renderedSchema;
  let responseSchema = maybeLoadFromExternalFile(schemaReference);
  if (typeof responseSchema === 'string') {
    try {
      responseSchema = JSON.parse(responseSchema);
    } catch (error) {
      throw new Error(`Invalid JSON in responseSchema: ${error}`);
    }
  }
  // Inline schemas were rendered before loading. Only external contents still need rendering.
  return typeof schemaReference === 'string' && schemaReference.startsWith('file://')
    ? renderVarsInObject(responseSchema, contextVars)
    : responseSchema;
}

/** Resolve only relative Google config file references against their owning base path. */
export function resolveGoogleConfigFileReference(reference: string, basePath?: string): string {
  if (!basePath || !reference.startsWith('file://')) {
    return reference;
  }

  const { filePath } = parseFileUrl(reference);
  const isAbsolute = path.isAbsolute(filePath) || path.win32.isAbsolute(filePath);
  return `file://${isAbsolute ? filePath : path.resolve(basePath, filePath)}`;
}

export function geminiFormatAndSystemInstructions(
  prompt: string,
  contextVars?: Record<string, VarValue>,
  configSystemInstruction?: Content | string,
  options?: {
    basePath?: string;
    useAssistantRole?: boolean;
  },
): {
  contents: GeminiFormat;
  systemInstruction: Content | { parts: [Part, ...Part[]] } | undefined;
} {
  let contents: GeminiFormat = parseChatPrompt(
    prompt,
    [{ parts: [{ text: prompt }], role: 'user' }],
    isGeminiPrompt,
  );
  const {
    contents: updatedContents,
    coerced,
    systemInstruction: parsedSystemInstruction,
  } = maybeCoerceToGeminiFormat(contents, options);
  if (coerced) {
    logger.debug(`Coerced JSON prompt to Gemini format: ${JSON.stringify(contents)}`);
    contents = updatedContents;
  }

  let systemInstruction: Content | undefined = parsedSystemInstruction;

  const parsedConfigInstruction = parseConfigSystemInstruction(
    configSystemInstruction,
    contextVars,
    options?.basePath,
  );
  if (parsedConfigInstruction) {
    systemInstruction = systemInstruction
      ? { parts: [...parsedConfigInstruction.parts, ...systemInstruction.parts] }
      : parsedConfigInstruction;
  }

  // Process images in contents
  contents = processImagesInContents(contents, contextVars);

  return { contents, systemInstruction };
}

/**
 * Recursively traverses a JSON schema object and converts
 * uppercase type keywords (string values) to lowercase.
 * Handles nested objects and arrays within the schema.
 * Creates a deep copy to avoid modifying the original schema.
 *
 * @param {object | any} schemaNode - The current node (object or value) being processed.
 * @returns {object | any} - The processed node with type keywords lowercased.
 */
function normalizeSchemaTypes(schemaNode: any): any {
  // Handle non-objects (including null) and arrays directly by iterating/returning
  if (typeof schemaNode !== 'object' || schemaNode === null) {
    return schemaNode;
  }

  if (Array.isArray(schemaNode)) {
    return schemaNode.map(normalizeSchemaTypes); // Recurse for array elements
  }

  // Create a new object to avoid modifying the original
  const newNode: { [key: string]: any } = {};

  for (const key in schemaNode) {
    if (Object.prototype.hasOwnProperty.call(schemaNode, key)) {
      const value = schemaNode[key];

      if (key === 'type') {
        if (
          typeof value === 'string' &&
          (VALID_SCHEMA_TYPES as ReadonlyArray<string>).includes(value)
        ) {
          // Convert type value(s) to lowercase
          newNode[key] = value.toLowerCase();
        } else if (Array.isArray(value)) {
          // Handle type arrays like ["STRING", "NULL"]
          newNode[key] = value.map((t) =>
            typeof t === 'string' && (VALID_SCHEMA_TYPES as ReadonlyArray<string>).includes(t)
              ? t.toLowerCase()
              : t,
          );
        } else {
          // Handle type used as function field rather than a schema type definition
          newNode[key] = normalizeSchemaTypes(value);
        }
      } else {
        // Recursively process nested objects/arrays
        newNode[key] = normalizeSchemaTypes(value);
      }
    }
  }

  return newNode;
}

export function parseStringObject(input: string | any) {
  if (typeof input === 'string') {
    return JSON.parse(input);
  }
  return input;
}

export function validateFunctionCall(
  output: string | object,
  functions?: Tool[] | string,
  vars?: Record<string, VarValue>,
) {
  let functionCalls: FunctionCall[];
  try {
    let parsedOutput: object | Content = parseStringObject(output);
    if ('toolCall' in parsedOutput) {
      // Live Format
      parsedOutput = (parsedOutput as { toolCall: any }).toolCall;
      functionCalls = (parsedOutput as { functionCalls: any }).functionCalls;
    } else if (Array.isArray(parsedOutput)) {
      // Vertex and AIS Format
      functionCalls = parsedOutput
        .filter((obj) => Object.prototype.hasOwnProperty.call(obj, 'functionCall'))
        .map((obj) => obj.functionCall);
    } else {
      throw new Error('Unrecognized function call format');
    }
    if (
      !Array.isArray(functionCalls) ||
      functionCalls.length === 0 ||
      functionCalls.some((call) => !call || typeof call.name !== 'string')
    ) {
      throw new Error('Expected at least one function call');
    }
  } catch {
    throw new InvalidToolCallError(
      `Google did not return a valid-looking function call: ${JSON.stringify(output)}`,
    );
  }

  let interpolatedFunctions: Tool[];
  try {
    interpolatedFunctions = loadFile(functions, vars) as Tool[];
  } catch (err) {
    throw new InvalidToolSchemaError((err as Error).message);
  }
  if (interpolatedFunctions !== undefined && !Array.isArray(interpolatedFunctions)) {
    throw new InvalidToolSchemaError('Expected the loaded functions to be an array');
  }
  if (
    interpolatedFunctions?.some(
      (tool) =>
        !tool ||
        typeof tool !== 'object' ||
        (tool.functionDeclarations !== undefined &&
          (!Array.isArray(tool.functionDeclarations) ||
            tool.functionDeclarations.some(
              (declaration) =>
                !declaration || typeof declaration.name !== 'string' || !declaration.name.trim(),
            ))),
    )
  ) {
    throw new InvalidToolSchemaError('Expected valid function declarations in each tool');
  }
  const declarations = interpolatedFunctions?.flatMap((tool) => tool.functionDeclarations ?? []);
  if (!declarations?.length) {
    throw new InvalidToolSchemaError(
      `Called "${functionCalls[0].name}", but there is no function with that name`,
    );
  }
  const ajv = getAjv();

  for (const functionCall of functionCalls) {
    // Parse function call and validate it against schema
    const functionName = functionCall.name;
    let functionArgs;
    try {
      functionArgs = functionCall.args === undefined ? {} : parseStringObject(functionCall.args);
    } catch (err) {
      throw new InvalidToolCallError((err as Error).message);
    }
    const functionSchema = declarations.find((declaration) => declaration.name === functionName);
    if (!functionSchema) {
      throw new InvalidToolCallError(
        `Called "${functionName}", but there is no function with that name`,
      );
    }
    if (functionSchema.parameters) {
      const parameterSchema = normalizeSchemaTypes(functionSchema.parameters);
      let validate;
      try {
        validate = ajv.compile(parameterSchema as AnySchema);
      } catch (err) {
        throw new InvalidToolSchemaError(
          `Tool schema doesn't compile with ajv: ${err}. If this is a valid tool schema you may need to reformulate your assertion without is-valid-function-call.`,
        );
      }
      if (!validate(functionArgs)) {
        throw new InvalidToolCallError(
          `Call to "${functionName}":\n${JSON.stringify(functionCall)}\ndoes not match schema:\n${JSON.stringify(validate.errors)}`,
        );
      }
    } else if (!(JSON.stringify(functionArgs) === '{}' && !functionSchema?.parameters)) {
      throw new InvalidToolCallError(
        `Call to "${functionName}":\n${JSON.stringify(functionCall)}\ndoes not match schema:\n${JSON.stringify(functionSchema)}`,
      );
    }
  }
}

/**
 * Properties supported by Gemini's function calling API.
 * Based on Google's Schema type definition and API documentation.
 * @see https://ai.google.dev/api/caching#Schema
 */
const GEMINI_SUPPORTED_SCHEMA_PROPERTIES = new Set([
  'type',
  'format',
  'description',
  'nullable',
  'enum',
  'maxItems',
  'minItems',
  'properties',
  'required',
  'propertyOrdering',
  'items',
]);

/**
 * Valid JSON Schema types mapped to Gemini's expected format (uppercase).
 */
const JSON_SCHEMA_TYPE_MAP: Record<string, string> = {
  string: 'STRING',
  number: 'NUMBER',
  integer: 'INTEGER',
  boolean: 'BOOLEAN',
  array: 'ARRAY',
  object: 'OBJECT',
  null: 'STRING', // Gemini doesn't support null type, fall back to STRING
};

/**
 * Resolves a local JSON Pointer reference (e.g. `#/$defs/Address`) against the
 * root schema. Returns undefined for external or unresolvable references.
 */
function resolveLocalSchemaRef(
  ref: string,
  root: Record<string, any>,
): Record<string, any> | boolean | undefined {
  if (!ref.startsWith('#/')) {
    return undefined;
  }

  let current: any = root;
  for (const rawSegment of ref.slice(2).split('/')) {
    let segment: string;
    try {
      segment = decodeURIComponent(rawSegment).replace(/~1/g, '/').replace(/~0/g, '~');
    } catch {
      return undefined;
    }
    if (!current || typeof current !== 'object' || !(segment in current)) {
      return undefined;
    }
    current = current[segment];
  }

  if (typeof current === 'boolean') {
    return current;
  }
  return current && typeof current === 'object' && !Array.isArray(current) ? current : undefined;
}

function resolveRefOrThrow(
  ref: string,
  root: Record<string, any>,
): Record<string, any> | true | undefined {
  const resolved = resolveLocalSchemaRef(ref, root);
  if (resolved === false) {
    throw new Error(`Unsatisfiable schema: ${ref} resolves to false, which Gemini cannot express`);
  }
  return resolved;
}

function intersectSchemaTypes(resolvedValue: any, siblingValue: any): string | string[] {
  const normalize = (value: any): string[] =>
    (Array.isArray(value) ? value : [value])
      .filter((type): type is string => typeof type === 'string')
      .map((type) => type.toLowerCase());
  const resolvedTypes = normalize(resolvedValue);
  const siblingTypes = normalize(siblingValue);
  if (resolvedTypes.length === 0 || siblingTypes.length === 0) {
    return siblingValue;
  }
  const intersection = resolvedTypes.filter(
    (type) =>
      siblingTypes.includes(type) ||
      (type === 'integer' && siblingTypes.includes('number')) ||
      (type === 'number' && siblingTypes.includes('integer')),
  );
  const narrowed = intersection.map((type) =>
    type === 'number' && (resolvedTypes.includes('integer') || siblingTypes.includes('integer'))
      ? 'integer'
      : type,
  );
  const unique = [...new Set(narrowed)];
  if (unique.length === 0) {
    throw new Error(
      `Unsatisfiable schema: type ${resolvedTypes.join('|')} does not intersect ${siblingTypes.join('|')}`,
    );
  }
  return unique.length === 1 ? unique[0] : unique;
}

function convertSchemaType(value: any): any {
  if (typeof value === 'string') {
    return JSON_SCHEMA_TYPE_MAP[value.toLowerCase()] || value.toUpperCase();
  }
  if (Array.isArray(value)) {
    return value.map((type) => (typeof type === 'string' ? convertSchemaType(type) : type));
  }
  return value;
}

/**
 * Merges a referenced schema with the sibling keywords next to its `$ref`.
 * Under JSON Schema semantics both sides apply, so constraint keywords are
 * combined instead of letting the sibling replace the referenced constraint:
 * `required`/`propertyOrdering` union, `properties`/`items` merge
 * recursively, `enum` intersects, and item-count bounds keep the stricter
 * value. Annotation keywords such as `description` let the sibling win.
 */
function isSchemaRecord(value: any): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mergeSchemaProperties(
  resolved: Record<string, any>,
  siblings: Record<string, any>,
  root: Record<string, any>,
  activeRefs: ReadonlySet<string>,
): Record<string, any> {
  const properties: Record<string, any> = { ...resolved };
  for (const [propName, propSchema] of Object.entries(siblings)) {
    const existing = properties[propName];
    properties[propName] =
      isSchemaRecord(existing) && isSchemaRecord(propSchema)
        ? mergeReferencedSchema(existing, propSchema, root, activeRefs)
        : propSchema;
  }
  return properties;
}

function mergeSchemaKeyword(
  key: string,
  resolvedValue: any,
  siblingValue: any,
  root: Record<string, any>,
  activeRefs: ReadonlySet<string>,
): any {
  switch (key) {
    case 'type':
      return intersectSchemaTypes(resolvedValue, siblingValue);
    case 'required':
    case 'propertyOrdering':
      return Array.isArray(resolvedValue) && Array.isArray(siblingValue)
        ? [...new Set([...resolvedValue, ...siblingValue])]
        : siblingValue;
    case 'enum':
      return Array.isArray(resolvedValue) && Array.isArray(siblingValue)
        ? resolvedValue.filter((value) => siblingValue.includes(value))
        : siblingValue;
    case 'minItems':
      return typeof resolvedValue === 'number'
        ? Math.max(resolvedValue, siblingValue)
        : siblingValue;
    case 'maxItems':
      return typeof resolvedValue === 'number'
        ? Math.min(resolvedValue, siblingValue)
        : siblingValue;
    case 'properties':
      return isSchemaRecord(resolvedValue) && isSchemaRecord(siblingValue)
        ? mergeSchemaProperties(resolvedValue, siblingValue, root, activeRefs)
        : siblingValue;
    case 'items':
      return isSchemaRecord(resolvedValue) && isSchemaRecord(siblingValue)
        ? mergeReferencedSchema(resolvedValue, siblingValue, root, activeRefs)
        : siblingValue;
    case 'nullable':
      return Boolean(resolvedValue) && Boolean(siblingValue);
    default:
      return siblingValue;
  }
}

/**
 * Expands a local `$ref` on one side of a merge so its constraints take
 * part in the merge instead of being overwritten by the other side's
 * `$ref` (e.g. a nested property referenced from both the referenced
 * schema and its sibling `properties`). Recursive or unresolvable
 * references are left as-is for the sanitizer to drop.
 */
function expandSchemaRef(
  schema: Record<string, any>,
  root: Record<string, any>,
  activeRefs: ReadonlySet<string>,
): Record<string, any> {
  if (typeof schema.$ref === 'string' && !activeRefs.has(schema.$ref)) {
    const resolved = resolveRefOrThrow(schema.$ref, root);
    if (resolved === true) {
      const { $ref: _ref, ...siblings } = schema;
      return siblings;
    }
    if (resolved) {
      const { $ref: _ref, ...siblings } = schema;
      return mergeReferencedSchema(resolved, siblings, root, new Set([...activeRefs, schema.$ref]));
    }
  }
  return schema;
}

function mergeReferencedSchema(
  resolved: Record<string, any>,
  siblings: Record<string, any>,
  root: Record<string, any>,
  activeRefs: ReadonlySet<string>,
): Record<string, any> {
  const left = expandSchemaRef(resolved, root, activeRefs);
  const right = expandSchemaRef(siblings, root, activeRefs);
  const merged: Record<string, any> = { ...left };
  for (const [key, siblingValue] of Object.entries(right)) {
    merged[key] =
      left[key] === undefined
        ? siblingValue
        : mergeSchemaKeyword(key, left[key], siblingValue, root, activeRefs);
  }
  return merged;
}

function sanitizeSchemaForGeminiInternal(
  schema: Record<string, any>,
  root: Record<string, any>,
  activeRefs: ReadonlySet<string>,
): Record<string, any> {
  if (!schema || typeof schema !== 'object') {
    return schema;
  }

  // Gemini's Schema subset cannot express $ref/$defs, so inline local
  // references instead of dropping them (which would empty the property).
  // Sibling keywords merge with the referenced schema (see
  // mergeReferencedSchema). A reference already being expanded on this
  // branch is recursive and cannot be inlined finitely, so it falls
  // through like an unresolvable reference: the $ref is dropped but any
  // supported sibling keywords (e.g. description) are kept.
  if (typeof schema.$ref === 'string' && !activeRefs.has(schema.$ref)) {
    const resolved = resolveRefOrThrow(schema.$ref, root);
    if (resolved === true) {
      const { $ref: _ref, ...siblings } = schema;
      return sanitizeSchemaForGeminiInternal(siblings, root, activeRefs);
    }
    if (resolved) {
      const { $ref: _ref, ...siblings } = schema;
      const expandedRefs = new Set([...activeRefs, schema.$ref]);
      return sanitizeSchemaForGeminiInternal(
        mergeReferencedSchema(resolved, siblings, root, expandedRefs),
        root,
        expandedRefs,
      );
    }
    // External or unresolvable reference: fall through and keep any
    // supported sibling keywords, dropping the $ref itself.
  }

  const result: Record<string, any> = {};

  for (const [key, value] of Object.entries(schema)) {
    // Skip properties not supported by Gemini
    if (!GEMINI_SUPPORTED_SCHEMA_PROPERTIES.has(key)) {
      continue;
    }

    if (key === 'type') {
      result[key] = convertSchemaType(value);
    } else if (key === 'properties' && typeof value === 'object' && value !== null) {
      // Recursively sanitize each property schema
      result[key] = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        if (typeof propSchema === 'object' && propSchema !== null) {
          result[key][propName] = sanitizeSchemaForGeminiInternal(
            propSchema as Record<string, any>,
            root,
            activeRefs,
          );
        } else {
          result[key][propName] = propSchema;
        }
      }
    } else if (key === 'items' && typeof value === 'object' && value !== null) {
      // Recursively sanitize array item schema
      result[key] = sanitizeSchemaForGeminiInternal(value as Record<string, any>, root, activeRefs);
    } else {
      // Pass through allowed primitive values (enum, required, maxItems, etc.)
      result[key] = value;
    }
  }

  return result;
}

/**
 * Recursively sanitizes a JSON Schema for Gemini API compatibility.
 *
 * - Removes unsupported properties (additionalProperties, $schema, default, title, etc.)
 * - Inlines local $ref references (e.g. `#/$defs/...`) against the root schema,
 *   since Gemini cannot express them; recursive references collapse to `{}`
 * - Converts type values to uppercase (string → STRING, object → OBJECT)
 * - Recursively processes nested schemas in 'properties' and 'items'
 *
 * @param schema - The JSON Schema object to sanitize
 * @returns A sanitized schema compatible with Gemini's function calling API
 */
export function sanitizeSchemaForGemini(schema: Record<string, any>): Record<string, any> {
  return sanitizeSchemaForGeminiInternal(schema, schema, new Set());
}

/**
 * Create a cache discriminator from auth headers.
 *
 * This is used to ensure different API keys/credentials don't share cached responses.
 * The discriminator is included as a custom property in fetchWithCache options,
 * which gets included in the cache key automatically.
 *
 * Security note: We hash auth headers rather than using them directly to avoid
 * exposing sensitive credentials in cache keys or logs. The hash is truncated
 * to 16 hex characters (64 bits) for brevity - collision probability is acceptably
 * low for cache key differentiation (birthday problem: ~4 billion entries needed
 * for 50% collision probability).
 *
 * @param headers - Request headers containing auth info
 * @returns A short hash string for cache key differentiation
 */
export function createAuthCacheDiscriminator(headers: Record<string, string>): string {
  // Extract auth-related header values
  const authValues: string[] = [];

  const authHeaderNames = [
    'authorization',
    'x-goog-api-key',
    'x-api-key',
    'api-key',
    'x-goog-user-project',
  ];

  for (const name of authHeaderNames) {
    const value = headers[name] || headers[name.toLowerCase()];
    if (value) {
      authValues.push(`${name}:${value}`);
    }
  }

  if (authValues.length === 0) {
    return '';
  }

  // Create a short hash for cache key (16 hex chars = 64 bits, sufficient for cache differentiation)
  return crypto.createHash('sha256').update(authValues.join('|')).digest('hex').substring(0, 16);
}

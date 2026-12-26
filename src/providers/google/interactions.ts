import { hash } from 'node:crypto';

import { storeBlob } from '../../blobs';
import { fetchWithCache } from '../../cache';
import logger from '../../logger';
import { toDataUri } from '../../util/dataUrl';
import { fetchWithTimeout, sleepWithAbort } from '../../util/fetch/index';
import { isSecretField, looksLikeSecret } from '../../util/sanitizer';
import { getNunjucksEngine } from '../../util/templates';
import { resolveProviderEnv } from '../env';
import {
  getRequestTimeoutMs,
  parseChatPrompt,
  shouldBustProviderCache,
  waitForPromiseWithAbort,
  withResponseCacheMetadata,
} from '../shared';
import { GoogleAuthManager, usesVertexExpressMode } from './auth';
import { createInteractionCacheNamespace } from './interactionCacheScope';
import { isLiveOnlyModel } from './liveModels';
import { GOOGLE_MODELS, getVertexApiHostForRegion } from './shared';
import { GEMINI_FILE_TRANSCRIPTION_MODELS } from './transcription';
import {
  calculateGoogleCost,
  getGeminiThinkingError,
  getGoogleApiBaseUrl,
  getGoogleResponseServiceTier,
  getNativeGeminiApiKey,
  mergeGoogleCompletionOptions,
  parseConfigResponseSchema,
  parseConfigSystemInstruction,
  resolveGoogleToolConfig,
} from './util';

import type { EnvOverrides } from '../../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';
import type { CompletionOptions, GoogleProviderConfig } from './types';

const revisionHeader = { 'Api-Revision': '2026-05-20' };

type InteractionContent = {
  type?: string;
  text?: string;
  data?: string;
  uri?: string;
  mime_type?: string;
  annotations?: unknown[];
};

type InteractionStep = {
  type?: string;
  content?: InteractionContent[];
  error?: { message?: string };
  [key: string]: unknown;
};

type InteractionResponse = {
  id?: string;
  status?: string;
  error?: { message?: string };
  steps?: InteractionStep[];
  usage?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
    total_reasoning_tokens?: number;
    total_thought_tokens?: number;
    total_tool_use_tokens?: number;
    total_cached_tokens?: number;
    total_tokens?: number;
    input_tokens_by_modality?: Array<{ modality?: string; tokens?: number }>;
    tool_use_tokens_by_modality?: Array<{ modality?: string; tokens?: number }>;
    cached_tokens_by_modality?: Array<{ modality?: string; tokens?: number }>;
    output_tokens_by_modality?: Array<{ modality?: string; tokens?: number }>;
  };
};

type ParsedInteractionInput = {
  input: string | unknown[] | Record<string, unknown>;
  systemInstruction?: string;
  hasSystemInstruction?: boolean;
};

function normalizeAudioMimeType(format?: string): string {
  if (format?.startsWith('audio/')) {
    return format;
  }
  if (format === 'mp3') {
    return 'audio/mpeg';
  }
  if (format === 'pcm16') {
    return 'audio/pcm';
  }
  return `audio/${format || 'mpeg'}`;
}

function getInteractionText(value: unknown): string[] {
  if (typeof value === 'string') {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap(getInteractionText);
  }
  if (!value || typeof value !== 'object') {
    return [];
  }
  const record = value as Record<string, unknown>;
  if (typeof record.text === 'string') {
    return [record.text];
  }
  return getInteractionText(record.content ?? record.parts);
}

function parseInteractionInput(
  prompt: string | Record<string, unknown>,
  extractSystemInstructions: boolean,
): ParsedInteractionInput {
  const yaml =
    typeof prompt === 'string' && prompt.trimStart().startsWith('- role:')
      ? parseChatPrompt<unknown>(prompt, undefined)
      : undefined;
  try {
    const parsedPrompt: unknown =
      typeof prompt === 'string' ? (yaml ?? JSON.parse(prompt)) : prompt;
    const envelope =
      parsedPrompt && typeof parsedPrompt === 'object' && !Array.isArray(parsedPrompt)
        ? (parsedPrompt as Record<string, unknown>)
        : undefined;
    const systemInstructions = getInteractionText(
      envelope?.system_instruction ?? envelope?.systemInstruction,
    );
    const turns = Array.isArray(envelope?.contents)
      ? envelope.contents
      : envelope && 'role' in envelope
        ? [envelope]
        : parsedPrompt;
    let input: ParsedInteractionInput['input'] = envelope ?? prompt;
    if (Array.isArray(turns)) {
      input = turns.flatMap((content): unknown[] => {
        if (!content || typeof content !== 'object') {
          return [content];
        }

        const normalizePart = (part: unknown) => {
          if (!part || typeof part !== 'object') {
            return part;
          }
          if (!('type' in part)) {
            const geminiPart = part as {
              text?: string;
              inlineData?: { mimeType?: string; data?: string };
              inline_data?: { mime_type?: string; data?: string };
              fileData?: { mimeType?: string; fileUri?: string };
              file_data?: { mime_type?: string; file_uri?: string };
            };
            if (typeof geminiPart.text === 'string') {
              return { type: 'text', text: geminiPart.text };
            }
            const inlineData = geminiPart.inlineData || geminiPart.inline_data;
            const mimeType =
              geminiPart.inlineData?.mimeType ||
              geminiPart.inline_data?.mime_type ||
              geminiPart.fileData?.mimeType ||
              geminiPart.file_data?.mime_type;
            if (mimeType) {
              const type = mimeType.startsWith('video/')
                ? 'video'
                : mimeType.startsWith('audio/')
                  ? 'audio'
                  : mimeType.toLowerCase() === 'application/pdf'
                    ? 'document'
                    : 'image';
              return inlineData
                ? { type, mime_type: mimeType, data: inlineData.data }
                : {
                    type,
                    mime_type: mimeType,
                    uri: geminiPart.fileData?.fileUri || geminiPart.file_data?.file_uri,
                  };
            }
            return part;
          }
          const imagePart = part as { type?: string; image_url?: string | { url?: string } };
          if (imagePart.type === 'input_text') {
            return { ...imagePart, type: 'text' };
          }
          if (imagePart.type === 'input_audio') {
            const inputAudio = (part as { input_audio?: { data?: string; format?: string } })
              .input_audio;
            if (inputAudio?.data) {
              const mimeType = normalizeAudioMimeType(inputAudio.format?.toLowerCase());
              return { type: 'audio', mime_type: mimeType, data: inputAudio.data };
            }
          }
          if (imagePart.type !== 'image_url' && imagePart.type !== 'input_image') {
            return part;
          }
          const imageUrl =
            typeof imagePart.image_url === 'string'
              ? imagePart.image_url
              : imagePart.image_url?.url;
          if (!imageUrl) {
            return part;
          }
          const inlineImage = /^data:([^;,]+);base64,(.*)$/is.exec(imageUrl);
          return inlineImage
            ? { type: 'image', mime_type: inlineImage[1], data: inlineImage[2] }
            : { type: 'image', uri: imageUrl };
        };

        if (!('role' in content)) {
          return [normalizePart(content)];
        }

        const {
          role,
          content: messageContent,
          parts,
          ...message
        } = content as Record<string, unknown>;
        const interactionContent = messageContent ?? parts;
        if (role === 'system' && extractSystemInstructions) {
          systemInstructions.push(...getInteractionText(interactionContent));
          return [];
        }
        const normalizedContent = Array.isArray(interactionContent)
          ? interactionContent.map((part) => normalizePart(part))
          : typeof interactionContent === 'string'
            ? [{ type: 'text', text: interactionContent }]
            : interactionContent && typeof interactionContent === 'object'
              ? [normalizePart(interactionContent)]
              : [];
        return [
          {
            ...message,
            type: role === 'assistant' || role === 'model' ? 'model_output' : 'user_input',
            content: normalizedContent,
          },
        ];
      });
      if (input.length === 0 && systemInstructions.length > 0) {
        return {
          input: [
            {
              type: 'user_input',
              content: systemInstructions.map((text) => ({ type: 'text', text })),
            },
          ],
          hasSystemInstruction: true,
        };
      }
    }
    return systemInstructions.length
      ? { input, systemInstruction: systemInstructions.join('\n'), hasSystemInstruction: true }
      : { input };
  } catch {
    return { input: prompt };
  }
}

const INTERACTION_INPUT_METADATA_FIELDS = new Set(['mime_type', 'mimeType', 'role', 'type']);

function hasSemanticInteractionInput(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return value.some(hasSemanticInteractionInput);
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).some(
      ([field, nestedValue]) =>
        !INTERACTION_INPUT_METADATA_FIELDS.has(field) && hasSemanticInteractionInput(nestedValue),
    );
  }
  return value !== null && value !== undefined;
}

/** Report the aspect ratio of the video format actually sent, whichever layer supplied it. */
function getRequestedVideoAspectRatio(responseFormat: unknown): string | undefined {
  const formats = Array.isArray(responseFormat) ? responseFormat : [responseFormat];
  const videoFormat = formats.find(
    (format): format is Record<string, unknown> =>
      Boolean(format) &&
      typeof format === 'object' &&
      (format as Record<string, unknown>).type === 'video',
  );
  return typeof videoFormat?.aspect_ratio === 'string' ? videoFormat.aspect_ratio : undefined;
}

/** URLs can carry short credentials even when their individual values look harmless. */
function hasCredentialBearingUrl(value: string): boolean {
  return (
    value.includes('://') &&
    value.split(/\s+/).some((word) => word.includes('://') && /[?#@]/.test(word))
  );
}

/** Remote media can require authorization even without a signature. Inline bytes resemble tokens. */
function needsInteractionAccessCheck(value: unknown, fieldName?: string): boolean {
  if (typeof value === 'string') {
    return (
      fieldName === 'uri' ||
      hasCredentialBearingUrl(value) ||
      (fieldName !== 'data' && looksLikeSecret(value))
    );
  }
  if (Array.isArray(value)) {
    return value.some((item) => needsInteractionAccessCheck(item, fieldName));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).some(
      ([field, nestedValue]) =>
        field.toLowerCase() === 'headers' ||
        isSecretField(field) ||
        needsInteractionAccessCheck(nestedValue, field),
    );
  }
  return false;
}

// Property order inside JSON schemas sets the order of structured output, so it is kept.
const ORDER_SENSITIVE_INTERACTION_FIELDS = new Set([
  'json_schema',
  'parameters',
  'properties',
  'response_schema',
  'responseSchema',
  'schema',
]);

function canonicalizeInteractionCacheValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeInteractionCacheValue);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => [
        key,
        ORDER_SENSITIVE_INTERACTION_FIELDS.has(key)
          ? item
          : canonicalizeInteractionCacheValue(item),
      ]),
  );
}

/** Check references after serialization, including toJSON transforms. */
function getInteractionsCacheOptions(endpoint: string, namespace: string, requestBody: string) {
  const body = JSON.parse(requestBody);
  if (
    body.previous_interaction_id !== undefined ||
    (body.store !== undefined && body.store !== false) ||
    body.tools !== undefined ||
    body.cached_content !== undefined ||
    body.cachedContent !== undefined ||
    needsInteractionAccessCheck(endpoint) ||
    needsInteractionAccessCheck(body)
  ) {
    return true;
  }
  const identity = canonicalizeInteractionCacheValue(body);
  const digest = hash('sha256', JSON.stringify([namespace, endpoint, identity]));
  return { cacheKey: `google:interactions:v2:${digest}` };
}

function getLiveOnlyModelRouteError(modelName: string): string | undefined {
  if (isLiveOnlyModel(modelName)) {
    return `Model "${modelName}" requires the Gemini Live API. Use google:live:${modelName}.`;
  }
  return undefined;
}

const INTERACTION_GENERATION_FIELDS = new Set([
  'max_output_tokens',
  'seed',
  'stop_sequences',
  'thinking_level',
  'thinking_summaries',
  'tool_choice',
  'transcription_config',
  'video_config',
]);

const INTERACTION_GENERATION_ALIASES: Record<string, string> = {
  maxOutputTokens: 'max_output_tokens',
  stopSequences: 'stop_sequences',
  thinkingLevel: 'thinking_level',
  thinkingSummaries: 'thinking_summaries',
  topP: 'top_p',
  toolChoice: 'tool_choice',
  transcriptionConfig: 'transcription_config',
  videoConfig: 'video_config',
};

const INTERACTION_SAMPLING_FIELDS = new Set(['temperature', 'top_p']);

const INTERACTION_TOP_LEVEL_GENERATION_FIELDS = new Set([
  ...INTERACTION_GENERATION_FIELDS,
  ...Object.keys(INTERACTION_GENERATION_ALIASES),
  'temperature',
  'top_p',
  'topP',
  'top_k',
  'topK',
  'thinkingConfig',
  'thinking_config',
  'thinkingBudget',
  'thinking_budget',
  'negative_prompt',
  'negativePrompt',
  'responseMimeType',
  'response_mime_type',
  'responseSchema',
  'response_schema',
]);

type NormalizedInteractionGenerationConfig = {
  config: Record<string, unknown>;
  error?: string;
};

function normalizeInteractionThinkingLevel(value: unknown): unknown {
  return typeof value === 'string' ? value.toLowerCase() : value;
}

function hasInteractionThinkingLevel(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const config = value as Record<string, unknown>;
  const hasNestedThinkingLevel = [config.thinkingConfig, config.thinking_config].some(
    (thinkingConfig) => {
      if (!thinkingConfig || typeof thinkingConfig !== 'object' || Array.isArray(thinkingConfig)) {
        return false;
      }
      const nestedConfig = thinkingConfig as Record<string, unknown>;
      return nestedConfig.thinkingLevel !== undefined || nestedConfig.thinking_level !== undefined;
    },
  );
  return (
    hasNestedThinkingLevel ||
    config.thinkingLevel !== undefined ||
    config.thinking_level !== undefined
  );
}

function shouldRejectInteractionThinkingBudget(
  value: unknown,
  ignoreNumericThinkingBudget: boolean,
): boolean {
  return typeof value === 'number' && !ignoreNumericThinkingBudget;
}

function isSupportedInteractionGenerationField(
  field: string,
  allowSamplingControls: boolean,
): boolean {
  return (
    INTERACTION_GENERATION_FIELDS.has(field) ||
    (allowSamplingControls && INTERACTION_SAMPLING_FIELDS.has(field))
  );
}

function normalizeInteractionGenerationConfig(
  value: unknown,
  allowSamplingControls = false,
  ignoreNumericThinkingBudget = false,
): NormalizedInteractionGenerationConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { config: {} };
  }

  const config: Record<string, unknown> = {};
  for (const [field, fieldValue] of Object.entries(value)) {
    if (field === 'thinkingConfig' || field === 'thinking_config') {
      if (!fieldValue || typeof fieldValue !== 'object' || Array.isArray(fieldValue)) {
        continue;
      }
      const thinkingConfig = fieldValue as Record<string, unknown>;
      const thinkingBudget = thinkingConfig.thinkingBudget ?? thinkingConfig.thinking_budget;
      if (shouldRejectInteractionThinkingBudget(thinkingBudget, ignoreNumericThinkingBudget)) {
        return {
          config: {},
          error:
            'Gemini Interactions generation_config does not support numeric thinkingBudget; use thinkingConfig.thinkingLevel instead.',
        };
      }
      const thinkingLevel = thinkingConfig.thinkingLevel ?? thinkingConfig.thinking_level;
      if (thinkingLevel !== undefined) {
        config.thinking_level = normalizeInteractionThinkingLevel(thinkingLevel);
      }
      continue;
    }
    if (field === 'thinkingBudget' || field === 'thinking_budget') {
      if (shouldRejectInteractionThinkingBudget(fieldValue, ignoreNumericThinkingBudget)) {
        return {
          config: {},
          error:
            'Gemini Interactions generation_config does not support numeric thinkingBudget; use thinking_level instead.',
        };
      }
      continue;
    }

    const normalizedField = INTERACTION_GENERATION_ALIASES[field] || field;
    if (
      !isSupportedInteractionGenerationField(normalizedField, allowSamplingControls) ||
      fieldValue === undefined
    ) {
      continue;
    }
    config[normalizedField] =
      normalizedField === 'thinking_level'
        ? normalizeInteractionThinkingLevel(fieldValue)
        : fieldValue;
  }
  return { config };
}

function getInteractionGenerationLayers(
  config: CompletionOptions | undefined,
  resetToolChoice = false,
): unknown[] {
  return [
    {
      ...(config?.maxOutputTokens !== undefined && { max_output_tokens: config.maxOutputTokens }),
      ...(config?.temperature !== undefined && { temperature: config.temperature }),
      ...(config?.topP !== undefined && { top_p: config.topP }),
      ...(config?.stopSequences !== undefined && { stop_sequences: config.stopSequences }),
      ...(config?.seed !== undefined && { seed: config.seed }),
      ...(resetToolChoice && { tool_choice: 'auto' }),
      ...config?.generationConfig,
    },
    config?.passthrough?.generationConfig,
    config?.passthrough?.generation_config,
  ];
}

function normalizeInteractionGenerationLayers(
  layers: unknown[],
  allowSamplingControls = false,
): NormalizedInteractionGenerationConfig {
  const lastThinkingLayer = layers.map(hasInteractionThinkingLevel).lastIndexOf(true);
  const config: Record<string, unknown> = {};
  for (const [index, layer] of layers.entries()) {
    const normalizedLayer = normalizeInteractionGenerationConfig(
      layer,
      allowSamplingControls,
      index < lastThinkingLayer,
    );
    if (normalizedLayer.error) {
      return normalizedLayer;
    }
    Object.assign(config, normalizedLayer.config);
  }
  return { config };
}

function normalizeInteractionServiceTier(
  value: unknown,
): 'flex' | 'standard' | 'priority' | undefined {
  return value === 'flex' || value === 'standard' || value === 'priority' ? value : undefined;
}

type InteractionStructuredOutputLayer = {
  generationConfigs: unknown[];
  responseSchema?: CompletionOptions['responseSchema'];
};

function resolveInteractionStructuredOutput(layers: InteractionStructuredOutputLayer[]): {
  mimeType?: string;
  responseSchema?: unknown;
} {
  let legacyMimeType: unknown;
  let legacyResponseSchema: unknown;
  for (const layer of layers) {
    let layerMimeType: unknown;
    let layerResponseSchema: unknown;
    for (const generationConfig of layer.generationConfigs) {
      if (
        !generationConfig ||
        typeof generationConfig !== 'object' ||
        Array.isArray(generationConfig)
      ) {
        continue;
      }
      const config = generationConfig as Record<string, unknown>;
      const responseMimeType = config.response_mime_type ?? config.responseMimeType;
      const responseSchemaValue = config.response_schema ?? config.responseSchema;
      if (responseMimeType !== undefined) {
        layerMimeType = responseMimeType;
      }
      if (responseSchemaValue !== undefined) {
        layerResponseSchema = responseSchemaValue;
      }
    }
    if (layer.responseSchema !== undefined && layerResponseSchema !== undefined) {
      throw new Error(
        '`responseSchema` provided but `generationConfig.response_schema` already set.',
      );
    }
    if (layerMimeType !== undefined) {
      legacyMimeType = layerMimeType;
    }
    const resolvedLayerSchema = layer.responseSchema ?? layerResponseSchema;
    if (resolvedLayerSchema !== undefined) {
      legacyResponseSchema = resolvedLayerSchema;
    }
  }

  return {
    ...(typeof legacyMimeType === 'string' ? { mimeType: legacyMimeType } : {}),
    ...(legacyResponseSchema === undefined ? {} : { responseSchema: legacyResponseSchema }),
  };
}

function normalizeInteractionSafetySettings(
  safetySettings: NonNullable<CompletionOptions['safetySettings']>,
) {
  return safetySettings.map(({ category, threshold, probability }) => ({
    type: category.replace(/^HARM_CATEGORY_/i, '').toLowerCase(),
    ...(threshold || probability ? { threshold: (threshold || probability)?.toLowerCase() } : {}),
  }));
}

function calculateExplicitInteractionCost(
  config: CompletionOptions,
  promptTokens: number,
  completionTokens: number,
  audioPromptTokens: number,
  audioCompletionTokens: number,
  videoCompletionTokens: number,
  imagePromptTokens: number,
): number | undefined {
  const inputCost = config.inputCost ?? config.cost;
  const outputCost = config.outputCost ?? config.cost;
  const audioInput = Math.max(0, Math.min(audioPromptTokens, promptTokens));
  const imageInput = Math.max(0, Math.min(imagePromptTokens, promptTokens - audioInput));
  const audioOutput = Math.max(0, Math.min(audioCompletionTokens, completionTokens));
  const videoOutput = Math.max(0, Math.min(videoCompletionTokens, completionTokens - audioOutput));
  const charges: [number, number | undefined][] = [
    [promptTokens - audioInput - imageInput, inputCost],
    [audioInput, config.audioInputCost ?? config.audioCost ?? inputCost],
    [imageInput, config.imageInputCost ?? inputCost],
    [completionTokens - audioOutput - videoOutput, outputCost],
    [audioOutput, config.audioOutputCost ?? config.audioCost ?? outputCost],
    [videoOutput, config.videoOutputCost ?? outputCost],
  ];
  if (
    !charges.some(([, rate]) => rate !== undefined) ||
    charges.some(
      ([tokens, rate]) =>
        !Number.isFinite(tokens) ||
        tokens < 0 ||
        (tokens > 0 && (rate === undefined || !Number.isFinite(rate))),
    )
  ) {
    return undefined;
  }
  return charges.reduce((total, [tokens, rate]) => total + tokens * (rate ?? 0), 0);
}

function countModalityTokens(
  details: Array<{ modality?: string; tokens?: number }> | undefined,
  modalities: string[],
): number {
  return (details || [])
    .filter((detail) => modalities.includes(detail.modality?.toLowerCase() || ''))
    .reduce((total, detail) => total + Math.max(detail.tokens ?? 0, 0), 0);
}

function getModelOutputContent(steps: InteractionStep[]): InteractionContent[] {
  const latestToolStep = steps
    .map((step) => step.type?.endsWith('_call') || step.type?.endsWith('_result'))
    .lastIndexOf(true);
  return steps
    .slice(latestToolStep + 1)
    .filter((step) => step.type === 'model_output')
    .flatMap((step) => step.content || []);
}

function getInteractionAnnotationExcerpt(
  text: string | undefined,
  startIndex: unknown,
  endIndex: unknown,
): string {
  if (
    typeof text !== 'string' ||
    !Number.isInteger(startIndex) ||
    !Number.isInteger(endIndex) ||
    (startIndex as number) < 0 ||
    (endIndex as number) < (startIndex as number)
  ) {
    return '';
  }
  const bytes = Buffer.from(text, 'utf8');
  if ((endIndex as number) > bytes.length) {
    return '';
  }
  return bytes
    .subarray(startIndex as number, endIndex as number)
    .toString('utf8')
    .trim();
}

interface InteractionCitationAnnotation {
  type?: unknown;
  url?: unknown;
  title?: unknown;
  document_uri?: unknown;
  file_name?: unknown;
  source?: unknown;
  page_number?: unknown;
  media_id?: unknown;
  place_id?: unknown;
  name?: unknown;
  start_index?: unknown;
  end_index?: unknown;
  startIndex?: unknown;
  endIndex?: unknown;
}

function getTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeInteractionCitation(
  annotation: unknown,
  text: string | undefined,
): Array<{ url?: string; source?: string; content: string }> {
  if (!annotation || typeof annotation !== 'object') {
    return [];
  }

  const record = annotation as InteractionCitationAnnotation;
  const startIndex = record.start_index ?? record.startIndex;
  const endIndex = record.end_index ?? record.endIndex;
  const excerpt = getInteractionAnnotationExcerpt(text, startIndex, endIndex);

  if (record.type === 'url_citation') {
    const url = getTrimmedString(record.url);
    if (!/^https?:\/\//i.test(url)) {
      return [];
    }
    const title = getTrimmedString(record.title);
    return [{ url, content: [title, excerpt].filter(Boolean).join(': ') || url }];
  }

  if (record.type === 'file_citation') {
    const source = [record.document_uri, record.source, record.file_name, record.media_id]
      .map(getTrimmedString)
      .find(Boolean);
    if (!source) {
      return [];
    }
    const fileName = getTrimmedString(record.file_name);
    const page = Number.isInteger(record.page_number) ? ` (page ${record.page_number})` : '';
    const label = `${fileName || source}${page}`;
    return [{ source, content: [label, excerpt].filter(Boolean).join(': ') || source }];
  }

  if (record.type === 'place_citation') {
    const url = getTrimmedString(record.url);
    const name = getTrimmedString(record.name);
    const placeId = getTrimmedString(record.place_id);
    const source = url || placeId || name;
    if (!source) {
      return [];
    }
    return [
      {
        ...(url ? { url } : { source }),
        content: [name, excerpt].filter(Boolean).join(': ') || source,
      },
    ];
  }

  return [];
}

function getInteractionGroundingMetadata(
  latestSteps: InteractionStep[],
  outputContent: InteractionContent[],
): Record<string, unknown> {
  const annotations = outputContent.flatMap((part) =>
    Array.isArray(part.annotations) ? part.annotations : [],
  );
  const citations = outputContent.flatMap((part) => {
    if (!Array.isArray(part.annotations)) {
      return [];
    }
    return part.annotations.flatMap((annotation) =>
      normalizeInteractionCitation(annotation, part.text),
    );
  });

  const interactionToolCalls = latestSteps.filter((step) => step.type?.endsWith('_call'));
  const interactionToolResults = latestSteps.filter((step) => step.type?.endsWith('_result'));

  return {
    ...(annotations.length > 0 ? { annotations } : {}),
    ...(citations.length > 0 ? { citations } : {}),
    ...(interactionToolCalls.length > 0 ? { interactionToolCalls } : {}),
    ...(interactionToolResults.length > 0 ? { interactionToolResults } : {}),
  };
}

function getVertexInteractionsRegion(config: GoogleProviderConfig, env?: EnvOverrides): string {
  return (
    config.region ||
    resolveProviderEnv(env, ['VERTEX_REGION', 'GOOGLE_CLOUD_LOCATION'])?.value ||
    'global'
  );
}

function getVertexInteractionsEndpoint(
  config: GoogleProviderConfig,
  env?: EnvOverrides,
  projectId?: string,
): string {
  const region = getVertexInteractionsRegion(config, env);
  const configuredHost =
    config.apiBaseUrl ||
    config.apiHost ||
    resolveProviderEnv(env, ['VERTEX_API_HOST'])?.value ||
    getVertexApiHostForRegion(region);
  const host = /^https?:\/\//i.test(configuredHost) ? configuredHost : `https://${configuredHost}`;
  const scope = projectId
    ? `/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}`
    : '';
  return `${host.replace(/\/+$/, '')}/v1beta1${scope}/interactions`;
}

function getVertexInteractionsApiKey(
  config: GoogleProviderConfig,
  env?: EnvOverrides,
): string | undefined {
  return GoogleAuthManager.getApiKey(config, env, true).apiKey;
}

function mergeGoogleInteractionsRequestConfig(
  providerConfig: GoogleProviderConfig,
  promptConfig?: Partial<GoogleProviderConfig>,
): GoogleProviderConfig {
  const mergedConfig = mergeGoogleCompletionOptions(
    providerConfig,
    promptConfig,
  ) as GoogleProviderConfig;

  // Prompt configuration may shape the request body, but it must not redirect an authenticated
  // request, replace provider credentials, or switch authentication modes. Keep every endpoint,
  // authentication, and transport option owned by the provider instance.
  return {
    ...mergedConfig,
    apiKey: providerConfig.apiKey,
    apiHost: providerConfig.apiHost,
    apiBaseUrl: providerConfig.apiBaseUrl,
    headers: providerConfig.headers,
    projectId: providerConfig.projectId,
    region: providerConfig.region,
    publisher: providerConfig.publisher,
    apiVersion: providerConfig.apiVersion,
    credentials: providerConfig.credentials,
    expressMode: providerConfig.expressMode,
    googleAuthOptions: providerConfig.googleAuthOptions,
    keyFilename: providerConfig.keyFilename,
    scopes: providerConfig.scopes,
    vertexai: providerConfig.vertexai,
    strictMutualExclusivity: providerConfig.strictMutualExclusivity,
  };
}

export class GoogleInteractionsProvider implements ApiProvider {
  readonly #getInteractionCacheNamespace = createInteractionCacheNamespace();

  getImageInputFormat(): 'google' {
    return 'google';
  }

  hasWebSearchCapability(): boolean {
    const tools = this.config.passthrough?.tools;
    if (
      resolveGoogleToolConfig(this.config).toolsDisabled ||
      !Array.isArray(tools) ||
      !tools.some((tool) => tool?.type === 'google_search')
    ) {
      return false;
    }
    const { config } = normalizeInteractionGenerationLayers(
      getInteractionGenerationLayers(this.config),
    );
    const choice = config.tool_choice;
    const mode = choice && typeof choice === 'object' && 'mode' in choice ? choice.mode : choice;
    return typeof mode !== 'string' || mode.toLowerCase() !== 'none';
  }

  modelName: string;
  config: GoogleProviderConfig;
  env?: EnvOverrides;
  private providerId?: string;

  constructor(
    modelName: string,
    options: { config?: GoogleProviderConfig; env?: EnvOverrides; id?: string } = {},
  ) {
    this.modelName = modelName;
    this.config = options.config || {};
    this.env = options.env;
    this.providerId = options.id;
    GoogleAuthManager.validateAndWarn(this.config, this.env);
  }

  id(): string {
    return this.providerId || `google:${this.modelName}`;
  }

  toString(): string {
    return `[Google Interactions Provider ${this.modelName}]`;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    signal?.throwIfAborted();
    return waitForPromiseWithAbort(this.callInteraction(prompt, context, signal), signal);
  }

  private async callInteraction(
    prompt: string,
    context?: CallApiContextParams,
    signal?: AbortSignal,
  ): Promise<ProviderResponse> {
    const promptConfig = context?.prompt?.config as Partial<GoogleProviderConfig> | undefined;
    const config = mergeGoogleInteractionsRequestConfig(this.config, promptConfig);
    if (this.modelName === 'gemini-omni-1.1-flash') {
      config.vertexai = false;
    }
    const { toolsDisabled } = resolveGoogleToolConfig(config);
    const promptBasePath = promptConfig?.basePath ?? this.config.basePath;
    const providerPassthrough = this.config.passthrough || {};
    const promptPassthrough = promptConfig?.passthrough || {};
    const mergedPassthrough = {
      ...providerPassthrough,
      ...promptPassthrough,
    };
    const passthroughModel = promptPassthrough.model ?? providerPassthrough.model;
    const effectiveModel = typeof passthroughModel === 'string' ? passthroughModel : this.modelName;
    // REST model resource names and short SDK names refer to the same catalog entry.
    const catalogModelName = effectiveModel.replace(/^models\//, '');
    const routeError = getLiveOnlyModelRouteError(catalogModelName);
    if (routeError) {
      return { error: routeError };
    }
    // Known model overrides select their own capabilities. Gateway deployment aliases
    // retain the capabilities of the provider's selected model.
    const hasCatalogModel = GOOGLE_MODELS.some((model) => model.id === catalogModelName);
    const capabilityModel = hasCatalogModel ? catalogModelName : this.modelName;
    const isTranscriptionModel = GEMINI_FILE_TRANSCRIPTION_MODELS.has(capabilityModel);
    if (config.vertexai && isTranscriptionModel) {
      return { error: `For file transcription on Vertex AI, use vertex:${capabilityModel}.` };
    }
    const isVideoModel = [
      'gemini-omni-flash-preview',
      'gemini-omni-1.1-flash',
      'gemini-omni-1.1-flash-preview',
      'gemini-omni-1.2-flash',
    ].includes(capabilityModel);
    // Video requests normalize passthrough stream and background flags to synchronous mode.
    if (
      config.streaming ||
      (!isVideoModel &&
        (mergedPassthrough.stream === true || mergedPassthrough.background === true))
    ) {
      return {
        error:
          'Promptfoo supports synchronous Gemini Interactions. For streaming on GenerateContent models, use a :chat: provider with streaming: true.',
      };
    }
    const allowSamplingControls = config.vertexai && isVideoModel;
    const {
      input: interactionInput,
      systemInstruction: promptSystemInstruction,
      hasSystemInstruction: hasPromptSystemInstruction,
    } = parseInteractionInput(prompt, !isVideoModel);
    const requestInput =
      promptPassthrough.input ??
      providerPassthrough.input ??
      (config.vertexai && typeof interactionInput === 'string'
        ? [{ type: 'text', text: interactionInput }]
        : interactionInput);
    if (!hasSemanticInteractionInput(requestInput)) {
      return { error: 'Gemini Interactions prompt must contain at least one input item.' };
    }
    const previousInteractionId =
      promptPassthrough.previous_interaction_id ??
      promptPassthrough.previousInteractionId ??
      promptConfig?.previousInteractionId ??
      providerPassthrough.previous_interaction_id ??
      providerPassthrough.previousInteractionId ??
      this.config.previousInteractionId;
    const providerPassthroughResponseFormat =
      providerPassthrough.response_format ?? providerPassthrough.responseFormat;
    const promptPassthroughResponseFormat =
      promptPassthrough.response_format ?? promptPassthrough.responseFormat;
    const providerPassthroughSystemInstruction =
      providerPassthrough.system_instruction ?? providerPassthrough.systemInstruction;
    const promptPassthroughSystemInstruction =
      promptPassthrough.system_instruction ?? promptPassthrough.systemInstruction;
    const passthroughSystemInstruction =
      promptPassthroughSystemInstruction ??
      (promptConfig?.systemInstruction === undefined && !hasPromptSystemInstruction
        ? providerPassthroughSystemInstruction
        : undefined);
    const interactionConfigTools = toolsDisabled ? undefined : config.tools;
    const hasConfigTools = Array.isArray(interactionConfigTools)
      ? interactionConfigTools.length > 0
      : Boolean(interactionConfigTools);
    const interactionTools = toolsDisabled ? undefined : mergedPassthrough.tools;
    const hasPassthroughTools = Array.isArray(interactionTools)
      ? interactionTools.length > 0
      : Boolean(interactionTools);
    const hasClientExecutedTools = Array.isArray(interactionTools)
      ? interactionTools.some(
          (tool) =>
            tool !== null &&
            typeof tool === 'object' &&
            !Array.isArray(tool) &&
            ['function', 'computer_use'].includes(String((tool as { type?: unknown }).type)),
        )
      : false;
    const hasMcpTools = !toolsDisabled && config.mcp?.enabled === true;
    const isOmni12 = capabilityModel === 'gemini-omni-1.2-flash';
    const store =
      promptPassthrough.store ??
      promptConfig?.store ??
      providerPassthrough.store ??
      this.config.store ??
      (isOmni12 ? false : undefined);
    // Older Vertex endpoints can persist video turns by default. Require explicit consent
    // before replacing the preview route's historical rejection with a stateful request.
    if (config.vertexai && isVideoModel && !isOmni12 && previousInteractionId && store !== true) {
      return {
        error:
          'Gemini Omni preview on Vertex AI does not support previousInteractionId without store: true.',
      };
    }
    if (isTranscriptionModel && (hasConfigTools || hasPassthroughTools || hasMcpTools)) {
      return { error: 'Gemini Transcribe does not support tools.' };
    }
    if (isVideoModel && (hasConfigTools || hasPassthroughTools || hasMcpTools)) {
      return {
        error:
          'Gemini Omni Flash does not support tools, including grounding, code execution, or function calling.',
      };
    }
    if (!isVideoModel && (hasConfigTools || hasMcpTools)) {
      return {
        error:
          'Gemini Interactions models require Interactions-native tool declarations in config.passthrough.tools; generateContent-style config.tools and MCP tools are not supported on this route.',
      };
    }
    if (!isVideoModel && hasClientExecutedTools) {
      return {
        error:
          'Gemini Interactions custom function and computer-use tools are not supported because Promptfoo does not yet handle requires_action responses. Use managed built-in tools in config.passthrough.tools.',
      };
    }
    let apiKey: string | undefined;
    let endpoint: string;
    let headers: Record<string, string>;
    const rawVertexApiKey = config.vertexai
      ? getVertexInteractionsApiKey(config, this.env)
      : undefined;
    const vertexApiKey = rawVertexApiKey
      ? getNunjucksEngine().renderString(rawVertexApiKey, {})
      : undefined;
    if (config.vertexai && vertexApiKey && usesVertexExpressMode(config, this.env, vertexApiKey)) {
      const region = getVertexInteractionsRegion(config, this.env);
      if (region !== 'global') {
        return {
          error: `Vertex Express Interactions supports only the global endpoint, but region ${region} was configured. Set expressMode: false and use OAuth or Application Default Credentials for a regional endpoint.`,
        };
      }
      apiKey = vertexApiKey;
      endpoint = getVertexInteractionsEndpoint(config, this.env);
      headers = {
        'Content-Type': 'application/json',
        ...revisionHeader,
        'x-goog-api-key': vertexApiKey,
        ...config.headers,
      };
    } else if (config.vertexai) {
      try {
        const { client, projectId: authProjectId } = await GoogleAuthManager.getOAuthClient({
          credentials: config.credentials,
          googleAuthOptions: config.googleAuthOptions,
          keyFilename: config.keyFilename,
          scopes: config.scopes,
        });
        const projectId =
          config.projectId ||
          resolveProviderEnv(this.env, [
            'VERTEX_PROJECT_ID',
            'GOOGLE_PROJECT_ID',
            'GOOGLE_CLOUD_PROJECT',
          ])?.value ||
          authProjectId;
        if (!projectId) {
          return {
            error:
              'Gemini Interactions on Vertex AI requires a project ID. Set GOOGLE_CLOUD_PROJECT or add projectId to the provider config.',
          };
        }
        const accessToken = await client.getAccessToken();
        const token = typeof accessToken === 'string' ? accessToken : accessToken?.token;
        if (!token) {
          return {
            error: 'Gemini Interactions on Vertex AI could not obtain an OAuth access token.',
          };
        }
        endpoint = getVertexInteractionsEndpoint(config, this.env, projectId);
        const { authorization, ...authHeaders } =
          typeof client.getRequestHeaders === 'function'
            ? Object.fromEntries((await client.getRequestHeaders(endpoint)).entries())
            : {};
        headers = {
          'Content-Type': 'application/json',
          ...revisionHeader,
          Authorization: authorization || `Bearer ${token}`,
          ...authHeaders,
          ...config.headers,
        };
      } catch (err) {
        return {
          error: `Gemini Interactions on Vertex AI authentication error: ${String(err)}`,
        };
      }
    } else {
      apiKey = getNativeGeminiApiKey({ apiKey: config.apiKey }, this.env);
      if (!apiKey) {
        return {
          error:
            'Gemini Interactions API requires an API key. Set GOOGLE_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY, GEMINI_API_KEY, or PALM_API_KEY, or add apiKey to the provider config.',
        };
      }
      endpoint = `${getGoogleApiBaseUrl(config, this.env)}/v1beta/interactions`;
      headers = {
        'Content-Type': 'application/json',
        ...revisionHeader,
        'x-goog-api-key': apiKey,
        ...config.headers,
      };
    }
    // An explicit prompt AUTO policy replaces inherited native tool choices.
    const resetToolChoice =
      !isVideoModel &&
      !isTranscriptionModel &&
      resolveGoogleToolConfig(promptConfig || {}).toolConfig?.functionCallingConfig?.mode ===
        'AUTO';
    const normalizedGenerationConfig = normalizeInteractionGenerationLayers(
      [
        ...getInteractionGenerationLayers(this.config),
        ...getInteractionGenerationLayers(promptConfig, resetToolChoice),
      ],
      allowSamplingControls,
    );
    if (normalizedGenerationConfig.error) {
      return { error: normalizedGenerationConfig.error };
    }
    const thinkingError = getGeminiThinkingError(
      capabilityModel,
      normalizedGenerationConfig.config.thinking_level,
    );
    if (thinkingError) {
      return { error: thinkingError };
    }
    if (isVideoModel) {
      // Omni does not support stop sequences, including aliases from any config layer.
      delete normalizedGenerationConfig.config.stop_sequences;
    }
    const generationConfig = {
      ...normalizedGenerationConfig.config,
      ...(!isVideoModel && !isTranscriptionModel && toolsDisabled ? { tool_choice: 'none' } : {}),
    };
    const providerServiceTier =
      providerPassthrough.service_tier ??
      providerPassthrough.serviceTier ??
      this.config.service_tier;
    const promptServiceTier =
      promptPassthrough.service_tier ?? promptPassthrough.serviceTier ?? promptConfig?.service_tier;
    const rawServiceTier = promptServiceTier ?? providerServiceTier;
    const serviceTier = normalizeInteractionServiceTier(rawServiceTier);
    if (rawServiceTier !== undefined && serviceTier === undefined) {
      return {
        error: 'Gemini Interactions service_tier must be one of flex, standard, or priority.',
      };
    }
    if (isTranscriptionModel && serviceTier && serviceTier !== 'standard') {
      return { error: 'Gemini Transcribe supports only the Standard service tier.' };
    }
    const billingConfig = {
      ...config,
      service_tier: serviceTier,
      passthrough: {
        ...(config.passthrough || {}),
        service_tier: serviceTier,
        serviceTier,
      },
    };
    const passthrough = {
      ...Object.fromEntries(
        Object.entries(mergedPassthrough).filter(
          ([field]) =>
            field !== 'generation_config' &&
            field !== 'generationConfig' &&
            field !== 'model' &&
            field !== 'service_tier' &&
            field !== 'serviceTier' &&
            field !== 'previous_interaction_id' &&
            field !== 'previousInteractionId' &&
            field !== 'response_format' &&
            field !== 'responseFormat' &&
            field !== 'system_instruction' &&
            field !== 'systemInstruction' &&
            field !== 'input' &&
            field !== 'store' &&
            field !== 'safety_settings' &&
            (!toolsDisabled || field !== 'tools') &&
            !INTERACTION_TOP_LEVEL_GENERATION_FIELDS.has(field),
        ),
      ),
      ...(!isVideoModel && passthroughSystemInstruction !== undefined
        ? { system_instruction: passthroughSystemInstruction }
        : {}),
    };
    const systemInstructionContent =
      !isVideoModel && passthroughSystemInstruction === undefined
        ? parseConfigSystemInstruction(
            config.systemInstruction,
            context?.vars,
            promptConfig?.systemInstruction === undefined ? this.config.basePath : promptBasePath,
          )
        : undefined;
    const systemInstruction =
      !isVideoModel && passthroughSystemInstruction === undefined
        ? [
            ...(systemInstructionContent?.parts
              .map((part) => part.text)
              .filter((text): text is string => typeof text === 'string') ?? []),
            ...(promptSystemInstruction ? [promptSystemInstruction] : []),
          ].join('\n')
        : undefined;
    const promptStructuredOutput =
      !isVideoModel && promptPassthroughResponseFormat === undefined
        ? resolveInteractionStructuredOutput([
            {
              generationConfigs: [promptConfig?.generationConfig],
              responseSchema: promptConfig?.responseSchema,
            },
            {
              generationConfigs: [
                promptPassthrough.generationConfig,
                promptPassthrough.generation_config,
              ],
            },
          ])
        : undefined;
    const hasPromptStructuredOutput =
      promptStructuredOutput?.mimeType !== undefined ||
      promptStructuredOutput?.responseSchema !== undefined;
    const passthroughResponseFormat =
      promptPassthroughResponseFormat ??
      (hasPromptStructuredOutput ? undefined : providerPassthroughResponseFormat);
    const providerStructuredOutput =
      !isVideoModel &&
      passthroughResponseFormat === undefined &&
      providerPassthroughResponseFormat === undefined
        ? resolveInteractionStructuredOutput([
            {
              generationConfigs: [this.config.generationConfig],
              responseSchema: this.config.responseSchema,
            },
            {
              generationConfigs: [
                providerPassthrough.generationConfig,
                providerPassthrough.generation_config,
              ],
            },
          ])
        : undefined;
    const promptOwnsResponseSchema = promptStructuredOutput?.responseSchema !== undefined;
    const rawResponseSchema = promptOwnsResponseSchema
      ? promptStructuredOutput.responseSchema
      : providerStructuredOutput?.responseSchema;
    const responseMimeType =
      promptStructuredOutput?.mimeType ??
      (promptOwnsResponseSchema ? undefined : providerStructuredOutput?.mimeType) ??
      (rawResponseSchema === undefined ? undefined : 'application/json');
    const responseSchema =
      rawResponseSchema === undefined || responseMimeType !== 'application/json'
        ? undefined
        : parseConfigResponseSchema(
            rawResponseSchema as string,
            context?.vars,
            promptOwnsResponseSchema ? promptBasePath : this.config.basePath,
          );
    const structuredOutput = {
      mimeType: responseMimeType,
      schema: responseSchema,
    };
    const generatedVideoResponseFormat = config.vertexai
      ? [
          {
            type: 'video',
            ...(config.aspectRatio ? { aspect_ratio: config.aspectRatio } : {}),
          },
        ]
      : {
          type: 'video',
          ...(config.aspectRatio ? { aspect_ratio: config.aspectRatio } : {}),
        };
    const videoResponseFormat =
      promptPassthroughResponseFormat ??
      (promptConfig?.aspectRatio === undefined
        ? (providerPassthroughResponseFormat ?? generatedVideoResponseFormat)
        : generatedVideoResponseFormat);
    const providerSafetySettings =
      providerPassthrough.safety_settings ??
      (this.config.safetySettings
        ? normalizeInteractionSafetySettings(this.config.safetySettings)
        : undefined);
    const promptSafetySettings =
      promptPassthrough.safety_settings ??
      (promptConfig?.safetySettings
        ? normalizeInteractionSafetySettings(promptConfig.safetySettings)
        : undefined);
    const safetySettings = promptSafetySettings ?? providerSafetySettings;
    const body = {
      model:
        effectiveModel === 'gemini-3.5-transcribe' ? `models/${effectiveModel}` : effectiveModel,
      input: requestInput,
      ...(isVideoModel
        ? { response_format: videoResponseFormat }
        : passthroughResponseFormat === undefined
          ? structuredOutput?.mimeType || structuredOutput?.schema !== undefined
            ? {
                response_format: [
                  {
                    type: 'text',
                    ...(structuredOutput.mimeType ? { mime_type: structuredOutput.mimeType } : {}),
                    ...(structuredOutput.schema === undefined
                      ? {}
                      : { schema: structuredOutput.schema }),
                  },
                ],
              }
            : {}
          : { response_format: passthroughResponseFormat }),
      ...(previousInteractionId === undefined
        ? {}
        : { previous_interaction_id: previousInteractionId }),
      ...(store === undefined ? {} : { store }),
      ...(safetySettings === undefined ? {} : { safety_settings: safetySettings }),
      ...(systemInstruction ? { system_instruction: systemInstruction } : {}),
      ...(Object.keys(generationConfig).length > 0 ? { generation_config: generationConfig } : {}),
      ...(serviceTier ? { service_tier: serviceTier } : {}),
      ...passthrough,
      background: false,
      stream: false,
    };

    // Video links can expire, and custom headers can select a tenant.
    const bypassCache =
      shouldBustProviderCache(context) ||
      isVideoModel ||
      Object.keys(config.headers ?? {}).length > 0;
    const requestBody = JSON.stringify(body);

    let data: InteractionResponse;
    signal?.throwIfAborted();
    let cached: boolean;
    let httpStatus: number;
    let httpStatusText: string;
    let deleteFromCache: (() => Promise<void>) | undefined;
    try {
      const submit = (skipCache: boolean) =>
        fetchWithCache<InteractionResponse>(
          endpoint,
          { method: 'POST', signal, headers, body: requestBody } as RequestInit,
          getRequestTimeoutMs(),
          'json',
          skipCache
            ? true
            : getInteractionsCacheOptions(
                endpoint,
                this.#getInteractionCacheNamespace(headers),
                requestBody,
              ),
        );
      let response = await submit(bypassCache);
      if (
        (response.cached || response.coalesced) &&
        response.data.status === 'in_progress' &&
        !response.data.error &&
        response.status >= 200 &&
        response.status < 300
      ) {
        // Only the POST owner can safely poll this ID. Start this caller's own
        // interaction once, without sharing or caching the pending response.
        await response.deleteFromCache?.();
        response = await submit(true);
      }
      ({ status: httpStatus, statusText: httpStatusText, deleteFromCache } = response);
      cached = response.cached || response.coalesced === true;
      // Only the original caller should receive an interaction ID for follow-ups.
      data = cached ? { ...response.data, id: undefined } : response.data;
    } catch (err) {
      return { error: `Gemini Interactions API error: ${String(err)}` };
    }

    if (data.error?.message) {
      return { error: `Gemini Interactions API error: ${data.error.message}` };
    }
    if (httpStatus && (httpStatus < 200 || httpStatus >= 300)) {
      // Gateways and proxies can fail without a Google-shaped `error.message` body.
      return {
        error: `Gemini Interactions API error: HTTP ${httpStatus} ${httpStatusText}`.trim(),
        raw: data,
      };
    }
    // Keep only completed interactions in the cache; an in-progress one is polled below.
    if (data.status && data.status !== 'completed') {
      await deleteFromCache?.();
    }

    const pollTimeoutMs = config.timeoutMs ?? getRequestTimeoutMs();
    const pollStartedAt = Date.now();
    let pollCount = 0;
    while (data.status === 'in_progress' && data.id) {
      const elapsed = Date.now() - pollStartedAt;
      if (elapsed >= pollTimeoutMs) {
        return {
          error: `Gemini interaction timed out after ${pollTimeoutMs}ms (status: ${data.status})`,
          raw: data,
        };
      }
      if (pollCount > 0) {
        await sleepWithAbort(Math.min(1_000, pollTimeoutMs - elapsed), signal);
      }
      signal?.throwIfAborted();
      try {
        ({
          data,
          status: httpStatus,
          statusText: httpStatusText,
        } = (await fetchWithCache(
          `${endpoint}/${encodeURIComponent(data.id)}`,
          { method: 'GET', headers, signal } as RequestInit,
          Math.max(pollTimeoutMs - (Date.now() - pollStartedAt), 1),
          'json',
          true,
        )) as { data: InteractionResponse; cached: boolean; status: number; statusText: string });
      } catch (err) {
        return { error: `Gemini Interactions API polling error: ${String(err)}` };
      }
      pollCount++;
      if (data.error?.message) {
        return { error: `Gemini Interactions API error: ${data.error.message}`, raw: data };
      }
      if (httpStatus && (httpStatus < 200 || httpStatus >= 300)) {
        return {
          error:
            `Gemini Interactions API polling error: HTTP ${httpStatus} ${httpStatusText}`.trim(),
          raw: data,
        };
      }
    }
    signal?.throwIfAborted();
    return GoogleInteractionsProvider.readResult(data, {
      deleteFromCache,
      config: billingConfig,
      effectiveModel,
      isTranscriptionModel,
      cached,
      region: config.vertexai ? getVertexInteractionsRegion(config, this.env) : undefined,
      videoRequest: isVideoModel
        ? {
            endpoint,
            headers,
            apiKey,
            prompt,
            context,
            signal,
            aspectRatio: getRequestedVideoAspectRatio(videoResponseFormat),
          }
        : undefined,
    });
  }

  /** Prepare a request that passed canUseTextInteractions, retaining its caller's transport. */
  static fromGenerateContent(
    model: string,
    request: Record<string, unknown>,
    config: GoogleProviderConfig,
    region?: string,
  ) {
    const { input, systemInstruction } = parseInteractionInput(request, true);
    const generationConfig = normalizeInteractionGenerationConfig(request.generationConfig).config;
    const previousId = config.previousInteractionId;
    const store = config.store ?? !!previousId;
    return {
      headers: revisionHeader,
      stateful: store || !!previousId,
      body: {
        model,
        input,
        ...(systemInstruction && { system_instruction: systemInstruction }),
        // Keep the normalized request (and therefore its cache identity) independent
        // of the order in which the author supplied generation settings.
        generation_config: Object.fromEntries(
          Object.entries(generationConfig).sort(([left], [right]) => left.localeCompare(right)),
        ),
        store,
        ...(previousId && { previous_interaction_id: previousId }),
      },
      read(raw: unknown, responseHeaders?: unknown, pricingTime?: number) {
        return GoogleInteractionsProvider.readResult(raw as InteractionResponse, {
          effectiveModel: model,
          config,
          region,
          cached: false,
          responseHeaders,
          pricingTime,
          fromGenerateContent: true,
        });
      },
    };
  }

  private static async readResult(
    data: InteractionResponse,
    options: {
      config: GoogleProviderConfig;
      effectiveModel: string;
      isTranscriptionModel?: boolean;
      cached: boolean;
      deleteFromCache?: () => Promise<void>;
      region?: string;
      responseHeaders?: unknown;
      pricingTime?: number;
      fromGenerateContent?: boolean;
      videoRequest?: {
        aspectRatio?: string;
        endpoint: string;
        headers: Record<string, string>;
        apiKey?: string;
        prompt: string;
        context?: CallApiContextParams;
        signal?: AbortSignal;
      };
    },
  ): Promise<ProviderResponse> {
    if (!data || typeof data !== 'object') {
      return { error: 'Empty or invalid Gemini interaction response', raw: data };
    }
    const { config, effectiveModel, cached, isTranscriptionModel, videoRequest } = options;
    const catalogModelName = effectiveModel.replace(/^models\//, '');
    const hasCatalogModel = GOOGLE_MODELS.some((model) => model.id === catalogModelName);
    const serviceTier = getGoogleResponseServiceTier(
      options.responseHeaders,
      undefined,
      config.vertexai,
    );
    if (data.error?.message) {
      return { error: `Gemini Interactions API error: ${data.error.message}`, raw: data };
    }
    // A GenerateContent caller receives any text emitted before its token cap.
    if (
      data.status &&
      data.status !== 'completed' &&
      !(options.fromGenerateContent && data.status === 'incomplete')
    ) {
      return { error: `Gemini interaction did not complete (status: ${data.status})`, raw: data };
    }

    const steps = data.steps ?? [];
    const latestSteps = steps.slice(steps.map((step) => step.type).lastIndexOf('user_input') + 1);
    const latestOutputError = latestSteps.find(
      (step) => step.type === 'model_output' && step.error?.message,
    )?.error?.message;
    if (latestOutputError) {
      await options.deleteFromCache?.();
      return { error: `Gemini Interactions API error: ${latestOutputError}`, raw: data };
    }

    const outputContent = getModelOutputContent(latestSteps);
    const groundingMetadata = getInteractionGroundingMetadata(latestSteps, outputContent);
    const lastTextIndex = outputContent.map((part) => part.type === 'text').lastIndexOf(true);
    const lastNonTextIndex = outputContent
      .slice(0, lastTextIndex)
      .map((part) => part.type !== 'text')
      .lastIndexOf(true);
    const text = outputContent
      .slice(lastNonTextIndex + 1, lastTextIndex + 1)
      .filter((part) => part.type === 'text' && part.text)
      .map((part) => part.text)
      .join('');

    const usage = data.usage;
    const promptTokens = (usage?.total_input_tokens ?? 0) + (usage?.total_tool_use_tokens ?? 0);
    const outputTokens = usage?.total_output_tokens ?? 0;
    const thoughtTokens = usage?.total_reasoning_tokens ?? usage?.total_thought_tokens ?? 0;
    // Video and document inputs are billed at the image rate.
    const imageModalities = ['image', 'document', 'video'];
    const inputCount = (modalities: string[]) =>
      countModalityTokens(usage?.input_tokens_by_modality, modalities) +
      countModalityTokens(usage?.tool_use_tokens_by_modality, modalities);
    const audioInputTokens = inputCount(['audio']);
    const imageInputTokens = inputCount(imageModalities);
    const cachedAudioTokens = countModalityTokens(usage?.cached_tokens_by_modality, ['audio']);
    const cachedImageTokens = countModalityTokens(
      usage?.cached_tokens_by_modality,
      imageModalities,
    );
    const audioOutputTokens = countModalityTokens(usage?.output_tokens_by_modality, ['audio']);
    const videoTokens = countModalityTokens(usage?.output_tokens_by_modality, ['video']);
    const { fromGenerateContent } = options;
    const missingCounts = usage?.total_input_tokens == null || usage?.total_output_tokens == null;
    const tokenUsage = {
      prompt: fromGenerateContent && usage?.total_input_tokens == null ? undefined : promptTokens,
      completion: fromGenerateContent ? usage?.total_output_tokens : outputTokens,
      total:
        usage?.total_tokens ??
        (fromGenerateContent && missingCounts
          ? undefined
          : promptTokens + outputTokens + thoughtTokens),
      cached: usage?.total_cached_tokens ?? (fromGenerateContent ? undefined : 0),
      numRequests: 1,
      ...(thoughtTokens > 0 ? { completionDetails: { reasoning: thoughtTokens } } : {}),
    };
    // Opaque gateway aliases retain the provider's request capabilities, but their
    // prices must come from explicit configuration rather than an assumed model mapping.
    const skipCost = missingCounts && (isTranscriptionModel || fromGenerateContent);
    const cost = skipCost
      ? undefined
      : hasCatalogModel
        ? calculateGoogleCost(
            catalogModelName,
            config,
            promptTokens,
            outputTokens + thoughtTokens,
            config.vertexai,
            audioInputTokens,
            audioOutputTokens,
            videoTokens,
            imageInputTokens,
            usage?.total_cached_tokens,
            cachedAudioTokens,
            cachedImageTokens,
            serviceTier,
            options.region,
            undefined,
            options.pricingTime,
          )
        : calculateExplicitInteractionCost(
            config,
            promptTokens,
            outputTokens + thoughtTokens,
            audioInputTokens,
            audioOutputTokens,
            videoTokens,
            imageInputTokens,
          );

    if (!videoRequest) {
      if (!text) {
        await options.deleteFromCache?.();
        return {
          error: 'Gemini interaction did not return text output',
          raw: data,
          ...(fromGenerateContent && {
            tokenUsage,
            cost,
            metadata: { interactionId: data.id, status: data.status },
          }),
        };
      }
      const signatures = latestSteps.flatMap((step) =>
        step.type === 'thought' && typeof step.signature === 'string' ? [step.signature] : [],
      );
      return withResponseCacheMetadata(
        {
          output: text,
          tokenUsage,
          cost,
          metadata: {
            ...(data.id && { interactionId: data.id }),
            status: data.status,
            ...groundingMetadata,
            ...(serviceTier && { serviceTier }),
            ...(signatures.length > 0 && { thoughtSignatures: signatures }),
          },
        },
        cached,
      );
    }

    const { endpoint, headers, apiKey, prompt, context, signal } = videoRequest;
    const video = [...outputContent].reverse().find((part) => part.type === 'video');
    if (!video?.data && !video?.uri) {
      return { error: 'Gemini interaction did not return video output', raw: data };
    }

    let blobRef;
    let videoBuffer = video.data ? Buffer.from(video.data, 'base64') : undefined;
    if (!videoBuffer && video.uri) {
      try {
        let downloadUrl = new URL(video.uri, endpoint);
        if (config.vertexai && downloadUrl.protocol === 'gs:') {
          const bucket = encodeURIComponent(downloadUrl.hostname);
          const object = encodeURIComponent(decodeURIComponent(downloadUrl.pathname.slice(1)));
          downloadUrl = new URL(
            `https://storage.googleapis.com/download/storage/v1/b/${bucket}/o/${object}?alt=media`,
          );
        }
        const endpointOrigin = new URL(endpoint).origin;
        const isVertexStorageDownload =
          config.vertexai && downloadUrl.origin === 'https://storage.googleapis.com';
        if (
          downloadUrl.origin === endpointOrigin ||
          isVertexStorageDownload ||
          (downloadUrl.protocol === 'https:' &&
            downloadUrl.hostname === 'generativelanguage.googleapis.com')
        ) {
          let downloadHeaders: Record<string, string> = {};
          if (downloadUrl.origin === endpointOrigin) {
            downloadHeaders = headers;
          } else if (isVertexStorageDownload) {
            downloadHeaders = Object.fromEntries(
              Object.entries(headers).filter(([header]) =>
                ['authorization', 'x-goog-user-project'].includes(header.toLowerCase()),
              ),
            );
          } else if (apiKey) {
            downloadHeaders = { 'x-goog-api-key': apiKey };
          }
          let response = await fetchWithTimeout(
            downloadUrl.toString(),
            {
              method: 'GET',
              headers: downloadHeaders,
              signal,
              redirect: 'manual',
            },
            getRequestTimeoutMs(),
          );
          const redirectLocation = response.headers.get('location');
          if (response.status >= 300 && response.status < 400 && redirectLocation) {
            const redirectUrl = new URL(redirectLocation, downloadUrl);
            const isTrustedRedirect =
              redirectUrl.origin === downloadUrl.origin ||
              (redirectUrl.protocol === 'https:' &&
                (redirectUrl.hostname === 'storage.googleapis.com' ||
                  redirectUrl.hostname.endsWith('.storage.googleapis.com') ||
                  redirectUrl.hostname.endsWith('.googleusercontent.com')));
            if (!isTrustedRedirect) {
              return {
                error: `Refusing untrusted Gemini interaction video redirect: ${redirectUrl.origin}`,
              };
            }
            response = await fetchWithTimeout(
              redirectUrl.toString(),
              {
                method: 'GET',
                ...(redirectUrl.origin === downloadUrl.origin ? { headers: downloadHeaders } : {}),
                signal,
                redirect: 'manual',
              },
              getRequestTimeoutMs(),
            );
          }
          if (!response.ok) {
            return {
              error:
                `Failed to download Gemini interaction video: HTTP ${response.status} ${response.statusText}`.trim(),
            };
          }
          videoBuffer = Buffer.from(await response.arrayBuffer());
        } else {
          // Not on the download allowlist — keep the raw URI in the output, but say why
          // the video was not fetched instead of silently returning a link we never followed.
          logger.warn(
            '[Google Interactions] Skipping video download from untrusted origin; returning the raw URI',
            { origin: downloadUrl.origin, protocol: downloadUrl.protocol },
          );
        }
      } catch (err) {
        return { error: `Failed to download Gemini interaction video: ${String(err)}` };
      }
    }
    // An in-memory evaluation has a correlation ID but no row to own a blob.
    // Keep the video in the result without writing bytes or a database reference.
    let inlineUrl: string | undefined;
    if (videoBuffer) {
      signal?.throwIfAborted();
      if (context?.evaluationPersisted === false) {
        const mime =
          video.mime_type && /^video\/[\w.+-]+$/i.test(video.mime_type)
            ? video.mime_type
            : 'video/mp4';
        inlineUrl = toDataUri(mime, videoBuffer.toString('base64'));
      } else {
        try {
          ({ ref: blobRef } = await storeBlob(videoBuffer, video.mime_type || 'video/mp4', {
            evalId: context?.evaluationId,
            kind: 'video',
            location: 'response.video',
            promptIdx: context?.promptIdx,
            testIdx: context?.testIdx,
          }));
        } catch (err) {
          return { error: `Failed to store Gemini interaction video: ${String(err)}` };
        }
      }
    }

    const videoUrl = inlineUrl ?? blobRef?.uri ?? video.uri;
    const sanitizedPrompt = prompt
      .replace(/\r?\n|\r/g, ' ')
      .replace(/\[/g, '(')
      .replace(/\]/g, ')')
      .slice(0, 50);

    return {
      output:
        text ||
        (inlineUrl ? `[Video: ${sanitizedPrompt}]` : `[Video: ${sanitizedPrompt}](${videoUrl})`),
      cached,
      tokenUsage,
      cost,
      video: {
        id: data.id,
        blobRef,
        url: videoUrl,
        format: video.mime_type?.split('/')[1] || 'mp4',
        model: effectiveModel,
        aspectRatio: options.videoRequest?.aspectRatio,
      },
      metadata: { interactionId: data.id, status: data.status, ...groundingMetadata },
    };
  }
}

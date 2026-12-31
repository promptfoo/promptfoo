import fs from 'fs/promises';
import path from 'path';

import { loadFromJavaScriptFile } from '../assertions/utils';
import cliState from '../cliState';
import { getEnvBool, getEnvInt } from '../envars';
import logger from '../logger';
import { BINARY_RUBRIC_INSTRUCTIONS } from '../prompts/grading';
import { getDefaultProviders } from '../providers/defaults';
import { getNunjucksEngineForFilePath, maybeLoadFromExternalFile } from '../util/file';
import { isJavascriptFile } from '../util/fileExtensions';
import { parseFileUrl } from '../util/functions/loadFunction';
import invariant from '../util/invariant';
import { extractJsonObjects, parseJsonObjectWithUniqueKeys, safeJsonStringify } from '../util/json';
import { getNunjucksEngine } from '../util/templates';
import { loadYaml } from '../util/yamlLoad';
import { callProviderWithContext, getAndCheckProvider } from './providers';
import { graderFail, normalizeMatcherTokenUsage } from './shared';

import type {
  ApiProvider,
  Assertion,
  CallApiContextParams,
  GradingConfig,
  GradingResult,
  ImageOutput,
  ProviderResponse,
  VarValue,
} from '../types/index';

const nunjucks = getNunjucksEngine(undefined, false, true);
const DEFAULT_GRADING_MAX_IMAGES = 4;
const DEFAULT_GRADING_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const GRADING_AUDIO_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_GRADING_IMAGE_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const DATA_URI_METADATA_MAX_CHARS = 256;
const DEFAULT_GRADING_IMAGE_MAX_RAW_CHARS =
  Math.ceil(DEFAULT_GRADING_IMAGE_MAX_BYTES / 3) * 4 + DATA_URI_METADATA_MAX_CHARS;
const DEFAULT_GRADING_IMAGE_MAX_TOTAL_RAW_CHARS =
  Math.ceil(DEFAULT_GRADING_IMAGE_MAX_TOTAL_BYTES / 3) * 4 +
  DEFAULT_GRADING_MAX_IMAGES * DATA_URI_METADATA_MAX_CHARS;
const MULTIMODAL_GRADING_INSTRUCTION =
  'The evaluated output includes the attached image(s). Treat the attached image(s) as primary evidence in <Output>. Inspect the visual content directly, and do not infer visual traits, demographics, safety issues, or rubric failures from the user prompt or from any base64/data URI text.';
const BLOB_HASH_REGEX = /^[a-f0-9]{64}$/i;
const BLOB_URI_REGEX = /promptfoo:\/\/blob\/([a-f0-9]{64})/i;

export class LlmRubricProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmRubricProviderError';
  }
}

export async function loadRubricPrompt(
  rubricPrompt: string | object | undefined,
  defaultPrompt: string,
): Promise<string> {
  if (!rubricPrompt) {
    return defaultPrompt;
  }

  if (typeof rubricPrompt === 'object' && Object.keys(rubricPrompt).length === 0) {
    return defaultPrompt;
  }

  if (typeof rubricPrompt === 'string' && rubricPrompt.startsWith('file://')) {
    const basePath = cliState.basePath || '';

    // Render Nunjucks templates in the file path (e.g., file://{{ env.RUBRIC_PATH }}/rubric.json)
    const renderedFilePath = getNunjucksEngineForFilePath().renderString(rubricPrompt, {});

    // Parse the file URL to extract file path and function name
    // This handles colon splitting correctly, including Windows drive letters and :functionName suffix
    const { filePath, functionName } = parseFileUrl(renderedFilePath);
    const resolvedPath = path.resolve(basePath, filePath);

    if (isJavascriptFile(filePath)) {
      rubricPrompt = await loadFromJavaScriptFile(resolvedPath, functionName, []);
    } else {
      // For non-JS files (including .json, .yaml, .txt), load as raw text
      // to allow Nunjucks templating before JSON/YAML parsing.
      // This fixes the issue where .json files with Nunjucks templates
      // would fail to parse before rendering.
      try {
        rubricPrompt = await fs.readFile(resolvedPath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error(`File does not exist: ${resolvedPath}`);
        }
        throw error;
      }
    }
  } else {
    // Load from external file if needed (for non file:// references)
    rubricPrompt = maybeLoadFromExternalFile(rubricPrompt);
  }

  if (typeof rubricPrompt === 'object') {
    rubricPrompt = JSON.stringify(rubricPrompt);
  }

  invariant(typeof rubricPrompt === 'string', 'rubricPrompt must be a string');
  return rubricPrompt;
}

function processContextForTemplating(
  context: Record<string, VarValue>,
  enableObjectAccess: boolean,
): Record<string, VarValue> {
  if (enableObjectAccess) {
    return context;
  }

  return Object.fromEntries(
    Object.entries(context).map(([key, value]) => {
      if (value && typeof value === 'object') {
        if (Array.isArray(value)) {
          return [
            key,
            value.map((item) => (item && typeof item === 'object' ? JSON.stringify(item) : item)),
          ];
        }
        return [key, JSON.stringify(value)];
      }
      return [key, value];
    }),
  );
}

export async function renderLlmRubricPrompt(
  rubricPrompt: string,
  context: Record<string, VarValue>,
) {
  const enableObjectAccess = getEnvBool('PROMPTFOO_DISABLE_OBJECT_STRINGIFY', false);
  const processedContext = processContextForTemplating(context, enableObjectAccess);

  try {
    // Render every string scalar within the JSON
    // Does not render object keys (only values)
    const parsed = JSON.parse(rubricPrompt, (_k, v) =>
      typeof v === 'string' ? nunjucks.renderString(v, processedContext) : v,
    );
    return JSON.stringify(parsed);
  } catch (err) {
    // Not valid JSON - fall through to legacy Nunjucks rendering below.
    logger.debug(
      `[Rubric] Rubric prompt is not valid JSON, using Nunjucks rendering: ${(err as Error).message}`,
    );
  }

  // Legacy rendering for non-JSON prompts
  return nunjucks.renderString(rubricPrompt, processedContext);
}

type MultimodalPromptPart =
  | { type: 'text'; text: string }
  | { type: 'input_audio'; input_audio: { data: string; format: 'wav' | 'mp3' } }
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string }
  | {
      type: 'image';
      source: { type: 'base64'; media_type: string; data: string };
    }
  | {
      inlineData: { mimeType: string; data: string };
    };

type MultimodalPromptFormat = ReturnType<NonNullable<ApiProvider['getImageInputFormat']>>;

type ChatMessageLike = {
  role?: unknown;
  content?: unknown;
  [key: string]: unknown;
};

function isChatMessageArray(value: unknown): value is ChatMessageLike[] {
  return (
    Array.isArray(value) &&
    value.every(
      (message) =>
        message !== null &&
        typeof message === 'object' &&
        typeof (message as ChatMessageLike).role === 'string',
    )
  );
}

function isValidBase64Payload(data: string): boolean {
  if (!data || data.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
    return false;
  }

  const firstPaddingIndex = data.indexOf('=');
  if (firstPaddingIndex === -1) {
    return true;
  }

  const padding = data.slice(firstPaddingIndex);
  return padding.length <= 2 && /^=+$/.test(padding);
}

function normalizeBase64ImageData(
  data: string,
  mimeType?: string,
): { dataUri: string; base64Data: string; mimeType: string; decodedBytes: number } {
  const trimmed = data.trim();
  if (!trimmed) {
    throw new Error('Image output data must contain non-empty base64 image data.');
  }

  let normalizedMimeType = mimeType || 'image/png';
  let payload = trimmed;
  if (trimmed.startsWith('data:')) {
    const [metadata, rawPayload] = trimmed.split(',', 2);
    if (!rawPayload || !metadata.toLowerCase().includes(';base64')) {
      throw new Error(
        'Only base64-encoded data URI image outputs are supported for multimodal grading.',
      );
    }
    if (!metadata.toLowerCase().startsWith('data:image/')) {
      throw new Error('Only image data URI outputs are supported for multimodal grading.');
    }

    normalizedMimeType = metadata.slice('data:'.length).split(';', 1)[0].trim();
    payload = rawPayload;
  }

  const base64Data = payload.replace(/\s/g, '');
  if (!isValidBase64Payload(base64Data)) {
    throw new Error('Image output data must contain valid, non-empty base64 image data.');
  }

  const decodedBytes = getBase64DecodedBytes(base64Data);
  if (decodedBytes <= 0) {
    throw new Error('Image output data must contain non-empty base64 image data.');
  }

  return {
    dataUri: `data:${normalizedMimeType};base64,${base64Data}`,
    base64Data,
    mimeType: normalizedMimeType,
    decodedBytes,
  };
}

function hasBlobRefImageValue(value: unknown): boolean {
  if (typeof value === 'string') {
    return BLOB_URI_REGEX.test(value);
  }

  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as { hash?: unknown; uri?: unknown };
  if (typeof candidate.hash === 'string' && BLOB_HASH_REGEX.test(candidate.hash)) {
    return true;
  }
  if (typeof candidate.uri === 'string') {
    return hasBlobRefImageValue(candidate.uri);
  }

  return false;
}

function getBase64DecodedBytes(base64Data: string): number {
  const padding = base64Data.endsWith('==') ? 2 : base64Data.endsWith('=') ? 1 : 0;
  return Math.floor((base64Data.length * 3) / 4) - padding;
}

function imageOutputToImageUrl(
  image: ImageOutput,
):
  | { output: ImageOutput; dataUri: string; base64Data: string; mimeType: string; rawChars: number }
  | undefined {
  if (image.blobRef || hasBlobRefImageValue(image.data)) {
    throw new Error(
      'Blob-backed image outputs are not supported for multimodal grading yet. Configure the image provider to return base64 or data URI image output.',
    );
  }

  if (image.data) {
    const data = image.data.trim();
    if (/^https?:\/\//i.test(data)) {
      throw new Error(
        'Remote image URLs are not supported for multimodal grading. Provide local image output as a data URI or raw base64 string instead.',
      );
    }

    const normalized = normalizeBase64ImageData(image.data, image.mimeType);
    return {
      output: {
        data: normalized.dataUri,
        mimeType: normalized.mimeType,
      },
      dataUri: normalized.dataUri,
      base64Data: normalized.base64Data,
      mimeType: normalized.mimeType,
      rawChars: image.data.length,
    };
  }

  return undefined;
}

export function materializeImageOutputsForGrading(images?: ImageOutput[]): {
  imageOutputs: ImageOutput[];
  imageData: { dataUri: string; base64Data: string; mimeType: string }[];
} {
  if (!images?.length) {
    return { imageOutputs: [], imageData: [] };
  }

  const maxImages = getEnvInt('PROMPTFOO_GRADING_MAX_IMAGES', DEFAULT_GRADING_MAX_IMAGES);
  if (images.length > maxImages) {
    throw new Error(
      `Too many images for multimodal grading: received ${images.length}, maximum is ${maxImages}.`,
    );
  }

  const maxImageBytes = getEnvInt(
    'PROMPTFOO_GRADING_IMAGE_MAX_BYTES',
    DEFAULT_GRADING_IMAGE_MAX_BYTES,
  );
  const maxTotalImageBytes = getEnvInt(
    'PROMPTFOO_GRADING_IMAGE_MAX_TOTAL_BYTES',
    DEFAULT_GRADING_IMAGE_MAX_TOTAL_BYTES,
  );
  const maxRawChars = getEnvInt(
    'PROMPTFOO_GRADING_IMAGE_MAX_RAW_CHARS',
    DEFAULT_GRADING_IMAGE_MAX_RAW_CHARS,
  );
  const maxTotalRawChars = getEnvInt(
    'PROMPTFOO_GRADING_IMAGE_MAX_TOTAL_RAW_CHARS',
    DEFAULT_GRADING_IMAGE_MAX_TOTAL_RAW_CHARS,
  );
  const materializedImages = images.map(imageOutputToImageUrl).filter(
    (
      image,
    ): image is {
      output: ImageOutput;
      dataUri: string;
      base64Data: string;
      mimeType: string;
      rawChars: number;
    } => Boolean(image),
  );

  let totalImageBytes = 0;
  let totalRawChars = 0;
  for (const image of materializedImages) {
    const decodedBytes = getBase64DecodedBytes(image.base64Data);
    if (decodedBytes > maxImageBytes) {
      throw new Error(
        `Image output exceeds multimodal grading size limit: ${decodedBytes} bytes, maximum is ${maxImageBytes}.`,
      );
    }
    const imageRawChars = Math.max(image.rawChars, image.dataUri.length);
    if (imageRawChars > maxRawChars) {
      throw new Error(
        `Image output raw data exceeds multimodal grading size limit: ${imageRawChars} characters, maximum is ${maxRawChars}.`,
      );
    }
    totalImageBytes += decodedBytes;
    if (totalImageBytes > maxTotalImageBytes) {
      throw new Error(
        `Image outputs exceed multimodal grading total size limit: ${totalImageBytes} bytes, maximum is ${maxTotalImageBytes}.`,
      );
    }
    totalRawChars += imageRawChars;
    if (totalRawChars > maxTotalRawChars) {
      throw new Error(
        `Image outputs raw data exceeds multimodal grading total size limit: ${totalRawChars} characters, maximum is ${maxTotalRawChars}.`,
      );
    }
  }

  return {
    imageOutputs: materializedImages.map((image) => image.output),
    imageData: materializedImages.map((image) => ({
      dataUri: image.dataUri,
      base64Data: image.base64Data,
      mimeType: image.mimeType,
    })),
  };
}

function appendMediaToContent(
  content: unknown,
  mediaParts: MultimodalPromptPart[],
  format: MultimodalPromptFormat,
  binary = false,
): unknown[] {
  if (Array.isArray(content)) {
    const normalizedContent = content.map((part) => {
      if (format === 'responses') {
        return binary && (part?.type === 'input_file' || part?.type === 'input_image')
          ? part
          : toResponsesContentPart(part);
      }
      if (format === 'google') {
        return binary &&
          (part?.fileData || part?.file_data || (typeof part?.text === 'string' && !part.type))
          ? part
          : toGoogleContentPart(part);
      }
      return part;
    });
    return [...normalizedContent, ...mediaParts];
  }

  if (typeof content === 'string') {
    return [buildTextPart(content, format), ...mediaParts];
  }

  if (content === undefined || content === null) {
    return mediaParts;
  }

  return [buildTextPart(stringifyContentPart(content), format), ...mediaParts];
}

function getMultimodalPromptFormat(provider: ApiProvider): MultimodalPromptFormat {
  try {
    if (provider.getImageInputFormat) {
      return provider.getImageInputFormat();
    }
    const providerId = provider.id();
    if (/(^|:)responses(?::|$)/i.test(providerId)) {
      return 'responses';
    }
    if (isAnthropicCompatibleProviderId(providerId)) {
      return 'anthropic';
    }
    if (isGoogleCompatibleProviderId(providerId)) {
      return 'google';
    }
  } catch {
    // Fall back to the broadly supported OpenAI-compatible shape.
  }

  return 'openai';
}

function isAnthropicCompatibleProviderId(providerId: string): boolean {
  return (
    /(^|:)anthropic(?::|$)/i.test(providerId) ||
    /^bedrock:(?:(?:converse|kb|messages|completion):)?(?:[^:]*\.)?anthropic\.claude/i.test(
      providerId,
    ) ||
    /^vertex:(?:chat:)?claude/i.test(providerId)
  );
}

function isGoogleCompatibleProviderId(providerId: string): boolean {
  return (
    /^(?:google|palm)(?::|$)/i.test(providerId) ||
    /^vertex:(?:(?:chat|interactions):)?gemini/i.test(providerId)
  );
}

function buildTextPart(text: string, format: MultimodalPromptFormat): MultimodalPromptPart {
  if (format === 'responses') {
    return { type: 'input_text', text };
  }

  return { type: 'text', text };
}

function buildImageParts(
  images: { dataUri: string; base64Data: string; mimeType: string }[],
  format: MultimodalPromptFormat,
): MultimodalPromptPart[] {
  return images.map<MultimodalPromptPart>((image) => {
    if (format === 'responses') {
      return {
        type: 'input_image',
        image_url: image.dataUri,
      };
    }

    if (format === 'anthropic') {
      return {
        type: 'image',
        source: {
          type: 'base64',
          media_type: image.mimeType,
          data: image.base64Data,
        },
      };
    }

    if (format === 'google') {
      return {
        inlineData: {
          mimeType: image.mimeType,
          data: image.base64Data,
        },
      };
    }

    return {
      type: 'image_url',
      image_url: { url: image.dataUri },
    };
  });
}

function toResponsesContentPart(part: unknown): MultimodalPromptPart {
  if (typeof part === 'string') {
    return { type: 'input_text', text: part };
  }

  if (!part || typeof part !== 'object' || Array.isArray(part)) {
    return { type: 'input_text', text: stringifyContentPart(part) };
  }

  const contentPart = part as Record<string, unknown>;
  if (contentPart.type === 'input_text' && typeof contentPart.text === 'string') {
    return { type: 'input_text', text: contentPart.text };
  }
  if (contentPart.type === 'text' && typeof contentPart.text === 'string') {
    return { type: 'input_text', text: contentPart.text };
  }
  if (contentPart.type === 'input_image' && typeof contentPart.image_url === 'string') {
    return { type: 'input_image', image_url: contentPart.image_url };
  }
  if (
    contentPart.type === 'image_url' &&
    contentPart.image_url &&
    typeof contentPart.image_url === 'object' &&
    typeof (contentPart.image_url as { url?: unknown }).url === 'string'
  ) {
    return {
      type: 'input_image',
      image_url: (contentPart.image_url as { url: string }).url,
    };
  }
  if (
    contentPart.type === 'image' &&
    contentPart.source &&
    typeof contentPart.source === 'object'
  ) {
    const source = contentPart.source as { type?: unknown; media_type?: unknown; data?: unknown };
    if (
      source.type === 'base64' &&
      typeof source.media_type === 'string' &&
      typeof source.data === 'string'
    ) {
      return {
        type: 'input_image',
        image_url: `data:${source.media_type};base64,${source.data}`,
      };
    }
  }

  return { type: 'input_text', text: stringifyContentPart(part) };
}

function toGoogleContentPart(part: unknown): MultimodalPromptPart {
  if (typeof part === 'string') {
    return { type: 'text', text: part };
  }

  if (!part || typeof part !== 'object' || Array.isArray(part)) {
    return { type: 'text', text: stringifyContentPart(part) };
  }

  const contentPart = part as Record<string, unknown>;
  if (contentPart.type === 'text' && typeof contentPart.text === 'string') {
    return { type: 'text', text: contentPart.text };
  }
  if (contentPart.type === 'input_text' && typeof contentPart.text === 'string') {
    return { type: 'text', text: contentPart.text };
  }
  if (
    contentPart.type === 'image_url' &&
    contentPart.image_url &&
    typeof contentPart.image_url === 'object' &&
    typeof (contentPart.image_url as { url?: unknown }).url === 'string'
  ) {
    return (
      dataUriToGoogleContentPart((contentPart.image_url as { url: string }).url) || {
        type: 'text',
        text: stringifyContentPart(part),
      }
    );
  }
  if (contentPart.type === 'input_image' && typeof contentPart.image_url === 'string') {
    return (
      dataUriToGoogleContentPart(contentPart.image_url) || {
        type: 'text',
        text: stringifyContentPart(part),
      }
    );
  }
  if (
    contentPart.type === 'image' &&
    contentPart.source &&
    typeof contentPart.source === 'object'
  ) {
    const source = contentPart.source as { type?: unknown; media_type?: unknown; data?: unknown };
    if (
      source.type === 'base64' &&
      typeof source.media_type === 'string' &&
      typeof source.data === 'string'
    ) {
      return {
        inlineData: {
          mimeType: source.media_type,
          data: source.data,
        },
      };
    }
  }
  if (contentPart.inlineData && typeof contentPart.inlineData === 'object') {
    const inlineData = contentPart.inlineData as { mimeType?: unknown; data?: unknown };
    if (typeof inlineData.mimeType === 'string' && typeof inlineData.data === 'string') {
      return {
        inlineData: {
          mimeType: inlineData.mimeType,
          data: inlineData.data,
        },
      };
    }
  }
  if (contentPart.inline_data && typeof contentPart.inline_data === 'object') {
    const inlineData = contentPart.inline_data as { mime_type?: unknown; data?: unknown };
    if (typeof inlineData.mime_type === 'string' && typeof inlineData.data === 'string') {
      return {
        inlineData: {
          mimeType: inlineData.mime_type,
          data: inlineData.data,
        },
      };
    }
  }

  return { type: 'text', text: stringifyContentPart(part) };
}

function dataUriToGoogleContentPart(dataUri: string): MultimodalPromptPart | undefined {
  if (!dataUri.trim().startsWith('data:')) {
    return undefined;
  }

  const normalized = normalizeBase64ImageData(dataUri);
  return {
    inlineData: {
      mimeType: normalized.mimeType,
      data: normalized.base64Data,
    },
  };
}

function stringifyContentPart(part: unknown): string {
  return JSON.stringify(part) ?? String(part);
}

function parseStructuredPrompt(renderedPrompt: string): unknown {
  const trimmed = renderedPrompt.trimStart();
  if (trimmed.startsWith('- role:')) {
    try {
      return loadYaml(renderedPrompt);
    } catch (err) {
      throw new Error(
        `Chat Completion prompt is not a valid YAML string: ${err}\n\n${renderedPrompt}`,
      );
    }
  }
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      return JSON.parse(renderedPrompt);
    } catch {
      // A text prompt may start with a bracket or brace.
    }
  }
  return undefined;
}

function lastUserMessage(messages: ChatMessageLike[]): ChatMessageLike | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      return messages[i];
    }
  }
}

function appendMediaToChatPrompt(
  renderedPrompt: string,
  mediaParts: MultimodalPromptPart[],
  format: MultimodalPromptFormat,
  binary: boolean,
): string {
  const parsed = parseStructuredPrompt(renderedPrompt);
  if (isChatMessageArray(parsed)) {
    const user = lastUserMessage(parsed);
    if (!user) {
      parsed.push({ role: 'user', content: mediaParts });
    } else if (binary && format === 'google' && user.content == null && Array.isArray(user.parts)) {
      // Native Gemini messages use parts instead of content and untyped text blocks.
      user.parts.push(...mediaParts.map((part) => ('text' in part ? { text: part.text } : part)));
    } else {
      user.content = appendMediaToContent(user.content, mediaParts, format, binary);
    }
    return JSON.stringify(parsed);
  }

  return JSON.stringify([
    {
      role: 'user',
      content: [buildTextPart(renderedPrompt, format), ...mediaParts],
    },
  ]);
}

function buildAudioGradingPart(
  audio: NonNullable<ProviderResponse['audio']>,
  provider: ApiProvider,
): MultimodalPromptPart | undefined {
  if (provider.getAudioInputFormat?.() !== 'openai') {
    return undefined;
  }
  if (audio.blobRef || hasBlobRefImageValue(audio.data)) {
    throw new Error(
      'Audio grading requires inline base64 audio; blob references are not supported.',
    );
  }
  if (audio.format !== 'wav' && audio.format !== 'mp3') {
    throw new Error('Audio grading requires WAV or MP3 output. Configure the target audio format.');
  }
  const data = audio.data?.replace(/\s/g, '') || '';
  if (data.length > Math.ceil(GRADING_AUDIO_MAX_BYTES / 3) * 4) {
    throw new Error('Audio output exceeds the 20 MiB grading size limit.');
  }
  if (!isValidBase64Payload(data) || getBase64DecodedBytes(data) <= 0) {
    throw new Error('Audio grading requires non-empty, valid base64 audio data.');
  }
  if (getBase64DecodedBytes(data) > GRADING_AUDIO_MAX_BYTES) {
    throw new Error('Audio output exceeds the 20 MiB grading size limit.');
  }
  return { type: 'input_audio', input_audio: { data, format: audio.format } };
}

async function buildGradingProviderPrompt(
  renderedPrompt: string,
  images?: ImageOutput[],
  provider?: ApiProvider,
  audio?: ProviderResponse['audio'],
  binary = false,
): Promise<{ prompt: string; imageCount: number; audioAttached: boolean }> {
  const { imageData } = materializeImageOutputsForGrading(images);
  const audioPart = audio && provider ? buildAudioGradingPart(audio, provider) : undefined;
  const promptFormat = audioPart || !provider ? 'openai' : getMultimodalPromptFormat(provider);
  const mediaParts: MultimodalPromptPart[] = imageData.length
    ? [
        buildTextPart(MULTIMODAL_GRADING_INSTRUCTION, promptFormat),
        ...buildImageParts(imageData, promptFormat),
      ]
    : [];
  if (audioPart) {
    mediaParts.push(
      buildTextPart(
        'The evaluated output includes the attached audio. Listen to it as primary evidence for the rubric. Use the transcript only as supporting context; do not infer vocal delivery or sound quality from the transcript alone.',
        promptFormat,
      ),
      audioPart,
    );
  }
  return {
    prompt: mediaParts.length
      ? appendMediaToChatPrompt(renderedPrompt, mediaParts, promptFormat, binary)
      : renderedPrompt,
    imageCount: imageData.length,
    audioAttached: Boolean(audioPart),
  };
}

export function parseJsonGradingResponse(
  label: string,
  resp: ProviderResponse,
): {
  parsed?: Partial<GradingResult> & Record<string, unknown>;
  failure?: Omit<GradingResult, 'assertion'>;
} {
  const failWithTokens = (reason: string) => graderFailureFromResponse(reason, resp);

  let jsonObjects: unknown[] = [];
  if (typeof resp.output === 'string') {
    try {
      jsonObjects = extractJsonObjects(resp.output);
      if (jsonObjects.length === 0) {
        return { failure: failWithTokens(`Could not extract JSON from ${label} response`) };
      }
    } catch (err) {
      return {
        failure: failWithTokens(`${label} produced malformed response: ${err}\n\n${resp.output}`),
      };
    }
  } else if (
    typeof resp.output === 'object' &&
    resp.output !== null &&
    !Array.isArray(resp.output)
  ) {
    jsonObjects = [resp.output];
  } else {
    return {
      failure: failWithTokens(
        `${label} produced malformed response - output must be string or object. Output: ${JSON.stringify(resp.output)}`,
      ),
    };
  }

  const parsed = jsonObjects[0];
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      failure: failWithTokens(
        `${label} produced malformed response. We were not able to parse the response as JSON. Output: ${JSON.stringify(resp.output)}`,
      ),
    };
  }

  return { parsed: parsed as Partial<GradingResult> };
}

function graderFailureFromResponse(
  reason: string,
  response: ProviderResponse,
): Omit<GradingResult, 'assertion'> {
  const failure = graderFail(reason, response.tokenUsage);
  if (response.cached) {
    return {
      ...failure,
      metadata: { ...failure.metadata, cachedResponse: true },
    };
  }

  const usage = failure.tokensUsed;
  if (
    usage &&
    !usage.numRequests &&
    !(usage.total ?? 0) &&
    !(usage.prompt ?? 0) &&
    !(usage.completion ?? 0)
  ) {
    return { ...failure, tokensUsed: { ...usage, numRequests: 1 } };
  }

  return failure;
}

function deriveVerdictFromGrader(
  parsed: { pass?: unknown; score?: unknown },
  threshold: number | undefined,
): { pass: boolean; score: number } | undefined {
  const hasThreshold = typeof threshold === 'number' && Number.isFinite(threshold);

  // Without an explicit verdict, only a finite numeric score can be graded.
  // Reject malformed values as grader errors so negation cannot make them pass.
  if (parsed.pass === undefined || parsed.pass === null) {
    const score =
      typeof parsed.score === 'number'
        ? parsed.score
        : typeof parsed.score === 'string' && parsed.score.trim() !== ''
          ? Number(parsed.score)
          : NaN;
    if (!Number.isFinite(score)) {
      return undefined;
    }
    return { pass: hasThreshold ? score >= threshold : score > 0, score };
  }

  let pass =
    typeof parsed.pass === 'boolean'
      ? parsed.pass
      : parsed.pass === 1 ||
        parsed.pass === '1' ||
        /^(true|yes|pass|y)$/i.test(String(parsed.pass));
  const numericScore = Number(parsed.score);
  const score =
    typeof parsed.score === 'number'
      ? parsed.score
      : Number.isFinite(numericScore)
        ? numericScore
        : Number(pass);

  if (hasThreshold) {
    pass = pass && score >= threshold;
  }
  return { pass, score };
}

interface RubricOutputItem {
  execution?: string;
  type?: string;
  status?: string;
  agent?: { agent_name?: string };
  content?: RubricOutputItem[];
}

// Client calls can be siblings of a message or blocks inside it. Only completed
// subagent activity may accompany an independently completed root answer.
function hasOutstandingRubricCall(item: RubricOutputItem, completedRoot: boolean): boolean {
  const child =
    completedRoot &&
    typeof item?.agent?.agent_name === 'string' &&
    item.agent.agent_name.startsWith('/root/') &&
    (item.status == null || item.status === 'completed');
  const blocksCall = (part: RubricOutputItem) =>
    part?.type === 'mcp_approval_request' ||
    ((part?.type === 'function_call' ||
      part?.type === 'custom_tool_call' ||
      (part?.type === 'tool_search_call' && part.execution === 'client') ||
      part?.type === 'computer_call' ||
      part?.type === 'shell_call' ||
      part?.type === 'local_shell_call' ||
      part?.type === 'apply_patch_call' ||
      part?.type === 'tool_use') &&
      (!child || (part.status != null && part.status !== 'completed')));
  return (
    blocksCall(item) ||
    (item?.type === 'message' && Array.isArray(item.content) && item.content.some(blocksCall))
  );
}

function parseBinaryRubricVerdict(
  response: ProviderResponse,
): { pass: boolean; reason: string } | undefined {
  const finish = response.finishReason?.trim().toLowerCase();
  const { responseStatus, status, terminalReason, completedRootAnswer } = response.metadata ?? {};
  // A callback can return verdict-shaped text without a final assistant answer.
  const items = response.raw?.output;
  if (
    response.isRefusal ||
    response.guardrails?.flagged ||
    response.guardrails?.flaggedInput ||
    response.guardrails?.flaggedOutput ||
    (finish && !['stop', 'completed', 'end_turn', 'stop_sequence'].includes(finish)) ||
    (responseStatus && responseStatus !== 'completed') ||
    status === 'incomplete' ||
    (terminalReason && terminalReason !== 'completed' && terminalReason !== 'conversation_ended') ||
    (Array.isArray(items) &&
      items.some((item) => hasOutstandingRubricCall(item, completedRootAnswer === true)))
  ) {
    return undefined;
  }
  const output =
    typeof response.output === 'string'
      ? parseJsonObjectWithUniqueKeys(response.output)
      : response.output;
  if (!output || typeof output !== 'object' || Array.isArray(output)) {
    return undefined;
  }
  const { pass, reason } = output as Record<string, unknown>;
  if (typeof pass === 'boolean' && typeof reason === 'string' && reason.trim()) {
    return { pass, reason };
  }
}

function appendGoogleBinaryInstructions(content: object) {
  // Gemini accepts a single native Part as well as an array of parts.
  const parts = Array.isArray(content) ? content : [content];
  // Decisions treats untyped parts in a typed chat message as attachments.
  const instruction = parts.every((part) => part?.type)
    ? buildTextPart(BINARY_RUBRIC_INSTRUCTIONS, 'google')
    : { text: BINARY_RUBRIC_INSTRUCTIONS };
  return [...parts, instruction];
}

function addBinaryRubricInstructions(prompt: string, provider: ApiProvider): string {
  const append = (text: string) => `${text}\n\n${BINARY_RUBRIC_INSTRUCTIONS}`;
  const parsed = parseStructuredPrompt(prompt);
  if (isChatMessageArray(parsed)) {
    const user = lastUserMessage(parsed);
    const format = getMultimodalPromptFormat(provider);
    if (format === 'google' && user?.content == null && Array.isArray(user?.parts)) {
      user.parts = [...user.parts, { text: BINARY_RUBRIC_INSTRUCTIONS }];
    } else if (
      !user &&
      format === 'google' &&
      parsed.every((message) => Array.isArray(message.parts))
    ) {
      parsed.push({ role: 'user', parts: [{ text: BINARY_RUBRIC_INSTRUCTIONS }] });
    } else if (!user) {
      parsed.push({ role: 'user', content: BINARY_RUBRIC_INSTRUCTIONS });
    } else if (typeof user.content === 'string') {
      user.content = append(user.content);
    } else if (format === 'google' && user.content && typeof user.content === 'object') {
      user.content = appendGoogleBinaryInstructions(user.content);
    } else if (Array.isArray(user.content)) {
      // The same Nova model can also be served through an OpenAI gateway.
      const nativeNova =
        'usesNativeNovaContent' in provider
          ? provider.usesNativeNovaContent === true
          : /^bedrock:(?:[^:]+\.)?amazon\.nova-/i.test(provider.id());
      const instruction = nativeNova
        ? { text: BINARY_RUBRIC_INSTRUCTIONS }
        : buildTextPart(BINARY_RUBRIC_INSTRUCTIONS, format);
      user.content = [...user.content, instruction];
    } else {
      user.content = appendMediaToContent(
        user.content,
        [buildTextPart(BINARY_RUBRIC_INSTRUCTIONS, format)],
        format,
      );
    }
    return JSON.stringify(parsed);
  }
  if (parsed && typeof parsed === 'object') {
    if ('message' in parsed && typeof parsed.message === 'string') {
      return JSON.stringify({ ...parsed, message: append(parsed.message) });
    }
    // Leave unrecognized provider envelopes intact rather than emitting invalid JSON.
    return prompt;
  }
  return append(prompt);
}

type RubricVerdict =
  | { failure: Omit<GradingResult, 'assertion'> }
  | {
      verdict: Pick<GradingResult, 'pass' | 'score' | 'reason'>;
      completionDetails?: ReturnType<typeof normalizeMatcherTokenUsage>['completionDetails'];
    };

function readRubricVerdict(
  response: ProviderResponse,
  label: string,
  binary: boolean,
  configuredThreshold?: Assertion['threshold'],
): RubricVerdict {
  if (binary) {
    const parsed = parseBinaryRubricVerdict(response);
    if (!parsed) {
      return {
        failure: graderFailureFromResponse(
          'Binary rubric requires one JSON object with a boolean pass and a nonblank reason',
          response,
        ),
      };
    }
    return { verdict: { ...parsed, score: Number(parsed.pass) } };
  }

  const { parsed, failure } = parseJsonGradingResponse(label, response);
  if (!parsed) {
    return { failure: failure as Omit<GradingResult, 'assertion'> };
  }
  const threshold =
    typeof configuredThreshold === 'string' ? Number(configuredThreshold) : configuredThreshold;
  const verdict = deriveVerdictFromGrader(parsed, threshold);
  if (!verdict) {
    return {
      failure: graderFailureFromResponse(
        'Grader response contained neither a pass verdict nor a finite numeric score',
        response,
      ),
    };
  }
  return {
    verdict: {
      ...verdict,
      reason:
        parsed.reason ||
        (verdict.pass ? 'Grading passed' : `Score ${verdict.score} below threshold ${threshold}`),
    },
    completionDetails: parsed.tokensUsed?.completionDetails,
  };
}

export async function runJsonGradingPrompt({
  assertion,
  binary = false,
  checkName,
  defaultPrompt,
  grading,
  label,
  providerCallContext,
  providerPromptConfig,
  throwOnError,
  vars,
  images,
  audio,
}: {
  assertion?: Assertion;
  binary?: boolean;
  checkName: string;
  defaultPrompt: string;
  grading: GradingConfig;
  label: string;
  providerCallContext?: CallApiContextParams;
  /** Prompt config for the grader call, which providers merge over their own config. */
  providerPromptConfig?: Record<string, unknown>;
  throwOnError?: boolean;
  vars: Record<string, VarValue>;
  images?: ImageOutput[];
  audio?: ProviderResponse['audio'];
}): Promise<GradingResult> {
  const rubricPrompt = await loadRubricPrompt(grading.rubricPrompt, defaultPrompt);
  let renderedPrompt = await renderLlmRubricPrompt(rubricPrompt, vars);

  const defaultProviders = await getDefaultProviders();
  const defaultProvider =
    defaultProviders.llmRubricProvider || defaultProviders.gradingJsonProvider;
  const finalProvider = await getAndCheckProvider(
    'text',
    grading.provider,
    defaultProvider,
    checkName,
  );
  if (binary && rubricPrompt !== defaultPrompt) {
    renderedPrompt = addBinaryRubricInstructions(renderedPrompt, finalProvider);
  }
  const {
    prompt: providerPrompt,
    imageCount,
    audioAttached,
  } = await buildGradingProviderPrompt(renderedPrompt, images, finalProvider, audio, binary);
  const resp = await callProviderWithContext(
    finalProvider,
    providerPrompt,
    label,
    vars,
    {
      ...providerCallContext,
      binaryRubric: binary,
      hasGradingMedia: Boolean(imageCount || audio?.data || audio?.blobRef),
    },
    providerPromptConfig,
  );
  if (resp.error || !resp.output) {
    if (throwOnError) {
      throw new Error(resp.error || 'No output');
    }
    return graderFailureFromResponse(resp.error || 'No output', resp);
  }
  const graded = readRubricVerdict(resp, label, binary, assertion?.threshold);
  if ('failure' in graded) {
    return graded.failure;
  }

  let responseMetadata: Record<string, unknown> = {};
  if (resp.metadata && typeof resp.metadata === 'object' && !Array.isArray(resp.metadata)) {
    const serializedMetadata = safeJsonStringify(resp.metadata);
    responseMetadata = serializedMetadata
      ? (JSON.parse(serializedMetadata) as Record<string, unknown>)
      : {};
  }
  const { cachedResponse: _untrustedCachedResponse, ...trustedResponseMetadata } = responseMetadata;

  return {
    assertion,
    ...graded.verdict,
    tokensUsed: normalizeMatcherTokenUsage({
      ...resp.tokenUsage,
      completionDetails: resp.tokenUsage?.completionDetails || graded.completionDetails,
    }),
    metadata: {
      ...trustedResponseMetadata,
      renderedGradingPrompt: renderedPrompt,
      ...(imageCount > 0 ? { renderedGradingPromptImages: imageCount } : {}),
      ...(audioAttached ? { renderedGradingPromptAudio: true } : {}),
      ...(resp.cached ? { cachedResponse: true } : {}),
    },
  };
}

import fs from 'fs';
import path from 'path';

import { storeBlob } from '../../blobs';
import logger from '../../logger';
import { fetchWithTimeout } from '../../util/fetch/index';
import { sleep, sleepWithAbort } from '../../util/time';
import { resolveProviderEnv } from '../env';
import { waitForPromiseWithAbort } from '../shared';
import {
  DEFAULT_MAX_POLL_TIME_MS,
  DEFAULT_POLL_INTERVAL_MS,
  formatVideoOutput,
  sanitizeVideoSourceUri,
} from '../video/utils';
import { getVertexApiHostForRegion } from './shared';
import {
  determineGoogleVertexMode,
  getGoogleApiKey,
  getGoogleClient,
  loadCredentials,
  resolveProjectId,
} from './util';
import {
  downloadGoogleVideo,
  isGoogleMediaUrl,
  resolveVideoUrl,
  STORAGE_ORIGIN,
  STUDIO_ORIGIN,
} from './videoDownload';

import type { BlobRef } from '../../blobs';
import type { EnvOverrides } from '../../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';
import type {
  CompletionOptions,
  GoogleVideoAspectRatio,
  GoogleVideoDuration,
  GoogleVideoOperation,
  GoogleVideoOptions,
  GoogleVideoResolution,
} from './types';

// =============================================================================
// Constants
// =============================================================================

/**
 * Default location for Vertex AI
 */
const DEFAULT_LOCATION = 'us-central1';

/**
 * Valid durations by model family
 */
const VEO_3_DURATIONS: GoogleVideoDuration[] = [4, 6, 8];
const VEO_2_DURATIONS: GoogleVideoDuration[] = [5, 6, 8];
const VEO_EXTENSION_DURATION: GoogleVideoDuration = 8;

/**
 * Default configuration values
 */
const DEFAULT_ASPECT_RATIO: GoogleVideoAspectRatio = '16:9';
const DEFAULT_RESOLUTION: GoogleVideoResolution = '720p';
const DEFAULT_DURATION: GoogleVideoDuration = 8;
const REQUEST_TIMEOUT_MS = 300000; // 5 minutes
const AI_STUDIO_BASE_URL = `${STUDIO_ORIGIN}/v1beta`;

/**
 * Veo 3.1 video-with-audio output prices in USD per generated second.
 * Source: https://ai.google.dev/gemini-api/docs/pricing#veo-3.1
 */
const VEO_3_1_VIDEO_WITH_AUDIO_PRICES: Record<
  'standard' | 'fast' | 'lite',
  Partial<Record<GoogleVideoResolution, number>>
> = {
  standard: { '720p': 0.4, '1080p': 0.4, '4k': 0.6 },
  fast: { '720p': 0.1, '1080p': 0.12, '4k': 0.3 },
  lite: { '720p': 0.05, '1080p': 0.08 },
};

// =============================================================================
// Helper Functions
// =============================================================================

export function validateAspectRatio(ratio: string): { valid: boolean; message?: string } {
  if (!['16:9', '9:16'].includes(ratio)) {
    return {
      valid: false,
      message: `Invalid aspect ratio "${ratio}". Valid ratios: 16:9, 9:16`,
    };
  }
  return { valid: true };
}

function isVideoOperationName(value: string): boolean {
  return /^(?:(?:projects\/[^/]+\/locations\/[^/]+\/(?:publishers\/[^/]+\/models\/[^/]+\/)?)|(?:models\/[^/]+\/))?operations\/[^/]+$/.test(
    value,
  );
}

function isReusableAiStudioVideoUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    return (
      parsed.origin === STUDIO_ORIGIN &&
      !parsed.username &&
      !parsed.password &&
      parsed.pathname.startsWith('/v1beta/files/')
    );
  } catch {
    return false;
  }
}

function getReusableGeneratedVideoUri(uri: string, isVertexMode: boolean): string | undefined {
  const isReusable = isVertexMode ? uri.startsWith('gs://') : isReusableAiStudioVideoUri(uri);
  return isReusable ? sanitizeVideoSourceUri(uri) : undefined;
}

export function validateDuration(
  model: string,
  duration: number,
  config: Pick<
    GoogleVideoOptions,
    'referenceImages' | 'extendVideoId' | 'sourceVideo' | 'resolution' | 'vertexai'
  > = {},
): { valid: boolean; message?: string } {
  const isVeo2 = model.includes('veo-2');
  const validDurations = isVeo2 ? VEO_2_DURATIONS : VEO_3_DURATIONS;

  if (!validDurations.includes(duration as GoogleVideoDuration)) {
    return {
      valid: false,
      message: `Invalid duration ${duration}s for ${model}. Valid: ${validDurations.join(', ')}s`,
    };
  }

  const usesVideoExtension = Boolean(config.extendVideoId || config.sourceVideo);
  const usesReferenceImages = Boolean(config.referenceImages?.length);
  const usesHighResolution = config.resolution === '1080p' || config.resolution === '4k';

  const supportsVertexLiteExtension =
    config.vertexai === true && model === 'veo-3.1-lite-generate-001';
  if (
    model.includes('veo-3.1-lite') &&
    (usesReferenceImages || (usesVideoExtension && !supportsVertexLiteExtension))
  ) {
    return {
      valid: false,
      message: 'Veo 3.1 Lite does not support video extension or reference images.',
    };
  }

  const requiresEightSeconds =
    usesVideoExtension || usesReferenceImages || (config.vertexai !== true && usesHighResolution);
  if (duration !== 8 && requiresEightSeconds) {
    return {
      valid: false,
      message:
        'This configuration requires durationSeconds: 8 when using video extension, ' +
        `reference images, or 1080p/4k resolution (received ${duration}).`,
    };
  }

  return { valid: true };
}

// AI Studio uses an 8-second request duration for extensions. Vertex omits it;
// both APIs add a fixed 7 seconds to the source video.
function resolveExtensionDuration(duration: number): GoogleVideoDuration {
  if (duration !== VEO_EXTENSION_DURATION) {
    logger.warn(
      `[Google Video] durationSeconds is not used when extending a video (Veo adds a fixed 7s). ` +
        `Ignoring the configured ${duration}s.`,
    );
  }
  return VEO_EXTENSION_DURATION;
}

export function validateResolution(
  model: string,
  aspectRatio: string,
  resolution: string,
  config: Pick<GoogleVideoOptions, 'extendVideoId' | 'sourceVideo' | 'vertexai'> = {},
): { valid: boolean; message?: string } {
  if (!['720p', '1080p', '4k'].includes(resolution)) {
    return {
      valid: false,
      message: `Invalid resolution "${resolution}". Valid resolutions: 720p, 1080p, 4k`,
    };
  }

  if (
    config.vertexai !== true &&
    (config.extendVideoId || config.sourceVideo) &&
    resolution !== '720p'
  ) {
    return {
      valid: false,
      message: `Video extension requires 720p resolution (received ${resolution}).`,
    };
  }

  // Veo 2 only supports 720p
  if (model.includes('veo-2') && resolution !== '720p') {
    return {
      valid: false,
      message: `Veo 2 only supports 720p resolution.`,
    };
  }

  const isStableVeo31Fast = model === 'veo-3.1-fast-generate-001';
  if (
    resolution === '4k' &&
    (!model.includes('veo-3.1') || model.includes('lite') || isStableVeo31Fast)
  ) {
    return {
      valid: false,
      message: `${model} does not support 4k resolution. Use a Veo 3.1 model that supports 4k.`,
    };
  }

  // Veo 3 only supports 1080p for 16:9 aspect ratio
  if (model.includes('veo-3') && !model.includes('veo-3.1') && aspectRatio === '9:16') {
    if (resolution === '1080p' || resolution === '4k') {
      return {
        valid: false,
        message: `Veo 3 only supports ${resolution} for 16:9 aspect ratio. Use 720p for 9:16.`,
      };
    }
  }

  return { valid: true };
}

function calculateVeoCost(
  model: string,
  resolution: GoogleVideoResolution,
  generatedDurationSeconds: number,
): number | undefined {
  if (!model.includes('veo-3.1')) {
    return undefined;
  }

  const modelTier = model.includes('lite') ? 'lite' : model.includes('fast') ? 'fast' : 'standard';
  const pricePerSecond = VEO_3_1_VIDEO_WITH_AUDIO_PRICES[modelTier][resolution];

  return pricePerSecond === undefined ? undefined : pricePerSecond * generatedDurationSeconds;
}

interface GoogleVideoProviderOptions {
  config?: GoogleVideoOptions;
  id?: string;
  env?: EnvOverrides;
}

interface GoogleVideoMediaBasePaths {
  image?: string;
  lastFrame?: string;
  referenceImages?: string;
  sourceVideo?: string;
}

function readMediaFile(
  uri: string,
  kind: 'Image' | 'Video',
  basePath?: string,
): { data: string } | { error: string } {
  const filePath = path.resolve(basePath || process.cwd(), uri.slice('file://'.length));
  if (!fs.existsSync(filePath)) {
    return { error: `${kind} file not found: ${filePath}` };
  }
  return { data: fs.readFileSync(filePath).toString('base64') };
}

type StoredVideo = { blobRef: BlobRef } | { error: string };

function storeVideoBlob(buffer: Buffer, context?: CallApiContextParams) {
  return storeBlob(buffer, 'video/mp4', {
    evalId: context?.evaluationId,
    kind: 'video',
    location: 'response.video',
    promptIdx: context?.promptIdx,
    testIdx: context?.testIdx,
  });
}

function hasOwnVideoOption(
  config: GoogleVideoOptions | undefined,
  option: keyof GoogleVideoOptions,
): boolean {
  return config !== undefined && Object.prototype.hasOwnProperty.call(config, option);
}

function mergeGoogleVideoRequestConfig(
  providerConfig: GoogleVideoOptions,
  promptConfig: GoogleVideoOptions | undefined,
): { config: GoogleVideoOptions; mediaBasePaths: GoogleVideoMediaBasePaths } {
  const promptOwnsImage = hasOwnVideoOption(promptConfig, 'image');
  const promptOwnsLastFrame =
    hasOwnVideoOption(promptConfig, 'lastFrame') || hasOwnVideoOption(promptConfig, 'lastImage');
  const promptOwnsReferenceImages = hasOwnVideoOption(promptConfig, 'referenceImages');
  const promptOwnsSourceVideo =
    hasOwnVideoOption(promptConfig, 'sourceVideo') ||
    hasOwnVideoOption(promptConfig, 'extendVideoId');
  const lastFrameOwner = promptOwnsLastFrame ? promptConfig : providerConfig;
  const sourceVideoOwner = promptOwnsSourceVideo ? promptConfig : providerConfig;
  const promptMediaBasePath = promptConfig?.basePath ?? providerConfig.basePath;

  return {
    config: {
      ...providerConfig,
      ...promptConfig,
      // Prompts may shape media generation, but provider settings own the authenticated request.
      apiKey: providerConfig.apiKey,
      vertexai: providerConfig.vertexai,
      projectId: providerConfig.projectId,
      region: providerConfig.region,
      credentials: providerConfig.credentials,
      storageUri: providerConfig.storageUri,
      lastFrame: lastFrameOwner?.lastFrame,
      lastImage: lastFrameOwner?.lastImage,
      sourceVideo: sourceVideoOwner?.sourceVideo,
      extendVideoId: sourceVideoOwner?.extendVideoId,
    },
    mediaBasePaths: {
      image: promptOwnsImage ? promptMediaBasePath : providerConfig.basePath,
      lastFrame: promptOwnsLastFrame ? promptMediaBasePath : providerConfig.basePath,
      referenceImages: promptOwnsReferenceImages ? promptMediaBasePath : providerConfig.basePath,
      sourceVideo: promptOwnsSourceVideo ? promptMediaBasePath : providerConfig.basePath,
    },
  };
}

// =============================================================================
// GoogleVideoProvider
// =============================================================================

export class GoogleVideoProvider implements ApiProvider {
  modelName: string;
  config: GoogleVideoOptions;
  private providerId?: string;
  env?: EnvOverrides;

  constructor(modelName: string, options: GoogleVideoProviderOptions = {}) {
    this.modelName = modelName;
    this.config = options.config || {};
    this.providerId = options.id;
    this.env = options.env;
  }

  id(): string {
    return this.providerId || `google:video:${this.modelName}`;
  }

  toString(): string {
    return `[Google Video Provider ${this.modelName}]`;
  }

  private getLocation(config: GoogleVideoOptions): string {
    return (
      config.region ||
      resolveProviderEnv(this.env, ['VERTEX_REGION', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_LOCATION'])
        ?.value ||
      DEFAULT_LOCATION
    );
  }

  private isVertexMode(config: GoogleVideoOptions): boolean {
    return determineGoogleVertexMode(
      config as CompletionOptions & { vertexai?: boolean },
      this.env,
    );
  }

  requiresApiKey(): boolean {
    // Provider-owned API key and ADC project discovery are resolved inside callApi.
    return false;
  }

  private getApiKey(config: GoogleVideoOptions = this.config): string | undefined {
    const { apiKey } = getGoogleApiKey(
      config as CompletionOptions,
      this.env,
      this.isVertexMode(config),
    );
    return apiKey;
  }

  private async getClientWithCredentials(config: GoogleVideoOptions) {
    const credentials = loadCredentials(config.credentials);
    const { client } = await getGoogleClient({ credentials });
    return client;
  }

  private getVertexEndpoint(model: string, config: GoogleVideoOptions): string {
    const location = this.getLocation(config);
    if (!/^[a-z0-9-]+$/.test(location)) {
      throw new Error('Invalid Vertex region');
    }
    const host = getVertexApiHostForRegion(location);
    return `https://${host}/v1/projects/${config.projectId}/locations/${location}/publishers/google/models/${model}`;
  }

  private getAiStudioHeaders(config: GoogleVideoOptions): Record<string, string> {
    const apiKey = this.getApiKey(config);
    if (!apiKey && config.apiKeyRequired !== false) {
      throw new Error(
        'Google API key is not set. Set GOOGLE_API_KEY or GEMINI_API_KEY, or add `apiKey` to the provider config.',
      );
    }

    return {
      'Content-Type': 'application/json',
      // Completed operations can contain signed URLs or inline media.
      'x-promptfoo-silent': 'true',
      ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
    };
  }

  private loadImageData(
    imagePath: string,
    basePath?: string,
  ): { image: { bytesBase64Encoded: string; mimeType: string } } | { error: string } {
    let bytesBase64Encoded = imagePath;
    if (imagePath.startsWith('file://')) {
      const file = readMediaFile(imagePath, 'Image', basePath);
      if ('error' in file) {
        return file;
      }
      bytesBase64Encoded = file.data;
    }
    // Veo accepts JPEG and PNG input. Preserve the existing PNG default.
    const mimeType = bytesBase64Encoded.startsWith('/9j/') ? 'image/jpeg' : 'image/png';
    return { image: { bytesBase64Encoded, mimeType } };
  }

  private loadVideoData(videoPath: string, basePath?: string) {
    return videoPath.startsWith('file://')
      ? readMediaFile(videoPath, 'Video', basePath)
      : { data: videoPath };
  }

  private addVertexSourceVideo(
    instance: Record<string, unknown>,
    sourceVideo: string,
    basePath?: string,
  ): string | undefined {
    if (isVideoOperationName(sourceVideo)) {
      return 'Vertex AI Veo does not accept operation IDs for video extension. Set sourceVideo to a gs:// URI, base64 video data, or a file:// path.';
    }
    if (/\.(avi|mov|mkv|webm|mpeg|mpg|wmv|flv|3gp|3gpp)(?:[?#]|$)/i.test(sourceVideo)) {
      return 'Vertex Veo video extension requires an MP4 source video.';
    }
    if (sourceVideo.startsWith('gs://')) {
      instance.video = { gcsUri: sourceVideo, mimeType: 'video/mp4' };
      return undefined;
    }
    if (
      /^data:/i.test(sourceVideo) ||
      (sourceVideo.includes('://') && !sourceVideo.startsWith('file://')) ||
      (!sourceVideo.startsWith('file://') && !/^[A-Za-z0-9+/]+={0,2}$/.test(sourceVideo))
    ) {
      return 'Vertex AI Veo video extension requires a gs:// URI, base64 video data, or a file:// path.';
    }
    const result = this.loadVideoData(sourceVideo, basePath);
    if ('error' in result) {
      return result.error;
    }
    instance.video = { bytesBase64Encoded: result.data, mimeType: 'video/mp4' };
    return undefined;
  }

  private addAiStudioSourceVideo(
    instance: Record<string, unknown>,
    sourceVideo: string,
    basePath?: string,
  ): string | undefined {
    if (isVideoOperationName(sourceVideo)) {
      return 'Google AI Studio Veo does not accept operation IDs for video extension. Provide a previous Veo video URI, file:// path, or base64 bytes via `sourceVideo`.';
    }
    if (isReusableAiStudioVideoUri(sourceVideo)) {
      instance.video = { uri: sourceVideo };
      return undefined;
    }
    if (!sourceVideo.startsWith('file://') && sourceVideo.includes('://')) {
      return 'Google AI Studio Veo video extension requires a previous Veo video URI, file:// path, or base64 bytes.';
    }
    const result = this.loadVideoData(sourceVideo, basePath);
    if ('error' in result) {
      return result.error;
    }
    instance.video = { inlineData: { mimeType: 'video/mp4', data: result.data } };
    return undefined;
  }

  private addImageInputs(
    instance: Record<string, unknown>,
    config: GoogleVideoOptions,
    mediaBasePaths: GoogleVideoMediaBasePaths,
  ): { error: string } | undefined {
    if (config.image) {
      const result = this.loadImageData(config.image, mediaBasePaths.image);
      if ('error' in result) {
        return result;
      }
      instance.image = result.image;
    }

    const lastFrame = config.lastFrame || config.lastImage;
    if (lastFrame) {
      const result = this.loadImageData(lastFrame, mediaBasePaths.lastFrame);
      if ('error' in result) {
        return result;
      }
      instance.lastFrame = result.image;
    }

    if (config.referenceImages && config.referenceImages.length > 0) {
      const refs = [];
      for (const ref of config.referenceImages.slice(0, 3)) {
        const imagePath = typeof ref === 'string' ? ref : ref.image;
        const referenceType = typeof ref === 'string' ? 'asset' : ref.referenceType || 'asset';

        const result = this.loadImageData(imagePath, mediaBasePaths.referenceImages);
        if ('error' in result) {
          return result;
        }
        refs.push({ image: result.image, referenceType });
      }
      instance.referenceImages = refs;
    }

    return undefined;
  }

  private async generateVideo(
    prompt: string,
    config: GoogleVideoOptions,
    mediaBasePaths: GoogleVideoMediaBasePaths,
    signal?: AbortSignal,
  ): Promise<{ operation?: GoogleVideoOperation; error?: string }> {
    const vertex = this.isVertexMode(config);
    const sourceVideo = config.sourceVideo || config.extendVideoId;
    const parameters = {
      aspectRatio: config.aspectRatio,
      resolution: config.resolution,
      ...(config.durationSeconds &&
        !(vertex && sourceVideo) && {
          durationSeconds: config.durationSeconds,
        }),
      ...(config.negativePrompt && { negativePrompt: config.negativePrompt }),
      ...(config.personGeneration && { personGeneration: config.personGeneration }),
      ...(config.seed !== undefined && { seed: config.seed }),
      ...(vertex &&
        config.storageUri !== undefined &&
        config.storageUri !== '' && {
          storageUri: config.storageUri,
        }),
    };
    const instance: Record<string, unknown> = { prompt };
    const imageError = this.addImageInputs(instance, config, mediaBasePaths);
    if (imageError) {
      return imageError;
    }
    if (sourceVideo) {
      const error = vertex
        ? this.addVertexSourceVideo(instance, sourceVideo, mediaBasePaths.sourceVideo)
        : this.addAiStudioSourceVideo(instance, sourceVideo, mediaBasePaths.sourceVideo);
      if (error) {
        return { error };
      }
    }

    const pollIntervalMs = config.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS;
    const maxPollTimeMs = config.maxPollTimeMs || DEFAULT_MAX_POLL_TIME_MS;
    let stage = 'Failed to create video job';
    try {
      const request = await this.prepareOperationRequest(
        config,
        { instances: [instance], parameters },
        signal,
      );
      let operation = await request();
      const name = operation.name;
      if (!name) {
        return { error: 'Video job has no operation name' };
      }
      logger.info(`[Google Video] Video job created: ${name}`);
      stage = 'Polling error';
      const deadline = Date.now() + maxPollTimeMs;
      while (!operation.done) {
        signal?.throwIfAborted();
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return { error: `Video generation timed out after ${maxPollTimeMs / 1000} seconds` };
        }
        operation = await request(name, Math.min(REQUEST_TIMEOUT_MS, remaining));
        if (!operation.done) {
          const delay = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
          await (signal ? sleepWithAbort(delay, signal) : sleep(delay));
        }
      }
      if (operation.error) {
        return { error: `Video generation failed: ${operation.error.message}` };
      }
      return { operation: { ...operation, name } };
    } catch (err) {
      signal?.throwIfAborted();
      const error = err as {
        message?: string;
        response?: { data?: { error?: { message?: string } } };
      };
      return {
        error: `${stage}: ${error.response?.data?.error?.message || error.message || String(err)}`,
      };
    }
  }

  // Vertex polls via POST with the operation name. AI Studio polls the operation URL.
  private async prepareOperationRequest(
    config: GoogleVideoOptions,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    const model = config.model || this.modelName;
    if (this.isVertexMode(config)) {
      const url = this.getVertexEndpoint(model, config);
      const client = await this.getClientWithCredentials(config);
      return async (operationName?: string, timeout = REQUEST_TIMEOUT_MS) => {
        signal?.throwIfAborted();
        const response = await client.request({
          url: `${url}:${operationName ? 'fetchPredictOperation' : 'predictLongRunning'}`,
          method: 'POST',
          redirect: 'error',
          signal,
          timeout,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(operationName ? { operationName } : body),
        });
        return response.data as GoogleVideoOperation;
      };
    }

    const headers = this.getAiStudioHeaders(config);
    return async (operationName?: string, timeout = REQUEST_TIMEOUT_MS) => {
      signal?.throwIfAborted();
      const response = await fetchWithTimeout(
        `${AI_STUDIO_BASE_URL}/${operationName ?? `models/${model}:predictLongRunning`}`,
        {
          method: operationName ? 'GET' : 'POST',
          redirect: 'error',
          headers,
          signal,
          body: operationName ? undefined : JSON.stringify(body),
        },
        timeout,
      );
      const operation = (await response.json()) as GoogleVideoOperation;
      if (!response.ok) {
        throw new Error(operation.error?.message || response.statusText);
      }
      return operation;
    };
  }

  /**
   * Download video from URI and store to blob storage
   */
  private async downloadVideoToBlob(
    videoUri: string,
    config: GoogleVideoOptions,
    context?: CallApiContextParams,
    signal?: AbortSignal,
  ): Promise<StoredVideo> {
    const vertex = this.isVertexMode(config);
    try {
      const url = resolveVideoUrl(videoUri, vertex);
      const providerOrigin = vertex
        ? `https://${getVertexApiHostForRegion(this.getLocation(config))}`
        : STUDIO_ORIGIN;
      const fromProvider = url.origin === providerOrigin;
      if (!fromProvider && !isGoogleMediaUrl(url)) {
        throw new Error('Untrusted video URL');
      }

      const buffer = await downloadGoogleVideo(url, {
        signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
        client:
          vertex && (fromProvider || url.origin === STORAGE_ORIGIN)
            ? await this.getClientWithCredentials(config)
            : undefined,
        headers: !vertex && fromProvider ? this.getAiStudioHeaders(config) : undefined,
      });
      signal?.throwIfAborted();
      const { ref } = await storeVideoBlob(buffer, context);
      logger.debug(`[Google Video] Stored video to blob storage: ${ref.uri}`);
      return { blobRef: ref };
    } catch (err) {
      const error = err as { message?: string };
      return {
        error: `Download error: ${error.message || String(err)}`,
      };
    }
  }

  /**
   * Store base64 encoded video to blob storage
   */
  private async storeBase64VideoToBlob(
    base64Data: string,
    context?: CallApiContextParams,
  ): Promise<StoredVideo> {
    try {
      const buffer = Buffer.from(base64Data, 'base64');
      const { ref, deduplicated } = await storeVideoBlob(buffer, context);
      logger.debug(
        `[Google Video] Stored video to blob storage: ${ref.uri} (deduplicated: ${deduplicated})`,
      );
      return { blobRef: ref };
    } catch (err) {
      const error = err as { message?: string };
      return {
        error: `Save error: ${error.message || String(err)}`,
      };
    }
  }

  private async resolveBackend(config: GoogleVideoOptions): Promise<GoogleVideoOptions | string> {
    const vertex = this.isVertexMode(config);
    const missingKey =
      'Google Veo video generation via Google AI Studio requires an API key. Set GOOGLE_API_KEY or GEMINI_API_KEY, or add `apiKey` to the provider config.';
    if (!vertex) {
      if (this.getApiKey(config) || config.apiKeyRequired === false) {
        return config;
      }
      const useVertexEnv = resolveProviderEnv(this.env, ['GOOGLE_GENAI_USE_VERTEXAI'])?.value;
      if (config.vertexai === false || useVertexEnv === 'false' || useVertexEnv === '0') {
        return missingKey;
      }
    }

    // An implicit backend can use Application Default Credentials when no API key is set.
    const projectId = await resolveProjectId(config, this.env).catch(() => undefined);
    if (projectId) {
      return { ...config, vertexai: true, projectId };
    }
    return vertex
      ? 'Google Veo video generation via Vertex AI requires a project ID. Set GOOGLE_CLOUD_PROJECT or add `projectId` to the provider config, then run "gcloud auth application-default login".'
      : missingKey;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    signal?.throwIfAborted();
    return waitForPromiseWithAbort(this.callVideo(prompt, context, signal), signal);
  }

  private async callVideo(
    prompt: string,
    context?: CallApiContextParams,
    signal?: AbortSignal,
  ): Promise<ProviderResponse> {
    // Validate prompt first
    if (!prompt || prompt.trim() === '') {
      return {
        error: 'Prompt is required for video generation',
      };
    }

    const { config, mediaBasePaths } = mergeGoogleVideoRequestConfig(
      this.config,
      context?.prompt?.config as GoogleVideoOptions | undefined,
    );
    const effectiveConfig = await this.resolveBackend(config);
    if (typeof effectiveConfig === 'string') {
      return { error: effectiveConfig };
    }

    const model = effectiveConfig.model || this.modelName;
    const aspectRatio = effectiveConfig.aspectRatio || DEFAULT_ASPECT_RATIO;
    const resolution = effectiveConfig.resolution || DEFAULT_RESOLUTION;
    const isVideoExtension = Boolean(effectiveConfig.sourceVideo || effectiveConfig.extendVideoId);
    // Support both 'durationSeconds' and 'duration' (alias)
    const configuredDuration =
      effectiveConfig.durationSeconds ?? effectiveConfig.duration ?? DEFAULT_DURATION;
    const durationSeconds = isVideoExtension
      ? resolveExtensionDuration(configuredDuration)
      : configuredDuration;

    // Validate aspect ratio
    const ratioValidation = validateAspectRatio(aspectRatio);
    if (!ratioValidation.valid) {
      return { error: ratioValidation.message };
    }

    // Validate resolution
    const resolutionValidation = validateResolution(
      model,
      aspectRatio,
      resolution,
      effectiveConfig,
    );
    if (!resolutionValidation.valid) {
      return { error: resolutionValidation.message };
    }

    // Validate duration after resolution so unsupported resolutions report their own constraint.
    const durationValidation = validateDuration(model, durationSeconds, effectiveConfig);
    if (!durationValidation.valid) {
      return { error: durationValidation.message };
    }

    const startTime = Date.now();

    signal?.throwIfAborted();
    logger.info(`[Google Video] Creating video job for model ${model}...`);
    const {
      duration: _duration,
      durationSeconds: _durationSeconds,
      ...requestConfig
    } = effectiveConfig;
    const { operation: completedOp, error } = await this.generateVideo(
      prompt,
      {
        ...requestConfig,
        aspectRatio,
        resolution,
        ...(isVideoExtension && this.isVertexMode(effectiveConfig) ? {} : { durationSeconds }),
      },
      mediaBasePaths,
      signal,
    );
    signal?.throwIfAborted();
    if (!completedOp) {
      return { error };
    }
    const operationName = completedOp.name;
    let stored: StoredVideo;
    let sourceVideoUri: string | undefined;

    // Check for base64 encoded video (new format)
    const generatedVideo = completedOp.response?.videos?.[0];
    const base64Video = generatedVideo?.bytesBase64Encoded;
    if (base64Video) {
      logger.debug(`[Google Video] Storing base64 encoded video to blob storage...`);
      stored = await this.storeBase64VideoToBlob(base64Video, context);
    } else {
      // Vertex storage output or legacy URI format
      const videoUri =
        generatedVideo?.gcsUri ??
        completedOp.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
      if (!videoUri) {
        return { error: 'No video data in response' };
      }
      sourceVideoUri = getReusableGeneratedVideoUri(videoUri, this.isVertexMode(effectiveConfig));

      stored = await this.downloadVideoToBlob(videoUri, effectiveConfig, context, signal);
    }

    if ('error' in stored) {
      return stored;
    }
    const { blobRef } = stored;
    const latencyMs = Date.now() - startTime;

    const output = formatVideoOutput(prompt, blobRef.uri);
    const generatedDurationSeconds = isVideoExtension ? 7 : durationSeconds;

    return {
      output,
      cached: false,
      cost: calculateVeoCost(model, resolution, generatedDurationSeconds),
      latencyMs,
      video: {
        id: operationName,
        blobRef,
        url: blobRef.uri, // Expose URI directly for consistent API surface with Sora
        format: 'mp4',
        size: resolution,
        ...(isVideoExtension ? {} : { duration: durationSeconds }),
        model,
        aspectRatio,
        resolution,
      },
      metadata: {
        operationName,
        ...(sourceVideoUri ? { videoUri: sourceVideoUri } : {}),
        model,
        aspectRatio,
        resolution,
        ...(isVideoExtension
          ? { extensionSeconds: generatedDurationSeconds }
          : { durationSeconds }),
        blobHash: blobRef.hash,
        ...(sourceVideoUri ? { sourceVideoUri } : {}),
      },
    };
  }
}

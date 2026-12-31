/**
 * Luma Ray 2 Video Generation Provider
 *
 * Supports text-to-video and image-to-video generation using AWS Bedrock's
 * async invoke API. Videos can be 5 or 9 seconds with various aspect ratios.
 */

import logger from '../../logger';
import { AwsBedrockGenericProvider, loadBedrockImageData } from './base';
import { bedrockVideoImageFormat, generateBedrockVideo } from './videoJob';

import type { EnvOverrides } from '../../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/providers';
import type { LumaRayKeyframes, LumaRayVideoOptions } from './index';

// =============================================================================
// Constants
// =============================================================================

const MODEL_ID = 'luma.ray-v2:0';
const DEFAULT_DURATION = '5s';
const DEFAULT_RESOLUTION = '720p';
const DEFAULT_ASPECT_RATIO = '16:9';
const DEFAULT_POLL_INTERVAL_MS = 10000; // 10 seconds
const DEFAULT_MAX_POLL_TIME_MS = 600000; // 10 minutes (Luma takes longer)

const VALID_ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '21:9', '9:21'];
const VALID_DURATIONS = ['5s', '9s'];
const VALID_RESOLUTIONS = ['540p', '720p'];

// =============================================================================
// LumaRayVideoProvider
// =============================================================================

export class LumaRayVideoProvider extends AwsBedrockGenericProvider implements ApiProvider {
  videoConfig: LumaRayVideoOptions;
  providerId?: string;

  constructor(
    modelName: string = MODEL_ID,
    options: { config?: LumaRayVideoOptions; id?: string; env?: EnvOverrides } = {},
  ) {
    super(modelName, options);
    this.videoConfig = options.config || ({} as LumaRayVideoOptions);
    this.providerId = options.id;
  }

  id(): string {
    return this.providerId || `bedrock:video:${this.modelName}`;
  }

  toString(): string {
    return `[Luma Ray 2 Video Provider ${this.modelName}]`;
  }

  private buildKeyframes(config: LumaRayVideoOptions): {
    keyframes?: LumaRayKeyframes;
    error?: string;
  } {
    if (config.keyframes) {
      return { keyframes: config.keyframes };
    }

    const keyframes: LumaRayKeyframes = {};
    for (const [frame, image, label] of [
      ['frame0', config.startImage, 'Start'],
      ['frame1', config.endImage, 'End'],
    ] as const) {
      if (!image) {
        continue;
      }
      const { data, error } = loadBedrockImageData(image);
      if (error || !data) {
        return { error: `${label} image error: ${error || 'Failed to load image'}` };
      }
      keyframes[frame] = {
        type: 'image',
        source: { type: 'base64', media_type: `image/${bedrockVideoImageFormat(image)}`, data },
      };
    }
    return Object.keys(keyframes).length ? { keyframes } : {};
  }

  /**
   * Build model input for Luma Ray
   */
  private buildModelInput(
    prompt: string,
    config: LumaRayVideoOptions,
  ): { input?: object; error?: string } {
    // Validate parameters
    const aspectRatio = config.aspectRatio || DEFAULT_ASPECT_RATIO;
    if (!VALID_ASPECT_RATIOS.includes(aspectRatio)) {
      return {
        error: `Invalid aspect_ratio: ${aspectRatio}. Must be one of: ${VALID_ASPECT_RATIOS.join(', ')}`,
      };
    }

    const duration = config.duration || DEFAULT_DURATION;
    if (!VALID_DURATIONS.includes(duration)) {
      return {
        error: `Invalid duration: ${duration}. Must be one of: ${VALID_DURATIONS.join(', ')}`,
      };
    }

    const resolution = config.resolution || DEFAULT_RESOLUTION;
    if (!VALID_RESOLUTIONS.includes(resolution)) {
      return {
        error: `Invalid resolution: ${resolution}. Must be one of: ${VALID_RESOLUTIONS.join(', ')}`,
      };
    }

    // Build keyframes if provided
    const { keyframes, error: keyframeError } = this.buildKeyframes(config);
    if (keyframeError) {
      return { error: keyframeError };
    }

    // Build model input
    const modelInput: Record<string, unknown> = {
      prompt,
      aspect_ratio: aspectRatio,
      duration,
      resolution,
    };

    if (config.loop !== undefined) {
      modelInput.loop = config.loop;
    }

    if (keyframes) {
      modelInput.keyframes = keyframes;
    }

    return { input: modelInput };
  }

  /**
   * Get video dimensions from aspect ratio
   */
  private getVideoDimensions(aspectRatio: string, resolution: string): string {
    const height = resolution === '540p' ? 540 : 720;
    const aspectParts = aspectRatio.split(':').map(Number);
    const width = Math.round((height * aspectParts[0]) / aspectParts[1]);
    return `${width}x${height}`;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    options?.abortSignal?.throwIfAborted();
    // Validate S3 output URI
    const s3OutputUri = this.videoConfig.s3OutputUri;
    if (!s3OutputUri) {
      return {
        error: 'Luma Ray requires s3OutputUri in provider config. Example: s3://my-bucket/videos/',
      };
    }

    if (!s3OutputUri.startsWith('s3://')) {
      return {
        error: `Invalid s3OutputUri: ${s3OutputUri}. Must start with s3://`,
      };
    }

    // Validate prompt
    if (!prompt || prompt.trim() === '') {
      return { error: 'Prompt is required for video generation' };
    }

    if (prompt.length > 5000) {
      return { error: `Prompt exceeds 5000 character limit. Got: ${prompt.length}` };
    }

    const config: LumaRayVideoOptions = {
      ...this.videoConfig,
      ...(context?.prompt?.config as Partial<LumaRayVideoOptions>),
    };

    const duration = config.duration || DEFAULT_DURATION;
    const resolution = config.resolution || DEFAULT_RESOLUTION;
    const aspectRatio = config.aspectRatio || DEFAULT_ASPECT_RATIO;
    const startTime = Date.now();

    // Build model input
    const { input: modelInput, error: buildError } = this.buildModelInput(prompt, config);

    if (buildError || !modelInput) {
      return { error: buildError || 'Failed to build model input' };
    }

    // Start async job
    logger.info('[Luma Ray] Starting video generation job...', {
      duration,
      resolution,
      aspectRatio,
      s3OutputUri,
    });

    return generateBedrockVideo(
      this,
      {
        label: 'Luma Ray',
        modelInput,
        s3OutputUri,
        pollIntervalMs: config.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS,
        maxPollTimeMs: config.maxPollTimeMs || DEFAULT_MAX_POLL_TIME_MS,
        prompt,
        startTime,
        downloadFromS3: config.downloadFromS3,
        describe: () => ({
          duration: duration === '9s' ? 9 : 5,
          dimensions: this.getVideoDimensions(aspectRatio, resolution),
          metadata: { duration, resolution, aspectRatio, loop: config.loop },
        }),
      },
      context,
      options,
    );
  }
}

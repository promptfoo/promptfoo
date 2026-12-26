/**
 * ElevenLabs Speech-to-Text (STT) Provider
 *
 * Transcribes audio files with support for:
 * - Multiple audio formats (MP3, WAV, FLAC, etc.)
 * - Speaker diarization (multi-speaker identification)
 * - Word Error Rate (WER) calculation for accuracy testing
 * - Language detection and specification
 */

import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';

import { getCache, isCacheEnabled } from '../../../cache';
import logger from '../../../logger';
import { resolveAudioPath } from '../audioPath';
import { getElevenLabsApiKey } from '../auth';
import { ElevenLabsClient } from '../client';
import { CostTracker } from '../cost-tracker';
import { calculateWER } from './wer';

import type { EnvOverrides } from '../../../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  ProviderOptions,
  ProviderResponse,
} from '../../../types/providers';
import type { ElevenLabsSTTConfig, STTResponse, WERResult } from './types';

/**
 * ElevenLabs STT Provider Implementation
 */
export class ElevenLabsSTTProvider implements ApiProvider {
  private client: ElevenLabsClient;
  private costTracker: CostTracker;
  private env?: EnvOverrides;
  config: ElevenLabsSTTConfig;

  constructor(
    private modelName: string,
    private options: ProviderOptions = {},
  ) {
    const config = options.config as ElevenLabsSTTConfig;
    this.env = options.env;

    this.config = {
      modelId: config?.modelId || 'scribe_v2',
      language: config?.language,
      diarization: config?.diarization || false,
      maxSpeakers: config?.maxSpeakers,
      audioFile: config?.audioFile,
      audioFormat: config?.audioFormat,
      referenceText: config?.referenceText,
      calculateWER: config?.calculateWER || false,
      basePath: config?.basePath,
      cache: config?.cache,
      cacheTTL: config?.cacheTTL,
      baseUrl: config?.baseUrl || 'https://api.elevenlabs.io/v1',
      timeout: config?.timeout || 120000,
      retries: config?.retries ?? 3,
      label: options.label || config?.label,
      apiKey: config?.apiKey,
      apiKeyEnvar: config?.apiKeyEnvar,
    };

    const apiKey = this.getApiKey();
    this.client = new ElevenLabsClient({
      apiKey,
      baseUrl: this.config.baseUrl,
      timeout: this.config.timeout,
      retries: this.config.retries,
    });

    this.costTracker = new CostTracker();
  }

  id(): string {
    return this.config.label || `elevenlabs:stt:${this.config.modelId}`;
  }

  toString(): string {
    const parts = [`[ElevenLabs STT Provider] ${this.config.modelId}`];
    if (this.config.diarization) {
      parts.push('(diarization enabled)');
    }
    return parts.join(' ');
  }

  /**
   * Get API key from config or environment
   * Priority: config.apiKey > apiKeyEnvar in env > apiKeyEnvar in process.env > ELEVENLABS_API_KEY in env > ELEVENLABS_API_KEY in process.env
   */
  private getApiKey(): string {
    const apiKey = getElevenLabsApiKey(this, () => this.env) || '';

    if (!apiKey) {
      throw new Error(
        'ElevenLabs API key not found. Set ELEVENLABS_API_KEY environment variable or provide apiKey in config.',
      );
    }

    return apiKey;
  }

  /**
   * Main API call method
   */
  async callApi(prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    const startTime = Date.now();

    try {
      // Determine audio file path
      const inputPath = this.selectAudioFile(prompt, context);
      if (!inputPath) {
        throw new Error(
          'No audio file specified. Provide audioFile in config or pass file path as prompt.',
        );
      }

      const audioFilePath = resolveAudioPath(inputPath, this.config.basePath);

      // Capture the file identity before upload. The path may point at a new
      // recording by the time the service returns a transcript.
      let cacheKey: string | undefined;
      if (this.config.cache !== false && isCacheEnabled()) {
        try {
          cacheKey = await this.getCacheKey(audioFilePath);
          const cache = await getCache();
          const cached = await cache.get(cacheKey);
          if (cached) {
            logger.debug('[ElevenLabs STT] Cache hit', { audioFilePath });
            return { ...cached, cached: true };
          }
        } catch (error) {
          logger.warn('[ElevenLabs STT] Cache retrieval failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // Read audio file
      const audioBuffer = await this.readAudioFile(audioFilePath);
      const audioMetadata = this.getAudioMetadata(audioFilePath, audioBuffer);

      logger.debug('[ElevenLabs STT] Transcribing audio', {
        audioFilePath,
        format: audioMetadata.format,
        size: audioMetadata.size_bytes,
        diarization: this.config.diarization,
      });

      // Call STT API
      const sttResponse = await this.transcribeAudio(
        audioBuffer,
        path.basename(audioFilePath),
        audioMetadata.format,
      );

      // Calculate WER if reference text provided
      let werResult: WERResult | undefined;
      if (this.config.calculateWER && this.config.referenceText) {
        werResult = calculateWER(this.config.referenceText, sttResponse.text);
        logger.debug('[ElevenLabs STT] WER calculated', {
          wer: werResult.wer,
          correct: werResult.correct,
          total: werResult.totalWords,
        });
      }

      // Compatible endpoints may provide duration; native responses can omit it.
      const durationMs = sttResponse.duration_ms;
      const cost =
        typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
          ? this.costTracker.trackSTT(durationMs / 1000, {
              diarization: this.config.diarization,
            })
          : undefined;

      const response: ProviderResponse = {
        output: sttResponse.text,
        metadata: {
          transcription: sttResponse,
          audio: audioMetadata,
          wer: werResult,
          latency: Date.now() - startTime,
          model: this.config.modelId,
        },
        ...(cost === undefined ? {} : { cost }),
        cached: false,
      };

      // Cache the response
      if (cacheKey && isCacheEnabled()) {
        await this.cacheResponse(cacheKey, response);
      }

      return response;
    } catch (error) {
      logger.error('[ElevenLabs STT] Transcription failed', {
        error: error instanceof Error ? error.message : String(error),
        audioFile: this.config.audioFile,
      });

      return {
        error: error instanceof Error ? error.message : String(error),
        metadata: {
          latency: Date.now() - startTime,
        },
      };
    }
  }

  /**
   * Resolve audio file path from prompt or config
   */
  private selectAudioFile(prompt: string, context?: CallApiContextParams): string | undefined {
    // Priority: prompt (if it's a file path) > config.audioFile > vars.audioFile
    if (prompt && /\.(mp3|mp4|mpeg|mpga|wav|flac|m4a|ogg|opus|webm)$/i.test(prompt)) {
      return prompt;
    }

    if (this.config.audioFile) {
      return this.config.audioFile;
    }

    const audioFile = context?.vars?.audioFile;
    return typeof audioFile === 'string' ? audioFile : undefined;
  }

  /**
   * Read audio file from disk
   */
  private async readAudioFile(filePath: string): Promise<Buffer> {
    try {
      return await fs.readFile(filePath);
    } catch (error) {
      throw new Error(
        `Failed to read audio file: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Get audio file metadata
   */
  private getAudioMetadata(
    filePath: string,
    buffer: Buffer,
  ): { format: string; size_bytes: number } {
    const ext = path.extname(filePath).toLowerCase().slice(1);
    const format = this.config.audioFormat || ext || 'mp3';

    return {
      format,
      size_bytes: buffer.length,
    };
  }

  /**
   * Call ElevenLabs STT API
   */
  private async transcribeAudio(
    audioBuffer: Buffer,
    fileName: string,
    _format: string,
  ): Promise<STTResponse> {
    const endpoint = '/speech-to-text';

    const additionalFields: Record<string, any> = {
      model_id: this.config.modelId,
    };

    if (this.config.language) {
      additionalFields.language_code = this.config.language;
    }

    if (this.config.diarization) {
      additionalFields.diarize = true;
      if (this.config.maxSpeakers) {
        additionalFields.num_speakers = this.config.maxSpeakers;
      }
    }

    const response = await this.client.upload<STTResponse>(
      endpoint,
      audioBuffer,
      fileName,
      additionalFields,
    );

    return response;
  }

  /**
   * Generate cache key for audio file
   */
  private async getCacheKey(audioFilePath: string): Promise<string> {
    const configHash = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          // Invalidate full responses cached with stale WER or unknown duration costs.
          requestVersion: 3,
          modelId: this.config.modelId,
          language: this.config.language,
          diarization: this.config.diarization,
          maxSpeakers: this.config.maxSpeakers,
          calculateWER: this.config.calculateWER,
          referenceText: this.config.referenceText,
        }),
      )
      .digest('hex')
      .slice(0, 16);

    // Include file modification time in cache key
    const stats = await fs.stat(audioFilePath);
    const mtime = stats.mtime.getTime();

    // Old entries for non-normalized paths could describe a different file:
    // stat used the literal path but readFile used path.resolve().
    const suffix = path.normalize(audioFilePath) === audioFilePath ? '' : ':literal';
    const fileHash = crypto
      .createHash('sha256')
      .update(`${audioFilePath}:${mtime}${suffix}`)
      .digest('hex')
      .slice(0, 16);

    return `elevenlabs:stt:${configHash}:${fileHash}`;
  }

  /**
   * Cache response
   */
  private async cacheResponse(cacheKey: string, response: ProviderResponse): Promise<void> {
    try {
      const cache = await getCache();
      const ttlMs = this.config.cacheTTL ? this.config.cacheTTL * 1000 : undefined;
      await cache.set(cacheKey, response, ttlMs);

      logger.debug('[ElevenLabs STT] Response cached');
    } catch (error) {
      logger.warn('[ElevenLabs STT] Cache storage failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

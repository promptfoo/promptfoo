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
import { shouldBustProviderCache } from '../../shared';
import { getElevenLabsApiKey } from '../auth';
import { ElevenLabsClient } from '../client';
import { transcriptionCost } from '../pricing';
import { calculateWER } from './wer';

import type { EnvOverrides } from '../../../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  ProviderOptions,
  ProviderResponse,
} from '../../../types/providers';
import type { ElevenLabsSTTConfig, STTResponse, WERResult } from './types';

type CachedTranscript = { transcription: STTResponse; latency: number };

interface STTCallContext {
  originalProvider?: string;
  vars?: Record<string, any>;
}

/**
 * ElevenLabs STT Provider Implementation
 */
export class ElevenLabsSTTProvider implements ApiProvider {
  private client: ElevenLabsClient;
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
      cache: config?.cache,
      cacheTTL: config?.cacheTTL,
      baseUrl: config?.baseUrl,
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
      const audioFilePath = this.resolveAudioFilePath(prompt, context);

      if (!audioFilePath) {
        throw new Error(
          'No audio file specified. Provide audioFile in config or pass file path as prompt.',
        );
      }

      // Like TTS, bypass the shared cache for custom gateways.
      const useCache =
        !this.config.baseUrl &&
        this.config.cache !== false &&
        !shouldBustProviderCache(context) &&
        isCacheEnabled();
      const audioBuffer = await this.readAudioFile(audioFilePath);
      const {
        transcription: sttResponse,
        latency,
        cached,
      } = await this.transcribeAudio(audioBuffer, path.basename(audioFilePath), useCache);
      const cost = transcriptionCost(this.config.modelId, sttResponse);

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

      return {
        output: sttResponse.text,
        metadata: {
          transcription: sttResponse,
          audio: this.getAudioMetadata(audioFilePath, audioBuffer),
          wer: werResult,
          latency,
          model: this.config.modelId,
        },
        ...(cost === undefined ? {} : { cost }),
        cached,
      };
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
  private resolveAudioFilePath(prompt: string, context?: CallApiContextParams): string | undefined {
    // Priority: prompt (if it's a file path) > config.audioFile > vars.audioFile
    if (prompt && /\.(mp3|mp4|mpeg|mpga|wav|flac|m4a|ogg|opus|webm)$/i.test(prompt)) {
      return prompt;
    }

    if (this.config.audioFile) {
      return this.config.audioFile;
    }

    const sttContext = context as STTCallContext | undefined;
    if (sttContext?.vars?.audioFile) {
      return sttContext.vars.audioFile as string;
    }

    return undefined;
  }

  /**
   * Read audio file from disk
   */
  private async readAudioFile(filePath: string): Promise<Buffer> {
    try {
      const resolvedPath = path.resolve(filePath);
      return await fs.readFile(resolvedPath);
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

  private async transcribeAudio(audio: Buffer, fileName: string, useCache: boolean) {
    const { modelId, language, diarization, maxSpeakers } = this.config;
    const fields = {
      model_id: modelId,
      language_code: language || undefined,
      diarize: diarization || undefined,
      num_speakers: (diarization && maxSpeakers) || undefined,
    };
    let key: string | undefined;
    if (useCache) {
      // Hash the exact upload. Files can change while a request is in flight.
      const hash = crypto
        .createHash('sha256')
        .update(JSON.stringify({ fileName, fields }))
        .update(audio)
        .digest('hex');
      key = `elevenlabs:stt:${hash}`;
      const hit = await this.getCachedTranscript(key);
      if (typeof hit?.transcription?.text === 'string') {
        return { ...hit, cached: true };
      }
    }

    const start = Date.now();
    const transcription = await this.client.upload<STTResponse>(
      '/speech-to-text',
      audio,
      fileName,
      fields,
    );
    if (typeof transcription?.text !== 'string') {
      throw new Error('ElevenLabs returned an invalid transcript');
    }
    const entry = { transcription, latency: Date.now() - start };
    if (key) {
      await this.cacheTranscript(key, entry);
    }
    return { ...entry, cached: false };
  }

  private async getCachedTranscript(key: string): Promise<CachedTranscript | undefined> {
    try {
      return await getCache().get<CachedTranscript>(key);
    } catch (error) {
      logger.warn('[ElevenLabs STT] Cache retrieval failed', { error });
    }
  }

  private async cacheTranscript(key: string, entry: CachedTranscript): Promise<void> {
    try {
      const ttlMs = this.config.cacheTTL ? this.config.cacheTTL * 1000 : undefined;
      await getCache().set(key, entry, ttlMs);
    } catch (error) {
      logger.warn('[ElevenLabs STT] Cache storage failed', { error });
    }
  }
}

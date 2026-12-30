/**
 * ElevenLabs Audio Isolation Provider
 *
 * Extracts clean speech from audio with background noise
 */

import { promises as fs } from 'fs';
import path from 'path';

import logger from '../../../logger';
import {
  ElevenLabsProvider,
  type ElevenLabsProviderOptions,
  getElevenLabsBaseConfig,
} from '../client';
import { CostTracker } from '../cost-tracker';
import { encodeAudio } from '../tts/audio';

import type { ApiProvider, CallApiContextParams, ProviderResponse } from '../../../types';
import type { AudioIsolationConfig } from './types';

/**
 * Provider for audio isolation (noise removal)
 *
 * Usage:
 * - Remove background noise from audio
 * - Extract clean speech for further processing
 * - Improve audio quality for STT
 */
export class ElevenLabsIsolationProvider
  extends ElevenLabsProvider<AudioIsolationConfig>
  implements ApiProvider
{
  private costTracker: CostTracker;

  constructor(_modelName: string, options: ElevenLabsProviderOptions<AudioIsolationConfig> = {}) {
    const { env, config } = options;
    super(
      'Audio Isolation',
      {
        ...getElevenLabsBaseConfig(config),
        outputFormat: config?.outputFormat,
        label: options.label || config?.label || options.id,
      },
      env,
    );

    this.costTracker = new CostTracker();
  }

  id(): string {
    return this.config.label || 'elevenlabs:isolation';
  }

  toString(): string {
    return '[ElevenLabs Audio Isolation Provider]';
  }

  async callApi(prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    const startTime = Date.now();

    // Parse audio file path from prompt or context
    const audioFileVar = context?.vars?.audioFile;
    const audioFile = typeof audioFileVar === 'string' ? audioFileVar : prompt.trim();

    if (!audioFile || audioFile.length === 0) {
      return {
        error: 'Audio file path is required. Provide it via prompt or context.vars.audioFile',
      };
    }

    logger.debug('[ElevenLabs Isolation] Isolating audio', {
      audioFile,
    });

    try {
      // Read audio file
      const audioBuffer = await fs.readFile(audioFile);
      const filename = path.basename(audioFile) || 'audio.mp3';

      logger.debug('[ElevenLabs Isolation] Uploading audio for isolation', {
        filename,
        sizeBytes: audioBuffer.length,
      });

      // Upload and process
      const response = await this.client.upload<ArrayBuffer>(
        '/audio-isolation',
        audioBuffer,
        filename,
        {},
        'audio', // Audio Isolation API expects 'audio' field
      );

      const latency = Date.now() - startTime;

      // Encode isolated audio
      const isolatedBuffer = Buffer.from(response);
      const isolatedAudio = await encodeAudio(
        isolatedBuffer,
        this.config.outputFormat || 'mp3_44100_128',
      );

      logger.debug('[ElevenLabs Isolation] Audio isolated successfully', {
        originalSize: audioBuffer.length,
        isolatedSize: isolatedAudio.sizeBytes,
        latency,
      });

      // Track cost (roughly based on audio duration)
      // Estimate duration from file size (rough approximation)
      const estimatedDurationSeconds = audioBuffer.length / 32000; // ~32KB per second for typical MP3
      const cost = this.costTracker.trackSTT(estimatedDurationSeconds, {
        operation: 'audio_isolation',
      });

      return {
        output: `Audio isolated successfully from ${filename}`,
        audio: isolatedAudio,
        metadata: {
          sourceFile: audioFile,
          originalSizeBytes: audioBuffer.length,
          isolatedSizeBytes: isolatedAudio.sizeBytes,
          format: isolatedAudio.format,
          latency,
        },
        cost,
      };
    } catch (error) {
      logger.error('[ElevenLabs Isolation] Failed to isolate audio', {
        audioFile,
        error: error instanceof Error ? error.message : String(error),
      });

      return {
        error: `Failed to isolate audio: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}

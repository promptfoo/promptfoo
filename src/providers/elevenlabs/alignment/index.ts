/**
 * ElevenLabs Forced Alignment Provider
 *
 * Time-aligns transcripts to audio for subtitle generation
 */

import { promises as fs } from 'fs';
import path from 'path';

import logger from '../../../logger';
import {
  ElevenLabsProvider,
  type ElevenLabsProviderOptions,
  getElevenLabsBaseConfig,
} from '../client';

import type { ApiProvider, CallApiContextParams, ProviderResponse } from '../../../types';
import type { AlignmentResponse, ForcedAlignmentConfig } from './types';

/**
 * Provider for forced alignment (subtitle generation)
 *
 * Usage:
 * - Generate word-level timestamps for audio
 * - Create subtitles (SRT, VTT formats)
 * - Sync translations to original audio timing
 * - Karaoke-style text highlighting
 */
export class ElevenLabsAlignmentProvider
  extends ElevenLabsProvider<ForcedAlignmentConfig>
  implements ApiProvider
{
  constructor(_modelName: string, options: ElevenLabsProviderOptions<ForcedAlignmentConfig> = {}) {
    const { env, config } = options;
    super(
      'Forced Alignment',
      {
        ...getElevenLabsBaseConfig(config),
        label: options.label || config?.label || options.id,
      },
      env,
    );
  }

  id(): string {
    return this.config.label || 'elevenlabs:alignment';
  }

  toString(): string {
    return '[ElevenLabs Forced Alignment Provider]';
  }

  async callApi(prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    const startTime = Date.now();

    // Parse inputs - need both audio file and transcript
    const audioFileVar = context?.vars?.audioFile;
    const audioFile = typeof audioFileVar === 'string' ? audioFileVar : undefined;
    const transcriptVar = context?.vars?.transcript;
    const transcript = typeof transcriptVar === 'string' ? transcriptVar : prompt.trim();

    if (!audioFile) {
      return {
        error: 'Audio file path is required. Provide it via context.vars.audioFile',
      };
    }

    if (!transcript || transcript.length === 0) {
      return {
        error: 'Transcript is required. Provide it via prompt or context.vars.transcript',
      };
    }

    logger.debug('[ElevenLabs Alignment] Aligning transcript to audio', {
      audioFile,
      transcriptLength: transcript.length,
    });

    try {
      const audioBuffer = await fs.readFile(audioFile);
      const response = await this.client.upload<AlignmentResponse>(
        '/forced-alignment',
        audioBuffer,
        path.basename(audioFile) || 'audio.mp3',
        {
          text: transcript,
          include_character_alignments: context?.vars?.includeCharacterAlignments || false,
        },
      );

      const latency = Date.now() - startTime;

      // Format alignment data
      const output = this.formatAlignmentOutput(
        response,
        context?.vars?.format as string | object | undefined,
      );

      logger.debug('[ElevenLabs Alignment] Alignment completed successfully', {
        wordCount: response.words.length,
        duration: response.duration_seconds,
        latency,
      });

      return {
        output,
        metadata: {
          sourceFile: audioFile,
          wordCount: response.words.length,
          characterCount: response.characters?.length || 0,
          durationSeconds: response.duration_seconds,
          latency,
        },
      };
    } catch (error) {
      logger.error('[ElevenLabs Alignment] Failed to align audio', {
        audioFile,
        error: error instanceof Error ? error.message : String(error),
      });

      return {
        error: `Failed to align audio: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Format alignment output based on requested format
   */
  private formatAlignmentOutput(response: AlignmentResponse, format?: string | object): string {
    const formatStr = typeof format === 'string' ? format.toLowerCase() : undefined;
    if (formatStr !== 'srt' && formatStr !== 'vtt') {
      return JSON.stringify(response, null, 2);
    }

    const vtt = formatStr === 'vtt';
    const lines = vtt ? ['WEBVTT', ''] : [];
    let subtitleNumber = 1;

    for (let i = 0; i < response.words.length; i++) {
      const word = response.words[i];
      const nextWord = response.words[i + 1];

      // Group words into subtitle chunks (max 10 words or 2 seconds)
      const chunkWords: (typeof word)[] = [word];
      let j = i + 1;

      while (
        j < response.words.length &&
        chunkWords.length < 10 &&
        response.words[j].start - word.start < 2.0
      ) {
        chunkWords.push(response.words[j]);
        j++;
      }

      // Format timestamp
      const start = this.formatSRTTimestamp(word.start);
      const end = this.formatSRTTimestamp(
        nextWord ? nextWord.start : chunkWords[chunkWords.length - 1].end,
      );

      const timing = `${start} --> ${end}`;
      const text = chunkWords
        .map((w) => w.text.trim())
        .filter((t) => t)
        .join(' ');

      if (vtt) {
        // Keep spoken text literal, including WebVTT markup and character references.
        const cueText = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        lines.push(timing.replace(/,/g, '.'), cueText, '');
      } else {
        lines.push(String(subtitleNumber++), timing, text, '');
      }
      i = j - 1;
    }

    return lines.join('\n');
  }

  /**
   * Format timestamp for SRT format (HH:MM:SS,mmm)
   */
  private formatSRTTimestamp(seconds: number): string {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    const millis = Math.floor((seconds % 1) * 1000);

    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
  }
}

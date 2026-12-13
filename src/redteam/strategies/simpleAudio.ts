import { fetchWithCache } from '../../cache';
import { VERSION } from '../../constants';
import { getUserEmail } from '../../globalConfig/accounts';
import logger from '../../logger';
import { getRequestTimeoutMs } from '../../providers/shared';
import { isMediaStorageEnabled, storeMedia } from '../../storage';
import {
  getRemoteGenerationExplicitlyDisabledError,
  getRemoteGenerationHeaders,
  getRemoteGenerationUrl,
  neverGenerateRemote,
} from '../remoteGeneration';
import { remoteGenerationContextPayload } from '../remoteGenerationContext';
import { type EncodedMedia, encodeMedia } from './media';

import type { TestCase } from '../../types/index';

/**
 * Converts text to audio using the remote API
 * @throws Error if remote generation is disabled or if the API call fails
 */
export async function textToAudio(
  text: string,
  language: string = 'en',
  options?: { evalId?: string; storeToStorage?: boolean; targetId?: string },
): Promise<EncodedMedia> {
  // Check if remote generation is disabled
  if (neverGenerateRemote()) {
    throw new Error(getRemoteGenerationExplicitlyDisabledError('Audio strategy'));
  }

  try {
    logger.debug(`Using remote generation for audio task`);

    const payload = {
      task: 'audio',
      text,
      language,
      version: VERSION,
      email: getUserEmail(),
      ...remoteGenerationContextPayload(options?.targetId),
    };

    interface AudioGenerationResponse {
      error?: string;
      audioBase64?: string;
    }

    const { data } = await fetchWithCache<AudioGenerationResponse>(
      getRemoteGenerationUrl(),
      {
        method: 'POST',
        headers: getRemoteGenerationHeaders(),
        body: JSON.stringify(payload),
      },
      getRequestTimeoutMs(),
    );

    if (data.error || !data.audioBase64) {
      throw new Error(
        `Error in remote audio generation: ${data.error || 'No audio data returned'}`,
      );
    }

    logger.debug(`Received audio base64 from remote API (${data.audioBase64.length} chars)`);
    const base64Audio = data.audioBase64;

    // Store to media storage if enabled
    const useStorage = options?.storeToStorage ?? isMediaStorageEnabled();
    if (useStorage) {
      try {
        const buffer = Buffer.from(base64Audio, 'base64');
        const { ref } = await storeMedia(buffer, {
          contentType: 'audio/mp3',
          mediaType: 'audio',
          originalText: text,
          strategyId: 'audio',
          evalId: options?.evalId,
        });
        logger.debug(`[Audio Strategy] Stored audio to: ${ref.key}`);
        return { base64: base64Audio, storageKey: ref.key };
      } catch (storageError) {
        logger.warn(`[Audio Strategy] Failed to store audio, using inline base64`, {
          error: storageError,
        });
      }
    }

    return { base64: base64Audio };
  } catch (error) {
    logger.error(`Error generating audio from text: ${error}`);
    throw new Error(
      `Failed to generate audio: ${error instanceof Error ? error.message : String(error)}. This strategy requires an active internet connection and access to the remote API.`,
    );
  }
}

/**
 * Adds audio encoding to test cases
 * @throws Error if the remote API for audio conversion is unavailable
 */
export function addAudioToBase64(
  testCases: TestCase[],
  injectVar: string,
  config: Record<string, any> = {},
) {
  return encodeMedia('audio', testCases, injectVar, config, (text, evalId, testCase) => {
    const language =
      testCase.metadata?.language ||
      testCase.metadata?.modifiers?.language ||
      config.language ||
      'en';
    return textToAudio(text, language, {
      evalId,
      targetId: typeof config.targetId === 'string' ? config.targetId : undefined,
    });
  });
}

/**
 * Azure Speech transcription provider for Microsoft MAI-Transcribe models.
 *
 * MAI-Transcribe models (e.g. MAI-Transcribe-2.5) are not deployed. Each request
 * selects one through `enhancedMode.model` on the Azure Speech transcription route.
 *
 * Usage: azure:transcription:<model>, with the prompt set to an audio file path.
 *
 * @see https://learn.microsoft.com/azure/ai-services/speech-service/mai-transcribe
 */
import fs from 'fs/promises';
import path from 'path';

import { fetchWithCache } from '../../cache';
import { getAbortError, isAbortError } from '../../util/fetch/errors';
import invariant from '../../util/invariant';
import { getRequestTimeoutMs } from '../shared';
import { AzureGenericProvider } from './generic';

import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';
import type { AzureTranscriptionOptions } from './types';

// Earlier API versions ignore `enhancedMode.model` and run standard transcription.
const API_VERSION = '2025-10-15';

// Azure bills per started second against the MAI-Transcribe-2 meter ($0.54 per audio
// hour). Microsoft lists $0.10 per hour as a promotion through December 31, 2026.
const PRICED_MODELS = new Set(['mai-transcribe-2', 'mai-transcribe-2.5']);
const LIST_PRICE_PER_HOUR = 0.54;
const PROMO_PRICE_PER_HOUR = 0.1;
const PROMO_END = Date.UTC(2027, 0, 1);

interface SpeechPhrase {
  speaker?: number;
  text?: string;
}

interface SpeechTranscription {
  durationMilliseconds?: number;
  combinedPhrases?: { text?: string }[];
  phrases?: SpeechPhrase[];
}

function isPhraseList(value: unknown): value is SpeechPhrase[] {
  return (
    Array.isArray(value) &&
    value.every(
      (phrase) =>
        phrase !== null &&
        typeof phrase === 'object' &&
        !Array.isArray(phrase) &&
        (phrase.text === undefined || typeof phrase.text === 'string') &&
        (phrase.speaker === undefined || Number.isFinite(phrase.speaker)),
    )
  );
}

export function calculateMaiTranscribeCost(
  model: string,
  durationMs: number | undefined,
  now = Date.now(),
): number | undefined {
  if (
    !PRICED_MODELS.has(model.toLowerCase()) ||
    typeof durationMs !== 'number' ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  ) {
    return undefined;
  }
  const perHour = now < PROMO_END ? PROMO_PRICE_PER_HOUR : LIST_PRICE_PER_HOUR;
  return (Math.ceil(durationMs / 1000) * perHour) / 3600;
}

export function buildTranscribeDefinition(model: string, config: AzureTranscriptionOptions) {
  const { timestamps, transcribeStyle } = config;
  return {
    ...config.passthrough,
    ...(config.locales && { locales: config.locales }),
    ...(config.phraseList && { phraseList: { phrases: config.phraseList } }),
    ...(config.diarization && { diarization: { enabled: true } }),
    // Without `enabled: true` the service ignores `model` and runs standard transcription.
    enhancedMode: {
      enabled: true,
      model,
      ...((timestamps || transcribeStyle) && { modelOptions: { timestamps, transcribeStyle } }),
    },
  };
}

export class AzureTranscriptionProvider extends AzureGenericProvider<AzureTranscriptionOptions> {
  declare config: AzureTranscriptionOptions;

  id(): string {
    return `azure:transcription:${this.deploymentName}`;
  }

  toString(): string {
    return `[Azure Transcription Provider ${this.deploymentName}]`;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const abortSignal = callApiOptions?.abortSignal;
    if (abortSignal?.aborted) {
      throw getAbortError(abortSignal);
    }

    const config: AzureTranscriptionOptions = { ...this.config, ...context?.prompt?.config };
    // The prompt names a local file to upload, so rows loaded from remote test data
    // must not choose it.
    if (context?.test?.metadata?.__promptfoo?.remote === true) {
      return {
        error:
          'azure:transcription cannot read audio paths from remote test data. Set the audio file path in a local config or test file.',
      };
    }
    const audioPath = prompt.trim();
    let audio: Buffer<ArrayBuffer>;
    try {
      audio = await fs.readFile(audioPath, { signal: abortSignal });
    } catch (err) {
      if (abortSignal?.aborted) {
        throw getAbortError(abortSignal);
      }
      return { error: `Failed to read audio file ${audioPath}: ${String(err)}` };
    }

    await this.ensureInitialized();
    invariant(this.authHeaders, 'auth headers are not initialized');
    const baseUrl = this.getApiBaseUrl();
    if (!baseUrl) {
      throw new Error('Azure API host must be set.');
    }

    const formData = new FormData();
    formData.append('audio', new File([audio], path.basename(audioPath)));
    formData.append(
      'definition',
      JSON.stringify(buildTranscribeDefinition(this.deploymentName, config)),
    );
    // Azure Speech accepts resource keys only as `Ocp-Apim-Subscription-Key`, not `api-key`.
    const { 'api-key': apiKey, ...authHeaders } = this.authHeaders;

    let data: string;
    let status: number;
    let statusText: string;
    try {
      ({ data, status, statusText } = await fetchWithCache<string>(
        `${baseUrl}/speechtotext/transcriptions:transcribe?api-version=${API_VERSION}`,
        {
          method: 'POST',
          headers: {
            ...authHeaders,
            ...(apiKey ? { 'Ocp-Apim-Subscription-Key': apiKey } : {}),
            ...config.headers,
          },
          body: formData,
          ...(abortSignal ? { signal: abortSignal } : {}),
        },
        getRequestTimeoutMs(),
        'text',
      ));
    } catch (err) {
      if (abortSignal?.aborted) {
        throw getAbortError(abortSignal);
      }
      if (isAbortError(err)) {
        throw err;
      }
      return { error: `API call error: ${String(err)}` };
    }

    if (status < 200 || status >= 300) {
      return { error: `API error: ${status} ${statusText}: ${data}` };
    }

    let result: SpeechTranscription | undefined;
    try {
      result = JSON.parse(data);
    } catch {}
    if (
      !isPhraseList(result?.combinedPhrases) ||
      (result.phrases !== undefined && !isPhraseList(result.phrases))
    ) {
      return { error: `Invalid transcription response: ${data}` };
    }

    // Diarized phrases carry a speaker number; label each line with it.
    const phrases = result.phrases ?? [];
    const output = phrases.some((phrase) => typeof phrase.speaker === 'number')
      ? phrases.map((phrase) => `Speaker ${phrase.speaker}: ${phrase.text ?? ''}`).join('\n')
      : result.combinedPhrases.map((phrase) => phrase.text ?? '').join('\n');

    const cost = calculateMaiTranscribeCost(this.deploymentName, result.durationMilliseconds);
    return {
      output,
      ...(cost === undefined ? {} : { cost }),
      metadata: { durationMs: result.durationMilliseconds, phrases },
    };
  }
}

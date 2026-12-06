/**
 * Azure Speech transcription provider for Microsoft MAI-Transcribe models.
 *
 * MAI-Transcribe models (e.g. MAI-Transcribe-2.5, MAI-Transcribe-2) are not
 * deployed like Foundry chat or image models. They are selected per request
 * through `enhancedMode.model` on the Azure Speech transcription route, which
 * any Speech-capable resource endpoint serves.
 *
 * Usage: azure:transcription:<model>, with the prompt set to an audio file path.
 *
 * Environment variables:
 * - AZURE_API_KEY or AZURE_OPENAI_API_KEY (sent as `Ocp-Apim-Subscription-Key`),
 *   or Entra ID via AZURE_CLIENT_ID / AZURE_CLIENT_SECRET / AZURE_TENANT_ID or `az login`
 * - AZURE_API_HOST / AZURE_API_BASE_URL (the resource endpoint)
 *
 * @see https://learn.microsoft.com/azure/ai-services/speech-service/mai-transcribe
 */
import { createHash } from 'crypto';
import fs from 'fs/promises';
import path from 'path';

import { fetchWithCache } from '../../cache';
import logger from '../../logger';
import { getAbortError, isAbortError } from '../../util/fetch/errors';
import invariant from '../../util/invariant';
import { getRequestTimeoutMs, withResponseCacheMetadata } from '../shared';
import {
  AZURE_SPEECH_TRANSCRIBE_API_PATH,
  DEFAULT_AZURE_SPEECH_TRANSCRIBE_API_VERSION,
} from './defaults';
import { AzureGenericProvider } from './generic';

import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';
import type { AzureProviderOptions, AzureTranscriptionOptions } from './types';

interface MaiTranscribePrice {
  /** USD per hour of audio. */
  perHour: number;
  promotional?: { perHour: number; expiresAt: number };
}

// Both models bill against the MAI-Transcribe-2 Azure Speech meter ($0.54 per audio
// hour in the Azure Retail Prices API). Microsoft lists $0.10 per hour as a
// limited-time promotion through December 31, 2026. Azure bills in one-second
// increments.
const MAI_TRANSCRIBE_2_PRICE: MaiTranscribePrice = {
  perHour: 0.54,
  promotional: { perHour: 0.1, expiresAt: Date.UTC(2027, 0, 1) },
};

const MAI_TRANSCRIBE_PRICES: Record<string, MaiTranscribePrice> = {
  'mai-transcribe-2': MAI_TRANSCRIBE_2_PRICE,
  'mai-transcribe-2.5': MAI_TRANSCRIBE_2_PRICE,
};

const AUDIO_CONTENT_TYPES: Record<string, string> = {
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
};

const MAX_ERROR_BODY_LENGTH = 2000;

interface SpeechPhrase {
  text?: string;
  offsetMilliseconds?: number;
  durationMilliseconds?: number;
  speaker?: number;
  locale?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * Estimate the cost of a MAI-Transcribe request from the audio duration. Returns
 * undefined for models without a published price.
 */
export function calculateMaiTranscribeCost(
  model: string,
  durationMs: number | undefined,
  now: number = Date.now(),
): number | undefined {
  const price = MAI_TRANSCRIBE_PRICES[model.toLowerCase()];
  if (!price || typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return undefined;
  }
  const perHour =
    price.promotional && now < price.promotional.expiresAt
      ? price.promotional.perHour
      : price.perHour;
  return (Math.ceil(durationMs / 1000) * perHour) / 3600;
}

/**
 * Build the JSON `definition` form field. Explicit options take precedence over
 * `passthrough`, and the MAI model selection always comes from the provider ID.
 */
export function buildTranscribeDefinition(
  model: string,
  config: AzureTranscriptionOptions,
): Record<string, unknown> {
  const passthrough = isRecord(config.passthrough) ? config.passthrough : {};
  const passthroughEnhancedMode = isRecord(passthrough.enhancedMode)
    ? passthrough.enhancedMode
    : {};
  const modelOptions = {
    ...(isRecord(passthroughEnhancedMode.modelOptions) ? passthroughEnhancedMode.modelOptions : {}),
    ...(config.timestamps === undefined ? {} : { timestamps: config.timestamps }),
    ...(config.transcribeStyle === undefined ? {} : { transcribeStyle: config.transcribeStyle }),
  };
  const diarization =
    config.diarization === true
      ? { enabled: true }
      : isRecord(config.diarization)
        ? { enabled: true, ...config.diarization }
        : undefined;

  return {
    ...passthrough,
    ...(config.locales === undefined ? {} : { locales: config.locales }),
    ...(config.phraseList === undefined ? {} : { phraseList: { phrases: config.phraseList } }),
    ...(diarization ? { diarization } : {}),
    enhancedMode: {
      ...passthroughEnhancedMode,
      // Without `enabled: true` the service silently ignores `model` and runs
      // standard (non-MAI) transcription.
      enabled: true,
      model,
      ...(Object.keys(modelOptions).length > 0 ? { modelOptions } : {}),
    },
  };
}

/**
 * Build a multipart/form-data body with a content-derived boundary. Unlike
 * FormData, the bytes are deterministic, so fetchWithCache can cache the request.
 */
export function buildTranscribeMultipartBody(
  audio: Buffer,
  fileName: string,
  definition: string,
): { body: Buffer<ArrayBuffer>; contentType: string } {
  const digest = createHash('sha256').update(audio).update(definition).digest('hex').slice(0, 32);
  let boundary = `promptfoo-${digest}`;
  for (let suffix = 1; audio.includes(boundary) || definition.includes(boundary); suffix++) {
    boundary = `promptfoo-${digest}-${suffix}`;
  }

  const safeFileName = fileName.replace(/["\\\r\n]/g, '_') || 'audio';
  const audioContentType =
    AUDIO_CONTENT_TYPES[path.extname(fileName).toLowerCase()] ?? 'application/octet-stream';
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="audio"; filename="${safeFileName}"\r\n` +
        `Content-Type: ${audioContentType}\r\n\r\n`,
    ),
    audio,
    Buffer.from(
      `\r\n--${boundary}\r\n` +
        'Content-Disposition: form-data; name="definition"\r\n' +
        'Content-Type: application/json\r\n\r\n' +
        `${definition}\r\n--${boundary}--\r\n`,
    ),
  ]);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

/**
 * Summarize the Speech API's error bodies, which arrive as `{ error: { code, message } }`,
 * `{ code, message }`, RFC 9110 problem details, or plain text.
 */
export function formatSpeechApiError(data: unknown, responseText: string): string {
  const describe = (value: Record<string, unknown>) =>
    typeof value.message === 'string'
      ? `${typeof value.code === 'string' ? `${value.code}: ` : ''}${value.message}`
      : undefined;
  if (isRecord(data)) {
    const message =
      (isRecord(data.error) ? describe(data.error) : undefined) ??
      describe(data) ??
      (typeof data.title === 'string'
        ? `${data.title}${data.errors === undefined ? '' : ` ${JSON.stringify(data.errors)}`}`
        : undefined);
    if (message) {
      return message;
    }
  }
  return responseText.length > MAX_ERROR_BODY_LENGTH
    ? `${responseText.slice(0, MAX_ERROR_BODY_LENGTH)}...`
    : responseText;
}

function formatSeconds(milliseconds: number | undefined): string {
  return ((milliseconds ?? 0) / 1000).toFixed(2);
}

function formatDiarizedPhrase(phrase: SpeechPhrase): string {
  const start = phrase.offsetMilliseconds ?? 0;
  const end = start + (phrase.durationMilliseconds ?? 0);
  const speaker = typeof phrase.speaker === 'number' ? `Speaker ${phrase.speaker}` : 'Unknown';
  return `[${formatSeconds(start)}s - ${formatSeconds(end)}s] ${speaker}: ${phrase.text ?? ''}`;
}

/**
 * Turn a successful transcription body into the transcript, cost, and metadata.
 * Diarized responses become one speaker-labeled line per phrase.
 */
function parseTranscription(
  model: string,
  config: AzureTranscriptionOptions,
  data: Record<string, unknown>,
  headers: Record<string, string> | undefined,
): Pick<ProviderResponse, 'output' | 'cost' | 'metadata'> {
  const phrases = (Array.isArray(data.phrases) ? data.phrases : []).filter(
    isRecord,
  ) as SpeechPhrase[];
  const speakers = new Set(
    phrases.map((phrase) => phrase.speaker).filter((speaker) => typeof speaker === 'number'),
  );
  const output =
    speakers.size > 0
      ? phrases.map(formatDiarizedPhrase).join('\n')
      : (Array.isArray(data.combinedPhrases) ? data.combinedPhrases : [])
          .map((phrase) => (isRecord(phrase) && typeof phrase.text === 'string' ? phrase.text : ''))
          .join('\n');

  const durationMs =
    typeof data.durationMilliseconds === 'number' ? data.durationMilliseconds : undefined;
  const locales = [
    ...new Set(
      phrases.map((phrase) => phrase.locale).filter((locale) => typeof locale === 'string'),
    ),
  ];
  const servedModel = headers?.['ms-azure-ai-mai-model'];
  const includePhrases =
    config.timestamps === 'word' ||
    config.timestamps === 'segment' ||
    (config.diarization !== undefined && config.diarization !== false);
  const cost = calculateMaiTranscribeCost(model, durationMs);

  return {
    output,
    ...(cost === undefined ? {} : { cost }),
    metadata: {
      model,
      ...(servedModel ? { servedModel } : {}),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(locales.length > 0 ? { locales } : {}),
      ...(speakers.size > 0 ? { speakers: speakers.size } : {}),
      ...(includePhrases ? { phrases } : {}),
    },
  };
}

async function readAudioFile(
  audioPath: string,
  basePath: string | undefined,
): Promise<{ audio: Buffer; fileName: string } | { error: string }> {
  // Resolve like the other transcription providers (from the working directory), then
  // fall back to the config directory so examples work wherever the eval is started.
  const candidates =
    path.isAbsolute(audioPath) || !basePath
      ? [audioPath]
      : [audioPath, path.resolve(basePath, audioPath)];
  for (const candidate of candidates) {
    try {
      return { audio: await fs.readFile(candidate), fileName: path.basename(candidate) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return { error: `Failed to read audio file ${candidate}: ${String(err)}` };
      }
    }
  }
  return { error: `Audio file not found: ${audioPath}` };
}

function validateOptions(config: AzureTranscriptionOptions): string | undefined {
  if (config.locales !== undefined && !isStringArray(config.locales)) {
    return 'locales must be an array with one language code, such as [en].';
  }
  if (config.phraseList !== undefined && !isStringArray(config.phraseList)) {
    return 'phraseList must be an array of strings.';
  }
  if (
    config.diarization !== undefined &&
    typeof config.diarization !== 'boolean' &&
    !isRecord(config.diarization)
  ) {
    return 'diarization must be true, false, or an object such as { maxSpeakers: 2 }.';
  }
  if (config.passthrough !== undefined && !isRecord(config.passthrough)) {
    return 'passthrough must be an object of transcription definition fields.';
  }
  return undefined;
}

export class AzureTranscriptionProvider extends AzureGenericProvider<AzureTranscriptionOptions> {
  declare config: AzureTranscriptionOptions;

  constructor(model: string, options: AzureProviderOptions<AzureTranscriptionOptions> = {}) {
    super(model, options);
  }

  id(): string {
    return `azure:transcription:${this.deploymentName}`;
  }

  toString(): string {
    return `[Azure Transcription Provider ${this.deploymentName}]`;
  }

  /** Azure Speech accepts resource keys only as `Ocp-Apim-Subscription-Key`, not `api-key`. */
  private getSpeechAuthHeaders(): Record<string, string> {
    invariant(this.authHeaders, 'auth headers are not initialized');
    const { 'api-key': apiKey, ...headers } = this.authHeaders;
    return apiKey ? { ...headers, 'Ocp-Apim-Subscription-Key': apiKey } : headers;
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

    const config: AzureTranscriptionOptions = {
      ...this.config,
      ...(context?.prompt?.config as Partial<AzureTranscriptionOptions> | undefined),
    };
    const validationError = validateOptions(config);
    if (validationError) {
      return { error: validationError };
    }

    const audioPath = prompt.trim();
    if (!audioPath) {
      return { error: 'The prompt must be the path to an audio file.' };
    }
    const basePath = (this.config as { basePath?: unknown }).basePath;
    const file = await readAudioFile(
      audioPath,
      typeof basePath === 'string' ? basePath : undefined,
    );
    if ('error' in file) {
      return { error: file.error };
    }
    if (file.audio.length === 0) {
      return { error: `Audio file is empty: ${audioPath}` };
    }

    await this.ensureInitialized();
    const baseUrl = this.getApiBaseUrl();
    if (!baseUrl) {
      throw new Error('Azure API host must be set.');
    }

    const apiVersion = config.apiVersion || DEFAULT_AZURE_SPEECH_TRANSCRIBE_API_VERSION;
    const url = `${baseUrl}${AZURE_SPEECH_TRANSCRIBE_API_PATH}?api-version=${encodeURIComponent(apiVersion)}`;
    const { body, contentType } = buildTranscribeMultipartBody(
      file.audio,
      file.fileName,
      JSON.stringify(buildTranscribeDefinition(this.deploymentName, config)),
    );
    const customHeaders = Object.fromEntries(
      Object.entries(config.headers ?? {}).filter(
        ([name]) => name.toLowerCase() !== 'content-type',
      ),
    );

    let responseText: string;
    let status: number;
    let statusText: string;
    let cached = false;
    let headers: Record<string, string> | undefined;
    let latencyMs: number | undefined;
    let deleteFromCache: (() => Promise<void>) | undefined;
    try {
      ({
        data: responseText,
        cached,
        status,
        statusText,
        headers,
        latencyMs,
        deleteFromCache,
      } = await fetchWithCache<string>(
        url,
        {
          method: 'POST',
          headers: {
            ...this.getSpeechAuthHeaders(),
            ...customHeaders,
            'Content-Type': contentType,
          },
          body,
          ...(abortSignal ? { signal: abortSignal } : {}),
        },
        getRequestTimeoutMs(),
        'text',
        context?.bustCache ?? context?.debug,
      ));
    } catch (err) {
      if (abortSignal?.aborted) {
        throw getAbortError(abortSignal);
      }
      if (isAbortError(err)) {
        throw err;
      }
      logger.error('[Azure Transcription] API call error', { error: err });
      return { error: `API call error: ${String(err)}` };
    }

    let data: unknown;
    try {
      data = JSON.parse(responseText);
    } catch {
      data = undefined;
    }

    if (status < 200 || status >= 300) {
      return {
        error: `API error: ${status} ${statusText}: ${formatSpeechApiError(data, responseText)}`,
      };
    }

    if (!isRecord(data) || !Array.isArray(data.combinedPhrases)) {
      // A malformed 2xx body would otherwise be replayed from the cache on every run.
      await deleteFromCache?.();
      return {
        error: `No transcription returned from API: ${formatSpeechApiError(data, responseText)}`,
      };
    }

    logger.debug('[Azure Transcription] Transcribed audio', {
      model: this.deploymentName,
      durationMs: data.durationMilliseconds,
      cached,
    });

    return withResponseCacheMetadata(
      {
        ...parseTranscription(this.deploymentName, config, data, headers),
        ...(latencyMs === undefined ? {} : { latencyMs }),
      },
      cached,
    );
  }
}

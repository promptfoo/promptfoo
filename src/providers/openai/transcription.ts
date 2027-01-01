import fs from 'fs/promises';
import path from 'path';

import logger from '../../logger';
import { getAbortError, isAbortError } from '../../util/fetch/errors';
import { fetchProviderApi } from '../fetch';
import {
  calculateOpenRouterResponseCost,
  getOpenRouterBillingMetadata,
  isOpenRouterEndpoint,
} from '../openrouterBilling';
import { getRequestTimeoutMs } from '../shared';
import { OpenAiGenericProvider } from './';
import {
  appendOpenAiApiPath,
  assertOpenAiApiModel,
  getTokenUsage,
  isOpenAiFirstPartyApiUrl,
  OPENAI_TRANSCRIPTION_MODELS,
} from './util';

import type { EnvOverrides } from '../../types/env';
import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';
import type { OpenAiSharedOptions } from './types';

export interface OpenAiTranscriptionOptions extends OpenAiSharedOptions {
  basePath?: string;
  language?: string;
  languages?: string[];
  keywords?: string[];
  prompt?: string;
  temperature?: number;
  timestamp_granularities?: ('word' | 'segment')[];
  chunking_strategy?:
    | 'auto'
    | {
        type: 'server_vad';
        threshold?: number;
        prefix_padding_ms?: number;
        silence_duration_ms?: number;
      };
  known_speaker_names?: string[];
  known_speaker_references?: string[];
}

function resolveAudioPath(filePath: string, basePath?: string): string {
  if (!filePath || path.isAbsolute(filePath) || basePath === undefined || basePath === '') {
    return filePath;
  }
  if (typeof basePath !== 'string') {
    throw new TypeError('Transcription basePath must be a string');
  }
  // Preserve drive-relative path handling on Windows. On POSIX, let the filesystem
  // follow symlinks before ".." and reject missing intermediate directories.
  if (process.platform === 'win32') {
    return path.resolve(basePath, filePath);
  }
  return basePath.endsWith('/') ? basePath + filePath : `${basePath}/${filePath}`;
}

export class OpenAiTranscriptionProvider extends OpenAiGenericProvider {
  static OPENAI_TRANSCRIPTION_MODEL_NAMES = OPENAI_TRANSCRIPTION_MODELS.map((model) => model.id);

  config: OpenAiTranscriptionOptions;

  constructor(
    modelName: string,
    options: { config?: OpenAiTranscriptionOptions; id?: string; env?: EnvOverrides } = {},
  ) {
    if (!OpenAiTranscriptionProvider.OPENAI_TRANSCRIPTION_MODEL_NAMES.includes(modelName)) {
      logger.debug(`Using unknown transcription model: ${modelName}`);
    }
    super(modelName, options);
    this.config = options.config || {};
    assertOpenAiApiModel(modelName, this.getApiUrl(), {
      allowTranscription: true,
    });
  }

  id(): string {
    return `openai:transcription:${this.modelName}`;
  }

  toString(): string {
    return `[OpenAI Transcription Provider ${this.modelName}]`;
  }

  private calculateTranscriptionCost(
    durationSeconds: number | undefined,
    usage:
      | {
          type?: string;
          input_tokens?: number;
          input_token_details?: { text_tokens?: number; audio_tokens?: number };
          output_tokens?: number;
        }
      | undefined,
  ): number | undefined {
    const model = OPENAI_TRANSCRIPTION_MODELS.find((m) => m.id === this.modelName);
    if (!model?.cost) {
      return undefined;
    }

    // Transcription input is mostly audio tokens, billed at a higher rate than text
    // tokens, so token-based billing requires the text/audio split from the API.
    const inputTokenDetails = usage?.input_token_details;
    if (
      usage?.type === 'tokens' &&
      typeof inputTokenDetails?.text_tokens === 'number' &&
      typeof inputTokenDetails?.audio_tokens === 'number' &&
      typeof usage.output_tokens === 'number' &&
      model.cost.input !== undefined &&
      model.cost.audioInput !== undefined &&
      model.cost.output !== undefined
    ) {
      return (
        inputTokenDetails.text_tokens * model.cost.input +
        inputTokenDetails.audio_tokens * model.cost.audioInput +
        usage.output_tokens * model.cost.output
      );
    }

    // Without the audio/text split, duration-based billing is more accurate than
    // pricing all input tokens at the text rate.
    if (durationSeconds === undefined) {
      return undefined;
    }
    const durationMinutes = durationSeconds / 60;
    return durationMinutes * model.cost.perMinute;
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
    const apiKey = this.getApiKey();
    if (!apiKey && this.requiresApiKey()) {
      throw new Error(this.getMissingApiKeyErrorMessage());
    }

    const promptConfig = context?.prompt?.config as Partial<OpenAiTranscriptionOptions> | undefined;
    const config = {
      ...this.config,
      ...promptConfig,
    } as OpenAiTranscriptionOptions;
    const apiUrl = this.getApiUrl();
    const isOpenRouter = isOpenRouterEndpoint(apiUrl);
    const isDiarizationModel = !isOpenRouter && this.modelName.includes('diarize');
    const isGptTranscribe = this.modelName === 'gpt-transcribe';
    if (isGptTranscribe) {
      if (
        isOpenAiFirstPartyApiUrl(this.getApiUrl()) &&
        (config.known_speaker_names?.length ||
          config.known_speaker_references?.length ||
          config.timestamp_granularities?.length ||
          ('response_format' in config &&
            (config.response_format === 'diarized_json' ||
              config.response_format === 'verbose_json')))
      ) {
        return {
          error:
            'gpt-transcribe cannot return speaker labels or timestamps. Choose an explicit model that supports the requested metadata.',
        };
      }
      const hasOption = (
        options: Partial<OpenAiTranscriptionOptions> | undefined,
        key: 'language' | 'languages',
      ) =>
        options != null &&
        Object.prototype.hasOwnProperty.call(options, key) &&
        options[key] !== undefined;
      const providerHasLanguage = hasOption(this.config, 'language');
      const providerHasLanguages = hasOption(this.config, 'languages');
      const promptHasLanguage = hasOption(promptConfig, 'language');
      const promptHasLanguages = hasOption(promptConfig, 'languages');

      if (
        (providerHasLanguage && providerHasLanguages) ||
        (promptHasLanguage && promptHasLanguages)
      ) {
        return {
          error:
            'gpt-transcribe accepts either config.language or config.languages, not both. Use config.languages for multilingual audio.',
        };
      }

      if (promptHasLanguage) {
        config.languages = undefined;
      } else if (promptHasLanguages) {
        config.language = undefined;
      }
      if (config.language !== undefined) {
        config.languages = [config.language];
        config.language = undefined;
      }
    }

    if (config.languages !== undefined || config.keywords !== undefined) {
      if (!isGptTranscribe) {
        return {
          error: 'languages and keywords require the gpt-transcribe file transcription model.',
        };
      }
      if (
        config.languages !== undefined &&
        (!Array.isArray(config.languages) ||
          config.languages.some(
            (language) =>
              typeof language !== 'string' || !/^[a-z]{2,3}(?:-[a-z]{2})?$/i.test(language.trim()),
          ))
      ) {
        return { error: 'languages must be an array of language codes such as en, eng, or zh-cn.' };
      }
      if (
        config.keywords !== undefined &&
        (!Array.isArray(config.keywords) ||
          config.keywords.some(
            (keyword) => typeof keyword !== 'string' || !keyword.trim() || /[<>\r\n]/.test(keyword),
          ))
      ) {
        return {
          error: 'keywords must be an array of non-empty, single-line strings without < or >.',
        };
      }
    }

    // Rows from remote test data must not choose which local file is read and uploaded.
    if (context?.test?.metadata?.__promptfoo?.remote === true) {
      return {
        error:
          'openai:transcription cannot read audio paths from remote test data. Set the audio file path in a local config or test file.',
      };
    }

    let audioFilePath = prompt.trim();
    let fileBuffer: Awaited<ReturnType<typeof fs.readFile>>;
    try {
      audioFilePath = resolveAudioPath(audioFilePath, this.config.basePath);
      fileBuffer = await fs.readFile(audioFilePath);
    } catch (err) {
      if (err !== null && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        return { error: `Audio file not found: ${audioFilePath}` };
      }
      logger.error('Failed to read audio file', { error: err, audioFilePath });
      return { error: `Failed to read audio file ${audioFilePath}: ${String(err)}` };
    }

    try {
      // Create a File object for native FormData from the loaded buffer
      const fileName = path.basename(audioFilePath);
      const file = new File([fileBuffer], fileName);

      const formData = new FormData();
      formData.append('file', file);
      formData.append('model', this.modelName);

      // Add optional parameters
      if (config.language) {
        formData.append('language', config.language);
      }
      for (const language of config.languages || []) {
        formData.append('languages[]', language.trim());
      }
      for (const keyword of config.keywords || []) {
        formData.append('keywords[]', keyword.trim());
      }
      if (config.prompt && !isDiarizationModel) {
        formData.append('prompt', config.prompt);
      }
      if (config.temperature !== undefined) {
        formData.append('temperature', config.temperature.toString());
      }
      const timestampGranularities =
        isOpenRouter || this.modelName === 'whisper-1' ? config.timestamp_granularities : undefined;
      for (const granularity of timestampGranularities || []) {
        formData.append('timestamp_granularities[]', granularity);
      }
      const chunkingStrategy =
        config.chunking_strategy ?? (isDiarizationModel ? 'auto' : undefined);
      if (typeof chunkingStrategy === 'string') {
        formData.append('chunking_strategy', chunkingStrategy);
      } else if (chunkingStrategy) {
        for (const [key, value] of Object.entries(chunkingStrategy)) {
          if (value !== undefined) {
            formData.append(`chunking_strategy[${key}]`, String(value));
          }
        }
      }

      // Diarization-specific options (for gpt-4o-transcribe-diarize)
      if (isDiarizationModel) {
        formData.append('response_format', 'diarized_json');
        for (const name of config.known_speaker_names || []) {
          formData.append('known_speaker_names[]', name);
        }
        for (const reference of config.known_speaker_references || []) {
          formData.append('known_speaker_references[]', reference);
        }
      } else if (isOpenRouter || !isGptTranscribe) {
        // OpenRouter only needs verbose output for timestamps. Native GPT-4o only accepts JSON.
        const verbose = isOpenRouter
          ? timestampGranularities?.length
          : !this.modelName.startsWith('gpt-4o-');
        formData.append('response_format', verbose ? 'verbose_json' : 'json');
      }

      const customHeaders = this.getOpenAiRequestHeaders(config.headers);
      const hasAuthorizationOverride = Object.keys(customHeaders).some(
        (header) => header.toLowerCase() === 'authorization',
      );
      const headers: Record<string, string> = {
        ...(apiKey && !hasAuthorizationOverride ? { Authorization: `Bearer ${apiKey}` } : {}),
        ...customHeaders,
      };
      for (const header of Object.keys(headers)) {
        if (header.toLowerCase() === 'content-type') {
          delete headers[header];
        }
      }

      let data: any, status: number, statusText: string;
      let cached = false;

      try {
        ({ data, cached, status, statusText } = await fetchProviderApi(
          appendOpenAiApiPath(apiUrl, 'audio/transcriptions'),
          {
            method: 'POST',
            headers,
            body: formData,
            ...(abortSignal ? { signal: abortSignal } : {}),
          },
          getRequestTimeoutMs(),
          'json',
          context?.bustCache ?? context?.debug,
          config.maxRetries,
        ));

        if (status < 200 || status >= 300) {
          return {
            error: `API error: ${status} ${statusText}\n${typeof data === 'string' ? data : JSON.stringify(data)}`,
          };
        }
      } catch (err) {
        if (abortSignal?.aborted) {
          throw getAbortError(abortSignal);
        }
        if (isAbortError(err)) {
          throw err;
        }
        logger.error('API call error', { error: err });
        return {
          error: `API call error: ${String(err)}`,
        };
      }

      if (data.error) {
        return {
          error: typeof data.error === 'string' ? data.error : JSON.stringify(data.error),
        };
      }

      // OpenRouter can report both seconds and tokens without a usage type.
      const { usage } = data;
      const seconds = isOpenRouter || usage?.type === 'duration' ? usage?.seconds : undefined;
      const durationSeconds =
        typeof seconds === 'number'
          ? seconds
          : typeof data.duration === 'number'
            ? data.duration
            : undefined;
      const cost = isOpenRouter
        ? calculateOpenRouterResponseCost(data, config, 'responses')
        : cached
          ? 0
          : this.calculateTranscriptionCost(durationSeconds, usage);
      const tokenUsage =
        usage?.type === 'tokens' || (isOpenRouter && typeof usage?.total_tokens === 'number')
          ? getTokenUsage(
              {
                usage: {
                  total_tokens: usage.total_tokens,
                  prompt_tokens: usage.input_tokens,
                  completion_tokens: usage.output_tokens,
                },
              },
              cached,
            )
          : undefined;

      // Calculate average quality metrics from segments
      const segments = data.segments || [];
      const averageMetric = (key: 'avg_logprob' | 'compression_ratio' | 'no_speech_prob') => {
        const values = segments
          .map((segment: any) => segment[key])
          .filter((value: unknown): value is number => typeof value === 'number');
        return values.length > 0
          ? values.reduce((sum: number, value: number) => sum + value, 0) / values.length
          : undefined;
      };
      const avgLogprob = averageMetric('avg_logprob');
      const avgCompressionRatio = averageMetric('compression_ratio');
      const avgNoSpeechProb = averageMetric('no_speech_prob');

      // Format output based on response format
      let output: string;
      if (isDiarizationModel && data.segments) {
        // Format diarized output with speaker labels
        output = data.segments
          .map((segment: any) => {
            const speaker = segment.speaker || 'Unknown';
            const text = segment.text || '';
            const start = segment.start?.toFixed(2) || '0.00';
            const end = segment.end?.toFixed(2) || '0.00';
            return `[${start}s - ${end}s] ${speaker}: ${text}`;
          })
          .join('\n');
      } else if (typeof data.text === 'string') {
        // Standard transcription
        output = data.text;
      } else {
        return {
          error: 'No transcription returned from API',
        };
      }

      return {
        output,
        cached,
        cost,
        ...(tokenUsage ? { tokenUsage } : {}),
        metadata: {
          ...(isOpenRouter && getOpenRouterBillingMetadata(data)),
          task: data.task,
          ...(durationSeconds === undefined ? {} : { duration: durationSeconds }),
          language: data.language,
          ...(Array.isArray(data.languages) ? { languages: data.languages } : {}),
          segments: data.segments?.length || 0,
          ...(timestampGranularities?.includes('word') && Array.isArray(data.words)
            ? { words: data.words }
            : {}),
          ...(timestampGranularities?.includes('segment') && Array.isArray(data.segments)
            ? {
                segmentTimestamps: data.segments.map(
                  ({ start, end, text }: { start: number; end: number; text: string }) => ({
                    start,
                    end,
                    text,
                  }),
                ),
              }
            : {}),
          ...(avgLogprob === undefined ? {} : { avgLogprob }),
          ...(avgCompressionRatio === undefined ? {} : { avgCompressionRatio }),
          ...(avgNoSpeechProb === undefined ? {} : { avgNoSpeechProb }),
          ...(isDiarizationModel && data.speakers ? { speakers: data.speakers } : {}),
        },
      };
    } catch (err) {
      if (isAbortError(err)) {
        throw err;
      }
      logger.error('Transcription error', { error: err });
      return {
        error: `Transcription error: ${String(err)}`,
      };
    }
  }
}

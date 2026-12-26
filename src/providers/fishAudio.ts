import { getCache, isCacheEnabled } from '../cache';
import logger from '../logger';
import { sha256 } from '../util/createHash';
import { formatRateLimitErrorMessage, HttpRateLimitError } from '../util/fetch/errors';
import { fetchWithRetries } from '../util/fetch/index';
import { readWithResponseDeadline } from '../util/fetch/responseDeadline';
import { resolveProviderApiKey } from './credentials';
import {
  getRequestTimeoutMs,
  shouldBustProviderCache,
  throwIfAborted,
  withResponseCacheMetadata,
} from './shared';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
} from '../types/providers';

interface FishAudioConfig {
  apiKey?: string;
  apiKeyEnvar?: string;
  model?: string;
  reference_id?: string;
  format?: 'mp3' | 'wav';
}

// The streaming HTTP endpoint can return generic binary content types. Check the
// container before treating a successful status (including a JSON error) as audio.
function matchesFormat(bytes: Buffer, format: 'mp3' | 'wav'): boolean {
  if (format === 'wav') {
    return (
      bytes.length > 44 &&
      bytes.toString('latin1', 0, 4) === 'RIFF' &&
      bytes.toString('latin1', 8, 12) === 'WAVE'
    );
  }
  return (
    (bytes.length > 10 && bytes.toString('latin1', 0, 3) === 'ID3') ||
    (bytes.length > 4 && bytes[0] === 0xff && (bytes[1] & 0xe6) === 0xe2)
  );
}

// Raw transport errors may contain submitted text or authorization headers.
function speechError(error: unknown): ProviderResponse {
  if (error instanceof HttpRateLimitError) {
    const { kind, status, statusText, headers = {} } = error;
    return {
      error: formatRateLimitErrorMessage(error),
      metadata: { rateLimitKind: kind, http: { status, statusText, headers } },
    };
  }
  if (error instanceof Error && /timeout|timed out/i.test(error.message)) {
    return { error: 'Fish Audio speech request timed out.' };
  }
  return { error: 'Fish Audio speech request failed.' };
}

// USD per million UTF-8 bytes. Unknown headers fall back to paid S3 Pro upstream.
// https://docs.fish.audio/developer-guide/models-pricing/pricing-and-rate-limits
const TTS_PRICES = new Map([
  ['s3-pro', 15],
  ['s3-pro-free', 0],
  ['drama-3', 50],
]);

export class FishAudioTtsProvider implements ApiProvider {
  readonly modelName: string;
  private readonly price: number;
  readonly config: FishAudioConfig;
  private readonly env: ProviderOptions['env'];

  constructor(options: ProviderOptions<FishAudioConfig> = {}, modelName = 's3-pro') {
    const price = TTS_PRICES.get(modelName);
    if (price === undefined) {
      throw new Error(
        `Invalid Fish Audio provider. Use ${Array.from(TTS_PRICES.keys(), (id) => `fish-audio:tts:${id}`).join(', ')}.`,
      );
    }
    this.modelName = modelName;
    this.price = price;
    this.config = { apiKeyEnvar: 'FISH_API_KEY', ...options.config };
    this.env = options.env;
  }

  id() {
    return `fish-audio:tts:${this.modelName}`;
  }

  getApiKey() {
    return resolveProviderApiKey(this.config, this.env, ['FISH_API_KEY']);
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    throwIfAborted(signal);
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new Error(`Missing Fish Audio API key. Set ${this.config.apiKeyEnvar}.`);
    }
    const { format = 'mp3', reference_id, model } = { ...this.config, ...context?.prompt?.config };
    if (model !== undefined && model !== this.modelName) {
      return { error: `Fish Audio model mismatch. Use ${this.id()} and omit config.model.` };
    }
    if (format !== 'mp3' && format !== 'wav') {
      return { error: 'Fish Audio format must be mp3 or wav.' };
    }
    if (reference_id !== undefined && (typeof reference_id !== 'string' || !reference_id.trim())) {
      return { error: 'Fish Audio reference_id must be a nonempty voice ID.' };
    }
    if (!prompt.trim()) {
      return { error: 'Fish Audio requires nonempty speech text.' };
    }

    const started = Date.now();
    const body = JSON.stringify({ text: prompt, format, reference_id });
    // Named voices may be private to an account. Never replay their output across credentials.
    const cache =
      !reference_id && isCacheEnabled() && !shouldBustProviderCache(context)
        ? getCache()
        : undefined;
    const key = `${this.id()}:${context?.repeatIndex ?? 0}:${sha256(body)}`;
    const result = (data: string, cached: boolean) =>
      withResponseCacheMetadata(
        {
          output: `Generated ${Array.from(prompt).length} characters of speech`,
          cost: (Buffer.byteLength(prompt, 'utf8') * this.price) / 1e6,
          audio: { data, format },
          latencyMs: Date.now() - started,
        },
        cached,
      );
    const hit = await cache
      ?.get<string>(key)
      .catch(() => logger.debug('Fish Audio cache read failed'));
    throwIfAborted(signal);
    if (typeof hit === 'string' && hit) {
      return result(hit, true);
    }

    try {
      const response = await fetchWithRetries(
        'https://api.fish.audio/v1/tts',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            model: this.modelName,
          },
          body,
          signal,
          redirect: 'error',
        },
        getRequestTimeoutMs(),
      );
      throwIfAborted(signal);
      if (!response.ok) {
        // Validation errors can echo submitted text. Keep them out of eval results.
        await response.body?.cancel();
        throwIfAborted(signal);
        return { error: `Fish Audio speech request failed (HTTP ${response.status}).` };
      }
      const bytes = Buffer.from(
        await readWithResponseDeadline(response, () => response.arrayBuffer()),
      );
      throwIfAborted(signal);
      if (!matchesFormat(bytes, format)) {
        return { error: `Fish Audio returned invalid ${format} audio.` };
      }
      const audio = bytes.toString('base64');
      await cache?.set(key, audio).catch(() => logger.debug('Fish Audio cache write failed'));
      throwIfAborted(signal);
      return result(audio, false);
    } catch (error) {
      throwIfAborted(signal);
      return speechError(error);
    }
  }
}

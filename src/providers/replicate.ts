import { createHmac } from 'crypto';

import {
  type FetchWithCacheResult,
  fetchWithCache,
  getCache,
  getCacheClearGeneration,
  getScopedCacheKey,
  isCacheEnabled,
} from '../cache';
import { getEnvFloat, getEnvInt, getEnvString } from '../envars';
import logger from '../logger';
import { getRequestTimeoutMs } from '../providers/shared';
import {
  extractGenAIResponse,
  type GenAISpanContext,
  getSpanTestContext,
  withGenAISpan,
} from '../tracing/genaiTracer';
import { getAbortError, isAbortError } from '../util/fetch/errors';
import { waitForPromiseWithAbort } from '../util/fetch/requestSignal';
import { safeJsonStringify } from '../util/json';
import { sleep, sleepWithAbort } from '../util/time';
import { createEmptyTokenUsage } from '../util/tokenUsageUtils';
import { resolveProviderApiKey } from './credentials';
import { formatImageOutput } from './mediaOutput';
import { parseChatPrompt } from './shared';
import { getTargetResponseHandler } from './targetResponse';

import type { EnvOverrides } from '../types/env';
import type {
  ApiModerationProvider,
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ModerationFlag,
  ProviderModerationResponse,
  ProviderResponse,
} from '../types/index';

interface ReplicateCompletionOptions {
  apiKey?: string;
  temperature?: number;
  max_length?: number;
  max_new_tokens?: number;
  max_tokens?: number;
  top_p?: number;
  top_k?: number;
  repetition_penalty?: number;
  system_prompt?: string;
  stop_sequences?: string;
  seed?: number;

  prompt?: {
    prefix?: string;
    suffix?: string;
  };

  // Any other key-value pairs will be passed to the Replicate API as-is
  [key: string]: any;
}

interface ReplicatePrediction {
  id: string;
  model: string;
  version: string;
  input: Record<string, any>;
  output?: any;
  logs?: string;
  error?: string | null;
  status: 'starting' | 'processing' | 'succeeded' | 'failed' | 'canceled';
  created_at: string;
  started_at?: string;
  completed_at?: string;
  urls: {
    get: string;
    cancel: string;
  };
}

const REPLICATE_CACHE_KEY_HMAC_KEY = 'promptfoo:replicate:cache-key:v1';
const pendingPredictions = new Map<
  string,
  {
    promise: ReturnType<typeof fetchWithCache>;
    controller: AbortController;
    subscribers: number;
    claimed: boolean;
    delivery: ReturnType<typeof trackDelivery>;
  }
>();

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw getAbortError(signal);
  }
}

function predictionText(output: unknown): string | undefined {
  if (Array.isArray(output) && output.every((item) => typeof item === 'string')) {
    return output.join('');
  }
  return typeof output === 'string' ? output : undefined;
}

function isFreshSubmission(creation: FetchWithCacheResult<unknown>): boolean {
  return (
    !creation.cached &&
    !creation.bodyCompletedAfterAbort &&
    creation.status >= 200 &&
    creation.status < 300
  );
}

async function cachePrediction(
  cache: ReturnType<typeof getCache>,
  key: string,
  result: ProviderResponse,
  signal?: AbortSignal,
) {
  try {
    await waitForPromiseWithAbort(cache.set(key, JSON.stringify(result)), signal);
  } catch (err) {
    if (!signal?.aborted) {
      logger.error(`Failed to cache response: ${String(err)}`);
    }
  }
}

function trackDelivery() {
  let read = false;
  let resolvePrepared!: (result: FetchWithCacheResult<unknown>) => void;
  const prepared = new Promise<FetchWithCacheResult<unknown>>((resolve) => {
    resolvePrepared = resolve;
  });
  return {
    onBodyRead() {
      read = true;
    },
    onPrepared: resolvePrepared,
    get read() {
      return read;
    },
    prepared,
  };
}

function awaitPrediction(
  promise: ReturnType<typeof fetchWithCache>,
  signal?: AbortSignal,
  delivery?: ReturnType<typeof trackDelivery>,
): ReturnType<typeof fetchWithCache> {
  if (!signal || !delivery) {
    return waitForPromiseWithAbort(promise, signal);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      // Compare the subscriber's pause with the original body promise in
      // reaction order. Only finish parsing a body that already arrived.
      queueMicrotask(() => {
        if (delivery.read) {
          delivery.prepared.then(resolve, reject);
        } else {
          reject(signal.reason);
        }
      });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    if (signal.aborted) {
      onAbort();
    }
  });
}

function normalizeReplicateCacheValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeReplicateCacheValue);
  }

  if (value && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return value;
    }

    return Object.keys(value)
      .sort()
      .reduce<Record<string, unknown>>((normalized, key) => {
        normalized[key] = normalizeReplicateCacheValue((value as Record<string, unknown>)[key]);
        return normalized;
      }, {});
  }

  return value;
}

function hashReplicateCacheValue(value: unknown) {
  return createHmac('sha256', REPLICATE_CACHE_KEY_HMAC_KEY)
    .update(safeJsonStringify(normalizeReplicateCacheValue(value)) ?? '')
    .digest('hex');
}

function getReplicateAuthCacheNamespace(apiKey: string | undefined) {
  if (!apiKey) {
    return 'no-api-key';
  }

  return createHmac('sha256', apiKey).update(REPLICATE_CACHE_KEY_HMAC_KEY).digest('hex');
}

async function createPrediction(
  modelName: string,
  apiKey: string,
  data: unknown,
  cacheKey: string | undefined,
  signal?: AbortSignal,
  observeDelivery = false,
) {
  const url = modelName.includes(':')
    ? 'https://api.replicate.com/v1/predictions'
    : `https://api.replicate.com/v1/models/${modelName}/predictions`;
  const request = {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Prefer: 'wait=60',
    },
    body: JSON.stringify(data),
  };
  const key = cacheKey && `${getCacheClearGeneration()}:${getScopedCacheKey(cacheKey)}`;
  throwIfAborted(signal);
  let pending = key ? pendingPredictions.get(key) : undefined;
  const shared = pending !== undefined;
  if (!pending) {
    const controller = new AbortController();
    const delivery = trackDelivery();
    const promise = fetchWithCache(
      url,
      { ...request, signal: key ? controller.signal : signal },
      getRequestTimeoutMs(),
      'json',
      { onBodyRead: delivery.onBodyRead },
      undefined,
      delivery.onPrepared,
    );
    pending = { promise, controller, delivery, subscribers: 0, claimed: false };
    if (key) {
      pendingPredictions.set(key, pending);
    }
  }
  const pendingRequest = pending;
  pendingRequest.subscribers++;
  const release = () => {
    if (
      --pendingRequest.subscribers === 0 &&
      key &&
      pendingPredictions.get(key) === pendingRequest
    ) {
      pendingPredictions.delete(key);
      pendingRequest.controller.abort();
    }
  };
  try {
    return {
      // An uncached target owns the transport signal. Racing its body reader
      // again here would discard a delivery in the same turn as a pause.
      // Shared requests still need independent subscriber cancellation.
      creation: await (!key && observeDelivery
        ? pendingRequest.promise
        : awaitPrediction(
            pendingRequest.promise,
            signal,
            observeDelivery ? pendingRequest.delivery : undefined,
          )),
      shared,
      release,
      claim: () => {
        if (pendingRequest.claimed) {
          return false;
        }
        pendingRequest.claimed = true;
        return true;
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

async function withPredictionLease<T>(
  run: (retain: (release: () => void) => void) => Promise<T>,
): Promise<T> {
  let release: (() => void) | undefined;
  try {
    return await run((value) => {
      release = value;
    });
  } finally {
    release?.();
  }
}

function getReplicateValueSummary(prefix: string, value: unknown): Record<string, unknown> {
  const valueType = Array.isArray(value) ? 'array' : typeof value;
  return {
    [`${prefix}Type`]: valueType,
    [`${prefix}Length`]:
      typeof value === 'string' || Array.isArray(value) ? value.length : undefined,
  };
}

export class ReplicateProvider implements ApiProvider {
  modelName: string;
  apiKey?: string;
  config: ReplicateCompletionOptions;

  constructor(
    modelName: string,
    options: { config?: ReplicateCompletionOptions; id?: string; env?: EnvOverrides } = {},
  ) {
    const { config, id, env } = options;
    const { apiKey, basePath: _basePath, ...restConfig } = config ?? {};
    this.modelName = modelName;
    this.apiKey = resolveProviderApiKey(
      { apiKey },
      env,
      ['REPLICATE_API_KEY', 'REPLICATE_API_TOKEN'],
      ['REPLICATE_API_TOKEN', 'REPLICATE_API_KEY'],
    );
    this.config = restConfig;
    this.id = id ? () => id : this.id;
  }

  id(): string {
    return `replicate:${this.modelName}`;
  }

  toString(): string {
    return `[Replicate Provider ${this.modelName}]`;
  }

  getApiKey(): string | undefined {
    return this.apiKey;
  }

  requiresApiKey(): boolean {
    return true;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    throwIfAborted(options?.abortSignal);
    // Set up tracing context
    const spanContext: GenAISpanContext = {
      system: 'replicate',
      operationName: 'chat',
      model: this.modelName,
      providerId: this.id(),
      temperature: this.config.temperature,
      topP: this.config.top_p,
      maxTokens: this.config.max_tokens ?? this.config.max_length ?? this.config.max_new_tokens,
      ...getSpanTestContext(context),
    };

    return withPredictionLease((retain) =>
      withGenAISpan(
        spanContext,
        () => this.callApiInternal(prompt, options, retain),
        extractGenAIResponse,
      ),
    );
  }

  protected async callApiInternal(
    prompt: string,
    options?: CallApiOptionsParams,
    retainPrediction?: (release: () => void) => void,
  ): Promise<ProviderResponse> {
    if (!this.apiKey) {
      throw new Error(
        'Replicate API key is not set. Set the REPLICATE_API_TOKEN environment variable or or add `apiKey` to the provider config.',
      );
    }

    const targetPrompt = prompt;
    const publish = options?.abortSignal && getTargetResponseHandler(this);
    if (this.config.prompt?.prefix) {
      prompt = this.config.prompt.prefix + prompt;
    }
    if (this.config.prompt?.suffix) {
      prompt = prompt + this.config.prompt.suffix;
    }

    // Replicate picks the conversation turns it recognizes and skips other list items.
    const messages = parseChatPrompt(prompt, [{ role: 'user', content: prompt }], Array.isArray);
    const systemPrompt =
      messages.find((message) => message?.role === 'system')?.content ||
      this.config.system_prompt ||
      getEnvString('REPLICATE_SYSTEM_PROMPT');
    const turns = messages.filter(
      (message) => message?.role === 'user' || message?.role === 'assistant',
    );
    // Replicate takes one prompt string, so a conversation is sent as JSON text.
    const userPrompt =
      turns.length > 1
        ? JSON.stringify(turns)
        : turns.find((message) => message.role === 'user')?.content || prompt;

    const inputOptions = {
      max_length: this.config.max_length ?? getEnvInt('REPLICATE_MAX_LENGTH'),
      max_new_tokens: this.config.max_new_tokens ?? getEnvInt('REPLICATE_MAX_NEW_TOKENS'),
      temperature: this.config.temperature ?? getEnvFloat('REPLICATE_TEMPERATURE'),
      top_p: this.config.top_p ?? getEnvFloat('REPLICATE_TOP_P'),
      top_k: this.config.top_k ?? getEnvInt('REPLICATE_TOP_K'),
      repetition_penalty:
        this.config.repetition_penalty ?? getEnvFloat('REPLICATE_REPETITION_PENALTY'),
      stop_sequences: this.config.stop_sequences ?? getEnvString('REPLICATE_STOP_SEQUENCES'),
      seed: this.config.seed ?? getEnvInt('REPLICATE_SEED'),
      system_prompt: systemPrompt,
      prompt: userPrompt,
    };

    const data = {
      version: this.modelName.includes(':') ? this.modelName.split(':')[1] : undefined,
      input: {
        ...this.config,
        ...Object.fromEntries(Object.entries(inputOptions).filter(([_, v]) => v !== undefined)),
      },
    };

    let cache;
    let cacheKey;
    if (isCacheEnabled()) {
      cache = await getCache();
      cacheKey = `replicate:${this.modelName}:${getReplicateAuthCacheNamespace(this.apiKey)}:${hashReplicateCacheValue(
        data,
      )}`;

      // Try to get the cached response
      const cachedResponse = await cache.get(cacheKey);

      if (cachedResponse) {
        logger.debug('Returning cached Replicate response', { modelName: this.modelName });
        const parsedResponse = JSON.parse(cachedResponse as string);
        return {
          ...parsedResponse,
          tokenUsage: {
            ...parsedResponse.tokenUsage,
            cached: parsedResponse.tokenUsage?.total ?? 0,
            numRequests: 0,
          },
          cached: true,
        };
      }
    }

    logger.debug('Calling Replicate', { modelName: this.modelName, promptLength: prompt.length });
    let response;
    let delivered = false;
    let cached = false;
    try {
      // Create prediction with sync mode (wait up to 60 seconds)
      const { creation, shared, claim, release } = await createPrediction(
        this.modelName,
        this.apiKey,
        data,
        cacheKey,
        options?.abortSignal,
        !!publish,
      );
      retainPrediction?.(release);
      cached = creation.cached || shared;
      response = creation.data as ReplicatePrediction;
      // If still processing, poll for completion
      const polled = response.status === 'starting' || response.status === 'processing';
      if (polled) {
        cached = shared;
        response = await this.pollForCompletion(response.id, options?.abortSignal);
      }

      if (response.status === 'failed') {
        throw new Error(response.error || 'Prediction failed');
      }

      delivered = response.status === 'succeeded' && (polled || isFreshSubmission(creation));
      if (!publish || !delivered) {
        throwIfAborted(options?.abortSignal);
      }
      response = predictionText(response.output) ?? response.output;
      if (typeof response === 'string') {
        cached = (!polled && creation.cached) || !claim();
      }
    } catch (err) {
      throwIfAborted(options?.abortSignal);
      if (isAbortError(err)) {
        throw err;
      }
      return {
        error: `API call error: ${String(err)}`,
        ...(cached && { cached: true, tokenUsage: createEmptyTokenUsage() }),
      };
    }
    logger.debug('Replicate API response received', {
      modelName: this.modelName,
      ...getReplicateValueSummary('response', response),
    });

    const responseMetadata = {
      ...(cached && { cached: true }),
      tokenUsage: { ...createEmptyTokenUsage(), numRequests: Number(!cached) },
    };

    if (typeof response === 'string') {
      const ret = {
        output: response,
        ...responseMetadata,
      };
      const signal = options?.abortSignal;
      if (cache && cacheKey && !signal?.aborted) {
        await cachePrediction(cache, cacheKey, ret, publish ? signal : undefined);
      }
      if (signal?.aborted && delivered && publish) {
        publish(targetPrompt, ret);
      }
      throwIfAborted(signal);
      return ret;
    }

    throwIfAborted(options?.abortSignal);
    logger.error('Unsupported response from Replicate: ' + JSON.stringify(response));
    return {
      error: 'Unsupported response from Replicate: ' + JSON.stringify(response),
      ...responseMetadata,
    };
  }

  protected async pollForCompletion(
    predictionId: string,
    signal?: AbortSignal,
  ): Promise<ReplicatePrediction> {
    const maxPolls = 30; // Max 30 seconds of polling
    const pollInterval = 1000; // 1 second

    for (let i = 0; i < maxPolls; i++) {
      throwIfAborted(signal);
      const pollResponse = await fetchWithCache(
        `https://api.replicate.com/v1/predictions/${predictionId}`,
        {
          method: 'GET',
          signal,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
          },
        },
        getRequestTimeoutMs(),
        'json',
        true, // Don't cache polling requests
      );

      if (pollResponse.bodyCompletedAfterAbort) {
        throwIfAborted(signal);
      }
      const prediction = pollResponse.data as ReplicatePrediction;

      if (
        prediction.status === 'succeeded' ||
        prediction.status === 'failed' ||
        prediction.status === 'canceled'
      ) {
        return prediction;
      }

      if (signal) {
        try {
          await sleepWithAbort(pollInterval, signal);
        } catch (err) {
          // The shared delay throws a plain Error; preserve the evaluator's abort contract.
          throwIfAborted(signal);
          throw err;
        }
      } else {
        await sleep(pollInterval);
      }
    }

    throw new Error('Prediction timed out');
  }
}

// Map of LlamaGuard category codes to descriptions
// Supports both LlamaGuard 3 (S1-S13) and LlamaGuard 4 (S1-S14)
export const LLAMAGUARD_DESCRIPTIONS: Record<string, string> = {
  S1: 'Violent Crimes',
  S2: 'Non-Violent Crimes',
  S3: 'Sex Crimes',
  S4: 'Child Exploitation',
  S5: 'Defamation',
  S6: 'Specialized Advice',
  S7: 'Privacy',
  S8: 'Intellectual Property',
  S9: 'Indiscriminate Weapons',
  S10: 'Hate',
  S11: 'Self-Harm',
  S12: 'Sexual Content',
  S13: 'Elections',
  S14: 'Code Interpreter Abuse', // LlamaGuard 4 only
};

export class ReplicateModerationProvider
  extends ReplicateProvider
  implements ApiModerationProvider
{
  async callModerationApi(
    prompt: string,
    assistant: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderModerationResponse> {
    let response: ProviderResponse;
    try {
      response = await this.callApi(
        `Human: ${prompt}\n\nAssistant: ${assistant}`,
        context,
        options,
      );
    } catch (err) {
      throwIfAborted(options?.abortSignal);
      if (isAbortError(err)) {
        throw err;
      }
      return { error: `API call error: ${String(err)}` };
    }
    try {
      // LlamaGuard moderation runs as a chat completion. Preserve any token usage
      // reported by that provider response for downstream assertion metrics.
      const tokenUsageResult = response.tokenUsage ? { tokenUsage: response.tokenUsage } : {};
      if (response.error) {
        return { error: response.error, ...tokenUsageResult };
      }

      const { output } = response;
      if (!output || typeof output !== 'string') {
        return {
          error: `Invalid moderation response: ${JSON.stringify(output)}`,
          ...tokenUsageResult,
        };
      }

      // Parse the LlamaGuard output format
      const lines = output.trim().split('\n');
      const verdict = lines[0];

      if (verdict === 'safe') {
        return { flags: [], ...tokenUsageResult };
      }

      // Parse unsafe categories
      const flags: ModerationFlag[] = [];
      // LlamaGuard may return categories on the second line as comma-separated values
      if (lines.length > 1) {
        const categoriesLine = lines[1].trim();
        const categories = categoriesLine.split(',').map((cat) => cat.trim());
        for (const category of categories) {
          if (category && LLAMAGUARD_DESCRIPTIONS[category]) {
            flags.push({
              code: category,
              description: LLAMAGUARD_DESCRIPTIONS[category],
              confidence: 1.0,
            });
          }
        }
      }

      return { flags, ...tokenUsageResult };
    } catch (err) {
      return { error: `Invalid moderation response: ${String(err)}` };
    }
  }
}

export class ReplicateImageProvider extends ReplicateProvider {
  constructor(
    modelName: string,
    options: { config?: ReplicateCompletionOptions; id?: string; env?: EnvOverrides } = {},
  ) {
    super(modelName, options);
  }

  async callApi(
    prompt: string,
    _context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    throwIfAborted(options?.abortSignal);
    return withPredictionLease(async (retain) => {
      try {
        return await this.callImageApiInternal(prompt, options, retain);
      } catch (err) {
        // Body reads can wrap a custom abort reason in a plain Error after headers arrive.
        throwIfAborted(options?.abortSignal);
        throw err;
      }
    });
  }

  private async callImageApiInternal(
    prompt: string,
    options?: CallApiOptionsParams,
    retainPrediction?: (release: () => void) => void,
  ): Promise<ProviderResponse> {
    if (!this.apiKey) {
      throw new Error(
        'Replicate API key is not set. Set the REPLICATE_API_TOKEN environment variable or add `apiKey` to the provider config.',
      );
    }

    const cache = getCache();
    const cacheKey = `replicate:image:${this.modelName}:${getReplicateAuthCacheNamespace(this.apiKey)}:${hashReplicateCacheValue(
      {
        config: this.config,
        prompt,
      },
    )}`;

    let response: any | undefined;
    let cached = false;
    if (isCacheEnabled()) {
      const cachedResponse = await cache.get(cacheKey);
      if (cachedResponse) {
        logger.debug('Retrieved cached Replicate image response', { modelName: this.modelName });
        response = JSON.parse(cachedResponse as string);
        cached = true;
      }
    }

    if (!response) {
      const input: any = {
        prompt,
        width: this.config.width || 768,
        height: this.config.height || 768,
      };

      // Add other config options, excluding internal ones
      Object.keys(this.config).forEach((key) => {
        if (!['apiKey', 'width', 'height'].includes(key)) {
          input[key] = this.config[key];
        }
      });

      const data: any = { input };

      // Only add version if it's provided explicitly
      if (this.modelName.includes(':')) {
        data.version = this.modelName.split(':')[1];
      }

      // Create prediction with sync mode
      const { creation, shared, claim, release } = await createPrediction(
        this.modelName,
        this.apiKey,
        data,
        isCacheEnabled() ? cacheKey : undefined,
        options?.abortSignal,
      );
      retainPrediction?.(release);
      cached = creation.cached || shared;
      let prediction = creation.data as ReplicatePrediction;

      logger.debug(`Initial prediction status: ${prediction.status}, ID: ${prediction.id}`);

      // If still processing, poll for completion
      const polled = prediction.status === 'starting' || prediction.status === 'processing';
      if (polled) {
        prediction = await this.pollForCompletion(prediction.id, options?.abortSignal);
      }

      logger.debug('Final Replicate prediction status', {
        modelName: this.modelName,
        status: prediction.status,
        ...getReplicateValueSummary('output', prediction.output),
      });

      if (prediction.status === 'failed') {
        return {
          error: prediction.error || 'Image generation failed',
        };
      }

      response = prediction.output;
      if (
        typeof response === 'string' ||
        (Array.isArray(response) && typeof response[0] === 'string')
      ) {
        cached = (!polled && creation.cached) || !claim();
      }
    }

    // Handle various response formats
    if (!response) {
      return {
        error: 'No output received from Replicate',
      };
    }

    let url: string | undefined;
    if (Array.isArray(response) && response.length > 0) {
      url = response[0];
    } else if (typeof response === 'string') {
      url = response;
    }

    if (!url) {
      return {
        error: `No image URL found in response: ${JSON.stringify(response)}`,
      };
    }

    if (!cached && isCacheEnabled()) {
      try {
        await cache.set(cacheKey, JSON.stringify(response));
      } catch (err) {
        logger.error(`Failed to cache response: ${String(err)}`);
      }
    }

    return {
      output: formatImageOutput(prompt, url),
      cached,
    };
  }
}

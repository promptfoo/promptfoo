import { type FetchWithCacheResult, fetchWithCache } from '../cache';
import logger from '../logger';
import { type GenAISpanContext, type GenAISpanResult, withGenAISpan } from '../tracing/genaiTracer';
import { resolveProviderApiKey } from './credentials';
import { OpenAiChatCompletionProvider } from './openai/chat';
import {
  getRequestTimeoutMs,
  rethrowCallerAbort,
  throwIfAborted,
  withResponseCacheMetadata,
} from './shared';

import type { EnvOverrides } from '../contracts/env';
import type {
  ApiProvider,
  ApiSimilarityProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderClassificationResponse,
  ProviderEmbeddingResponse,
  ProviderOptions,
  ProviderResponse,
  ProviderSimilarityResponse,
} from '../types/index';

const HF_INFERENCE_API_URL = 'https://router.huggingface.co/hf-inference';
const HF_CHAT_API_BASE_URL = 'https://router.huggingface.co/v1';

function singleRow(data: unknown): unknown {
  return Array.isArray(data) && data.length === 1 && Array.isArray(data[0]) ? data[0] : data;
}

function classificationResponse(ret: ProviderClassificationResponse): ProviderResponse {
  return {
    error: ret.error,
    output: JSON.stringify(ret.classification),
    cached: ret.cached,
  };
}

interface HuggingfaceProviderOptions {
  apiKey?: string;
  apiEndpoint?: string;
}

type HuggingfaceTextGenerationOptions = HuggingfaceProviderOptions & {
  top_k?: number;
  top_p?: number;
  temperature?: number;
  repetition_penalty?: number;
  max_new_tokens?: number;
  max_time?: number;
  return_full_text?: boolean;
  num_return_sequences?: number;
  do_sample?: boolean;
  use_cache?: boolean;
  wait_for_model?: boolean;
  // When true, use OpenAI-compatible chat completions format instead of HF Inference API format.
  // Auto-detected if apiEndpoint contains '/v1/chat'.
  chatCompletion?: boolean;
};

const HuggingFaceTextGenerationKeys = new Set<keyof HuggingfaceTextGenerationOptions>([
  'top_k',
  'top_p',
  'temperature',
  'repetition_penalty',
  'max_new_tokens',
  'max_time',
  'return_full_text',
  'num_return_sequences',
  'do_sample',
]);

/**
 * HuggingFace Chat Completion Provider - extends OpenAI provider for HuggingFace's
 * OpenAI-compatible chat completions API at router.huggingface.co/v1/chat/completions.
 *
 * Supports HuggingFace Inference Provider routing via:
 * - Provider suffix in model name: `huggingface:chat:org/model:provider-name`
 * - Config option: `config.inferenceProvider: 'provider-name'`
 *
 * See https://huggingface.co/docs/inference-providers for available providers.
 */
export class HuggingfaceChatCompletionProvider extends OpenAiChatCompletionProvider {
  constructor(modelName: string, providerOptions: ProviderOptions = {}) {
    const config = providerOptions.config || {};

    // Append inference provider suffix if configured and not already in model name
    let resolvedModelName = modelName;
    if (config.inferenceProvider && !modelName.includes(':')) {
      resolvedModelName = `${modelName}:${config.inferenceProvider}`;
    }

    // Determine API base URL: strip /chat/completions suffix if user provided full URL
    let apiBaseUrl = config.apiBaseUrl || config.apiEndpoint;
    if (apiBaseUrl) {
      apiBaseUrl = apiBaseUrl.replace(/\/chat\/completions\/?$/, '');
    } else {
      apiBaseUrl = HF_CHAT_API_BASE_URL;
    }

    super(resolvedModelName, {
      ...providerOptions,
      config: {
        ...config,
        apiBaseUrl,
        apiKeyEnvar: 'HF_TOKEN',
        // Map max_new_tokens to max_tokens if not already set
        ...(config.max_new_tokens !== undefined &&
          config.max_tokens === undefined && { max_tokens: config.max_new_tokens }),
      },
    });
  }

  id(): string {
    return `huggingface:chat:${this.modelName}`;
  }

  toString(): string {
    return `[HuggingFace Chat Provider ${this.modelName}]`;
  }

  getApiUrlDefault(): string {
    return HF_CHAT_API_BASE_URL;
  }

  requiresApiKey(): boolean {
    return false;
  }

  getApiKey(): string | undefined {
    return resolveProviderApiKey({ apiKey: this.config.apiKey }, this.env, [
      'HF_TOKEN',
      'HF_API_TOKEN',
    ]);
  }
}

export class HuggingfaceTextGenerationProvider implements ApiProvider {
  modelName: string;
  config: HuggingfaceTextGenerationOptions;
  env?: EnvOverrides;
  private chatProvider?: HuggingfaceChatCompletionProvider;
  private providerOptions: {
    id?: string;
    config?: HuggingfaceTextGenerationOptions;
    env?: EnvOverrides;
  };

  constructor(
    modelName: string,
    options: { id?: string; config?: HuggingfaceTextGenerationOptions; env?: EnvOverrides } = {},
  ) {
    const { id, config, env } = options;
    this.env = env;
    this.modelName = modelName;
    this.id = id ? () => id : this.id;
    this.config = config || {};
    this.providerOptions = { ...options };
  }

  id(): string {
    return `huggingface:text-generation:${this.modelName}`;
  }

  toString(): string {
    return `[Huggingface Text Generation Provider ${this.modelName}]`;
  }

  getApiKey(): string | undefined {
    return resolveProviderApiKey({ apiKey: this.config.apiKey }, this.env, [
      'HF_TOKEN',
      'HF_API_TOKEN',
    ]);
  }

  getConfig() {
    return Object.keys(this.config).reduce<
      Partial<Record<keyof HuggingfaceTextGenerationOptions, number | boolean | string | undefined>>
    >((options, key) => {
      const optionName = key as keyof HuggingfaceTextGenerationOptions;
      if (HuggingFaceTextGenerationKeys.has(optionName)) {
        options[optionName] = this.config[optionName];
      }
      return options;
    }, {});
  }

  private useChatCompletionFormat(): boolean {
    // Explicit config takes precedence
    if (this.config.chatCompletion !== undefined) {
      return this.config.chatCompletion;
    }
    // Auto-detect based on endpoint URL - only match chat-specific endpoints
    if (this.config.apiEndpoint) {
      return this.config.apiEndpoint.includes('/v1/chat');
    }
    return false;
  }

  private getChatProvider(): HuggingfaceChatCompletionProvider {
    if (!this.chatProvider) {
      this.chatProvider = new HuggingfaceChatCompletionProvider(this.modelName, {
        ...this.providerOptions,
        config: this.config,
      });
    }
    return this.chatProvider;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    throwIfAborted(options?.abortSignal);
    // Delegate to chat provider if using chat completion format
    if (this.useChatCompletionFormat()) {
      return this.getChatProvider().callApi(prompt, context, options);
    }

    // Set up tracing context for Inference API
    const spanContext: GenAISpanContext = {
      system: 'huggingface',
      operationName: 'completion',
      model: this.modelName,
      providerId: this.id(),
      temperature: this.config.temperature,
      topP: this.config.top_p,
      maxTokens: this.config.max_new_tokens,
      testIndex: context?.testIdx ?? (context?.test?.vars?.__testIdx as number | undefined),
      promptLabel: context?.prompt?.label,
      // W3C Trace Context for linking to evaluation trace
      traceparent: context?.traceparent,
    };

    // Result extractor (Huggingface doesn't return token usage by default)
    const resultExtractor = (_response: ProviderResponse): GenAISpanResult => {
      return {};
    };

    return withGenAISpan(
      spanContext,
      () => this.callInferenceApi(prompt, options?.abortSignal),
      resultExtractor,
    );
  }

  async cleanup(): Promise<void> {
    await this.chatProvider?.cleanup();
  }

  private async callInferenceApi(prompt: string, signal?: AbortSignal): Promise<ProviderResponse> {
    const url = this.config.apiEndpoint
      ? this.config.apiEndpoint
      : `${HF_INFERENCE_API_URL}/models/${this.modelName}`;

    // The Inference API reads use_cache and wait_for_model from `options`, not `parameters`.
    const options = {
      ...(this.config.use_cache !== undefined && { use_cache: this.config.use_cache }),
      ...(this.config.wait_for_model !== undefined && {
        wait_for_model: this.config.wait_for_model,
      }),
    };
    const params = {
      inputs: prompt,
      parameters: {
        return_full_text: this.config.return_full_text ?? false,
        ...this.getConfig(),
      },
      ...(Object.keys(options).length > 0 && { options }),
    };

    logger.debug(`Huggingface Inference API request: ${url}`, { params });

    interface HuggingfaceTextGenerationResponse {
      error?: string;
      generated_text?: string;
      [0]?: { generated_text?: string };
    }

    let response: FetchWithCacheResult<HuggingfaceTextGenerationResponse> | undefined;
    try {
      response = await fetchWithCache<HuggingfaceTextGenerationResponse>(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            ...(this.getApiKey() ? { Authorization: `Bearer ${this.getApiKey()}` } : {}),
          },
          body: JSON.stringify(params),
          ...(signal && { signal }),
        },
        getRequestTimeoutMs(),
      );

      logger.debug('Huggingface Inference API response', { data: response.data });

      const data = response.data;
      if (data?.error) {
        return {
          error: `API call error: ${data.error}`,
        };
      }
      throwIfAborted(signal);
      const output = data?.generated_text ?? data?.[0]?.generated_text;
      if (typeof output !== 'string') {
        return {
          error: `Malformed response data: ${data}`,
        };
      }

      return { output };
    } catch (err) {
      rethrowCallerAbort(err, signal);
      return {
        error: `API call error: ${String(err)}. Output:\n${response?.data}`,
      };
    }
  }
}

export class HuggingfaceTextClassificationProvider implements ApiProvider {
  modelName: string;
  config: HuggingfaceProviderOptions;
  env?: EnvOverrides;

  constructor(
    modelName: string,
    options: {
      id?: string;
      config?: HuggingfaceProviderOptions;
      env?: EnvOverrides;
    } = {},
  ) {
    const { id, config, env } = options;
    this.env = env;
    this.modelName = modelName;
    this.id = id ? () => id : this.id;
    this.config = config || {};
  }

  id(): string {
    return `huggingface:text-classification:${this.modelName}`;
  }

  toString(): string {
    return `[Huggingface Text Classification Provider ${this.modelName}]`;
  }

  getApiKey(): string | undefined {
    return resolveProviderApiKey({ apiKey: this.config.apiKey }, this.env, [
      'HF_TOKEN',
      'HF_API_TOKEN',
    ]);
  }

  async callClassificationApi(
    prompt: string,
    options?: CallApiOptionsParams,
  ): Promise<ProviderClassificationResponse> {
    const signal = options?.abortSignal;
    throwIfAborted(signal);
    const params = {
      inputs: prompt,
      parameters: {},
    };

    let response: FetchWithCacheResult<unknown> | undefined;
    try {
      const url = this.config.apiEndpoint
        ? this.config.apiEndpoint
        : `${HF_INFERENCE_API_URL}/models/${this.modelName}`;
      response = await fetchWithCache<unknown>(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(this.getApiKey() ? { Authorization: `Bearer ${this.getApiKey()}` } : {}),
          },
          body: JSON.stringify(params),
          ...(signal && { signal }),
        },
        getRequestTimeoutMs(),
      );

      if (response.data && typeof response.data === 'object' && 'error' in response.data) {
        return {
          error: `API call error: ${response.data.error}`,
        };
      }
      throwIfAborted(signal);
      const items = singleRow(response.data);
      if (
        !Array.isArray(items) ||
        items.length === 0 ||
        !items.every(
          (item) =>
            item &&
            typeof item.label === 'string' &&
            typeof item.score === 'number' &&
            Number.isFinite(item.score),
        )
      ) {
        return {
          error: `Malformed response data: ${response.data}`,
        };
      }

      const scores: Record<string, number> = {};
      items.forEach((item) => {
        scores[item.label] = item.score;
      });

      return {
        classification: scores,
        cached: response.cached,
      };
    } catch (err) {
      rethrowCallerAbort(err, signal);
      return {
        error: `API call error: ${String(err)}. Output:\n${response?.data}`,
      };
    }
  }

  async callApi(
    prompt: string,
    _context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    return classificationResponse(await this.callClassificationApi(prompt, options));
  }
}

type HuggingfaceInferenceOptions = HuggingfaceProviderOptions & {
  use_cache?: boolean;
  wait_for_model?: boolean;
};

export class HuggingfaceFeatureExtractionProvider implements ApiProvider {
  readonly supportsEmbeddingCancellation = true;

  modelName: string;
  config: HuggingfaceInferenceOptions;
  env?: EnvOverrides;

  constructor(
    modelName: string,
    options: { id?: string; config?: HuggingfaceInferenceOptions; env?: EnvOverrides } = {},
  ) {
    const { id, config, env } = options;
    this.env = env;
    this.modelName = modelName;
    this.id = id ? () => id : this.id;
    this.config = config || {};
  }

  id(): string {
    return `huggingface:feature-extraction:${this.modelName}`;
  }

  toString(): string {
    return `[Huggingface Feature Extraction Provider ${this.modelName}]`;
  }

  getApiKey(): string | undefined {
    return resolveProviderApiKey({ apiKey: this.config.apiKey }, this.env, [
      'HF_TOKEN',
      'HF_API_TOKEN',
    ]);
  }

  async callApi(): Promise<ProviderResponse> {
    throw new Error('Cannot use a feature extraction provider for text generation');
  }

  async callEmbeddingApi(
    text: string,
    _context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderEmbeddingResponse> {
    // https://huggingface.co/docs/api-inference/detailed_parameters#feature-extraction-task
    const params = {
      inputs: text,
      options: {
        use_cache: this.config.use_cache,
        wait_for_model: this.config.wait_for_model,
      },
    };

    let response: FetchWithCacheResult<unknown> | undefined;
    try {
      const url = this.config.apiEndpoint
        ? this.config.apiEndpoint
        : `${HF_INFERENCE_API_URL}/models/${this.modelName}`;
      logger.debug('Huggingface API request', { url, params });
      response = await fetchWithCache<unknown>(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(this.getApiKey() ? { Authorization: `Bearer ${this.getApiKey()}` } : {}),
          },
          body: JSON.stringify(params),
          ...(options?.abortSignal && { signal: options.abortSignal }),
        },
        getRequestTimeoutMs(),
      );

      if (response.data && typeof response.data === 'object' && 'error' in response.data) {
        return {
          error: `API call error: ${response.data.error}`,
        };
      }
      const embedding = singleRow(response.data);
      if (
        !Array.isArray(embedding) ||
        embedding.length === 0 ||
        !embedding.every((value) => typeof value === 'number' && Number.isFinite(value))
      ) {
        return {
          error: `Malformed response data: ${response.data}`,
        };
      }

      return withResponseCacheMetadata({ embedding }, response.cached);
    } catch (err) {
      options?.abortSignal?.throwIfAborted();
      return {
        error: `API call error: ${String(err)}. Output:\n${response?.data}`,
      };
    }
  }
}

export class HuggingfaceSentenceSimilarityProvider implements ApiSimilarityProvider {
  modelName: string;
  config: HuggingfaceInferenceOptions;
  env?: EnvOverrides;

  constructor(
    modelName: string,
    options: {
      id?: string;
      config?: HuggingfaceInferenceOptions;
      env?: EnvOverrides;
    } = {},
  ) {
    const { id, config, env } = options;
    this.env = env;
    this.modelName = modelName;
    this.id = id ? () => id : this.id;
    this.config = config || {};
  }

  id(): string {
    return `huggingface:sentence-similarity:${this.modelName}`;
  }

  getApiKey(): string | undefined {
    return resolveProviderApiKey({ apiKey: this.config.apiKey }, this.env, [
      'HF_TOKEN',
      'HF_API_TOKEN',
    ]);
  }

  toString(): string {
    return `[Huggingface Sentence Similarity Provider ${this.modelName}]`;
  }

  async callApi(): Promise<ProviderResponse> {
    throw new Error('Cannot use a sentence similarity provider for text generation');
  }

  async callSimilarityApi(expected: string, input: string): Promise<ProviderSimilarityResponse> {
    // https://huggingface.co/docs/api-inference/detailed_parameters#sentence-similarity-task
    const params = {
      inputs: {
        source_sentence: expected,
        sentences: [input],
      },
      options: {
        use_cache: this.config.use_cache,
        wait_for_model: this.config.wait_for_model,
      },
    };

    interface HuggingfaceSentenceSimilarityResponse {
      error?: string;
      [0]?: number;
    }

    let response:
      | FetchWithCacheResult<HuggingfaceSentenceSimilarityResponse | number[]>
      | undefined;
    try {
      const url = this.config.apiEndpoint
        ? this.config.apiEndpoint
        : `${HF_INFERENCE_API_URL}/models/${this.modelName}`;
      response = await fetchWithCache<HuggingfaceSentenceSimilarityResponse | number[]>(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(this.getApiKey() ? { Authorization: `Bearer ${this.getApiKey()}` } : {}),
          },
          body: JSON.stringify(params),
        },
        getRequestTimeoutMs(),
      );

      if (typeof response.data === 'object' && 'error' in response.data) {
        return {
          error: `API call error: ${response.data.error}`,
        };
      }
      if (!Array.isArray(response.data)) {
        return {
          error: `Malformed response data: ${response.data}`,
        };
      }

      return {
        similarity: response.data[0],
        cached: response.cached,
      };
    } catch (err) {
      return {
        error: `API call error: ${String(err)}. Output:\n${response?.data}`,
      };
    }
  }
}

type HuggingfaceTokenClassificationOptions = HuggingfaceProviderOptions & {
  aggregation_strategy?: string;
  use_cache?: boolean;
  wait_for_model?: boolean;
};

export class HuggingfaceTokenExtractionProvider implements ApiProvider {
  modelName: string;
  config: HuggingfaceTokenClassificationOptions;
  env?: EnvOverrides;

  constructor(
    modelName: string,
    options: {
      id?: string;
      config?: HuggingfaceTokenClassificationOptions;
      env?: EnvOverrides;
    } = {},
  ) {
    const { id, config, env } = options;
    this.env = env;
    this.modelName = modelName;
    this.id = id ? () => id : this.id;
    this.config = config || {};
  }

  id(): string {
    return `huggingface:token-classification:${this.modelName}`;
  }

  getApiKey(): string | undefined {
    return resolveProviderApiKey({ apiKey: this.config.apiKey }, this.env, [
      'HF_TOKEN',
      'HF_API_TOKEN',
    ]);
  }

  async callClassificationApi(
    input: string,
    options?: CallApiOptionsParams,
  ): Promise<ProviderClassificationResponse> {
    const signal = options?.abortSignal;
    throwIfAborted(signal);
    const params = {
      inputs: input,
      parameters: {
        aggregation_strategy: this.config.aggregation_strategy || 'simple',
      },
      options: {
        use_cache: this.config.use_cache === undefined ? true : this.config.use_cache,
        wait_for_model: this.config.wait_for_model || false,
      },
    };

    type TokenClassificationData =
      | null
      | { error?: string }
      | Array<{ entity_group?: string | null; entity?: string | null; score: number }>;
    let response: FetchWithCacheResult<TokenClassificationData> | undefined;
    try {
      const url = this.config.apiEndpoint
        ? this.config.apiEndpoint
        : `${HF_INFERENCE_API_URL}/models/${this.modelName}`;
      response = await fetchWithCache<TokenClassificationData>(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(this.getApiKey() ? { Authorization: `Bearer ${this.getApiKey()}` } : {}),
          },
          body: JSON.stringify(params),
          ...(signal && { signal }),
        },
        getRequestTimeoutMs(),
      );

      if (response.data !== null && typeof response.data === 'object' && 'error' in response.data) {
        return {
          error: `API call error: ${response.data.error}`,
        };
      }
      throwIfAborted(signal);
      if (!Array.isArray(response.data)) {
        return {
          error: `Malformed response data: ${response.data}`,
        };
      }

      const scores = new Map<string, number>();
      for (const item of response.data) {
        const label = item?.entity_group ?? item?.entity;
        if (typeof label !== 'string' || !label || !Number.isFinite(item.score)) {
          return { error: `Malformed response data: ${JSON.stringify(item)}` };
        }
        scores.set(label, Math.max(scores.get(label) ?? -Infinity, item.score));
      }
      return { classification: Object.fromEntries(scores), cached: response.cached };
    } catch (err) {
      rethrowCallerAbort(err, signal);
      return {
        error: `API call error: ${String(err)}. Output:\n${response?.data}`,
      };
    }
  }

  async callApi(
    prompt: string,
    _context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    return classificationResponse(await this.callClassificationApi(prompt, options));
  }
}

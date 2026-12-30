import logger from '../../logger';
import { fetchProviderApi } from '../fetch';
import { getRequestTimeoutMs, shouldBustProviderCache, withResponseCacheMetadata } from '../shared';
import { OpenAiGenericProvider } from '.';
import { calculateOpenAIUsageCost } from './billing';
import {
  appendOpenAiApiPath,
  assertOpenAiApiModel,
  getTokenUsage,
  normalizeOpenAiBillingModelName,
} from './util';

import type { FetchWithCacheResult } from '../../cache';
import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderEmbeddingResponse,
} from '../../types/index';
import type { ProviderOptions } from '../../types/providers';
import type { OpenAiSharedOptions } from './types';

type OpenAiEmbeddingOptions = OpenAiSharedOptions & {
  passthrough?: object;
};

function decodeBase64Embedding(value: string): number[] {
  const bytes = Buffer.from(value, 'base64');
  const canonical = bytes.toString('base64');
  if (
    bytes.length === 0 ||
    bytes.length % Float32Array.BYTES_PER_ELEMENT !== 0 ||
    (value !== canonical && value !== canonical.replace(/=+$/, ''))
  ) {
    throw new Error('Invalid base64 embedding in OpenAI embeddings API response');
  }

  const embedding = Array.from(
    { length: bytes.length / Float32Array.BYTES_PER_ELEMENT },
    (_, index) => bytes.readFloatLE(index * Float32Array.BYTES_PER_ELEMENT),
  );
  if (embedding.some((number) => !Number.isFinite(number))) {
    throw new Error('Invalid base64 embedding in OpenAI embeddings API response');
  }
  return embedding;
}

export class OpenAiEmbeddingProvider extends OpenAiGenericProvider {
  readonly supportsEmbeddingCancellation = true;

  declare config: OpenAiEmbeddingOptions;

  constructor(
    modelName: string,
    options: Pick<ProviderOptions<OpenAiEmbeddingOptions>, 'config' | 'id' | 'env'> = {},
  ) {
    super(modelName, options);
  }

  protected getBillingModelName(config: OpenAiSharedOptions): string {
    const passthroughModel = (config as OpenAiSharedOptions & { passthrough?: { model?: unknown } })
      .passthrough?.model;
    return typeof passthroughModel === 'string'
      ? passthroughModel
      : super.getBillingModelName(config);
  }

  async callEmbeddingApi(
    text: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderEmbeddingResponse> {
    // Validate API key first (like chat provider)
    if (this.requiresApiKey() && !this.getApiKey()) {
      return {
        error: this.getMissingApiKeyErrorMessage(),
      };
    }

    // Validate input type to catch objects early
    if (typeof text !== 'string') {
      return {
        error: `Invalid input type for embedding API. Expected string, got ${typeof text}. Input: ${JSON.stringify(text)}`,
      };
    }

    const body = {
      input: text,
      model: this.modelName,
      ...(this.config.passthrough || {}),
    };
    assertOpenAiApiModel(body.model, this.getApiUrl());

    let response: FetchWithCacheResult<{ data?: { embedding?: unknown }[]; usage?: unknown }>;
    try {
      const apiKey = this.getApiKey();
      response = await fetchProviderApi(
        appendOpenAiApiPath(this.getApiUrl(), 'embeddings'),
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
            ...this.getOpenAiRequestHeaders(),
          },
          body: JSON.stringify(body),
          ...(options?.abortSignal && { signal: options.abortSignal }),
        },
        getRequestTimeoutMs(),
        'json',
        shouldBustProviderCache(context),
        this.config.maxRetries,
      );
    } catch (err) {
      options?.abortSignal?.throwIfAborted();
      logger.error(`API call error: ${String(err)}`);
      return {
        error: `API call error: ${String(err)}`,
      };
    }

    const { data, cached, status, statusText, latencyMs, deleteFromCache } = response;
    if (status && (status < 200 || status >= 300)) {
      return {
        error: `API error: ${status} ${statusText || 'Unknown error'}\n${typeof data === 'string' ? data : JSON.stringify(data)}`,
      };
    }

    const invalidResponse = async (error: string) => {
      await deleteFromCache?.().catch(() =>
        logger.warn('Failed to evict invalid OpenAI embedding'),
      );
      return { error };
    };
    const embedding = data?.data?.[0]?.embedding;
    if (!embedding) {
      return invalidResponse('No embedding found in OpenAI embeddings API response');
    }
    try {
      if (
        typeof embedding !== 'string' &&
        (!Array.isArray(embedding) || embedding.length === 0 || !embedding.every(Number.isFinite))
      ) {
        throw new Error('Invalid embedding in OpenAI embeddings API response');
      }
      const billingModelName = this.getBillingModelName(this.config);
      const billingLookupModel = normalizeOpenAiBillingModelName(billingModelName);
      return withResponseCacheMetadata(
        {
          embedding: typeof embedding === 'string' ? decodeBase64Embedding(embedding) : embedding,
          latencyMs,
          tokenUsage: getTokenUsage(data, false),
          cost: calculateOpenAIUsageCost(billingLookupModel, this.config, data.usage),
        },
        cached,
      );
    } catch (err) {
      logger.error(`Response parsing error: ${String(err)}`);
      return invalidResponse(`API error: ${String(err)}`);
    }
  }
}

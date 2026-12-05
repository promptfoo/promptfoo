import {
  getCache,
  getCacheClearGeneration,
  getCacheTtlMs,
  getScopedCacheKey,
  isCacheEnabled,
} from '../../cache';
import { getEnvFloat, getEnvInt, getEnvString } from '../../envars';
import logger from '../../logger';
import { createEmptyTokenUsage } from '../../util/tokenUsageUtils';
import { AnthropicGenericProvider, hashAnthropicCacheValue } from './generic';
import { getAnthropicProviderId, legacyCompletionModels } from './types';
import { formatLegacyCompletionPrompt } from './util';

import type { ProviderResponse } from '../../types/index';
import type { ProviderOptions } from '../../types/providers';
import type { AnthropicCompletionOptions } from './types';

interface CompletionRequest {
  model: string;
  prompt: string;
  max_tokens_to_sample: number;
  temperature: number;
  stop_sequences: string[];
}

interface CompletionResponse {
  model: string;
  stop_reason: string | null;
  type: 'completion';
  completion: string;
}

function getCompletionRequestMetadata(params: CompletionRequest) {
  return {
    model: params.model,
    promptLength: params.prompt.length,
    max_tokens_to_sample: params.max_tokens_to_sample,
    temperature: params.temperature,
    stopSequenceCount: Array.isArray(params.stop_sequences)
      ? params.stop_sequences.length
      : undefined,
  };
}

function getCompletionResponseMetadata(response: CompletionResponse) {
  return {
    model: response.model,
    stopReason: response.stop_reason,
    type: response.type,
    completionLength: response.completion.length,
  };
}

export class AnthropicCompletionProvider extends AnthropicGenericProvider {
  // Anthropic retired these models on July 21, 2025. Keep routing for compatible gateways.
  static ANTHROPIC_COMPLETION_MODELS: string[] = [...legacyCompletionModels];

  declare config: AnthropicCompletionOptions;

  constructor(
    modelName: string,
    options: Pick<
      ProviderOptions<AnthropicCompletionOptions>,
      'config' | 'id' | 'label' | 'env'
    > = {},
  ) {
    super(modelName, options);
  }

  id(): string {
    return getAnthropicProviderId(this.modelName, 'completion');
  }

  async callApi(prompt: string): Promise<ProviderResponse> {
    if (!this.apiKey) {
      throw new Error(
        'Anthropic API key is not set. Set the ANTHROPIC_API_KEY environment variable or add `apiKey` to the provider config.',
      );
    }

    let stop: string[];
    try {
      stop = getEnvString('ANTHROPIC_STOP')
        ? JSON.parse(getEnvString('ANTHROPIC_STOP') || '')
        : ['<|im_end|>', '<|endoftext|>'];
    } catch (err) {
      throw new Error(`ANTHROPIC_STOP is not a valid JSON string: ${err}`);
    }

    const scopedTemperature = Number.parseFloat(this.env?.ANTHROPIC_TEMPERATURE ?? '');
    const params: CompletionRequest = {
      model: this.modelName,
      prompt: formatLegacyCompletionPrompt(prompt),
      max_tokens_to_sample:
        this.config?.max_tokens_to_sample ?? getEnvInt('ANTHROPIC_MAX_TOKENS', 1024),
      temperature:
        this.config.temperature ??
        (Number.isNaN(scopedTemperature)
          ? getEnvFloat('ANTHROPIC_TEMPERATURE', 0)
          : scopedTemperature),
      stop_sequences: stop,
    };

    logger.debug('Calling Anthropic API', { params: getCompletionRequestMetadata(params) });

    const cache = await getCache();
    const cacheKey = `anthropic:completion:${this.modelName}:${this.getCacheIdentityHash()}:${this.getCacheNamespace()}:${hashAnthropicCacheValue(params)}`;
    const ephemeralCacheKey = getScopedCacheKey(cacheKey);
    const cacheClearGeneration = getCacheClearGeneration();
    const shouldUseResponseCache = isCacheEnabled() && !this.hasCustomHeaders();

    if (shouldUseResponseCache) {
      // Try to get the cached response
      const cachedResponse = await this.getCachedResponse(
        cache,
        cacheKey,
        ephemeralCacheKey,
        cacheClearGeneration,
      );
      if (cachedResponse) {
        logger.debug('Returning cached Anthropic completion response', { model: this.modelName });
        return {
          output: JSON.parse(cachedResponse as string),
          tokenUsage: createEmptyTokenUsage(),
          cached: true,
        };
      }
    }

    let response;
    try {
      response = await this.anthropic.post<CompletionResponse>('/v1/complete', {
        body: params,
        headers: this.config.headers,
      });
    } catch (err) {
      return {
        error: `API call error: ${String(err)}`,
      };
    }
    logger.debug('\tAnthropic API response', { response: getCompletionResponseMetadata(response) });
    if (shouldUseResponseCache) {
      try {
        await this.setCachedResponse(
          cache,
          cacheKey,
          ephemeralCacheKey,
          cacheClearGeneration,
          getCacheTtlMs(),
          JSON.stringify(response.completion),
        );
      } catch (err) {
        logger.error(`Failed to cache response: ${String(err)}`);
      }
    }
    // No try/catch here: `response.completion` was already dereferenced above by
    // getCompletionResponseMetadata (outside any try), so a malformed response has
    // already thrown by this point, and createEmptyTokenUsage cannot throw.
    return {
      output: response.completion,
      tokenUsage: { ...createEmptyTokenUsage(), numRequests: 1 }, // Legacy Completion API doesn't expose token usage in its response type
    };
  }
}

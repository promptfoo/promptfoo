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
  // NOTE: As of March 15, 2025, all legacy completion models are retired
  // and should not be used for new applications.
  // Recommended alternatives — these are Messages API models, so migrating means switching
  // provider too (`anthropic:messages:<model>`), not just changing the id here:
  // - For claude-1.x and claude-instant-1.x: use anthropic:messages:claude-haiku-4-5
  // - For claude-2.x: use anthropic:messages:claude-sonnet-4-6
  static ANTHROPIC_COMPLETION_MODELS = [
    // All models below are deprecated and will be retired soon
    // Only kept for reference - migrate to newer models in new code
    'claude-2.0', // Deprecated, retiring July 21, 2025
    'claude-2.1', // Deprecated, retiring July 21, 2025
  ];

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

  private getTemperature(): number {
    const scopedTemperature = Number.parseFloat(this.env?.ANTHROPIC_TEMPERATURE ?? '');
    return (
      this.config.temperature ??
      (Number.isNaN(scopedTemperature)
        ? getEnvFloat('ANTHROPIC_TEMPERATURE', 0)
        : scopedTemperature)
    );
  }

  private getMaxTokens(): number {
    return this.config?.max_tokens_to_sample ?? getEnvInt('ANTHROPIC_MAX_TOKENS', 1024);
  }

  override getFingerprintConfig() {
    return {
      ...super.getFingerprintConfig(),
      temperature: this.getTemperature(),
      max_tokens_to_sample: this.getMaxTokens(),
    };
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

    const params: CompletionRequest = {
      model: this.modelName,
      prompt: formatLegacyCompletionPrompt(prompt),
      max_tokens_to_sample: this.getMaxTokens(),
      temperature: this.getTemperature(),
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

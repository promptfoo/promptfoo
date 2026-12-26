import invariant from '../../util/invariant';
import { isSafeTokenCount } from '../../util/numeric';
import { resolveConfiguredApiKey } from '../credentials';
import { type OpenAiChatCompletionCostData, OpenAiChatCompletionProvider } from '../openai/chat';
import { serializeProvider } from '../serialization';
import { trimTrailingSlashes } from './transport';

import type { ApiProvider, ProviderOptions } from '../../types/index';
import type { OpenAiCompletionOptions, OpenAiSharedOptions } from '../openai/types';

const API_BASE_URL = 'https://api.hyperbolic.ai/inference/v1';

// USD per million tokens. https://www.hyperbolic.ai/docs/inference/overview#available-models
const rates = new Map<string, [input: number, cachedInput: number, output: number]>([
  ['glm-5.3-flash', [0.15, 0.03, 0.5]],
  ['glm-5.3', [1.4, 0.26, 4.4]],
  ['kimi-k3', [3, 0.3, 15]],
  ['minimax-m3', [0.3, 0.06, 1.2]],
  ['deepseek-v4.1-flash', [0.3, 0.006, 1.2]],
  ['deepseek-v4-flash-0731', [0.06, 0.015, 0.18]],
  ['nemotron-3-ultra-550b-a55b', [0.5, 0.1, 2.2]],
  ['step-5-preview', [1, 0.1, 2.7]],
  ['mimo-v2.6-flash', [0.14, 0.0028, 0.28]],
  ['hy4-preview', [0.834, 0.042, 2.501]],
]);

export class HyperbolicProvider extends OpenAiChatCompletionProvider {
  constructor(modelName: string, providerOptions: ProviderOptions) {
    super(modelName, {
      ...providerOptions,
      config: {
        ...providerOptions.config,
        apiBaseUrl: providerOptions.config?.apiBaseUrl || API_BASE_URL,
      },
    });
  }

  private isHosted(config: OpenAiSharedOptions = this.config): boolean {
    return trimTrailingSlashes(this.getApiUrl(config)) === API_BASE_URL;
  }

  override getApiKey(config: OpenAiSharedOptions = this.config): string | undefined {
    if (new URL(this.getApiUrl(config)).hostname === 'api.hyperbolic.xyz') {
      throw new Error(
        'Hyperbolic retired this endpoint. Remove the URL override and use a new sk_live_ key.',
      );
    }
    // Choose the ambient key only for the hosted API. An explicit variable that
    // fails to resolve must never fall through to another vendor or credential.
    const apiKeyEnvar =
      config.apiKeyEnvar ?? (this.isHosted(config) ? 'HYPERBOLIC_API_KEY' : undefined);
    return resolveConfiguredApiKey({
      config: { apiKey: config.apiKey, apiKeyEnvar },
      env: this.env,
    });
  }

  protected override getMissingApiKeyErrorMessage(
    config: OpenAiSharedOptions = this.config,
  ): string {
    if (config.apiKeyEnvar || this.isHosted(config)) {
      return super.getMissingApiKeyErrorMessage({
        ...config,
        apiKeyEnvar: config.apiKeyEnvar || 'HYPERBOLIC_API_KEY',
      });
    }
    return 'API key is not set. Set config.apiKey or config.apiKeyEnvar for the custom endpoint.';
  }

  id(): string {
    return `hyperbolic:${this.modelName}`;
  }

  toString(): string {
    return `[Hyperbolic Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, 'hyperbolic');
  }

  protected override calculateResponseCost(
    data: OpenAiChatCompletionCostData,
    config: OpenAiCompletionOptions,
    cached: boolean,
  ): number | undefined {
    if (cached) {
      return 0;
    }
    const usage = data.usage;
    const cacheHits = usage?.prompt_tokens_details?.cached_tokens ?? 0;
    if (
      !usage ||
      !isSafeTokenCount(usage.prompt_tokens) ||
      !isSafeTokenCount(usage.completion_tokens) ||
      !isSafeTokenCount(cacheHits) ||
      cacheHits > usage.prompt_tokens
    ) {
      return undefined;
    }
    const model = (config.passthrough as { model?: string } | undefined)?.model ?? this.modelName;
    const rate = this.isHosted() ? rates.get(model) : undefined;
    const inputOverride = config.inputCost ?? config.cost;
    const input = inputOverride ?? (rate && rate[0] / 1e6);
    const output = config.outputCost ?? config.cost ?? (rate && rate[2] / 1e6);
    if (input === undefined || output === undefined) {
      return undefined;
    }
    const cachedInput = inputOverride ?? (rate && rate[1] / 1e6) ?? input;
    // Completion tokens already include any reasoning tokens.
    return (
      (usage.prompt_tokens - cacheHits) * input +
      cacheHits * cachedInput +
      usage.completion_tokens * output
    );
  }
}

export function createHyperbolicProvider(
  providerPath: string,
  options: ProviderOptions = {},
): ApiProvider {
  const modelName = providerPath.split(':').slice(1).join(':');
  invariant(modelName, 'Model name is required');
  return new HyperbolicProvider(modelName, options);
}

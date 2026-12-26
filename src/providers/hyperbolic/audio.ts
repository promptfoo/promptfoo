import { resolveConfiguredApiKey } from '../credentials';
import { serializeProvider } from '../serialization';
import { getHyperbolicMediaUrl, requestHyperbolicJson } from './transport';

import type { EnvOverrides } from '../../types/env';
import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';
import type { ApiProvider } from '../../types/providers';

export type HyperbolicAudioOptions = {
  cost?: number;
  apiKey?: string;
  apiKeyEnvar?: string;
  apiBaseUrl?: string;
  model?: string;
  voice?: string;
  speaker?: string;
  speed?: number;
  language?: string;
  sdp_ratio?: number;
  noise_scale?: number;
  noise_scale_w?: number;
};

export class HyperbolicAudioProvider implements ApiProvider {
  modelName: string;
  config: HyperbolicAudioOptions;
  env?: EnvOverrides;

  constructor(
    modelName: string,
    options: { config?: HyperbolicAudioOptions; id?: string; env?: EnvOverrides } = {},
  ) {
    this.modelName = modelName || 'Melo-TTS';
    this.config = options.config || {};
    this.env = options.env;
  }

  toJSON() {
    return serializeProvider(this, 'hyperbolic:audio');
  }

  getApiKey(): string | undefined {
    return resolveConfiguredApiKey(this);
  }

  getApiUrl(): string {
    return getHyperbolicMediaUrl(this.config.apiBaseUrl);
  }

  id(): string {
    return `hyperbolic:audio:${this.modelName}`;
  }

  toString(): string {
    return `[Hyperbolic Audio Provider ${this.modelName}]`;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    callApiOptions?.abortSignal?.throwIfAborted();
    const baseUrl = this.getApiUrl();
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new Error(
        'API key is not set. Set config.apiKey or config.apiKeyEnvar for the custom endpoint.',
      );
    }

    const config = {
      ...this.config,
      ...context?.prompt?.config,
    } as HyperbolicAudioOptions;

    const endpoint = '/audio/generation';

    const body: Record<string, unknown> = {
      text: prompt,
      model: config.model || (this.modelName === 'Melo-TTS' ? undefined : this.modelName),
    };

    for (const key of [
      'voice',
      'speed',
      'language',
      'speaker',
      'sdp_ratio',
      'noise_scale',
      'noise_scale_w',
    ] as const) {
      if (config[key] !== undefined && config[key] !== '') {
        body[key] = config[key];
      }
    }

    const result = await requestHyperbolicJson<{ audio?: string }>(
      `${baseUrl}${endpoint}`,
      apiKey,
      body,
      context,
      callApiOptions?.abortSignal,
    );
    if (!result.ok) {
      return { error: result.error };
    }
    const { data, cached, latencyMs } = result;

    if (typeof data.audio !== 'string' || !data.audio.trim()) {
      return {
        error: 'No audio data returned from API',
      };
    }

    const cost = cached ? 0 : config.cost === undefined ? undefined : prompt.length * config.cost;

    return {
      output: data.audio,
      cached,
      latencyMs,
      cost,
      isBase64: true,
      audio: {
        data: data.audio,
        format: 'wav',
      },
    };
  }
}

export function createHyperbolicAudioProvider(
  providerPath: string,
  options: { config?: HyperbolicAudioOptions; id?: string; env?: EnvOverrides } = {},
): ApiProvider {
  const splits = providerPath.split(':');
  const modelName = splits.slice(2).join(':') || 'Melo-TTS';
  return new HyperbolicAudioProvider(modelName, options);
}

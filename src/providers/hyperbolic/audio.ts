import { resolveConfiguredApiKey } from '../credentials';
import { serializeProvider } from '../serialization';
import {
  getHyperbolicMediaCost,
  getHyperbolicMediaUrl,
  type HyperbolicJsonResponse,
  requestHyperbolicJson,
} from './transport';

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

  getApiUrl(path = ''): string {
    return getHyperbolicMediaUrl(this.config.apiBaseUrl, path);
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
    const url = this.getApiUrl('/audio/generation');
    const config = {
      ...this.config,
      ...context?.prompt?.config,
    } as HyperbolicAudioOptions;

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

    const toResponse = ({
      data,
      cached,
      latencyMs,
    }: HyperbolicJsonResponse<{ audio?: string }>): ProviderResponse => {
      if (typeof data.audio !== 'string' || !data.audio.trim()) {
        return {
          error: 'No audio data returned from API',
        };
      }

      return {
        output: data.audio,
        cached,
        latencyMs,
        cost: getHyperbolicMediaCost(cached, config.cost, prompt.length),
        isBase64: true,
        audio: {
          data: data.audio,
          format: 'wav',
        },
      };
    };
    const result = await requestHyperbolicJson<{ audio?: string }>(
      url,
      this.getApiKey(),
      body,
      context,
      callApiOptions?.abortSignal,
      undefined,
      { provider: this, prompt, toResponse },
    );
    return result.ok ? toResponse(result) : { error: result.error };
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

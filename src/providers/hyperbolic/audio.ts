import { resolveConfiguredApiKey } from '../credentials';
import { getHyperbolicMediaUrl, requestHyperbolicJson } from './transport';

import type { EnvOverrides } from '../../types/env';
import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';
import type { ApiProvider } from '../../types/providers';

export type HyperbolicAudioOptions = {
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
    };

    if (config.model) {
      body.model = config.model;
    }
    if (config.voice) {
      body.voice = config.voice;
    }
    if (config.speed !== undefined) {
      body.speed = config.speed;
    }
    if (config.language) {
      body.language = config.language;
    }
    if (config.speaker) {
      body.speaker = config.speaker;
    }
    for (const parameter of ['sdp_ratio', 'noise_scale', 'noise_scale_w'] as const) {
      if (config[parameter] !== undefined) {
        body[parameter] = config[parameter];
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

    try {
      if (!data.audio) {
        return {
          error: 'No audio data returned from API',
        };
      }

      const cost = cached ? 0 : (prompt.length / 1000) * 0.001;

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
    } catch (err) {
      return {
        error: `API error: ${String(err)}: ${JSON.stringify(data)}`,
      };
    }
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

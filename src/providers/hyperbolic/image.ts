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

export type HyperbolicImageOptions = {
  cost?: number;
  apiKey?: string;
  apiKeyEnvar?: string;
  apiBaseUrl?: string;
  model_name?: string;
  prompt?: string;
  height?: number;
  width?: number;
  backend?: 'auto' | 'tvm' | 'torch';
  prompt_2?: string;
  negative_prompt?: string;
  negative_prompt_2?: string;
  image?: string;
  strength?: number;
  seed?: number;
  cfg_scale?: number;
  sampler?: string;
  steps?: number;
  style_preset?: string;
  enable_refiner?: boolean;
  controlnet_name?: string;
  controlnet_image?: string;
  loras?: Record<string, number>;
  response_format?: 'url' | 'b64_json';
};

const NO_IMAGES_ERROR = 'No images returned from API';

const imageAliases = new Map([
  ['flux-dev', 'Flux.1-dev'],
  ['flux.1-dev', 'Flux.1-dev'],
  ['FLUX.1-dev', 'Flux.1-dev'],
  ['sdxl', 'SDXL1.0-base'],
  ['sdxl-base', 'SDXL1.0-base'],
  ['stable-diffusion-1.5', 'SD1.5'],
  ['sd-1.5', 'SD1.5'],
  ['stable-diffusion-2', 'SD2'],
  ['sd-2', 'SD2'],
  ['segmind-sd-1b', 'SSD'],
  ['sdxl-turbo', 'SDXL-turbo'],
  ['sdxl-controlnet', 'SDXL-ControlNet'],
  ['sd1.5-controlnet', 'SD1.5-ControlNet'],
]);

function imageType(base64: string): string {
  if (base64.startsWith('iVBORw0KGgo')) {
    return 'png';
  }
  if (base64.startsWith('UklGR')) {
    return 'webp';
  }
  if (base64.startsWith('R0lGOD')) {
    return 'gif';
  }
  return 'jpeg';
}

export class HyperbolicImageProvider implements ApiProvider {
  modelName: string;
  config: HyperbolicImageOptions;
  env?: EnvOverrides;

  constructor(
    modelName: string,
    options: { config?: HyperbolicImageOptions; id?: string; env?: EnvOverrides } = {},
  ) {
    this.modelName = modelName;
    this.config = options.config || {};
    this.env = options.env;
  }

  toJSON() {
    return serializeProvider(this, 'hyperbolic:image');
  }

  getApiKey(): string | undefined {
    return resolveConfiguredApiKey(this);
  }

  getApiUrl(path = ''): string {
    return getHyperbolicMediaUrl(this.config.apiBaseUrl, path);
  }

  id(): string {
    return `hyperbolic:image:${this.modelName}`;
  }

  toString(): string {
    return `[Hyperbolic Image Provider ${this.modelName}]`;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    callApiOptions?.abortSignal?.throwIfAborted();
    const url = this.getApiUrl('/image/generation');
    const config = {
      ...this.config,
      ...context?.prompt?.config,
    } as HyperbolicImageOptions;

    const modelName = config.model_name || imageAliases.get(this.modelName) || this.modelName;
    const responseFormat = config.response_format || 'url';

    const body: Record<string, unknown> = {
      model_name: modelName,
      prompt,
      height: config.height || 1024,
      width: config.width || 1024,
      backend: config.backend || 'auto',
    };

    for (const key of [
      'prompt_2',
      'negative_prompt',
      'negative_prompt_2',
      'image',
      'strength',
      'seed',
      'cfg_scale',
      'sampler',
      'steps',
      'style_preset',
      'enable_refiner',
      'controlnet_name',
      'controlnet_image',
      'loras',
    ] as const) {
      if (config[key] !== undefined && config[key] !== '') {
        body[key] = config[key];
      }
    }

    const toResponse = ({
      data,
      cached,
      latencyMs,
    }: HyperbolicJsonResponse<{ images?: { image: string }[] }>): ProviderResponse => {
      const imageData = Array.isArray(data?.images) ? data.images[0]?.image : undefined;
      if (typeof imageData !== 'string' || !imageData.trim()) {
        return { error: NO_IMAGES_ERROR };
      }
      const json = responseFormat === 'b64_json';
      return {
        output: json
          ? JSON.stringify({ data: [{ b64_json: imageData }] })
          : `data:image/${imageType(imageData)};base64,${imageData}`,
        cached,
        latencyMs,
        cost: getHyperbolicMediaCost(cached, config.cost),
        ...(json ? { isBase64: true, format: 'json' } : {}),
      };
    };
    const result = await requestHyperbolicJson<{ images?: { image: string }[] }>(
      url,
      this.getApiKey(),
      body,
      context,
      callApiOptions?.abortSignal,
      NO_IMAGES_ERROR,
      { provider: this, prompt, toResponse },
    );
    return result.ok ? toResponse(result) : { error: result.error };
  }
}

export function createHyperbolicImageProvider(
  providerPath: string,
  options: { config?: HyperbolicImageOptions; id?: string; env?: EnvOverrides } = {},
): ApiProvider {
  const splits = providerPath.split(':');
  const modelName = splits.slice(2).join(':') || 'SDXL1.0-base';
  return new HyperbolicImageProvider(modelName, options);
}

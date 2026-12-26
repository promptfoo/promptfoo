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

export function formatHyperbolicImageOutput(
  imageData: string,
  _prompt: string,
  responseFormat?: string,
): string {
  if (responseFormat === 'b64_json') {
    // Return structured JSON for b64_json format
    return JSON.stringify({
      data: [{ b64_json: imageData }],
    });
  } else {
    // For URL format or default, format as data URL for proper rendering
    // Determine image format from base64 header
    let mimeType = 'image/jpeg'; // Default to JPEG
    if (imageData.startsWith('/9j/')) {
      mimeType = 'image/jpeg';
    } else if (imageData.startsWith('iVBORw0KGgo')) {
      mimeType = 'image/png';
    } else if (imageData.startsWith('UklGR')) {
      mimeType = 'image/webp';
    }

    // Return as data URL for proper image rendering in the viewer
    return `data:${mimeType};base64,${imageData}`;
  }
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

  getApiUrl(): string {
    return getHyperbolicMediaUrl(this.config.apiBaseUrl);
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
    } as HyperbolicImageOptions;

    const modelName = config.model_name || imageAliases.get(this.modelName) || this.modelName;
    const endpoint = '/image/generation';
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

    const result = await requestHyperbolicJson<{ images?: { image: string }[] }>(
      `${baseUrl}${endpoint}`,
      apiKey,
      body,
      context,
      callApiOptions?.abortSignal,
      NO_IMAGES_ERROR,
    );
    if (!result.ok) {
      return { error: result.error };
    }
    const { data, cached, latencyMs } = result;

    const imageData = Array.isArray(data?.images) ? data.images[0]?.image : undefined;
    if (typeof imageData !== 'string' || !imageData.trim()) {
      return { error: NO_IMAGES_ERROR };
    }
    const cost = cached ? 0 : config.cost;

    // Format the output for proper rendering
    const formattedOutput = formatHyperbolicImageOutput(imageData, prompt, responseFormat);

    return {
      output: formattedOutput,
      cached,
      latencyMs,
      cost,
      ...(responseFormat === 'b64_json' ? { isBase64: true, format: 'json' } : {}),
    };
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

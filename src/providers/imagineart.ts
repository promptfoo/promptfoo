/**
 * ImagineArt provider for image and video generation.
 *
 * The API is asynchronous: submitting a job returns a generation id, and the
 * result is polled from the status endpoint until it completes.
 *
 * API docs: https://docs.imagine.art
 */

import { fetchWithCache } from '../cache';
import { getEnvString, getProviderEnvString } from '../envars';
import logger from '../logger';
import { ellipsize } from '../util/text';
import { getRequestTimeoutMs } from './shared';
import { formatVideoOutput } from './video/utils';

import type { EnvOverrides } from '../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../types/index';

const IMAGINEART_API_BASE = 'https://api.imagine.art/v1';
const POLL_INTERVAL_MS = 3000;
const DEFAULT_TIMEOUT_MS = 600000;

export type ImagineArtModelType = 'image' | 'video';

interface ImagineArtConfig {
  apiKey?: string;
  apiBaseUrl?: string;
  aspect_ratio?: string;
  resolution?: string;
  duration?: number;
  generate_audio?: boolean;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

interface ImagineArtSubmitResponse {
  status?: string;
  message?: string;
  error?: string;
  data?: {
    id?: string;
  };
}

interface ImagineArtStatusResponse {
  status?: string;
  message?: string;
  error?: string;
  data?: {
    status?: string;
    message?: string;
    error?: string;
    images?: Array<{ url?: string } | string>;
    videos?: Array<{ url?: string } | string>;
  };
}

function errorDetail(body: { message?: string; error?: string } | undefined): string {
  return body?.message || body?.error || 'Unknown error';
}

export class ImagineArtProvider implements ApiProvider {
  modelType: ImagineArtModelType;
  modelName: string;
  apiKey?: string;
  config: ImagineArtConfig;

  constructor(
    modelType: ImagineArtModelType,
    modelName: string,
    options: { config?: ImagineArtConfig; id?: string; env?: EnvOverrides } = {},
  ) {
    const { config, id, env } = options;
    this.modelType = modelType;
    this.modelName = modelName;
    this.apiKey =
      config?.apiKey ||
      getProviderEnvString(env, 'IMAGINE_API_KEY') ||
      getEnvString('IMAGINE_API_KEY');
    const { apiKey: _apiKey, ...restConfig } = config ?? {};
    this.config = restConfig;
    this.id = id ? () => id : this.id;
  }

  id(): string {
    return `imagineart:${this.modelType}:${this.modelName}`;
  }

  toString(): string {
    const label = this.modelType === 'image' ? 'Image' : 'Video';
    return `[ImagineArt ${label} Provider ${this.modelName}]`;
  }

  getApiKey(): string | undefined {
    return this.apiKey;
  }

  requiresApiKey(): boolean {
    return true;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    _callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    if (!this.apiKey) {
      return {
        error:
          'ImagineArt API key is not set. Set the IMAGINE_API_KEY environment variable ' +
            'or add `apiKey` to the provider config.',
      };
    }

    const config = { ...this.config, ...context?.prompt?.config } as ImagineArtConfig;
    const apiBase = (config.apiBaseUrl || IMAGINEART_API_BASE).replace(/\/+$/, '');

    // Only send inputs the models declare; unknown fields are rejected.
    const input: Record<string, unknown> = { prompt };
    if (config.aspect_ratio) {
      input.aspect_ratio = config.aspect_ratio;
    }
    if (config.resolution) {
      input.resolution = config.resolution;
    }
    if (this.modelType === 'video') {
      if (config.duration !== undefined) {
        input.duration = config.duration;
      }
      if (config.generate_audio !== undefined) {
        input.generate_audio = config.generate_audio;
      }
    }

    try {
      logger.debug('[ImagineArt] Generation request', {
        modelType: this.modelType,
        model: this.modelName,
        prompt: ellipsize(prompt, 50),
      });

      const submit = await fetchWithCache(
        `${apiBase}/${this.modelType}/generate`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({ model: this.modelName, input }),
        },
        getRequestTimeoutMs(),
        'json',
        true,
      );

      const submitData = submit.data as ImagineArtSubmitResponse;
      if (submit.status < 200 || submit.status >= 300) {
        return {
          error:
            `ImagineArt ${this.modelType} submit failed (${submit.status}): ` +
            errorDetail(submitData),
        };
      }
      const jobId = submitData.data?.id;
      if (!jobId) {
        return { error: 'ImagineArt submit returned no generation id' };
      }

      const url = await this.pollForCompletion(apiBase, jobId, config);
      if (this.modelType === 'video') {
        return { output: formatVideoOutput(prompt, url), cached: false };
      }
      const sanitizedPrompt = prompt
        .replace(/\r?\n|\r/g, ' ')
        .replace(/\[/g, '(')
        .replace(/\]/g, ')');
      return { output: `![${ellipsize(sanitizedPrompt, 50)}](${url})`, cached: false };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      return { error: `ImagineArt API call error: ${message}` };
    }
  }

  private async pollForCompletion(
    apiBase: string,
    jobId: string,
    config: ImagineArtConfig,
  ): Promise<string> {
    const pollIntervalMs = config.pollIntervalMs ?? POLL_INTERVAL_MS;
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      let response: Awaited<ReturnType<typeof fetchWithCache>>;
      try {
        response = await fetchWithCache(
          `${apiBase}/generations/${encodeURIComponent(jobId)}/status`,
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${this.apiKey}` },
          },
          getRequestTimeoutMs(),
          'json',
          true,
        );
      } catch (err) {
        // The fetch layer may surface an exhausted 429 as an error instead
        // of a response; either way it means wait for the next poll.
        if (err instanceof Error && err.name !== 'AbortError' && /\b429\b/.test(err.message)) {
          if (Date.now() >= deadline) {
            throw new Error(
              `ImagineArt ${this.modelType} generation timed out after ${timeoutMs / 1000}s`,
            );
          }
          await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
          continue;
        }
        throw err;
      }

      // Polls count toward the rate limit; a 429 means wait, not fail.
      if (response.status !== 429) {
        const body = response.data as ImagineArtStatusResponse;
        if (response.status < 200 || response.status >= 300) {
          throw new Error(
            `ImagineArt status check failed (${response.status}): ${errorDetail(body)}`,
          );
        }
        const data = body.data ?? {};
        if (data.status === 'completed') {
          const outputs = this.modelType === 'image' ? data.images : data.videos;
          const first = outputs?.[0];
          const url = typeof first === 'string' ? first : first?.url;
          if (!url) {
            throw new Error(`ImagineArt job ${jobId} completed without output URLs`);
          }
          return url;
        }
        if (data.status === 'failed') {
          throw new Error(`ImagineArt ${this.modelType} generation failed: ${errorDetail(data)}`);
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `ImagineArt ${this.modelType} generation timed out after ${timeoutMs / 1000}s`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }
}

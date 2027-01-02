import logger from '../../logger';
import { fetchWithProxy } from '../../util/fetch/index';
import { resolveProviderApiKey } from '../credentials';
import { ElevenLabsAPIError, ElevenLabsAuthError, ElevenLabsRateLimitError } from './errors';

import type { EnvOverrides } from '../../contracts/env';
import type { ElevenLabsBaseConfig } from './types';

const DEFAULT_TIMEOUT_MS = 120_000;

export interface ElevenLabsProviderOptions<Config> {
  config?: Partial<Config>;
  id?: string;
  label?: string;
  env?: EnvOverrides;
}

export function getElevenLabsBaseConfig(
  config: ElevenLabsBaseConfig | undefined,
  defaultTimeout = DEFAULT_TIMEOUT_MS,
) {
  return {
    apiKey: config?.apiKey,
    apiKeyEnvar: config?.apiKeyEnvar || 'ELEVENLABS_API_KEY',
    retries: config?.retries ?? 3,
    baseUrl: config?.baseUrl,
    timeout: config?.timeout || defaultTimeout,
  };
}

export abstract class ElevenLabsProvider<Config extends ElevenLabsBaseConfig> {
  protected readonly client: ElevenLabsClient;

  protected constructor(
    service: string,
    public config: Config,
    private env?: EnvOverrides,
  ) {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new Error(
        `${config.apiKeyEnvar || 'ELEVENLABS_API_KEY'} environment variable is not set. Please set it to use ElevenLabs ${service}.`,
      );
    }
    const { baseUrl, timeout, retries } = config;
    this.client = new ElevenLabsClient({ apiKey, baseUrl, timeout, retries });
  }

  // Preflight and streaming can run after the environment has changed.
  protected getApiKey(): string | undefined {
    return resolveProviderApiKey(this.config, this.env, ['ELEVENLABS_API_KEY']);
  }
}

export interface ElevenLabsClientConfig {
  apiKey: string;
  baseUrl?: string;
  timeout?: number;
  retries?: number;
}

function toPlainHeaders(headers?: HeadersInit): Record<string, string> {
  return Object.fromEntries(new Headers(headers));
}

interface ElevenLabsPostOptions extends RequestInit {
  allowRetriesForNonIdempotent?: boolean;
}

/**
 * HTTP client for ElevenLabs API with automatic retries, rate limiting, and error handling
 */
export class ElevenLabsClient {
  private apiKey: string;
  private baseUrl: string;
  private timeout: number;
  private retries: number;

  constructor(config: ElevenLabsClientConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl || 'https://api.elevenlabs.io/v1';
    this.timeout = config.timeout || DEFAULT_TIMEOUT_MS;
    this.retries = config.retries ?? 3;
  }

  /**
   * Make a POST request to the ElevenLabs API
   */
  async post<T>(endpoint: string, body: any, options?: ElevenLabsPostOptions): Promise<T> {
    const url = `${this.baseUrl}${endpoint}`;

    logger.debug('[ElevenLabs Client] POST request', {
      url,
      endpoint,
      bodyKeys: body ? Object.keys(body) : [],
      // body is sanitized automatically by logger
    });

    let lastError: Error | null = null;

    const {
      headers: optionsHeaders,
      signal: externalSignal,
      allowRetriesForNonIdempotent,
      ...restOptions
    } = options || {};
    const headers = toPlainHeaders(optionsHeaders);
    const hasIdempotencyKey = Boolean(headers['idempotency-key']);
    const effectiveRetries = allowRetriesForNonIdempotent || hasIdempotencyKey ? this.retries : 0;

    for (let attempt = 0; attempt <= effectiveRetries; attempt++) {
      externalSignal?.throwIfAborted();
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), this.timeout);

        let response: Response;
        try {
          // Handle FormData for multipart uploads
          const isFormData = body instanceof FormData;
          headers['xi-api-key'] = this.apiKey;

          // Don't set Content-Type for FormData (fetch sets it automatically with boundary)
          if (isFormData) {
            delete headers['content-type'];
          } else {
            headers['content-type'] = 'application/json';
          }

          response = await fetchWithProxy(url, {
            disableTransientRetries: true,
            method: 'POST',
            headers,
            body: isFormData ? body : JSON.stringify(body),
            signal: externalSignal
              ? AbortSignal.any([controller.signal, externalSignal])
              : controller.signal,
            ...restOptions,
          });
          if (!response.ok) {
            await this.handleErrorResponse(response, attempt, effectiveRetries);
          }

          // Check if response is JSON or binary
          const contentType = response.headers.get('content-type');
          if (contentType?.includes('application/json')) {
            const data = await response.json();
            logger.debug('[ElevenLabs Client] JSON response received', {
              status: response.status,
            });
            return data as T;
          } else {
            // Binary response (audio)
            const data = await response.arrayBuffer();
            logger.debug('[ElevenLabs Client] Binary response received', {
              status: response.status,
              size: data.byteLength,
            });
            return data as T;
          }
        } finally {
          clearTimeout(timeoutId);
        }
      } catch (error) {
        lastError = error as Error;
        externalSignal?.throwIfAborted();

        // Don't retry on authentication errors
        if (error instanceof ElevenLabsAuthError) {
          throw error;
        }

        if (attempt < effectiveRetries) {
          const backoffMs = Math.pow(2, attempt) * 1000;
          logger.debug(
            `[ElevenLabs Client] Retry ${attempt + 1}/${effectiveRetries} after ${backoffMs}ms`,
          );
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
        }
      }
    }

    throw lastError || new Error('Request failed after retries');
  }

  /**
   * Make a GET request to the ElevenLabs API
   */
  async get<T>(endpoint: string, options?: RequestInit): Promise<T> {
    const url = `${this.baseUrl}${endpoint}`;

    logger.debug('[ElevenLabs Client] GET request', { url, endpoint });

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);
    const { headers: optionsHeaders, signal, ...restOptions } = options || {};

    try {
      const response = await fetchWithProxy(url, {
        method: 'GET',
        headers: {
          ...toPlainHeaders(optionsHeaders),
          'xi-api-key': this.apiKey,
        },
        signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
        ...restOptions,
      });

      if (!response.ok) {
        await this.handleErrorResponse(response, 0, 0);
      }

      return (await response.json()) as T;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Make a DELETE request to the ElevenLabs API
   */
  async delete(endpoint: string, options?: RequestInit): Promise<void> {
    const url = `${this.baseUrl}${endpoint}`;

    logger.debug('[ElevenLabs Client] DELETE request', { url, endpoint });

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);
    const { headers: optionsHeaders, signal, ...restOptions } = options || {};

    try {
      const response = await fetchWithProxy(url, {
        method: 'DELETE',
        headers: {
          ...toPlainHeaders(optionsHeaders),
          'xi-api-key': this.apiKey,
        },
        signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
        ...restOptions,
      });

      if (!response.ok) {
        await this.handleErrorResponse(response, 0, 0);
      }
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Upload a file to the ElevenLabs API (multipart/form-data)
   */
  async upload<T>(
    endpoint: string,
    file: Buffer,
    fileName: string,
    additionalFields: Record<string, any> = {},
    fileFieldName: string = 'file',
  ): Promise<T> {
    const url = `${this.baseUrl}${endpoint}`;

    // Detect MIME type from file extension
    const mimeType = this.getMimeType(fileName);

    const formData = new FormData();
    formData.append(fileFieldName, new Blob([new Uint8Array(file)], { type: mimeType }), fileName);

    for (const [key, value] of Object.entries(additionalFields)) {
      if (value !== undefined && value !== null) {
        formData.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
      }
    }

    logger.debug('[ElevenLabs Client] Upload request', {
      url,
      endpoint,
      fileName,
      fileSize: file.length,
    });

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetchWithProxy(url, {
        method: 'POST',
        headers: {
          'xi-api-key': this.apiKey,
        },
        body: formData,
        signal: controller.signal,
      });

      if (!response.ok) {
        await this.handleErrorResponse(response, 0, 0);
      }

      // Check if response is JSON or binary
      const contentType = response.headers.get('content-type');
      if (contentType?.includes('application/json')) {
        return (await response.json()) as T;
      } else {
        // Binary response (audio, video, etc.)
        const data = await response.arrayBuffer();
        logger.debug('[ElevenLabs Client] Binary response received from upload', {
          size: data.byteLength,
        });
        return data as T;
      }
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Get MIME type from file extension
   */
  private getMimeType(fileName: string): string {
    const ext = fileName.split('.').pop()?.toLowerCase();
    const mimeTypes: Record<string, string> = {
      // Audio formats
      mp3: 'audio/mpeg',
      mpeg: 'audio/mpeg',
      mpga: 'audio/mpeg',
      wav: 'audio/wav',
      flac: 'audio/flac',
      ogg: 'audio/ogg',
      opus: 'audio/opus',
      m4a: 'audio/mp4',
      aac: 'audio/aac',
      webm: 'audio/webm',
      // Video formats
      mp4: 'video/mp4',
      mov: 'video/quicktime',
      avi: 'video/x-msvideo',
      mkv: 'video/x-matroska',
    };
    return mimeTypes[ext || ''] || 'application/octet-stream';
  }

  /**
   * Handle error responses from the API
   */
  private async handleErrorResponse(
    response: Response,
    attempt: number,
    retries: number,
  ): Promise<never> {
    const errorText = await response.text();
    let errorData: any;

    try {
      errorData = JSON.parse(errorText);
    } catch {
      errorData = { message: errorText };
    }

    const detail = errorData?.detail;
    const message = typeof errorData?.message === 'string' && errorData.message;
    // Validation errors can echo private input. Only expose diagnostic fields.
    const detailMessage =
      [detail?.message, detail].find((value) => typeof value === 'string') ||
      (Array.isArray(detail) ? JSON.stringify(detail, ['loc', 'msg', 'type']) : undefined);
    const reason = message || detailMessage;

    logger.error('[ElevenLabs Client] Error response', {
      status: response.status,
      attempt,
      reason,
    });

    // Handle specific error cases
    if (response.status === 401 || response.status === 403) {
      throw new ElevenLabsAuthError(reason || 'Authentication failed. Please check your API key.');
    }

    // Handle rate limiting
    if (response.status === 429) {
      // The scheduler looks for "rate limit" in the error text to decide whether to retry.
      const rateLimitMessage =
        message ||
        (detailMessage ? `Rate limit exceeded: ${detailMessage}` : 'Rate limit exceeded');
      const retryAfter = response.headers.get('Retry-After');
      if (retryAfter && attempt < retries) {
        const seconds = parseInt(retryAfter, 10);
        logger.debug(`[ElevenLabs Client] Rate limited, waiting ${seconds}s`);
        await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
        throw new ElevenLabsRateLimitError(rateLimitMessage, seconds);
      }
      throw new ElevenLabsRateLimitError(rateLimitMessage);
    }

    throw new ElevenLabsAPIError(reason || 'API request failed', response.status, errorData);
  }
}

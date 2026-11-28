import { fetchWithCache } from '../cache';
import { isCallerAbortError } from '../util/fetch/requestSignal';
import { getRequestTimeoutMs, throwIfAborted } from './shared';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../types/index';

export class WebhookProvider implements ApiProvider {
  webhookUrl: string;
  config?: object;

  constructor(webhookUrl: string, options: { id?: string; config?: object } = {}) {
    const { id, config } = options;
    this.webhookUrl = webhookUrl;
    this.id = id ? () => id : this.id;
    this.config = config;
  }

  id(): string {
    return `webhook:${this.webhookUrl}`;
  }

  toString(): string {
    return `[Webhook Provider ${this.webhookUrl}]`;
  }

  async callApi(
    prompt: string,
    _context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    throwIfAborted(options?.abortSignal);
    const params: { prompt: string; config?: object } = {
      prompt,
    };
    if (this.config) {
      params.config = this.config;
    }

    interface WebhookResponse {
      output?: string;
    }

    let data,
      cached = false,
      latencyMs: number | undefined;
    try {
      ({ data, cached, latencyMs } = await fetchWithCache<WebhookResponse>(
        this.webhookUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(params),
          ...(options?.abortSignal && { signal: options.abortSignal }),
        },
        getRequestTimeoutMs(),
        'json',
      ));
      throwIfAborted(options?.abortSignal);
    } catch (err) {
      if (isCallerAbortError(err, options?.abortSignal)) {
        throwIfAborted(options?.abortSignal);
      }
      return {
        error: `Webhook call error: ${String(err)}`,
      };
    }

    if (data && typeof data.output === 'string') {
      return {
        output: data.output,
        cached,
        latencyMs,
      };
    } else {
      return {
        error: `Webhook response error: Unexpected response format: ${JSON.stringify(data)}`,
      };
    }
  }
}

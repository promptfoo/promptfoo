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
import { isHttpRateLimitError } from '../util/fetch/errors';
import { fetchWithProxy } from '../util/fetch/index';
import { sanitizeObject } from '../util/sanitizer';
import { ellipsize } from '../util/text';
import { sleepWithAbort } from '../util/time';
import { getRequestTimeoutMs, throwIfAborted } from './shared';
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
// Matches the multimodal grading cap: a larger image could not be graded anyway.
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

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
    callApiOptions?: CallApiOptionsParams,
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

    const abortSignal = callApiOptions?.abortSignal;
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    // One deadline for the whole generation: aborting it interrupts the
    // submit, each poll, the shared fetch layer's retry waits, and the
    // sleeps between polls, so a short timeoutMs cannot be outlived by a
    // single request's own (much longer) request timeout.
    const deadlineController = new AbortController();
    const deadlineTimer = setTimeout(
      () => deadlineController.abort(),
      Math.min(timeoutMs, 2_147_483_647),
    );
    const signal = abortSignal
      ? AbortSignal.any([abortSignal, deadlineController.signal])
      : deadlineController.signal;
    const timeoutError = () =>
      new Error(`ImagineArt ${this.modelType} generation timed out after ${timeoutMs / 1000}s`);
    const requestTimeoutMs = () =>
      Math.max(1, Math.min(getRequestTimeoutMs(), deadline - Date.now()));

    try {
      throwIfAborted(abortSignal);
      if (Date.now() >= deadline) {
        throw timeoutError();
      }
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
          signal,
        },
        requestTimeoutMs(),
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

      const url = await this.pollForCompletion(apiBase, jobId, config, {
        signal,
        deadline,
        timeoutError,
        requestTimeoutMs,
      });
      if (this.modelType === 'video') {
        return { output: formatVideoOutput(prompt, url), cached: false };
      }
      const sanitizedPrompt = prompt
        .replace(/\r?\n|\r/g, ' ')
        .replace(/\[/g, '(')
        .replace(/\]/g, ')');
      // Vision grading only inspects structured image content, and remote
      // URLs are rejected there, so materialize the signed output URL
      // instead of leaving the judge with just the caption.
      const image = await downloadImage(url, signal);
      if (Date.now() >= deadline) {
        throw timeoutError();
      }
      return {
        // A plain link, not Markdown image syntax: the eval table renders
        // the structured image below, and a Markdown image of the remote
        // URL would display the same picture a second time (plus another
        // request to the signed CDN URL, which may have expired by then).
        output: `[Image: ${ellipsize(sanitizedPrompt, 50)}](${url})`,
        images: [image],
        cached: false,
      };
    } catch (err) {
      if (abortSignal?.aborted) {
        // Caller cancellation (eval cancelled / maxEvalTimeMs) propagates.
        throwIfAborted(abortSignal);
        throw err;
      }
      if (deadlineController.signal.aborted) {
        return { error: `ImagineArt API call error: ${timeoutError().message}` };
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (isHttpRateLimitError(err)) {
        // Preserve the structured throttling evidence for the scheduler:
        // folding it into the message alone loses Retry-After, so adaptive
        // scheduling would fall back to its default reset and could submit
        // again before the server's backoff expires.
        const headers = sanitizeObject(err.headers ?? {}, { context: 'response headers' });
        const hasRetryHint = Object.keys(headers).some((key) =>
          ['retry-after', 'retry-after-ms'].includes(key.toLowerCase()),
        );
        const retryAfterMs =
          err.retryAfterMs ??
          (err.resetAt === undefined ? undefined : Math.max(0, err.resetAt - Date.now()));
        return {
          error: `ImagineArt API call error: ${message}`,
          metadata: {
            rateLimitKind: err.kind,
            rateLimitRetryable: err.kind === 'rate_limit',
            http: {
              status: err.status,
              statusText: err.statusText,
              headers: {
                ...headers,
                ...(!hasRetryHint &&
                  retryAfterMs !== undefined && { 'retry-after-ms': String(retryAfterMs) }),
              },
            },
          },
        };
      }
      return { error: `ImagineArt API call error: ${message}` };
    } finally {
      clearTimeout(deadlineTimer);
      // The shared fetch layer retries transient download errors (for
      // example a streaming 503 from the image CDN) without cancelling the
      // discarded response, so aborting the generation signal here is what
      // stops that transfer once the call is finished. The result above is
      // already materialized, so this cannot cut off a successful download.
      deadlineController.abort();
    }
  }

  private async pollForCompletion(
    apiBase: string,
    jobId: string,
    config: ImagineArtConfig,
    budget: {
      signal: AbortSignal;
      deadline: number;
      timeoutError: () => Error;
      requestTimeoutMs: () => number;
    },
  ): Promise<string> {
    const pollIntervalMs = config.pollIntervalMs ?? POLL_INTERVAL_MS;

    for (;;) {
      if (Date.now() >= budget.deadline) {
        throw budget.timeoutError();
      }
      const result = await this.checkStatus(apiBase, jobId, budget);
      if (result.url) {
        // A response that lands after the deadline is not a success.
        if (Date.now() >= budget.deadline) {
          throw budget.timeoutError();
        }
        return result.url;
      }
      const remainingMs = budget.deadline - Date.now();
      if (remainingMs <= 0) {
        throw budget.timeoutError();
      }
      // Honor the server's backoff when it asks for longer than the poll
      // interval, but never sleep past the generation deadline.
      const waitMs = Math.min(Math.max(pollIntervalMs, result.waitMs ?? 0), remainingMs);
      // Abort-aware sleep: cancellation clears the timer instead of leaving
      // it referenced after callApi has finished.
      await sleepWithAbort(waitMs, budget.signal);
    }
  }

  // Returns the output URL when the job has completed, or a wait hint while
  // it is still running. Polls count toward the rate limit, so a throttled
  // poll (whether it comes back as a response or an exhausted-retry error)
  // means wait, not fail. A hard quota 429 is fatal and surfaces at once.
  private async checkStatus(
    apiBase: string,
    jobId: string,
    budget: { signal: AbortSignal; requestTimeoutMs: () => number },
  ): Promise<{ url?: string; waitMs?: number }> {
    let response: Awaited<ReturnType<typeof fetchWithCache>>;
    try {
      response = await fetchWithCache(
        `${apiBase}/generations/${encodeURIComponent(jobId)}/status`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${this.apiKey}` },
          signal: budget.signal,
        },
        budget.requestTimeoutMs(),
        'json',
        true,
      );
    } catch (err) {
      if (isHttpRateLimitError(err)) {
        if (err.kind === 'quota') {
          throw err;
        }
        const waitMs =
          err.retryAfterMs ??
          (err.resetAt === undefined ? undefined : Math.max(0, err.resetAt - Date.now()));
        return { waitMs };
      }
      throw err;
    }

    if (response.status === 429) {
      return { waitMs: retryAfterMsFromHeaders(response.headers ?? {}) };
    }
    const body = response.data as ImagineArtStatusResponse;
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`ImagineArt status check failed (${response.status}): ${errorDetail(body)}`);
    }
    const data = body.data ?? {};
    if (data.status === 'failed') {
      throw new Error(`ImagineArt ${this.modelType} generation failed: ${errorDetail(data)}`);
    }
    if (data.status !== 'completed') {
      return {};
    }
    const outputs = this.modelType === 'image' ? data.images : data.videos;
    const first = outputs?.[0];
    const url = typeof first === 'string' ? first : first?.url;
    if (!url) {
      throw new Error(`ImagineArt job ${jobId} completed without output URLs`);
    }
    return { url };
  }
}

function retryAfterMsFromHeaders(headers: Record<string, string>): number | undefined {
  const lower = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
  const retryAfterMs = Number(lower['retry-after-ms']);
  if (lower['retry-after-ms'] && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return retryAfterMs;
  }
  const retryAfter = lower['retry-after'];
  if (!retryAfter) {
    return undefined;
  }
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const resetAt = Date.parse(retryAfter);
  return Number.isFinite(resetAt) ? Math.max(0, resetAt - Date.now()) : undefined;
}

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
};

// Only a missing or generic binary Content-Type may fall back to the URL
// suffix. An explicit non-image type (for example an HTML error page served
// from a .png URL) must not be relabeled as an image.
const GENERIC_BINARY_CONTENT_TYPES = new Set([
  'application/octet-stream',
  'application/x-binary',
  'application/x-octet-stream',
  'binary/octet-stream',
]);

// Best-effort body cancellation: a body that is already closed or errored
// has nothing left to stop, so a failed cancel must not mask the real error.
async function cancelBody(body: { cancel: () => Promise<void> } | null | undefined): Promise<void> {
  try {
    await body?.cancel();
  } catch {
    // Already closed or errored.
  }
}

async function downloadImage(
  url: string,
  signal: AbortSignal,
): Promise<{ data: string; mimeType: string }> {
  // Follow redirects manually so every hop is revalidated before the next
  // request is issued: native redirect following would happily downgrade
  // an HTTPS output URL to cleartext HTTP, and the signed URL must not be
  // logged (the fetch logger clones and reads the whole response body,
  // which would also defeat the byte limit below).
  let parsed: URL;
  let response: Response;
  for (let redirects = 0; ; redirects++) {
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('ImagineArt returned an invalid image URL');
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      throw new Error('ImagineArt returned a non-HTTPS image URL');
    }
    response = await fetchWithProxy(url, {
      signal,
      redirect: 'manual',
      headers: { 'x-promptfoo-silent': 'true' },
    });
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
      break;
    }
    // Cancel the redirect body so the connection is not left streaming
    // after this call has moved on (or given up).
    await cancelBody(response.body);
    if (redirects >= 5) {
      throw new Error('ImagineArt image download redirected too many times');
    }
    url = new URL(location, parsed).toString();
  }
  if (!response.ok) {
    // Same for error bodies: an unfinished stream must not keep
    // transferring after the provider call has already failed.
    await cancelBody(response.body);
    throw new Error(`ImagineArt image download failed (${response.status})`);
  }
  const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const extension = parsed.pathname.split('.').pop()?.toLowerCase() ?? '';
  const mimeType =
    contentType && /^image\/[a-z0-9][a-z0-9.+-]*$/.test(contentType)
      ? contentType
      : !contentType || GENERIC_BINARY_CONTENT_TYPES.has(contentType)
        ? IMAGE_MIME_BY_EXTENSION[extension]
        : undefined;
  if (!mimeType) {
    await cancelBody(response.body);
    throw new Error('ImagineArt image download did not return an image');
  }
  const declaredBytes = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredBytes) && declaredBytes > MAX_IMAGE_BYTES) {
    await cancelBody(response.body);
    throw new Error('ImagineArt image exceeds the 20 MiB grading limit');
  }
  if (!response.body) {
    throw new Error('ImagineArt image download returned an empty body');
  }
  // Read incrementally so the limit bounds memory even when the response is
  // chunked or omits Content-Length; cancel as soon as it is exceeded
  // instead of buffering the whole body first.
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > MAX_IMAGE_BYTES) {
        await cancelBody(reader);
        throw new Error('ImagineArt image exceeds the 20 MiB grading limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (totalBytes === 0) {
    throw new Error('ImagineArt image download returned an empty body');
  }
  const buffer = Buffer.concat(chunks, totalBytes);
  // Raw base64, not a data URI: evaluation externalizes data-URI images of
  // 1 KiB or more to blob references, and blob-backed images cannot be
  // graded, while raw base64 is preserved inline and materialized by the
  // rubric grader using mimeType.
  return { data: buffer.toString('base64'), mimeType };
}

import { loadCallbackFromFileUrl } from '../../util/functions/loadFunction';
import { providerRegistry } from '../providerRegistry';
import { getRequestTimeoutMs } from '../shared';
import { decodeUrlComponent } from '../urlEncoding';
import { hasHeaderOverride, OpenAiGenericProvider, resolveOpenAiApiUrl } from './index';
import { getLiveBytesPerSecond, LIVE_MAX_CAPTURE_MS, prepareLiveInput } from './liveInput';
import { isLiveCredentialHeader, LIVE_FRAME_MS, LiveSession } from './liveSession';
import { appendOpenAiApiPath, assertOpenAiApiModel, isOpenAiFirstPartyApiUrl } from './util';

import type { EnvOverrides } from '../../types/env';
import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';
import type { LiveAudioFormat } from './liveInput';
import type { OpenAiLiveOptions } from './liveTypes';

async function resolveHandler<T extends Function>(
  handler: T | string | undefined,
): Promise<T | undefined> {
  if (typeof handler === 'string') {
    return (await loadCallbackFromFileUrl(handler)) as T;
  }
  if (handler !== undefined && typeof handler !== 'function') {
    throw new Error('GPT-Live handlers must be functions or file:// callback paths.');
  }
  return handler;
}

function positiveTimeout(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 300_000) {
    throw new Error(`${name} must be a positive integer no greater than 300000 ms.`);
  }
  return value;
}

function defaultLiveModel(apiUrl: string): string {
  return isOpenAiFirstPartyApiUrl(apiUrl) ? 'gpt-live-1.2' : 'gpt-live-1';
}

/** One independent, finite capture per eval. Live has no authoritative voice-turn-done event. */
export class OpenAiLiveProvider extends OpenAiGenericProvider {
  declare config: OpenAiLiveOptions;
  private activeSessions = new Set<AbortController>();

  constructor(
    private readonly pinnedModel: string | undefined,
    options: { config?: OpenAiLiveOptions; id?: string; env?: EnvOverrides } = {},
  ) {
    const modelName =
      pinnedModel ?? defaultLiveModel(resolveOpenAiApiUrl(options.config, options.env));
    if (modelName === 'gpt-live-transcribe' || modelName.startsWith('gpt-live-transcribe-')) {
      assertOpenAiApiModel(modelName);
    }
    super(modelName, options);
  }

  id(): string {
    return `openai:live:${this.modelName}`;
  }

  /** Validate credentials per call, after merging prompt settings and gateway authentication. */
  requiresApiKey(): boolean {
    return false;
  }

  cleanup(): void {
    for (const controller of this.activeSessions) {
      const reason = new Error('GPT-Live provider shut down.');
      reason.name = 'AbortError';
      controller.abort(reason);
    }
  }

  async shutdown(): Promise<void> {
    this.cleanup();
    providerRegistry.unregister(this);
  }

  /** Resolve the socket URL and upgrade headers, sending each credential only where it belongs. */
  private getConnection(config: OpenAiLiveOptions): {
    url: string;
    headers: Record<string, string>;
  } {
    // A prompt-level apiBaseUrl or apiHost selects this call's endpoint, which then decides the
    // host-dependent headers and which credentials may be sent.
    const url = new URL(appendOpenAiApiPath(this.getApiUrl(config), 'live/sessions'));
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) {
      throw new Error('GPT-Live session URLs require HTTP(S) or WS(S).');
    }
    url.protocol = ['http:', 'ws:'].includes(url.protocol) ? 'ws:' : 'wss:';
    if (url.search) {
      throw new Error('GPT-Live session URLs do not accept query parameters.');
    }
    if (url.hash) {
      throw new Error('GPT-Live session URLs do not accept fragments.');
    }
    if (isOpenAiFirstPartyApiUrl(url.href) && !this.modelName.startsWith('gpt-live-')) {
      throw new Error(
        'The OpenAI Live API requires a gpt-live-* model. Use the matching provider or configure a compatible apiBaseUrl.',
      );
    }
    if (config.delegation?.type === 'responses') {
      assertOpenAiApiModel(config.delegation.responses?.model, url.href);
    }
    // Send URL userinfo as an explicit Basic credential, which diagnostics redact, instead of
    // leaving it in the socket URL.
    // Decode URL userinfo as Node's HTTP client does, keeping a malformed escape as written.
    const userinfo =
      url.username || url.password
        ? `${decodeUrlComponent(url.username)}:${decodeUrlComponent(url.password)}`
        : undefined;
    url.username = '';
    url.password = '';
    // A prompt-level apiKey or apiKeyEnvar selects this call's credential.
    const apiKey = this.getApiKey(config);
    const headers = Object.fromEntries(
      Object.entries(this.getOpenAiRequestHeaders(config.headers, config)).map(([name, value]) => [
        name,
        String(value),
      ]),
    );
    // Don't forward an ambient OPENAI_API_KEY to a gateway that authenticates with its own
    // credential header or URL userinfo; an explicit apiKey or apiKeyEnvar still sends it.
    const sendApiKey =
      Boolean(config.apiKey || config.apiKeyEnvar) ||
      url.hostname.toLowerCase() === 'api.openai.com';
    const authorization =
      apiKey && sendApiKey
        ? `Bearer ${apiKey}`
        : userinfo && `Basic ${Buffer.from(userinfo).toString('base64')}`;
    if (authorization && !hasHeaderOverride(headers, 'Authorization')) {
      headers.Authorization = authorization;
    }
    if (
      (config.apiKeyRequired ?? true) &&
      !Object.entries(headers).some(
        ([name, value]) =>
          isLiveCredentialHeader(name) &&
          value.trim().length > 0 &&
          !(name.toLowerCase() === 'authorization' && /^(?:bearer|basic)$/i.test(value.trim())),
      )
    ) {
      throw new Error(this.getMissingApiKeyErrorMessage(config));
    }
    return {
      url: url.toString(),
      headers,
    };
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    options?.abortSignal?.throwIfAborted();
    const controller = new AbortController();
    // Rethrow the caller's reason so eval cancellation is reported accurately.
    const abort = () => controller.abort(options?.abortSignal?.reason);
    options?.abortSignal?.addEventListener('abort', abort, { once: true });
    this.activeSessions.add(controller);
    providerRegistry.register(this);
    try {
      const promptConfig = context?.prompt?.config;
      const config: OpenAiLiveOptions = {
        ...this.config,
        ...(promptConfig?.apiBaseUrl !== undefined && { apiHost: undefined }),
        ...(promptConfig?.apiHost !== undefined && { apiBaseUrl: undefined }),
        ...(promptConfig?.apiKeyEnvar !== undefined && { apiKey: undefined }),
        ...(promptConfig?.apiKey !== undefined && { apiKeyEnvar: undefined }),
        ...promptConfig,
      };
      if (
        (promptConfig?.apiBaseUrl !== undefined || promptConfig?.apiHost !== undefined) &&
        promptConfig?.headers === undefined &&
        config.headers
      ) {
        config.headers = Object.fromEntries(
          Object.entries(config.headers).filter(
            ([name, value]) => !isLiveCredentialHeader(name, value),
          ),
        );
      }
      const format: LiveAudioFormat = config.audio?.format ?? { type: 'audio/pcm', rate: 24_000 };
      if (
        !(format.type === 'audio/pcm' && [16_000, 24_000].includes(format.rate)) &&
        !(['audio/pcmu', 'audio/pcma'].includes(format.type) && format.rate === 8_000)
      ) {
        throw new Error(
          'GPT-Live audio.format must be PCM16 at 16000/24000 Hz or G.711 at 8000 Hz.',
        );
      }
      const responseWindowMs = positiveTimeout(
        config.responseWindowMs ?? 30_000,
        'responseWindowMs',
      );
      const websocketTimeout = positiveTimeout(
        config.websocketTimeout ?? 30_000,
        'websocketTimeout',
      );
      const closeTimeoutMs = positiveTimeout(config.closeTimeoutMs ?? 15_000, 'closeTimeoutMs');
      const input = prepareLiveInput(prompt, format);
      const bytesPerSecond = getLiveBytesPerSecond(format);
      const captureDurationMs =
        Math.ceil(
          ((input.audio.length / bytesPerSecond) * 1000 + responseWindowMs) / LIVE_FRAME_MS,
        ) * LIVE_FRAME_MS;
      if (captureDurationMs > LIVE_MAX_CAPTURE_MS) {
        throw new Error('GPT-Live input audio plus response window must not exceed five minutes.');
      }
      const requestTimeoutMs = getRequestTimeoutMs();
      if (websocketTimeout + captureDurationMs + closeTimeoutMs >= requestTimeoutMs) {
        throw new Error(
          'GPT-Live startup, audio capture, and close timeouts must be less than REQUEST_TIMEOUT_MS. Increase REQUEST_TIMEOUT_MS or shorten the capture window.',
        );
      }
      if (
        config.costPerMinute !== undefined &&
        (!Number.isFinite(config.costPerMinute) || config.costPerMinute < 0)
      ) {
        throw new Error('costPerMinute must be a finite nonnegative number.');
      }
      if (config.delegation && !['client', 'responses'].includes(config.delegation.type)) {
        throw new Error('GPT-Live delegation.type must be client or responses.');
      }
      if (config.delegation?.type === 'responses') {
        const model = config.delegation.responses?.model;
        if (typeof model !== 'string' || !model.trim() || Buffer.byteLength(model) > 256) {
          throw new Error(
            'GPT-Live Responses delegation requires a nonempty backend model of at most 256 UTF-8 bytes.',
          );
        }
      }
      const delegationHandler = await resolveHandler(config.delegationHandler);
      const functionCallHandler = await resolveHandler(config.functionCallHandler);
      controller.signal.throwIfAborted();
      const connection = this.getConnection(config);
      const session = new LiveSession({
        ...connection,
        model: this.pinnedModel ?? defaultLiveModel(connection.url),
        config,
        format,
        ...input,
        responseWindowMs,
        maxAudioBytes: (bytesPerSecond * captureDurationMs) / 1000,
        websocketTimeout,
        closeTimeoutMs,
        requestTimeoutMs,
        delegationHandler,
        functionCallHandler,
        signal: controller.signal,
      });
      const result = await session.run();
      controller.signal.throwIfAborted();
      return result;
    } catch (error) {
      controller.signal.throwIfAborted();
      return { error: error instanceof Error ? error.message : 'GPT-Live request failed.' };
    } finally {
      controller.abort();
      this.activeSessions.delete(controller);
      if (!this.activeSessions.size) {
        providerRegistry.unregister(this);
      }
      options?.abortSignal?.removeEventListener('abort', abort);
    }
  }
}

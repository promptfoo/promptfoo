import { isDeepStrictEqual } from 'node:util';

import WebSocket from 'ws';
import logger from '../../logger';
import { sha256 } from '../../util/createHash';
import { maybeLoadToolsFromExternalFile } from '../../util/index';
import { sanitizeUrlForLogging } from '../../util/sanitizer';
import { AgenticRunQueue } from '../agenticRunQueue';
import { providerRegistry } from '../providerRegistry';
import { getCallerAbortError } from '../shared';
import { hasHeaderOverride, OpenAiGenericProvider } from '.';
import { convertPcm16ToWav } from './audio';
import { calculateOpenAIUsageCost } from './billing';
import {
  appendOpenAiApiPath,
  assertOpenAiApiModel,
  getOpenAICacheReadInputTokens,
  isOpenAiFirstPartyApiUrl,
  NON_CONVERSATIONAL_REALTIME_MODELS,
  OPENAI_REALTIME_MODELS,
  resolveMaxToolIterations,
} from './util';
import { createOpenAiWebSocket } from './websocket';
import type OpenAI from 'openai';

import type { EnvOverrides } from '../../types/env';
import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
  TokenUsage,
} from '../../types/index';
import type { OpenAiCompletionOptions } from './types';

function getRealtimeResponseError(response?: OpenAI.Realtime.RealtimeResponse) {
  if (response?.status !== undefined && response.status !== 'completed') {
    const error = response.status_details?.error;
    const detail =
      error && 'message' in error && typeof error.message === 'string'
        ? error.message
        : error?.code || error?.type || response.status_details?.reason;
    return `Realtime response ${response.status}${detail ? `: ${detail}` : ''}`;
  }
  return '';
}

type RealtimeUsage = OpenAI.Realtime.RealtimeResponseUsage & {
  prompt_tokens?: number;
  completion_tokens?: number;
};

export function sumRealtimeUsage(events: RealtimeUsage[], numRequests = events.length): TokenUsage {
  const usage = { total: 0, prompt: 0, completion: 0, cached: 0, numRequests };
  for (const event of events) {
    const input = event.input_tokens ?? event.prompt_tokens ?? 0;
    const output = event.output_tokens ?? event.completion_tokens ?? 0;
    usage.total += event.total_tokens ?? input + output;
    usage.prompt += input;
    usage.completion += output;
    usage.cached += getOpenAICacheReadInputTokens(event) ?? 0;
  }
  return usage;
}

function createSocket(url: string, headers: Record<string, string>): WebSocket {
  logger.debug('Connecting to WebSocket', { url: sanitizeUrlForLogging(url) });
  return createOpenAiWebSocket(url, { headers, handshakeTimeout: 10000, perMessageDeflate: false });
}

function logRealtimeClose(code: number, reason: Buffer) {
  logger.debug('WebSocket closed', { code });

  // Provide more detailed error messages for common WebSocket close codes
  if (code === 1006) {
    logger.error(
      'WebSocket connection closed abnormally - this often indicates a network or firewall issue',
    );
  } else if (code === 1008) {
    logger.error(
      'WebSocket connection rejected due to policy violation (possibly wrong API key or permissions)',
    );
  } else if (code === 403 || reason.includes('403')) {
    logger.error(
      'WebSocket connection received 403 Forbidden - verify API key permissions and rate limits',
    );
  }
}

const MAX_RESPONSE_OUTPUT_TOKENS_MAX = 4096;

const DEFAULT_TOOL_CALL_TIMEOUT_MS = 30_000;
// A duplicate terminal event can arrive before the next response.created.
const completedResponseIds = new WeakMap<WebSocket, Set<string>>();
// Generic, redacted error string sent back to the model when functionCallHandler
// throws. We do NOT use String(err) — Node Error objects often contain absolute
// paths, connection strings, and stack snippets that would otherwise be fed back
// into the model context and surfaced in eval output.
const REDACTED_TOOL_ERROR_OUTPUT = JSON.stringify({ error: 'Tool execution failed' });

// Build a "(code=N, reason=R)" suffix for WebSocket close-event messages so the
// log line and the rejection Error agree on wording without duplicating the
// template at every call site.
function formatCloseMessage(prefix: string, code: number, reason: Buffer | undefined): string {
  const reasonText = reason?.toString() ?? '';
  return `${prefix} (code=${code}${reasonText ? `, reason=${reasonText}` : ''})`;
}

export interface OpenAiRealtimeOptions extends OpenAiCompletionOptions {
  modalities?: string[];
  instructions?: string;
  input_audio_format?: 'pcm16' | 'g711_ulaw' | 'g711_alaw';
  input_audio_transcription?: OpenAI.Realtime.AudioTranscription | null;
  output_audio_format?: 'pcm16' | 'g711_ulaw' | 'g711_alaw';
  turn_detection?:
    | {
        type: 'server_vad';
        threshold?: number;
        prefix_padding_ms?: number;
        silence_duration_ms?: number;
        create_response?: boolean;
        interrupt_response?: boolean;
        idle_timeout_ms?: number;
      }
    | {
        type: 'semantic_vad';
        eagerness?: 'low' | 'medium' | 'high' | 'auto';
        create_response?: boolean;
        interrupt_response?: boolean;
      }
    | null;
  speed?: number;
  voice?: OpenAI.Realtime.RealtimeAudioConfigOutput['voice'];
  max_response_output_tokens?: number | 'inf';
  parallel_tool_calls?: boolean;
  reasoning?: {
    effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  };
  websocketTimeout?: number; // Timeout for WebSocket connection in milliseconds
  tools?: any[]; // Array of function definitions
  tool_choice?:
    | 'none'
    | 'auto'
    | 'required'
    | { type: 'function'; function?: { name: string } }
    | { type: 'function'; name: string };
  functionCallHandler?: (name: string, args: string) => Promise<string>; // Handler for function calls
  toolCallTimeout?: number; // Per-call timeout for functionCallHandler in ms (default 30000)
  maxToolIterations?: number; // Max tool→follow-up rounds in a single turn (default 8)
  apiVersion?: string; // Optional API version
  maintainContext?: boolean;
  /** Internal Azure delegate marker: API-key connections must not also send bearer auth. */
  azureApiKeyAuth?: boolean;
}

interface WebSocketMessage {
  type: string;
  event_id?: string;
  [key: string]: any;
}

interface RealtimeResponse {
  error?: string;
  output: string;
  tokenUsage: TokenUsage;
  cached: boolean;
  metadata: any;
  functionCallOccurred?: boolean;
  functionCallResults?: string[];
  // Names of function_calls the model emitted but for which no
  // functionCallHandler was configured. Surfaced in the empty-response error
  // metadata so users can debug *which* tool the model tried to call.
  attemptedFunctionCalls?: { name: string }[];
}

interface RealtimeToolCall {
  call_id: string;
  name: string;
  arguments: string;
}

type RealtimeUserContent =
  | {
      type: 'input_text';
      text: string;
    }
  | {
      type: 'input_audio';
      audio: string;
    }
  | {
      type: 'input_image';
      image_url: string;
    };

export function usesRealtimeSession(id: unknown, maintainContext: unknown): boolean {
  return (
    maintainContext !== false && (typeof id === 'number' || (typeof id === 'string' && id !== ''))
  );
}

// Mirror the evaluator's conversation boundaries, including columns with duplicate prompt IDs.
export function realtimeConversationKey(context?: CallApiContextParams, maintainContext?: boolean) {
  const id = context?.test?.metadata?.conversationId;
  if (!usesRealtimeSession(id, context?.prompt?.config?.maintainContext ?? maintainContext)) {
    return undefined;
  }
  const prompt = context?.prompt;
  const promptId = prompt?.id || prompt?.label || prompt?.raw;
  return sha256(JSON.stringify([context?.evaluationId, promptId, context?.promptIdx, id]));
}

// Keep socket credentials out of provider serialization. Azure can share connections
// across turns without sharing or mutating the individual turns' configuration.
export class RealtimeSessions {
  readonly #connections = new Map<
    string,
    { ws: WebSocket; url: string; headers: Record<string, string> }
  >();

  socket(key: string, url: string, headers: Record<string, string>): WebSocket {
    providerRegistry.throwIfResourceUseAborted();
    providerRegistry.register(this);
    const normalized = Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
    );
    const current = this.#connections.get(key);
    if (
      current?.ws.readyState === WebSocket.OPEN &&
      current.url === url &&
      isDeepStrictEqual(current.headers, normalized)
    ) {
      return current.ws;
    }

    current?.ws.close();
    const ws = createSocket(url, headers);
    this.#connections.set(key, { ws, url, headers: normalized });
    const forget = () => {
      if (this.#connections.get(key)?.ws === ws) {
        this.#connections.delete(key);
        if (this.#connections.size === 0) {
          providerRegistry.unregister(this);
        }
        ws.close();
      }
    };
    // Idle errors need a listener; late events must not retire a replacement socket.
    ws.on('error', forget);
    ws.once('close', forget);
    return ws;
  }

  cleanup(): void {
    for (const { ws } of this.#connections.values()) {
      ws.close();
    }
    this.#connections.clear();
    providerRegistry.unregister(this);
  }

  async shutdown(): Promise<void> {
    this.cleanup();
  }
}

export class OpenAiRealtimeProvider extends OpenAiGenericProvider {
  static OPENAI_REALTIME_MODELS = OPENAI_REALTIME_MODELS;

  static OPENAI_REALTIME_MODEL_NAMES = OPENAI_REALTIME_MODELS.map((model) => model.id);

  config: OpenAiRealtimeOptions;

  private readonly turns = new AgenticRunQueue('Realtime turn cancelled');

  // Requests keep the provider headers that the row does not replace.
  protected override getRowHeaders(promptConfig?: OpenAiRealtimeOptions) {
    return { ...this.config.headers, ...promptConfig?.headers };
  }

  protected override getFingerprintOperation() {
    return 'realtime';
  }

  override getFingerprintConfig(context?: {
    conversationId?: unknown;
    promptConfig?: OpenAiRealtimeOptions;
  }) {
    const promptHandler = context?.promptConfig?.functionCallHandler;
    return {
      ...super.getFingerprintConfig(context),
      maintainContext: usesRealtimeSession(
        context?.conversationId,
        context?.promptConfig?.maintainContext ?? this.config.maintainContext,
      ),
      ...(typeof promptHandler === 'function' && { functionCallHandler: promptHandler }),
    };
  }

  private async getRealtimeToolConfig(): Promise<Record<string, unknown>> {
    const { tools, tool_choice: choice } = this.config;
    if (!tools || (Array.isArray(tools) && !tools.length)) {
      return {};
    }
    const loaded = await maybeLoadToolsFromExternalFile(tools);
    // Realtime flattens the function definition and selection used by Chat Completions.
    return {
      tools: Array.isArray(loaded)
        ? loaded.map((tool) => {
            if (tool?.type !== 'function' || !tool.function || typeof tool.function !== 'object') {
              return tool;
            }
            const { function: definition, ...rest } = tool;
            return { ...rest, ...definition };
          })
        : loaded,
      tool_choice:
        choice && typeof choice === 'object' && 'function' in choice && choice.function?.name
          ? { type: 'function', name: choice.function.name }
          : (choice ?? 'auto'),
    };
  }

  private getRealtimeOutputModalities(): Array<'text' | 'audio'> {
    const modalities = this.config.modalities || ['text', 'audio'];
    return modalities.includes('audio') ? ['audio'] : ['text'];
  }

  private getRealtimeAudioFormat(format: 'pcm16' | 'g711_ulaw' | 'g711_alaw') {
    switch (format) {
      case 'g711_ulaw':
        return { type: 'audio/pcmu' as const };
      case 'g711_alaw':
        return { type: 'audio/pcma' as const };
      case 'pcm16':
      default:
        return { type: 'audio/pcm' as const, rate: 24000 as const };
    }
  }

  private getRealtimeAudioConfig() {
    return {
      input: {
        format: this.getRealtimeAudioFormat(this.config.input_audio_format || 'pcm16'),
        ...(this.config.input_audio_transcription !== undefined && {
          transcription: this.config.input_audio_transcription,
        }),
        ...(this.config.turn_detection !== undefined && {
          turn_detection: this.config.turn_detection,
        }),
      },
      output: {
        format: this.getRealtimeAudioFormat(this.config.output_audio_format || 'pcm16'),
        voice: this.config.voice || 'alloy',
        ...(this.config.speed !== undefined && { speed: this.config.speed }),
      },
    };
  }

  private normalizeRealtimeUserContentItem(content: unknown): RealtimeUserContent | null {
    if (!content || typeof content !== 'object') {
      return null;
    }

    const candidate = content as Record<string, unknown>;

    if (
      (candidate.type === 'text' || candidate.type === 'input_text') &&
      typeof candidate.text === 'string'
    ) {
      return {
        type: 'input_text',
        text: candidate.text,
      };
    }

    if (candidate.type === 'input_audio' && typeof candidate.audio === 'string') {
      return {
        type: 'input_audio',
        audio: candidate.audio,
      };
    }

    const imageUrl =
      typeof candidate.image_url === 'string'
        ? candidate.image_url
        : (candidate.image_url as { url?: unknown } | undefined)?.url;
    if (
      (candidate.type === 'input_image' || candidate.type === 'image_url') &&
      typeof imageUrl === 'string'
    ) {
      return {
        type: 'input_image',
        image_url: imageUrl,
      };
    }

    return null;
  }

  private getRealtimeUserContent(prompt: string): RealtimeUserContent[] {
    try {
      const parsedPrompt = JSON.parse(prompt);

      if (Array.isArray(parsedPrompt) && parsedPrompt.length > 0) {
        for (let i = parsedPrompt.length - 1; i >= 0; i--) {
          const message = parsedPrompt[i];
          if (!message || typeof message !== 'object' || message.role !== 'user') {
            continue;
          }

          if (typeof message.content === 'string') {
            return [{ type: 'input_text', text: message.content }];
          }

          if (Array.isArray(message.content)) {
            const normalizedContent = message.content
              .map((content: unknown) => this.normalizeRealtimeUserContentItem(content))
              .filter(
                (content: RealtimeUserContent | null): content is RealtimeUserContent =>
                  content !== null,
              );

            if (normalizedContent.length > 0) {
              return normalizedContent;
            }
          }
        }
      } else if (
        parsedPrompt &&
        typeof parsedPrompt === 'object' &&
        typeof parsedPrompt.prompt === 'string'
      ) {
        return [{ type: 'input_text', text: parsedPrompt.prompt }];
      }
    } catch {
      logger.debug('Using prompt as is - not a JSON structure');
    }

    return [{ type: 'input_text', text: prompt }];
  }

  private normalizeRealtimePromptContent(
    prompt: string | RealtimeUserContent[],
  ): RealtimeUserContent[] {
    return typeof prompt === 'string' ? this.getRealtimeUserContent(prompt) : prompt;
  }

  private async getRealtimeSessionConfig() {
    const toolConfig = await this.getRealtimeToolConfig();

    return {
      type: 'realtime',
      model: this.modelName,
      output_modalities: this.getRealtimeOutputModalities(),
      instructions: this.config.instructions || 'You are a helpful assistant.',
      audio: this.getRealtimeAudioConfig(),
      max_output_tokens: this.getMaxResponseOutputTokens(),
      ...(this.config.parallel_tool_calls !== undefined && {
        parallel_tool_calls: this.config.parallel_tool_calls,
      }),
      ...(this.config.reasoning !== undefined && {
        reasoning: this.config.reasoning,
      }),
      ...toolConfig,
    };
  }

  private getMaxResponseOutputTokens(): number | 'inf' {
    const value = this.config.max_response_output_tokens;
    if (value === 'inf') {
      return value;
    }
    if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= MAX_RESPONSE_OUTPUT_TOKENS_MAX
    ) {
      return value;
    }
    if (value !== undefined) {
      logger.debug(
        `Invalid Realtime max_response_output_tokens value ${JSON.stringify(value)}; using 'inf'`,
      );
    }
    return 'inf';
  }

  constructor(
    modelName: string,
    options: { config?: OpenAiRealtimeOptions; id?: string; env?: EnvOverrides } = {},
    private readonly sessions = new RealtimeSessions(),
  ) {
    super(modelName, options);
    this.config = options.config || {};
    const apiUrl = this.getApiUrl();
    if (isOpenAiFirstPartyApiUrl(apiUrl) && NON_CONVERSATIONAL_REALTIME_MODELS.has(modelName)) {
      throw new Error(
        `OpenAI ${modelName} is not a conversational Realtime model and cannot be used as ` +
          `openai:realtime:${modelName}. ` +
          (modelName === 'gpt-realtime-whisper'
            ? 'Pass it as input_audio_transcription.model inside a conversational session instead.'
            : 'It uses a separate Realtime session endpoint not yet supported by promptfoo.'),
      );
    }
    if (!OpenAiRealtimeProvider.OPENAI_REALTIME_MODEL_NAMES.includes(modelName)) {
      logger.debug(`Using unknown OpenAI realtime model: ${modelName}`);
    }
    assertOpenAiApiModel(modelName, apiUrl);
  }

  // Resolve per-call tool timeout. Falls back to websocketTimeout, then a hard default.
  private getToolCallTimeoutMs(): number {
    const explicit = this.config.toolCallTimeout;
    if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
      return explicit;
    }
    return this.config.websocketTimeout || DEFAULT_TOOL_CALL_TIMEOUT_MS;
  }

  // Build base WebSocket URL from configured API base URL
  private getWebSocketBase(): string {
    const base = this.getApiUrl();
    // Convert scheme and strip trailing slashes
    const wsBase = base.replace(/^https:\/\//, 'wss://').replace(/^http:\/\//, 'ws://');
    return wsBase.replace(/\/+$/, '');
  }

  private encodeAudioOutput(data: Buffer): { data: string; format: string } {
    const format = this.config.output_audio_format || 'pcm16';
    return format === 'pcm16'
      ? { data: convertPcm16ToWav(data).toString('base64'), format: 'wav' }
      : { data: data.toString('base64'), format };
  }

  // Build WebSocket URL for realtime model endpoint
  private getWebSocketUrl(modelName: string): string {
    const wsBase = this.getWebSocketBase();
    return appendOpenAiApiPath(wsBase, 'realtime', `model=${encodeURIComponent(modelName)}`);
  }

  private shouldOmitBearerAuth(wsUrl: string, headers: Record<string, string>): boolean {
    if (!hasHeaderOverride(headers, 'api-key')) {
      return false;
    }
    return (
      this.config.azureApiKeyAuth === true ||
      new URL(wsUrl).hostname.toLowerCase().endsWith('.openai.azure.com')
    );
  }

  private getRealtimeRequestHeaders(overrides?: OpenAiRealtimeOptions): Record<string, string> {
    const config = { ...this.config, ...overrides };
    const headers = { ...config.headers };
    for (const [name, value] of Object.entries(this.config.headers ?? {})) {
      if (!hasHeaderOverride(headers, name)) {
        headers[name] = value;
      }
    }
    if (
      config.safety_identifier !== undefined &&
      !hasHeaderOverride(headers, 'OpenAI-Safety-Identifier')
    ) {
      headers['OpenAI-Safety-Identifier'] = config.safety_identifier;
    }
    return this.getOpenAiRequestHeaders(headers);
  }

  // Build the WebSocket handshake headers. When bearer auth is suppressed (Azure
  // api-key auth), also drop any Authorization header a user supplied via
  // config.headers so it can't re-introduce bearer credentials alongside api-key.
  private buildRealtimeWsHeaders(
    wsUrl: string,
    headers: Record<string, string>,
  ): Record<string, string> {
    const omitBearer = this.shouldOmitBearerAuth(wsUrl, headers);
    const requestHeaders = { ...headers };
    if (omitBearer) {
      for (const key of Object.keys(requestHeaders)) {
        if (key.toLowerCase() === 'authorization') {
          delete requestHeaders[key];
        }
      }
    }
    return {
      ...(omitBearer || hasHeaderOverride(headers, 'Authorization')
        ? {}
        : { Authorization: `Bearer ${this.getApiKey()}` }),
      'User-Agent': 'promptfoo Realtime API Client',
      Origin: this.getWebSocketOrigin(),
      ...requestHeaders,
    };
  }

  // Build WebSocket URL for client-secret based socket initialization
  private getClientSecretSocketUrl(clientSecret: string): string {
    const wsBase = this.getWebSocketBase();
    return appendOpenAiApiPath(
      wsBase,
      'realtime/socket',
      `client_secret=${encodeURIComponent(clientSecret)}`,
    );
  }

  // Compute Origin header from apiBaseUrl (match scheme and host)
  private getWebSocketOrigin(): string {
    const u = new URL(this.getApiUrl());
    const scheme = u.protocol === 'http:' ? 'http:' : 'https:';
    return `${scheme}//${u.host}`;
  }

  async getRealtimeSessionBody() {
    return this.getRealtimeSessionConfig();
  }

  generateEventId(): string {
    return `event_${crypto.randomUUID()}`;
  }

  async webSocketRequest(
    clientSecret: string,
    prompt: string | RealtimeUserContent[],
  ): Promise<RealtimeResponse> {
    const promptContent = this.normalizeRealtimePromptContent(prompt);
    const wsUrl = this.getClientSecretSocketUrl(clientSecret);
    const headers = {
      'User-Agent': 'promptfoo Realtime API Client',
      Origin: this.getWebSocketOrigin(),
      ...this.getRealtimeRequestHeaders(),
    };
    return this.requestTurn(promptContent, createSocket(wsUrl, headers), 'client-secret');
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = callApiOptions?.abortSignal;
    if (signal?.aborted) {
      throw getCallerAbortError(signal);
    }
    if (!this.getApiKey() && !hasHeaderOverride(this.config.headers, 'Authorization')) {
      throw new Error(this.getMissingApiKeyErrorMessage());
    }

    const promptHandler = context?.prompt?.config?.functionCallHandler;
    const handler =
      typeof promptHandler === 'function' ? promptHandler : this.config.functionCallHandler;
    const key = realtimeConversationKey(context, this.config.maintainContext);

    try {
      const promptContent = this.getRealtimeUserContent(prompt);
      const requestHeaders = this.getRealtimeRequestHeaders(context?.prompt?.config);
      const result = key
        ? await this.persistentWebSocketRequest(promptContent, requestHeaders, handler, key, signal)
        : await this.directWebSocketRequest(promptContent, requestHeaders, handler, signal);

      const { tokenUsage, cached, functionCallOccurred, functionCallResults } = result;
      const metadata = { ...result.metadata, functionCallOccurred, functionCallResults };
      const usageEvents: RealtimeUsage[] = metadata.usageEvents;
      let cost: number | undefined = usageEvents.length === tokenUsage.numRequests ? 0 : undefined;
      for (const usage of usageEvents) {
        const billed = calculateOpenAIUsageCost(this.modelName, this.config, usage, {
          cachedResponse: cached,
        });
        if (billed === undefined || cost === undefined) {
          cost = undefined;
          break;
        }
        cost += billed;
      }
      const base = { tokenUsage, cached, cost, metadata };
      if (result.error) {
        return { ...base, error: result.error };
      }
      if (!result.output && !metadata.audio) {
        const names = result.attemptedFunctionCalls?.map((call) => call.name).filter(Boolean);
        const hint = names?.length
          ? `No functionCallHandler was configured to respond. Attempted: ${names.join(', ')}.`
          : 'No text or audio was returned.';
        return {
          ...base,
          error: `OpenAI Realtime returned an empty response. ${hint}`,
          metadata: { ...metadata, attemptedFunctionCalls: result.attemptedFunctionCalls },
        };
      }
      // Keep tool diagnostics in metadata so assertions see the model's exact output.
      return {
        ...base,
        output: result.output || '[Audio response received]',
        ...(metadata.audio && { audio: { ...metadata.audio } }),
      };
    } catch (err) {
      if (signal?.aborted) {
        throw getCallerAbortError(signal);
      }
      const errorMessage = `WebSocket error: ${String(err)}`;
      logger.error('Realtime WebSocket request failed');
      // If this is an Unexpected server response: 403, add additional troubleshooting info
      if (errorMessage.includes('403')) {
        logger.error(`
        This 403 error usually means one of the following:
        1. WebSocket connections are blocked by your network/firewall
        2. Your OpenAI API key doesn't have access to the Realtime API
        3. There are rate limits or quotas in place for your account
        Try:
        - Using a different network connection
        - Checking your OpenAI API key permissions
        - Verifying you have access to the Realtime API`);
      }
      return { error: errorMessage, metadata: {} };
    }
  }

  async directWebSocketRequest(
    prompt: string | RealtimeUserContent[],
    requestHeaders = this.getRealtimeRequestHeaders(),
    handler = this.config.functionCallHandler,
    signal?: AbortSignal,
  ): Promise<RealtimeResponse> {
    const promptContent = this.normalizeRealtimePromptContent(prompt);
    const wsUrl = this.getWebSocketUrl(this.modelName);
    const headers = this.buildRealtimeWsHeaders(wsUrl, requestHeaders);
    return this.requestTurn(promptContent, createSocket(wsUrl, headers), 'direct', handler, signal);
  }

  private requestTurn(
    promptContent: RealtimeUserContent[],
    ws: WebSocket,
    mode: 'persistent' | 'direct' | 'client-secret',
    handler = this.config.functionCallHandler,
    signal?: AbortSignal,
  ): Promise<RealtimeResponse> {
    return new Promise((resolve, reject) => {
      // Each turn owns its socket and asynchronous work, even if another socket
      // replaces it before a tool or configuration loader finishes.
      let active = true;
      const persistent = mode === 'persistent';
      const timeoutMs = this.config.websocketTimeout || 30000;
      let timeout: NodeJS.Timeout | undefined;
      let cancelTool: (() => void) | undefined;
      const resetTimeout = (message = 'WebSocket response timed out') => {
        clearTimeout(timeout);
        timeout = setTimeout(() => fail(new Error(message)), timeoutMs);
      };
      const detach = (reuse: boolean) => {
        active = false;
        cancelTool?.();
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(timeout);
        ws.off('message', onMessage);
        ws.off('open', onOpen);
        ws.off('close', onClose);
        // One-shot sockets can still emit errors while closing. Persistent
        // sockets already have an idle error listener owned by the session.
        if (persistent) {
          ws.off('error', fail);
        }
        if (mode === 'direct' && signal?.aborted) {
          ws.terminate();
        } else if (!reuse) {
          ws.close();
        }
      };
      const fail = (error: unknown) => {
        if (active) {
          detach(false);
          reject(error);
        }
      };
      const onAbort = () => fail(getCallerAbortError(signal!));
      const onClose = (code: number, reason: Buffer) => {
        logRealtimeClose(code, reason);
        const stage = sessionConfig ? 'mid-turn' : 'before OPEN';
        fail(new Error(formatCloseMessage(`WebSocket closed ${stage}`, code, reason)));
      };

      let responseText = '';
      const usageEvents: RealtimeUsage[] = [];
      const audioContent: Buffer[] = [];

      // Track message IDs and function call state
      let messageId = '';
      const completed = completedResponseIds.get(ws) ?? new Set<string>();
      completedResponseIds.set(ws, completed);
      let responseId = '';
      let pendingFunctionCalls: RealtimeToolCall[] = [];
      const functionCallResults: string[] = [];
      let toolIterations = 0;
      const maxToolIterations = resolveMaxToolIterations(this.config.maxToolIterations);
      const sendEvent = (event: Record<string, unknown>) => {
        if (!active || ws.readyState !== WebSocket.OPEN) {
          throw new Error('Realtime WebSocket is no longer open');
        }
        if (!event.event_id) {
          event.event_id = this.generateEventId();
        }
        logger.debug('Sending WebSocket event', { type: event.type });
        ws.send(JSON.stringify(event));
      };

      let initialPromptSent = false;
      const sendInitialPrompt = () => {
        initialPromptSent = true;
        sendEvent({
          type: 'conversation.item.create',
          // Omitting previous_item_id appends after every assistant and tool item.
          item: {
            type: 'message',
            role: 'user',
            content: promptContent,
          },
        });
      };

      const finishResponse = (
        content: unknown,
        responseError: string,
        usage: OpenAI.Realtime.RealtimeResponse['usage'],
      ) => {
        if (Array.isArray(content)) {
          responseText =
            content.map((item) => item?.text ?? item?.transcript ?? '').join('') || responseText;
        }

        const audio = audioContent.length
          ? this.encodeAudioOutput(Buffer.concat(audioContent))
          : undefined;
        // An unanswered function call would contaminate the next turn.
        detach(persistent && !responseError && pendingFunctionCalls.length === 0);
        resolve({
          ...(responseError && { error: responseError }),
          output: responseText,
          tokenUsage: sumRealtimeUsage(usageEvents, toolIterations + 1),
          cached: false,
          metadata: {
            responseId,
            messageId,
            usage,
            usageEvents,
            ...(audio && { audio: { ...audio, transcript: responseText } }),
          },
          functionCallOccurred: pendingFunctionCalls.length > 0 || functionCallResults.length > 0,
          functionCallResults: functionCallResults.length > 0 ? functionCallResults : undefined,
          // Name unhandled tools in the empty-response diagnostic.
          attemptedFunctionCalls:
            pendingFunctionCalls.length > 0 && functionCallResults.length === 0
              ? pendingFunctionCalls.map((c) => ({ name: c.name }))
              : undefined,
        });
      };

      let sessionConfig: ReturnType<OpenAiRealtimeProvider['getRealtimeSessionConfig']> | undefined;
      let expectingResponse = false;
      const onOpen = async () => {
        try {
          sessionConfig = this.getRealtimeSessionConfig();
          if (mode === 'client-secret') {
            sendInitialPrompt();
          }
          resetTimeout(`Realtime tool configuration timed out after ${timeoutMs}ms`);
          const session = await sessionConfig;
          if (!active) {
            return;
          }
          resetTimeout();
          if (mode !== 'client-secret') {
            // session.update is a patch. Clear prior tool settings when the next
            // prompt no longer supplies them (e.g. a reused Azure deployment).
            sendEvent({
              type: 'session.update',
              session: persistent ? { tools: [], tool_choice: 'auto', ...session } : session,
            });
            sendInitialPrompt();
          }
        } catch (err) {
          fail(err);
        }
      };

      const collectOutput = (message: WebSocketMessage) => {
        switch (message.type) {
          case 'response.text.delta':
          case 'response.output_text.delta':
          case 'response.audio_transcript.delta':
          case 'response.output_audio_transcript.delta':
            responseText += message.delta;
            break;

          case 'response.text.done':
          case 'response.output_text.done':
          case 'response.audio_transcript.done':
          case 'response.output_audio_transcript.done':
            responseText = message.transcript || message.text || responseText;
            break;

          case 'response.audio.delta':
          case 'response.output_audio.delta': {
            const audioData = message.audio || message.delta;
            if (typeof audioData === 'string') {
              const chunk = Buffer.from(audioData, 'base64');
              if (chunk.length > 0) {
                audioContent.push(chunk);
              }
            }
            break;
          }

          case 'response.output_item.added':
            if (message.item.type === 'function_call') {
              pendingFunctionCalls.push(message.item);
            } else if (message.item.type === 'text' && message.item.text) {
              responseText += message.item.text;
            }
            break;

          case 'response.function_call_arguments.done': {
            const call = pendingFunctionCalls.find((entry) => entry.call_id === message.call_id);
            if (call) {
              call.arguments = message.arguments;
            }
            break;
          }
        }
      };

      // Share the turn's timer so disconnects release it even if the handler never settles.
      const runTool = async (call: RealtimeToolCall, run: NonNullable<typeof handler>) => {
        const deadline = new Promise<undefined>((resolve) => {
          cancelTool = () => resolve(undefined);
          timeout = setTimeout(cancelTool, this.getToolCallTimeoutMs());
        });
        try {
          const output = await Promise.race([run(call.name, call.arguments || '{}'), deadline]);
          if (typeof output === 'string') {
            return output;
          }
        } catch {
          // A handler can throw host details that must never reach the model.
        } finally {
          clearTimeout(timeout);
          cancelTool = undefined;
        }
        if (active) {
          logger.error('Realtime functionCallHandler failed');
        }
        return REDACTED_TOOL_ERROR_OUTPUT;
      };

      const completeRound = async (message: WebSocketMessage) => {
        // The terminal event contains the complete output (except raw audio).
        // Prefer its calls to possibly incomplete streamed items.
        const output = message.response?.output;
        if (Array.isArray(output)) {
          pendingFunctionCalls = output.filter((item) => item.type === 'function_call');
        }
        if (responseId) {
          completed.add(responseId);
        }
        const responseError = getRealtimeResponseError(message.response);
        const usage = message.response?.usage ?? message.usage;
        if (usage) {
          usageEvents.push(usage);
        }

        if (!responseError && pendingFunctionCalls.length > 0 && handler) {
          if (toolIterations >= maxToolIterations) {
            finishResponse(
              undefined,
              `Realtime tool-call loop exceeded maxToolIterations=${maxToolIterations}; increase config.maxToolIterations if your evaluation legitimately requires deeper chains.`,
              usage,
            );
            return;
          }
          toolIterations++;
          expectingResponse = false;
          clearTimeout(timeout);
          for (const call of pendingFunctionCalls) {
            const output = await runTool(call, handler);
            if (!active) {
              return;
            }
            sendEvent({
              type: 'conversation.item.create',
              item: { type: 'function_call_output', call_id: call.call_id, output },
            });
            functionCallResults.push(output);
          }

          responseText = '';
          responseId = '';
          audioContent.length = 0;
          pendingFunctionCalls = [];
          expectingResponse = true;
          sendEvent({ type: 'response.create' });
          resetTimeout();
          return;
        }

        const content =
          output?.flatMap((item: { content?: unknown[] }) => item.content ?? []) ??
          message.response?.content;
        finishResponse(content, responseError, usage);
      };

      const acceptResponse = (message: WebSocketMessage) => {
        const id = message.response_id ?? message.response?.id;
        if (
          !expectingResponse ||
          (id && (completed.has(id) || (responseId && id !== responseId)))
        ) {
          return false;
        }
        responseId = id || responseId;
        resetTimeout();
        return true;
      };

      const onMessage = async (data: Buffer) => {
        try {
          const message = JSON.parse(data.toString()) as WebSocketMessage;
          if (message.type?.startsWith('response.') && !acceptResponse(message)) {
            return;
          }
          logger.debug('Received WebSocket event', {
            type: typeof message.type === 'string' ? message.type : undefined,
            bytes: data.length,
          });

          switch (message.type) {
            case 'session.ready':
            case 'session.created':
              if (mode === 'client-secret' && !sessionConfig) {
                await onOpen();
              }
              break;

            case 'conversation.item.created':
            case 'conversation.item.added':
            case 'conversation.item.done':
              if (
                initialPromptSent &&
                sessionConfig &&
                message.item.role === 'user' &&
                !messageId
              ) {
                messageId = message.item.id;
                const { type: _type, model: _model, audio, ...common } = await sessionConfig;
                // Playback speed is a session setting. response.create accepts only format and voice.
                const { format, voice } = audio.output;
                expectingResponse = true;
                sendEvent({
                  type: 'response.create',
                  response: { ...common, audio: { output: { format, voice } } },
                });
                resetTimeout();
              }
              break;

            case 'response.done':
              await completeRound(message);
              break;

            case 'error':
              fail(new Error(message.error?.message || message.message || 'Realtime API error'));
              break;
            default:
              collectOutput(message);
          }
        } catch (err) {
          fail(err);
        }
      };

      ws.on('message', onMessage);
      ws.on('error', fail);
      ws.once('close', onClose);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      resetTimeout();
      if (ws.readyState === WebSocket.OPEN && persistent) {
        void onOpen();
      } else if (mode !== 'client-secret') {
        ws.once('open', onOpen);
      }
    });
  }

  async persistentWebSocketRequest(
    prompt: string | RealtimeUserContent[],
    requestHeaders = this.getRealtimeRequestHeaders(),
    handler = this.config.functionCallHandler,
    key = 'default',
    signal?: AbortSignal,
  ): Promise<RealtimeResponse> {
    return this.turns.run(key, signal, () => {
      const url = this.getWebSocketUrl(this.modelName);
      const ws = this.sessions.socket(key, url, this.buildRealtimeWsHeaders(url, requestHeaders));
      return this.requestTurn(
        this.normalizeRealtimePromptContent(prompt),
        ws,
        'persistent',
        handler,
        signal,
      );
    });
  }

  cleanup(): void {
    this.sessions.cleanup();
  }
}

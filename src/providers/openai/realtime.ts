import { isDeepStrictEqual } from 'node:util';

import WebSocket from 'ws';
import logger from '../../logger';
import { maybeLoadToolsFromExternalFile } from '../../util/index';
import { sanitizeUrlForLogging } from '../../util/sanitizer';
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
  if (
    response?.status === 'failed' ||
    response?.status === 'cancelled' ||
    response?.status === 'incomplete'
  ) {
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

function sumRealtimeUsage(events: RealtimeUsage[]): TokenUsage {
  const usage = { total: 0, prompt: 0, completion: 0, cached: 0, numRequests: events.length || 1 };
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

// Partial state attached to a rejection so callApi() can preserve it in the
// returned ProviderResponse error metadata. Without this, hitting the iteration
// cap mid-chain throws away the redacted tool outputs already exchanged.
interface RealtimeErrorPartial {
  functionCallOccurred?: boolean;
  functionCallResults?: string[];
}
type RealtimeErrorWithPartial = Error & { partial?: RealtimeErrorPartial };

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

export class OpenAiRealtimeProvider extends OpenAiGenericProvider {
  static OPENAI_REALTIME_MODELS = OPENAI_REALTIME_MODELS;

  static OPENAI_REALTIME_MODEL_NAMES = OPENAI_REALTIME_MODELS.map((model) => model.id);

  config: OpenAiRealtimeOptions;

  persistentConnection: WebSocket | null = null;
  previousItemId: string | null = null;

  private connectionConfig:
    | { conversationId?: string | number; url: string; headers: Record<string, string> }
    | undefined;
  // The Realtime protocol cannot multiplex unrelated turns on the same socket.
  private inflightTurn: Promise<void> = Promise.resolve();

  private hasConfiguredTools(): boolean {
    return Array.isArray(this.config.tools)
      ? this.config.tools.length > 0
      : Boolean(this.config.tools);
  }

  private normalizeRealtimeTools(tools: unknown): unknown {
    if (!Array.isArray(tools)) {
      return tools;
    }

    return tools.map((tool) => {
      if (
        tool &&
        typeof tool === 'object' &&
        (tool as Record<string, unknown>).type === 'function' &&
        typeof (tool as Record<string, unknown>).function === 'object' &&
        (tool as Record<string, unknown>).function !== null
      ) {
        const { function: functionDefinition, ...rest } = tool as Record<string, any>;
        return {
          ...rest,
          ...functionDefinition,
        };
      }

      return tool;
    });
  }

  private normalizeRealtimeToolChoice(): unknown {
    const toolChoice = this.config.tool_choice;

    if (
      toolChoice &&
      typeof toolChoice === 'object' &&
      toolChoice.type === 'function' &&
      'function' in toolChoice &&
      toolChoice.function?.name
    ) {
      return {
        type: 'function',
        name: toolChoice.function.name,
      };
    }

    return toolChoice;
  }

  private async getRealtimeToolConfig(): Promise<Record<string, unknown>> {
    if (!this.hasConfiguredTools()) {
      return {};
    }

    const loadedTools = await maybeLoadToolsFromExternalFile(this.config.tools);
    const normalizedTools = this.normalizeRealtimeTools(loadedTools);

    const toolChoice = this.normalizeRealtimeToolChoice() ?? 'auto';

    return {
      ...(normalizedTools === undefined ? {} : { tools: normalizedTools }),
      tool_choice: toolChoice,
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

  // Resolve a tool-iteration cap with a sane default and clamp on absurd values.
  private getMaxToolIterations(): number {
    return resolveMaxToolIterations(this.config.maxToolIterations);
  }

  // Resolve per-call tool timeout. Falls back to websocketTimeout, then a hard default.
  private getToolCallTimeoutMs(): number {
    const explicit = this.config.toolCallTimeout;
    if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
      return explicit;
    }
    return this.config.websocketTimeout || DEFAULT_TOOL_CALL_TIMEOUT_MS;
  }

  // The error thrown when a tool→follow-up loop exceeds the configured cap.
  // Centralized so the message stays consistent across all three socket paths.
  // Accepts the partial in-flight state so callApi() can keep the redacted
  // tool outputs in the returned ProviderResponse metadata instead of dropping
  // them on the floor — without this, the user sees an error with empty
  // metadata even though several tool rounds successfully exchanged.
  private toolIterationCapError(
    max: number,
    partial?: RealtimeErrorPartial,
  ): RealtimeErrorWithPartial {
    const err: RealtimeErrorWithPartial = new Error(
      `Realtime tool-call loop exceeded maxToolIterations=${max}; ` +
        'increase config.maxToolIterations if your evaluation legitimately requires deeper chains.',
    );
    if (partial) {
      err.partial = partial;
    }
    return err;
  }

  /**
   * Execute one tool→follow-up round: invoke the user's handler for each
   * pending call (with timeout + return-type validation), forward each result
   * back to the model as `function_call_output`, and on handler error send a
   * redacted generic payload (NOT String(err) — would leak host-side stack
   * snippets and absolute paths into the model context).
   *
   * Both success and handler-failure outputs are pushed to the returned
   * array — failures still represent a tool round that produced output, so
   * callApi() must not mistake them for "no functionCallHandler configured"
   * when surfacing an empty model response.
   *
   */
  private async runToolCallRound(
    pendingFunctionCalls: ReadonlyArray<{ id: string; name: string; arguments: string }>,
    sendEvent: (event: Record<string, unknown>) => void,
    handler: NonNullable<OpenAiRealtimeOptions['functionCallHandler']>,
  ): Promise<string[]> {
    const results: string[] = [];
    for (const call of pendingFunctionCalls) {
      let output: string;
      try {
        output = await this.runFunctionCallHandlerWithTimeout(handler, call.name, call.arguments);
      } catch {
        logger.error('Realtime functionCallHandler failed');
        output = REDACTED_TOOL_ERROR_OUTPUT;
      }
      sendEvent({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: call.id, output },
      });
      results.push(output);
    }
    return results;
  }

  /**
   * Run the user's functionCallHandler with a per-call timeout and return-type
   * validation. Throws on timeout, on non-string return, or on user errors —
   * letting the calling site translate the failure into a redacted
   * function_call_output without leaking host-side error details to the model.
   */
  private async runFunctionCallHandlerWithTimeout(
    handler: NonNullable<OpenAiRealtimeOptions['functionCallHandler']>,
    name: string,
    args: string,
  ): Promise<string> {
    const timeoutMs = this.getToolCallTimeoutMs();
    let to: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race<string>([
        handler(name, args),
        new Promise<string>((_, reject) => {
          to = setTimeout(
            () => reject(new Error(`functionCallHandler "${name}" timed out after ${timeoutMs}ms`)),
            timeoutMs,
          );
        }),
      ]);
      if (typeof result !== 'string') {
        throw new Error(`functionCallHandler "${name}" must return a string, got ${typeof result}`);
      }
      return result;
    } finally {
      if (to) {
        clearTimeout(to);
      }
    }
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
      ...(omitBearer ? {} : { Authorization: `Bearer ${this.getApiKey()}` }),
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
    return this.requestTurn(promptContent, this.createSocket(wsUrl, headers), 'client-secret');
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    _callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    if (!this.getApiKey()) {
      throw new Error(this.getMissingApiKeyErrorMessage());
    }

    const promptHandler = context?.prompt?.config?.functionCallHandler;
    const handler =
      typeof promptHandler === 'function' ? promptHandler : this.config.functionCallHandler;
    const conversationId = context?.test?.metadata?.conversationId;
    const persistent =
      this.config.maintainContext !== false &&
      (typeof conversationId === 'number' ||
        (typeof conversationId === 'string' && conversationId !== ''));

    try {
      const promptContent = this.getRealtimeUserContent(prompt);
      const requestHeaders = this.getRealtimeRequestHeaders(context?.prompt?.config);
      const result = persistent
        ? await this.persistentWebSocketRequest(
            promptContent,
            requestHeaders,
            handler,
            conversationId,
          )
        : await this.directWebSocketRequest(promptContent, requestHeaders, handler);

      const { tokenUsage, cached, functionCallOccurred, functionCallResults } = result;
      const metadata = { ...result.metadata, functionCallOccurred, functionCallResults };
      const usageEvents: RealtimeUsage[] = metadata.usageEvents;
      let cost: number | undefined = usageEvents.length ? 0 : undefined;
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
      let finalOutput = result.output;
      const hasAudio = Boolean(result.metadata?.audio);
      const hasFunctionResults = Boolean(functionCallResults?.length);

      logger.debug('Realtime output', { textLength: finalOutput.length, hasAudio });

      // An empty response with no audio and no function-call results is a real
      // failure (wire-shape regression, unhandled tool call, etc.) — surface it
      // as a ProviderResponse error so assertions fail with a useful message
      // instead of silently passing/failing against a placeholder string.
      if (!result.error && finalOutput.length === 0 && !hasAudio && !hasFunctionResults) {
        const attemptedNames = result.attemptedFunctionCalls
          ?.map((c) => c.name)
          .filter((name): name is string => Boolean(name));
        const baseHint = result.functionCallOccurred
          ? 'A function_call was emitted by the model but no functionCallHandler was configured to respond.'
          : 'No text, audio, or function-call output was returned. This often indicates a wire-shape mismatch with the Realtime API.';
        // Naming the attempted tool(s) makes this error actionable — without
        // it the user has to dig through debug logs to find which function
        // the model picked.
        const hint =
          attemptedNames && attemptedNames.length > 0
            ? `${baseHint} Attempted: ${attemptedNames.join(', ')}.`
            : baseHint;
        return {
          error: `OpenAI Realtime returned an empty response. ${hint}`,
          metadata: {
            ...metadata,
            ...(result.attemptedFunctionCalls && {
              attemptedFunctionCalls: result.attemptedFunctionCalls,
            }),
          },
          tokenUsage,
          cost,
          cached,
        };
      }

      if (finalOutput.length === 0 && hasAudio) {
        finalOutput = '[Audio response received]';
      }

      if (hasFunctionResults) {
        finalOutput += '\n\n[Function calls were made during processing]';
      }

      if (result.error) {
        return { error: result.error, tokenUsage, cached, cost, metadata };
      }
      return {
        output: finalOutput,
        tokenUsage,
        cached,
        cost,
        metadata,
        ...(metadata.audio && { audio: { ...metadata.audio } }),
      };
    } catch (err) {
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
      // Preserve any partial state the in-flight request attached to the
      // error (e.g., the redacted tool outputs already exchanged when the
      // iteration cap fired). Without this, users see an error with empty
      // metadata even though several tool rounds had completed.
      const partial = (err as RealtimeErrorWithPartial)?.partial;
      const metadata: Record<string, unknown> = {};
      if (partial?.functionCallOccurred !== undefined) {
        metadata.functionCallOccurred = partial.functionCallOccurred;
      }
      if (partial?.functionCallResults && partial.functionCallResults.length > 0) {
        metadata.functionCallResults = partial.functionCallResults;
      }
      return {
        error: errorMessage,
        metadata,
      };
    }
  }

  async directWebSocketRequest(
    prompt: string | RealtimeUserContent[],
    requestHeaders = this.getRealtimeRequestHeaders(),
    handler = this.config.functionCallHandler,
  ): Promise<RealtimeResponse> {
    const promptContent = this.normalizeRealtimePromptContent(prompt);
    const wsUrl = this.getWebSocketUrl(this.modelName);
    const headers = this.buildRealtimeWsHeaders(wsUrl, requestHeaders);
    return this.requestTurn(promptContent, this.createSocket(wsUrl, headers), 'direct', handler);
  }

  private createSocket(url: string, headers: Record<string, string>): WebSocket {
    logger.debug('Connecting to WebSocket', { url: sanitizeUrlForLogging(url) });
    return new WebSocket(url, { headers, handshakeTimeout: 10000, perMessageDeflate: false });
  }

  private requestTurn(
    promptContent: RealtimeUserContent[],
    ws: WebSocket,
    mode: 'persistent' | 'direct' | 'client-secret',
    handler = this.config.functionCallHandler,
  ): Promise<RealtimeResponse> {
    return new Promise((resolve, reject) => {
      // Each turn owns its socket and asynchronous work, even if another socket
      // replaces it before a tool or configuration loader finishes.
      let active = true;
      const persistent = mode === 'persistent';
      const timeoutMs = this.config.websocketTimeout || 30000;
      let timeout: NodeJS.Timeout | undefined;
      const resetTimeout = (message = 'WebSocket response timed out') => {
        clearTimeout(timeout);
        timeout = setTimeout(() => fail(new Error(message)), timeoutMs);
      };
      const detach = (reuse: boolean) => {
        active = false;
        clearTimeout(timeout);
        ws.off('message', onMessage);
        ws.off('open', onOpen);
        ws.off('close', onClose);
        // Closing a CONNECTING socket emits an error before close.
        if (ws.readyState !== WebSocket.CONNECTING) {
          ws.off('error', fail);
        }
        if (!reuse) {
          if (this.persistentConnection === ws) {
            this.cleanup();
          } else {
            ws.close();
          }
        }
      };
      const fail = (error: unknown) => {
        if (active) {
          detach(false);
          reject(error);
        }
      };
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
      let responseId = '';
      let pendingFunctionCalls: { id: string; name: string; arguments: string }[] = [];
      let functionCallOccurred = false;
      const functionCallResults: string[] = [];
      let toolIterations = 0;
      const maxToolIterations = this.getMaxToolIterations();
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
          previous_item_id: persistent ? this.previousItemId : null,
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
        if (responseText.length === 0 && Array.isArray(content)) {
          responseText = content.map((item) => item?.text ?? item?.transcript ?? '').join('');
        }

        const audio = audioContent.length
          ? this.encodeAudioOutput(Buffer.concat(audioContent))
          : undefined;
        // An unanswered function call would contaminate the next turn.
        detach(persistent && pendingFunctionCalls.length === 0);
        resolve({
          ...(responseError && { error: responseError }),
          output: responseText,
          tokenUsage: sumRealtimeUsage(usageEvents),
          cached: false,
          metadata: {
            responseId,
            messageId,
            usage,
            usageEvents,
            ...(audio && { audio: { ...audio, transcript: responseText } }),
          },
          functionCallOccurred,
          functionCallResults: functionCallResults.length > 0 ? functionCallResults : undefined,
          // Name unhandled tools in the empty-response diagnostic.
          attemptedFunctionCalls:
            functionCallOccurred && functionCallResults.length === 0
              ? pendingFunctionCalls.map((c) => ({ name: c.name }))
              : undefined,
        });
      };

      let sessionConfig: ReturnType<OpenAiRealtimeProvider['getRealtimeSessionConfig']> | undefined;
      let runningTools = false;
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
            sendEvent({ type: 'session.update', session });
            sendInitialPrompt();
          }
        } catch (err) {
          fail(err);
        }
      };

      const onMessage = async (data: Buffer) => {
        try {
          const message = JSON.parse(data.toString()) as WebSocketMessage;
          if (runningTools && message.type !== 'error') {
            return;
          }
          if (initialPromptSent) {
            resetTimeout();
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
              if (sessionConfig && message.item.role === 'user' && message.item.id !== messageId) {
                messageId = message.item.id;
                if (persistent) {
                  this.previousItemId = messageId;
                }
                const { type: _type, model: _model, audio, ...common } = await sessionConfig;
                sendEvent({
                  type: 'response.create',
                  response: { ...common, audio: { output: audio.output } },
                });
              } else if (persistent && message.item.role === 'assistant') {
                this.previousItemId = message.item.id;
              }
              break;

            case 'response.created':
              responseId = message.response.id;
              break;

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
              if (audioData?.length > 0) {
                try {
                  const chunk = Buffer.from(audioData, 'base64');
                  if (chunk.length > 0) {
                    audioContent.push(chunk);
                  }
                } catch {
                  logger.error('Error processing Realtime audio data');
                }
              }
              break;
            }

            case 'response.output_item.added':
              if (message.item.type === 'function_call') {
                functionCallOccurred = true;
                pendingFunctionCalls.push({
                  id: message.item.call_id,
                  name: message.item.name,
                  arguments: message.item.arguments || '{}',
                });
              } else if (message.item.type === 'text' && message.item.text) {
                responseText += message.item.text;
              }
              break;

            case 'response.function_call_arguments.done': {
              const call = pendingFunctionCalls.find((entry) => entry.id === message.call_id);
              if (call) {
                call.arguments = message.arguments;
              }
              break;
            }

            case 'response.done': {
              const responseError = getRealtimeResponseError(message.response);
              const usage = message.response?.usage ?? message.usage;
              if (usage) {
                usageEvents.push(usage);
              }

              if (!responseError && pendingFunctionCalls.length > 0 && handler) {
                if (toolIterations >= maxToolIterations) {
                  throw this.toolIterationCapError(maxToolIterations, {
                    functionCallOccurred,
                    functionCallResults,
                  });
                }
                toolIterations++;
                runningTools = true;
                clearTimeout(timeout);
                const roundResults = await this.runToolCallRound(
                  pendingFunctionCalls,
                  sendEvent,
                  handler,
                );
                functionCallResults.push(...roundResults);
                runningTools = false;
                sendEvent({ type: 'response.create' });
                resetTimeout();

                // Start a fresh turn for the model's follow-up response.
                responseText = '';
                audioContent.length = 0;
                pendingFunctionCalls = [];
                return;
              }

              // Realtime response.done is terminal, even without separate text or
              // audio completion events. Some gateways only include the final content.
              const content =
                message.response?.output?.flatMap(
                  (item: { content?: unknown[] }) => item.content ?? [],
                ) ?? message.response?.content;
              finishResponse(content, responseError, usage);
              break;
            }

            case 'error':
              fail(new Error(message.error?.message || message.message || 'Realtime API error'));
              break;
          }
        } catch (err) {
          fail(err);
        }
      };

      ws.on('message', onMessage);
      ws.on('error', fail);
      ws.once('close', onClose);
      resetTimeout();
      if (ws.readyState === WebSocket.OPEN && persistent) {
        void onOpen();
      } else if (mode !== 'client-secret') {
        ws.once('open', onOpen);
      }
    });
  }

  private getPersistentSocket(
    requestHeaders: Record<string, string>,
    conversationId?: string | number,
  ): WebSocket {
    const wsUrl = this.getWebSocketUrl(this.modelName);
    const headers = this.buildRealtimeWsHeaders(wsUrl, requestHeaders);
    const connectionConfig = {
      conversationId,
      url: wsUrl,
      headers: Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
      ),
    };
    if (
      this.persistentConnection?.readyState === WebSocket.OPEN &&
      isDeepStrictEqual(this.connectionConfig, connectionConfig)
    ) {
      return this.persistentConnection;
    }

    this.cleanup();
    const ws = this.createSocket(wsUrl, headers);
    this.persistentConnection = ws;
    this.connectionConfig = connectionConfig;
    // Keep an error listener while idle. Late events from a retired socket
    // must not clear the next conversation's state.
    const forget = () => {
      if (this.persistentConnection === ws) {
        this.cleanup();
      }
    };
    ws.on('error', forget);
    ws.once('close', forget);
    return ws;
  }

  async persistentWebSocketRequest(
    prompt: string | RealtimeUserContent[],
    requestHeaders = this.getRealtimeRequestHeaders(),
    handler = this.config.functionCallHandler,
    conversationId?: string | number,
  ): Promise<RealtimeResponse> {
    const turn = this.inflightTurn.then(() =>
      this.requestTurn(
        this.normalizeRealtimePromptContent(prompt),
        this.getPersistentSocket(requestHeaders, conversationId),
        'persistent',
        handler,
      ),
    );
    // Keep the queue usable after failures and avoid retaining audio between turns.
    this.inflightTurn = turn.then(
      () => {},
      () => {},
    );
    return turn;
  }

  cleanup(): void {
    const ws = this.persistentConnection;
    this.persistentConnection = null;
    this.connectionConfig = undefined;
    this.previousItemId = null;
    ws?.close();
  }
}

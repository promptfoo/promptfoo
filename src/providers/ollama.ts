import { type FetchWithCacheResult, fetchWithCache } from '../cache';
import { getEnvString, getProviderEnvString } from '../envars';
import logger from '../logger';
import { extractGenAIResponse, getSpanTestContext, withGenAISpan } from '../tracing/genaiTracer';
import { normalizeFinishReason } from '../util/finishReason';
import { maybeLoadToolsFromExternalFile } from '../util/index';
import { resolveProviderEnv } from './env';
import {
  getRequestTimeoutMs,
  parseChatPrompt,
  shouldBustProviderCache,
  throwIfAborted,
  transformTools,
  waitForPromiseWithAbort,
  withResponseCacheMetadata,
} from './shared';

import type { EnvOverrides } from '../contracts/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderEmbeddingResponse,
  ProviderResponse,
  TokenUsage,
} from '../types/index';

function getOllamaApiUrl(env: EnvOverrides | undefined, endpoint: 'generate' | 'chat' | 'embed') {
  const baseUrl = resolveProviderEnv(env, ['OLLAMA_BASE_URL'])?.value || 'http://localhost:11434';
  return `${baseUrl.replace(/\/+$/, '')}/api/${endpoint}`;
}

interface OllamaCompletionOptions {
  // Nested `options` members, per Ollama's current Options/Runner structs:
  // https://github.com/ollama/ollama/blob/main/api/types.go
  num_predict?: number;
  num_keep?: number;
  seed?: number;
  top_k?: number;
  top_p?: number;
  min_p?: number;
  typical_p?: number;
  repeat_last_n?: number;
  temperature?: number;
  repeat_penalty?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  stop?: string[];
  num_ctx?: number;
  num_batch?: number;
  num_gpu?: number;
  main_gpu?: number;
  use_mmap?: boolean;
  num_thread?: number;
  draft_num_predict?: number;

  // Removed from Ollama's Options struct in newer releases, but still forwarded so
  // configs pointed at an older OLLAMA_BASE_URL keep working. Modern servers ignore
  // them; promptfoo logs a deprecation notice when they are used.
  tfs_z?: number;
  num_gqa?: number;
  f16_kv?: boolean;
  logits_all?: boolean;
  vocab_only?: boolean;
  low_vram?: boolean;
  use_mlock?: boolean;
  embedding_only?: boolean;
  rope_frequency_base?: number;
  rope_frequency_scale?: number;
  penalize_newline?: boolean;
  mirostat?: number;
  mirostat_tau?: number;
  mirostat_eta?: number;

  // Top-level API parameters (siblings of `options`, not members of it).
  tools?: any[]; // Support for function calling/tools
  // Ollama 0.34+ accepts a boolean or a thinking level.
  think?: boolean | 'low' | 'medium' | 'high' | 'max';
  // Structured outputs: 'json' or a JSON schema object.
  format?: 'json' | Record<string, any>;
  // /api/generate only.
  suffix?: string;
  system?: string;
  template?: string;
  raw?: boolean;
  keep_alive?: string | number;
  truncate?: boolean; // /api/embed only
  dimensions?: number; // /api/embed only
  passthrough?: Record<string, any>; // Pass arbitrary fields to the API

  // Promptfoo-side rendering option: prepend the model's reasoning to the output.
  showThinking?: boolean;
}

const OllamaCurrentNestedOptionKeys = new Set<keyof OllamaCompletionOptions>([
  'num_predict',
  'num_keep',
  'seed',
  'top_k',
  'top_p',
  'min_p',
  'typical_p',
  'repeat_last_n',
  'temperature',
  'repeat_penalty',
  'presence_penalty',
  'frequency_penalty',
  'stop',
  'num_ctx',
  'num_batch',
  'num_gpu',
  'main_gpu',
  'use_mmap',
  'num_thread',
  'draft_num_predict',
]);

/**
 * Which top-level (non-`options`) keys each endpoint actually accepts. Anything outside
 * its endpoint's set is reported as dropped rather than vanishing silently: `suffix` on
 * a chat provider, or `tools` on a completion provider, is a config mistake worth
 * surfacing.
 */
const OllamaEndpointTopLevelKeys: Record<
  'completion' | 'chat' | 'embedding',
  Set<keyof OllamaCompletionOptions>
> = {
  completion: new Set([
    'think',
    'keep_alive',
    'format',
    'truncate',
    'suffix',
    'system',
    'template',
    'raw',
  ]),
  chat: new Set(['think', 'keep_alive', 'format', 'truncate', 'tools']),
  // NOTE: every key listed here must actually be forwarded by that provider, otherwise
  // it is silently dropped instead of warned about. `format` is deliberately absent from
  // embedding: /api/embed returns vectors, so structured output is meaningless there and
  // callEmbeddingApi does not send it.
  embedding: new Set(['keep_alive', 'truncate', 'dimensions']),
};

const OllamaTopLevelKeys = new Set(
  Object.values(OllamaEndpointTopLevelKeys).flatMap((keys) => [...keys]),
);

/**
 * Promptfoo injects basePath, renders showThinking locally and merges passthrough separately.
 */
const OllamaInternalConfigKeys = new Set(['showThinking', 'basePath', 'passthrough']);

/**
 * Options Ollama has dropped from its Options struct. Still forwarded -- modern servers
 * ignore unknown option keys, and an older OLLAMA_BASE_URL may still honor them -- but
 * worth telling the user they are almost certainly doing nothing.
 */
const OllamaDeprecatedOptionKeys = new Set<keyof OllamaCompletionOptions>([
  'tfs_z',
  'num_gqa',
  'f16_kv',
  'logits_all',
  'vocab_only',
  'low_vram',
  'use_mlock',
  'embedding_only',
  'rope_frequency_base',
  'rope_frequency_scale',
  'penalize_newline',
  'mirostat',
  'mirostat_tau',
  'mirostat_eta',
]);

/**
 * Builds the nested `options` object Ollama expects, dropping anything that belongs at
 * the top level. Shared by all three providers so they cannot drift: the chat provider
 * previously excluded only `tools`, so `think` and the whole `passthrough` object were
 * also sent as junk `options` members.
 */
function buildOllamaOptions(
  config: OllamaCompletionOptions,
  endpoint: 'completion' | 'chat' | 'embedding',
): Record<string, any> {
  const dropped: string[] = [];
  const wrongEndpoint: string[] = [];
  const deprecated: string[] = [];
  const supportedTopLevel = OllamaEndpointTopLevelKeys[endpoint];
  const options: Record<string, any> = {};
  for (const key of Object.keys(config)) {
    const optionName = key as keyof OllamaCompletionOptions;
    const isDeprecated = OllamaDeprecatedOptionKeys.has(optionName);
    if (OllamaCurrentNestedOptionKeys.has(optionName) || isDeprecated) {
      options[optionName] = config[optionName];
      if (isDeprecated) {
        deprecated.push(key);
      }
    } else if (OllamaTopLevelKeys.has(optionName)) {
      if (!supportedTopLevel.has(optionName)) {
        wrongEndpoint.push(key);
      }
    } else if (!OllamaInternalConfigKeys.has(key)) {
      dropped.push(key);
    }
  }

  if (wrongEndpoint.length > 0) {
    logger.warn(
      `[Ollama] Ignoring config keys that the ${endpoint} endpoint does not accept: ${wrongEndpoint.join(', ')}`,
    );
  }

  if (dropped.length > 0) {
    // Unrecognized keys are silently discarded, which is how `max_tokens` (an OpenAI
    // key Ollama ignores) sat unnoticed in this repo's own redteam example.
    logger.debug('[Ollama] Ignoring unsupported config keys', {
      dropped,
      hint: 'Generation options belong under `passthrough.options`; other top-level API fields go directly under `passthrough`.',
    });
  }
  if (deprecated.length > 0) {
    logger.debug('[Ollama] Forwarding options that current Ollama releases ignore', {
      deprecated,
      hint: "These were removed from Ollama's Options struct and are kept only for older servers.",
    });
  }
  return options;
}

/**
 * Splits `passthrough` so a user-provided `options` object MERGES with the computed
 * one instead of replacing it. Spreading passthrough wholesale used to silently discard
 * temperature/num_predict whenever someone reached for `passthrough.options`.
 */
function splitOllamaPassthrough(config: OllamaCompletionOptions): {
  passthroughOptions: Record<string, any>;
  passthroughRest: Record<string, any>;
} {
  const { options: passthroughOptions, ...passthroughRest } = config.passthrough ?? {};
  return { passthroughOptions: passthroughOptions ?? {}, passthroughRest };
}

/**
 * Matches `fetchWithCache`'s own `!response.ok` check (src/cache.ts:762): anything
 * outside 2xx is a failure, including an unfollowed 3xx from a gateway.
 */
function isOllamaHttpFailure(status: number): boolean {
  return status < 200 || status >= 300;
}

/** Best-effort detail for an error body that carries no top-level `error` key. */
function stringifyOllamaErrorDetail(data: unknown): string {
  if (typeof data === 'string') {
    return data.trim().slice(0, 500);
  }
  if (data == null) {
    return '';
  }
  try {
    return JSON.stringify(data).slice(0, 500);
  } catch {
    return '';
  }
}

/**
 * Ollama reports failures as a JSON body like `{"error":"model 'x' not found"}`.
 * `fetchWithCache` resolves rather than throws on non-2xx, and for the `'text'` format
 * it always hands back a string, so the body has to be inspected explicitly. Otherwise
 * the error body parses as a one-line NDJSON stream with no `message.content` and the
 * caller sees an empty string instead of a failure.
 *
 * Streaming responses complicate this: `/api/chat` can return HTTP 200, stream several
 * records, and only then emit `{"error":"..."}`. The whole body is not parseable as a
 * single JSON value in that case, so scan record by record.
 */
function extractOllamaErrorMessage(data: unknown): string | undefined {
  if (typeof data === 'object' && data !== null && 'error' in data) {
    const { error } = data as { error: unknown };
    if (typeof error === 'string') {
      return error;
    }
    return error == null ? undefined : JSON.stringify(error);
  }
  if (typeof data === 'string') {
    for (const line of data.split('\n')) {
      const trimmed = line.trim();
      // Cheap pre-filter so long successful streams are not re-parsed record by record.
      if (!trimmed.startsWith('{') || !trimmed.includes('"error"')) {
        continue;
      }
      try {
        const message = extractOllamaErrorMessage(JSON.parse(trimmed));
        if (message !== undefined) {
          return message;
        }
      } catch {
        // Not a complete JSON record; keep scanning.
      }
    }
  }
  return undefined;
}

/**
 * Builds a user-facing error string for a failed Ollama response, or `undefined` when
 * the response looks successful.
 */
function getOllamaResponseError(response: {
  data: unknown;
  status: number;
  statusText: string;
}): string | undefined {
  const message = extractOllamaErrorMessage(response.data);
  if (isOllamaHttpFailure(response.status)) {
    const detail = message ?? stringifyOllamaErrorDetail(response.data);
    return `Ollama API error: ${response.status} ${response.statusText}${detail ? `: ${detail}` : ''}`;
  }
  if (message !== undefined) {
    return `Ollama error: ${message}`;
  }
  return undefined;
}

interface OllamaGenerationFrame {
  response?: string;
  thinking?: string;
  message?: {
    content?: string;
    thinking?: string;
    tool_calls?: Array<{ function: { name: string; arguments?: unknown } }>;
  };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  prompt_eval_cached_count?: number;
  eval_count?: number;
}

function joinText(parts: unknown[]): string {
  return parts.filter((part) => typeof part === 'string').join('');
}

/**
 * Converts `function.arguments` back to an object on outgoing messages.
 *
 * Responses are normalized to the OpenAI shape, where `arguments` is a JSON *string*
 * (so `is-valid-openai-tools-call` works). Ollama's own /api/chat rejects that shape on
 * the way back in with HTTP 400, so feeding a previous turn's tool call into a multi-turn
 * conversation fails unless it is converted back.
 */
function normalizeOllamaRequestMessages(messages: unknown): unknown {
  // Leave non-arrays to Ollama's server-side validation.
  if (!Array.isArray(messages)) {
    return messages;
  }
  return messages.map((message) => {
    const toolCalls = message?.tool_calls;
    if (!Array.isArray(toolCalls)) {
      return message;
    }
    return {
      ...message,
      tool_calls: toolCalls.map((call: any) => {
        const args = call?.function?.arguments;
        if (typeof args !== 'string') {
          return call;
        }
        try {
          const parsed = JSON.parse(args);
          // Only objects are valid here; leave anything else alone so Ollama can
          // report a meaningful error rather than us silently reshaping it.
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return call;
          }
          return { ...call, function: { ...call.function, arguments: parsed } };
        } catch {
          return call;
        }
      }),
    };
  });
}

/**
 * Collects tool calls from every chunk (they arrive one per chunk before `done: true`)
 * and normalizes them to the OpenAI shape, where `arguments` is a JSON string rather
 * than an object.
 */
function collectOllamaToolCalls(lines: OllamaGenerationFrame[]) {
  return lines
    .flatMap((chunk) => {
      const calls = chunk.message?.tool_calls;
      // A malformed or proxied response can put anything here. Skip what we cannot
      // read rather than throwing a TypeError that surfaces as an opaque parse error.
      return Array.isArray(calls) ? calls : [];
    })
    .filter((call) => typeof call?.function?.name === 'string')
    .map((call) => ({
      function: {
        name: call.function.name,
        arguments:
          typeof call.function.arguments === 'string'
            ? call.function.arguments
            : JSON.stringify(call.function.arguments ?? {}),
      },
    }));
}

/** Extract reported usage from the final stream chunk before applying cache metadata. */
function extractOllamaTokenUsage(
  finalChunk: OllamaGenerationFrame,
): Partial<TokenUsage> | undefined {
  if (finalChunk.prompt_eval_count === undefined && finalChunk.eval_count === undefined) {
    return undefined;
  }
  const prompt = finalChunk.prompt_eval_count || 0;
  const completion = finalChunk.eval_count || 0;
  const total = prompt + completion;
  // Ollama 0.34+ reports prompt tokens served from its own KV cache. This is a server-side
  // prefix cache hit, not a promptfoo cache hit, so it belongs in completionDetails rather
  // than tokenUsage.cached (which would make the row look like a promptfoo cache hit).
  const cacheRead = finalChunk.prompt_eval_cached_count;
  if (cacheRead !== undefined) {
    return {
      prompt,
      completion,
      total,
      completionDetails: { cacheReadInputTokens: cacheRead },
      numRequests: 1,
    };
  }
  return { prompt, completion, total, numRequests: 1 };
}

/**
 * Prepends the reasoning trace to a string output, matching the `Thinking: ...`
 * convention used by the OpenAI and Anthropic providers. Non-string outputs (tool
 * calls) are returned untouched so their structure survives.
 */
function applyOllamaThinking(output: unknown, thinking: string, showThinking?: boolean) {
  if (!thinking || typeof output !== 'string' || !(showThinking ?? true)) {
    return output;
  }
  return output ? `Thinking: ${thinking}\n\n${output}` : `Thinking: ${thinking}`;
}

function parseOllamaGeneration(
  data: unknown,
): { frames: OllamaGenerationFrame[] } | { error: string } {
  if (typeof data !== 'string') {
    return { error: 'Ollama API response error: expected text' };
  }
  const frames: OllamaGenerationFrame[] = [];
  let invalid: string | undefined;
  for (const line of data.split('\n')) {
    if (!line.trim()) {
      continue;
    }
    let chunk: unknown;
    try {
      chunk = JSON.parse(line);
    } catch {
      invalid ??= 'invalid JSON';
      continue;
    }
    if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) {
      invalid ??= 'expected a JSON object';
      continue;
    }
    // An explicit service error takes precedence over earlier malformed or partial frames.
    const message = extractOllamaErrorMessage(chunk);
    if (message !== undefined) {
      return { error: `Ollama error: ${message}` };
    }
    frames.push(chunk as OllamaGenerationFrame);
  }
  if (invalid || !frames.length) {
    return { error: `Ollama API response error: ${invalid ?? 'empty response'}` };
  }
  // Compatible endpoints may omit done entirely. Explicit partials need a final frame.
  if (frames[frames.length - 1].done !== true && frames.some((frame) => frame.done === false)) {
    return { error: 'Ollama API response error: stream ended before done: true' };
  }
  return { frames };
}

async function fetchOllamaGeneration(
  endpoint: 'generate' | 'chat',
  params: Record<string, unknown>,
  env?: EnvOverrides,
  context?: CallApiContextParams,
  signal?: AbortSignal,
): Promise<{ frames: OllamaGenerationFrame[]; cached: boolean } | { error: string }> {
  const apiKey = getProviderEnvString(env, 'OLLAMA_API_KEY') ?? getEnvString('OLLAMA_API_KEY');
  let response: FetchWithCacheResult<string>;
  let parsed: ReturnType<typeof parseOllamaGeneration> | undefined;
  try {
    response = await fetchWithCache<string>(
      getOllamaApiUrl(env, endpoint),
      {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
        },
        body: JSON.stringify(params),
      },
      getRequestTimeoutMs(),
      'text',
      {
        bust: shouldBustProviderCache(context),
        canCacheResponse(data) {
          parsed = parseOllamaGeneration(data);
          return 'frames' in parsed;
        },
      },
    );
  } catch (err) {
    throwIfAborted(signal);
    return { error: `API call error: ${String(err)}` };
  }
  logger.debug('[Ollama] API response received', {
    endpoint,
    status: response.status,
    dataLength: response.data?.length,
  });

  throwIfAborted(signal);
  if (isOllamaHttpFailure(response.status)) {
    return { error: getOllamaResponseError(response)! };
  }
  // Cache hits, coalesced callers and cache bypass skip canCacheResponse.
  const result = parsed ?? parseOllamaGeneration(response.data);
  if ('error' in result && response.cached && response.deleteFromCache) {
    // Only stale entries need eviction. A late invalid generation must not delete a fresh one.
    await waitForPromiseWithAbort(
      response.deleteFromCache().catch(() => undefined),
      signal,
    );
  }
  throwIfAborted(signal);
  return 'error' in result ? result : { ...result, cached: response.cached };
}

abstract class OllamaGenerationProvider implements ApiProvider {
  modelName: string;
  config: OllamaCompletionOptions;
  env?: EnvOverrides;

  constructor(
    modelName: string,
    options: { id?: string; config?: OllamaCompletionOptions; env?: EnvOverrides } = {},
  ) {
    const { id, config, env } = options;
    this.env = env;
    this.modelName = modelName;
    this.id = id ? () => id : this.id;
    this.config = config || {};
  }

  abstract id(): string;
  protected abstract get operationName(): 'chat' | 'completion';

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    throwIfAborted(options?.abortSignal);
    return withGenAISpan(
      {
        system: 'ollama',
        operationName: this.operationName,
        model: this.modelName,
        providerId: this.id(),
        temperature: this.config.temperature,
        topP: this.config.top_p,
        maxTokens: this.config.num_predict,
        stopSequences: this.config.stop,
        ...getSpanTestContext(context),
      },
      () => this.callApiInternal(prompt, context, options?.abortSignal),
      (response) => extractGenAIResponse(response, true),
    );
  }

  private async callApiInternal(
    prompt: string,
    context?: CallApiContextParams,
    signal?: AbortSignal,
  ): Promise<ProviderResponse> {
    const operation = this.operationName;
    const chat = operation === 'chat';
    const input = chat
      ? {
          messages: normalizeOllamaRequestMessages(
            parseChatPrompt<unknown>(prompt, [{ role: 'user', content: prompt }], 'passthrough'),
          ),
        }
      : { prompt, stream: false };

    const { passthroughOptions, passthroughRest } = splitOllamaPassthrough(this.config);
    const payload: Record<string, unknown> = {
      model: this.modelName,
      ...input,
      options: { ...buildOllamaOptions(this.config, operation), ...passthroughOptions },
    };
    // Use the same endpoint keys for forwarding and diagnostics. Chat tools are
    // resolved separately and take priority over passthrough tools.
    for (const key of OllamaEndpointTopLevelKeys[operation]) {
      if (key !== 'tools' && this.config[key] !== undefined) {
        payload[key] = this.config[key];
      }
    }
    const params = { ...payload, ...passthroughRest };
    if (chat && this.config.tools) {
      const loadedTools = await waitForPromiseWithAbort(
        maybeLoadToolsFromExternalFile(this.config.tools, context?.vars, signal),
        signal,
      );
      if (loadedTools !== undefined) {
        // Transform tools to OpenAI format if needed (Ollama uses OpenAI format)
        params.tools = transformTools(loadedTools, 'openai');
      }
    }

    logger.debug(chat ? '[Ollama Chat] Calling Ollama API' : 'Calling Ollama API', { params });

    const response = await fetchOllamaGeneration(
      chat ? 'chat' : 'generate',
      params,
      this.env,
      context,
      signal,
    );
    if ('error' in response) {
      return response;
    }

    try {
      const { frames } = response;

      // Join every text frame but use only the first terminal frame for accounting.
      const finalChunk = frames.find((frame) => frame.done);
      let output: unknown;
      let thinking: string;
      if (chat) {
        const content = joinText(frames.map((frame) => frame.message?.content));
        thinking = joinText(frames.map((frame) => frame.message?.thinking));
        const tool_calls = collectOllamaToolCalls(frames);
        output = content;
        if (tool_calls.length > 0) {
          logger.debug('[Ollama Chat] Tool calls detected', {
            toolCallCount: tool_calls.length,
            hasContent: !!content.trim(),
          });
          output = content.trim() ? { content, tool_calls } : tool_calls;
        }
      } else {
        output = joinText(frames.map((frame) => frame.response));
        thinking = joinText(frames.map((frame) => frame.thinking));
      }

      output = applyOllamaThinking(output, thinking, this.config.showThinking);
      const finishReason = normalizeFinishReason(finalChunk?.done_reason);
      const tokenUsage = finalChunk ? extractOllamaTokenUsage(finalChunk) : undefined;

      return withResponseCacheMetadata(
        { output, ...(finishReason && { finishReason }), ...(tokenUsage && { tokenUsage }) },
        response.cached,
      );
    } catch (err) {
      return {
        error: `Ollama API response error: ${String(err)}`,
      };
    }
  }
}

export class OllamaCompletionProvider extends OllamaGenerationProvider {
  protected get operationName(): 'completion' {
    return 'completion';
  }

  id(): string {
    return `ollama:completion:${this.modelName}`;
  }

  toString(): string {
    return `[Ollama Completion Provider ${this.modelName}]`;
  }
}

export class OllamaChatProvider extends OllamaGenerationProvider {
  protected get operationName(): 'chat' {
    return 'chat';
  }

  id(): string {
    return `ollama:chat:${this.modelName}`;
  }

  toString(): string {
    return `[Ollama Chat Provider ${this.modelName}]`;
  }
}

export class OllamaEmbeddingProvider extends OllamaCompletionProvider {
  readonly supportsEmbeddingCancellation = true;

  async callEmbeddingApi(
    text: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderEmbeddingResponse> {
    const { passthroughOptions, passthroughRest } = splitOllamaPassthrough(this.config);
    const params = {
      model: this.modelName,
      input: text,
      // Ollama defaults this to true, which silently embeds only the first num_ctx
      // tokens and yields a plausible-but-wrong similarity score with no signal to
      // the user. For an eval tool a loud failure is strictly better, and it also
      // preserves the /api/embeddings behaviour this replaces, which errored.
      // Set `truncate: true` explicitly to opt into truncation.
      truncate: this.config.truncate ?? false,
      ...(this.config.dimensions === undefined ? {} : { dimensions: this.config.dimensions }),
      ...(this.config.keep_alive === undefined ? {} : { keep_alive: this.config.keep_alive }),
      options: { ...buildOllamaOptions(this.config, 'embedding'), ...passthroughOptions },
      ...passthroughRest,
    };

    logger.debug('Calling Ollama embeddings API', { params });

    interface OllamaEmbedResponse {
      embeddings?: number[][];
      prompt_eval_count?: number;
    }

    const apiKey =
      getProviderEnvString(this.env, 'OLLAMA_API_KEY') ?? getEnvString('OLLAMA_API_KEY');
    let response: FetchWithCacheResult<OllamaEmbedResponse>;
    try {
      response = await fetchWithCache<OllamaEmbedResponse>(
        getOllamaApiUrl(this.env, 'embed'),
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
          },
          body: JSON.stringify(params),
          ...(options?.abortSignal && { signal: options.abortSignal }),
        },
        getRequestTimeoutMs(),
        'json',
        shouldBustProviderCache(context),
      );
    } catch (err) {
      options?.abortSignal?.throwIfAborted();
      return {
        error: `API call error: ${String(err)}`,
      };
    }

    const responseError = getOllamaResponseError(response);
    if (responseError) {
      // fetchWithCache only detects error keys for the 'json' format, so an HTTP 200
      // error body would otherwise be replayed from cache for the full TTL.
      await response.deleteFromCache?.();
      // Ollama's context-length message does not say how to fix it.
      if (responseError.includes('input length exceeds the context length')) {
        return {
          error:
            `${responseError}. Raise \`config.num_ctx\` (up to the model's own maximum, ` +
            `shown by \`ollama show ${this.modelName}\`), or set \`config.truncate: true\` ` +
            `to embed only the first num_ctx tokens -- note that truncating silently ` +
            `changes similarity scores.`,
        };
      }
      return { error: responseError };
    }

    try {
      const embedding = response.data.embeddings?.[0];
      if (!embedding) {
        throw new Error('No embedding found in Ollama embeddings API response');
      }
      const promptTokens = response.data.prompt_eval_count;
      const tokenUsage =
        promptTokens === undefined
          ? undefined
          : { prompt: promptTokens, total: promptTokens, numRequests: 1 };
      return withResponseCacheMetadata(
        { embedding, ...(tokenUsage && { tokenUsage }) },
        response.cached,
      );
    } catch (err) {
      return {
        error: `API response error: ${String(err)}: ${JSON.stringify(response.data)}`,
      };
    }
  }
}

import { createHmac } from 'crypto';

import { getCache, isCacheEnabled } from '../../cache';
import { getEnvString, getProviderEnvString } from '../../envars';
import logger from '../../logger';
import { setGenAIResponseAttributes } from '../../tracing/genaiTracer';
import { rateLimitTimingFromHeaders } from '../../util/fetch';
import {
  extractRateLimitErrorCode,
  extractRateLimitErrorType,
  formatRateLimitErrorMessage,
  HttpRateLimitError,
  isHardQuotaCode,
  isRateLimitOrQuotaMessage,
  isTransientRateLimitCode,
} from '../../util/fetch/errors';
import {
  maybeLoadResponseFormatFromExternalFile,
  maybeLoadToolsFromExternalFile,
  renderVarsInObject,
} from '../../util/index';
import { sleepWithAbort } from '../../util/time';
import { accumulateTokenUsage } from '../../util/tokenUsageUtils';
import { FunctionCallbackHandler, loadProviderCallbackFromFileUrl } from '../functionCallbackUtils';
import { hasUnpricedAzureResponsesToolUsage } from '../openai/billing';
import {
  applyGpt6RequestRules,
  getGpt6ResponsesReasoning,
  getGpt6Variant,
  isGpt62Or63,
} from '../openai/gpt6';
import { getOpenAICompletionTokenDetails, resolveMaxToolIterations } from '../openai/util';
import { ResponsesProcessor } from '../responses/index';
import { getResponsesOutputText } from '../responses/stream';
import { isCallerAbortError } from '../shared';
import { getTargetResponseHandler } from '../targetResponse';
import {
  buildChatSpanContext,
  emitTurnMarkerSpan,
  extractProviderResponseAttributes,
  GenAIAttributes,
  getGenAITracer,
  withGenAISpan,
  withGenAIToolSpan,
} from '../tracing';
import { formatContentFilterResponse, isContentFilterError, isServiceError } from './errors';
import { AzureGenericProvider } from './generic';
import { calculateAzureCost } from './util';
import type { Span } from '@opentelemetry/api';

import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
  TokenUsage,
} from '../../types/index';
import type { CallbackContext } from '../openai/types';
import type { FoundryAgent, FoundryProjectClient } from './foundryProjectClient';
import type { AzureAssistantOptions, AzureAssistantProviderOptions } from './types';

type FoundryOpenAIClient = ReturnType<FoundryProjectClient['getOpenAIClient']>;
type FoundryResponses = FoundryOpenAIClient['responses'];
type FoundryResponseCreateParams = Parameters<FoundryResponses['create']>[0] & { stream?: false };
type FoundryResponseCreateOptions = NonNullable<Parameters<FoundryResponses['create']>[1]>;
type CachedFoundryAgentResponse = ProviderResponse & {
  __promptfooFoundryAgent?: Pick<FoundryAgent, 'id' | 'name'>;
};
type FoundryResponse = Extract<
  Awaited<ReturnType<FoundryResponses['create']>>,
  { output: unknown[] }
>;
type ResponseFunctionCallItem = Extract<
  FoundryResponse['output'][number],
  { type: 'function_call' }
>;
type EffectiveFoundryConfig = AzureAssistantOptions & Record<string, any>;
type FunctionToolCallbacks = AzureAssistantOptions['functionToolCallbacks'];
const MAX_REQUEST_TIMEOUT_MS = 2_147_483_647;
// Match the scheduler's default maximum wait without retrying before a longer server hint.
const MAX_RETRY_DELAY_MS = 60_000;

function createAbortError(signal: AbortSignal): DOMException {
  return Object.assign(new DOMException('Azure Foundry agent invocation aborted', 'AbortError'), {
    cause: signal.reason,
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

/** Stop waiting promptly even when credential acquisition or a user callback ignores cancellation. */
async function waitWithAbort<T>(
  operation: () => T | PromiseLike<T>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  if (!signal) {
    return await operation();
  }
  let onAbort: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(createAbortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    // Register cancellation before starting work. Promise.race also consumes a
    // late rejection from non-cooperative work after the caller has stopped waiting.
    const result = await Promise.race([
      Promise.resolve().then(() => {
        throwIfAborted(signal);
        return operation();
      }),
      cancelled,
    ]);
    throwIfAborted(signal);
    return result;
  } finally {
    signal.removeEventListener('abort', onAbort!);
  }
}

/** Let an already delivered target finish local accounting before propagating a pause. */
async function waitForTargetResponse<T>(
  request: () => PromiseLike<T>,
  signal: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  let onAbort: () => void;
  try {
    return await new Promise<T>((resolve, reject) => {
      // Compare cancellation with the SDK's own fulfillment reaction, before any
      // promise adoption or post-await abort check can reverse their order.
      onAbort = () => queueMicrotask(() => reject(createAbortError(signal)));
      signal.addEventListener('abort', onAbort, { once: true });
      request().then(resolve, reject);
    });
  } finally {
    signal.removeEventListener('abort', onAbort!);
  }
}

function hashFoundryAgentCacheValue(value: unknown): string {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  return createHmac('sha256', 'promptfoo:azure-foundry-agent:cache-key:v2')
    .update(serialized ?? String(value))
    .digest('hex');
}

function hashFoundryRequest(
  body: Record<string, any>,
  { cost, inputCost, outputCost }: EffectiveFoundryConfig,
) {
  // Cached responses include their estimated cost. Keep existing keys for deployments without overrides.
  if (cost === undefined && inputCost === undefined && outputCost === undefined) {
    return hashFoundryAgentCacheValue(body);
  }
  return hashFoundryAgentCacheValue({ body, cost, inputCost, outputCost });
}

/**
 * Name/value pairs out of whichever header carrier an SDK error is holding.
 *
 * Web `Headers` and Azure Core's `HttpHeaders` are both declared
 * `Iterable<[name, value]>`, but only the Web one has `.entries()`. Azure's
 * `HttpHeadersImpl` — what an Azure `RestError` carries —
 * exposes `get()`, `toJSON()` and `[Symbol.iterator]` and nothing else, so
 * `.entries()` is undefined on it and `Object.entries()` yields its private
 * `_headersMap` instead of any header. Iterating covers both, `toJSON()`
 * covers a carrier that only has the record, and a plain record stays a plain
 * record.
 */
function headerEntries(raw: object): [string, unknown][] {
  if (typeof (raw as Iterable<unknown>)[Symbol.iterator] === 'function') {
    return Array.from(raw as Iterable<unknown>).filter(
      (pair): pair is [string, unknown] => Array.isArray(pair) && typeof pair[0] === 'string',
    );
  }
  const toJSON = (raw as { toJSON?: () => unknown }).toJSON;
  if (typeof toJSON === 'function') {
    const json = toJSON.call(raw);
    if (typeof json === 'object' && json !== null) {
      return Object.entries(json as Record<string, unknown>);
    }
  }
  return Object.entries(raw as Record<string, unknown>);
}

/**
 * Normalize the headers an SDK error carries (a plain record, a Web `Headers`
 * or an Azure `HttpHeaders`, on the error itself or on its `response`) to
 * lowercase keys.
 */
function sdkErrorHeaders(err: {
  headers?: unknown;
  response?: { headers?: unknown };
}): Record<string, string> | undefined {
  const raw = err.headers ?? err.response?.headers;
  if (typeof raw !== 'object' || raw === null) {
    return undefined;
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of headerEntries(raw)) {
    if (typeof value === 'string') {
      headers[key.toLowerCase()] = value;
    }
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

/** Match the SDK's retry policy without its non-cancellable retry timer. */
function responseRetryDelay(
  error: unknown,
  client: FoundryOpenAIClient,
  attempt: number,
): number | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  // Hard billing/quota failures take precedence over an explicit retry hint.
  if (rateLimitFromSdkError(error)?.kind === 'quota') {
    return undefined;
  }
  // The project client bundles its own SDK; root-package instanceof checks differ.
  const ConnectionError = (client.constructor as Function & { APIConnectionError?: typeof Error })
    .APIConnectionError;
  const sdkError = error as { status?: number; headers?: unknown };
  const connectionError =
    sdkError.status === undefined &&
    ((ConnectionError && error instanceof ConnectionError) ||
      (error instanceof DOMException && error.name === 'TimeoutError'));
  const headers = sdkErrorHeaders(sdkError) ?? {};
  if (!connectionError) {
    if (headers['x-should-retry'] === 'false') {
      return undefined;
    }
    const status = sdkError.status ?? 0;
    if (
      headers['x-should-retry'] !== 'true' &&
      status !== 408 &&
      status !== 409 &&
      status !== 429 &&
      status < 500
    ) {
      return undefined;
    }
  }
  const retryAfterMs = rateLimitTimingFromHeaders(headers).retryAfterMs;
  if (retryAfterMs !== undefined) {
    // Do not retry earlier than requested or wait indefinitely outside the attempt deadline.
    return retryAfterMs <= MAX_RETRY_DELAY_MS ? retryAfterMs : undefined;
  }
  return Math.min(500 * 2 ** attempt, 8000) * (1 - Math.random() * 0.25);
}

/**
 * Provider response for a structured rate-limit error. The HTTP status and
 * headers travel in `metadata.http` so the scheduler can honour retryable
 * Retry-After hints without losing the evidence for delays we refuse to wait.
 */
function rateLimitResponse(error: HttpRateLimitError, details?: string): ProviderResponse {
  return {
    error: formatRateLimitErrorMessage(error, details),
    metadata: {
      rateLimitKind: error.kind,
      ...((error.headers?.['x-should-retry'] === 'false' ||
        (error.retryAfterMs !== undefined && error.retryAfterMs > MAX_RETRY_DELAY_MS)) && {
        rateLimitRetryable: false,
      }),
      http: {
        status: error.status,
        statusText: error.statusText,
        headers: error.headers ?? {},
      },
    },
  };
}

/**
 * Adapt an SDK 429 into the shared quota/retry classification. Prefer the
 * modern `err.status` shape, falling back to `err.response.status`.
 * The body code takes priority over a wrapper's transport code; type aliases
 * are only a fallback when neither level provides an actual code.
 */
function rateLimitFromSdkError(error: unknown): HttpRateLimitError | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }
  const err = error as {
    status?: unknown;
    headers?: unknown;
    response?: { status?: unknown; headers?: unknown };
    error?: unknown;
  };
  const status = typeof err.status === 'number' ? err.status : err.response?.status;
  if (status !== 429) {
    return null;
  }
  // Prefer body-level code; fall back to top-level / `type` aliases. The type
  // is forwarded separately so a billing-specific code the allowlist does not
  // know still classifies as quota via `type: "insufficient_quota"`.
  const code = extractRateLimitErrorCode(err);
  const type = extractRateLimitErrorType(err.error) ?? extractRateLimitErrorType(err);
  // Retry-After decides whether a hard-quota code is really a short per-window
  // throttle (see HttpRateLimitError), so the SDK's headers must reach it.
  const headers = sdkErrorHeaders(err);
  const timing = headers ? rateLimitTimingFromHeaders(headers) : undefined;
  return new HttpRateLimitError({
    status: 429,
    code,
    type,
    retryAfterMs: timing?.retryAfterMs,
    resetAt: timing?.resetAt,
    headers,
  });
}

export class AzureFoundryAgentProvider extends AzureGenericProvider {
  assistantConfig: AzureAssistantOptions;
  private loadedFunctionCallbacks: Record<string, Function> = {};
  private processor: ResponsesProcessor;
  private projectClient?: Promise<FoundryProjectClient>;
  private projectUrl: string;
  readonly #servicePrincipal?: {
    tenantId: string;
    clientId: string;
    clientSecret: string;
    authorityHost?: string;
  };
  private agentPromise?: Promise<FoundryAgent>;
  private resolvedAgent: FoundryAgent | null = null;
  private warnedUnsupportedFields = new Set<string>();

  override async initialize(): Promise<void> {
    // The project client owns its Azure credential.
  }

  constructor(deploymentName: string, options: AzureAssistantProviderOptions = {}) {
    super(deploymentName, options);
    this.assistantConfig = options.config || {};
    this.projectUrl =
      options.config?.projectUrl ||
      (getProviderEnvString(options.env, 'AZURE_AI_PROJECT_URL') ??
        getEnvString('AZURE_AI_PROJECT_URL') ??
        '');

    if (!this.projectUrl) {
      throw new Error(
        'Azure AI Project URL must be provided via projectUrl option or AZURE_AI_PROJECT_URL environment variable',
      );
    }

    const { azureTenantId, azureClientId, azureClientSecret, azureAuthorityHost } =
      this.assistantConfig;
    if (azureClientSecret !== undefined) {
      if (!azureTenantId?.trim() || !azureClientId?.trim() || !azureClientSecret?.trim()) {
        throw new Error(
          'An explicit Azure service principal requires azureClientId, azureTenantId and azureClientSecret together.',
        );
      }
      this.#servicePrincipal = {
        tenantId: azureTenantId,
        clientId: azureClientId,
        clientSecret: azureClientSecret,
        authorityHost: azureAuthorityHost,
      };
    }

    this.processor = new ResponsesProcessor({
      modelName: this.assistantConfig.modelName || deploymentName,
      providerType: 'azure',
      functionCallbackHandler: new FunctionCallbackHandler(),
      // Invocation accounting includes every turn, including failed responses.
      costCalculator: () => undefined,
    });

    if (this.assistantConfig.functionToolCallbacks) {
      void this.preloadFunctionCallbacks();
    }
  }

  private initializeClient(): Promise<FoundryProjectClient> {
    this.projectClient ??= this.createProjectClient().catch((error) => {
      this.projectClient = undefined;
      throw error;
    });
    return this.projectClient;
  }

  private async createProjectClient(): Promise<FoundryProjectClient> {
    try {
      const { FoundryProjectClient } = await import('./foundryProjectClient');
      const { ClientSecretCredential, DefaultAzureCredential } = await import('@azure/identity');
      const principal = this.#servicePrincipal;
      const selector = process.env.AZURE_TOKEN_CREDENTIALS?.trim().toLowerCase();
      if (principal && selector && !['prod', 'environmentcredential'].includes(selector)) {
        throw new Error(
          'AZURE_TOKEN_CREDENTIALS must allow EnvironmentCredential for an explicit Azure client secret.',
        );
      }
      const credential = principal
        ? new ClientSecretCredential(
            principal.tenantId,
            principal.clientId,
            principal.clientSecret,
            {
              authorityHost: principal.authorityHost,
            },
          )
        : new DefaultAzureCredential();
      const projectClient = new FoundryProjectClient(this.projectUrl, credential);
      logger.debug('Azure AI Project client initialized successfully');
      return projectClient;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`Failed to initialize Azure AI Project client: ${errorMessage}`);
      throw new Error(`Failed to initialize Azure AI Project client: ${errorMessage}`);
    }
  }

  private resolveAgent(client: FoundryProjectClient): Promise<FoundryAgent> {
    this.agentPromise ??= this.lookupAgent(client)
      .then((agent) => {
        this.resolvedAgent = agent;
        return agent;
      })
      .catch((error) => {
        this.agentPromise = undefined;
        throw error;
      });
    return this.agentPromise;
  }

  private async lookupAgent(client: FoundryProjectClient): Promise<FoundryAgent> {
    try {
      return await client.getAgent(this.deploymentName);
    } catch (error) {
      logger.debug(
        `[AzureFoundryAgentProvider] Direct agent lookup failed for '${this.deploymentName}', falling back to list lookup`,
        {
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }

    for await (const agent of client.listAgents()) {
      if (agent.id === this.deploymentName || agent.name === this.deploymentName) {
        return agent;
      }
    }

    throw new Error(
      `Azure Foundry agent '${this.deploymentName}' was not found by name or legacy ID in project '${this.projectUrl}'. Foundry resolves agents by name. Update the provider to use azure:foundry-agent:<agent-name>, or keep using the legacy ID format and ensure the agent still exists in this project.`,
    );
  }

  private async preloadFunctionCallbacks() {
    if (!this.assistantConfig.functionToolCallbacks) {
      return;
    }

    const callbacks = this.assistantConfig.functionToolCallbacks;
    for (const [name, callback] of Object.entries(callbacks)) {
      try {
        if (typeof callback === 'string') {
          if (callback.startsWith('file://')) {
            this.loadedFunctionCallbacks[name] = await this.loadExternalFunction(callback);
          } else {
            this.loadedFunctionCallbacks[name] = new Function('return ' + callback)();
          }
        } else if (typeof callback === 'function') {
          this.loadedFunctionCallbacks[name] = callback;
        }
      } catch (error) {
        logger.error(`Failed to preload function callback '${name}': ${error}`);
      }
    }
  }

  private loadExternalFunction(fileRef: string): Promise<Function> {
    return loadProviderCallbackFromFileUrl(fileRef);
  }

  private async executeFunctionCallback(
    functionName: string,
    args: string,
    context?: CallbackContext,
    callbacks?: FunctionToolCallbacks,
    callId?: string,
    onCompleted?: (output: string) => void,
  ): Promise<string> {
    let completed: { result: unknown } | undefined;
    let observing = true;
    const formatResult = (result: unknown): string => {
      if (result === undefined || result === null) {
        return '';
      }
      return typeof result === 'object' ? JSON.stringify(result) : String(result);
    };
    const formatCallbackError = (error: any): string =>
      JSON.stringify({ error: `Error in ${functionName}: ${error.message || String(error)}` });
    try {
      return await withGenAIToolSpan({ name: functionName, arguments: args, callId }, async () => {
        const effectiveCallbacks = callbacks ?? this.assistantConfig.functionToolCallbacks;
        const callbackRef = effectiveCallbacks?.[functionName];
        const isProviderCallback =
          callbackRef === this.assistantConfig.functionToolCallbacks?.[functionName];
        let callback = isProviderCallback ? this.loadedFunctionCallbacks[functionName] : undefined;

        if (!callback) {
          if (callbackRef && typeof callbackRef === 'string') {
            if (callbackRef.startsWith('file://')) {
              callback = await waitWithAbort(
                () => this.loadExternalFunction(callbackRef),
                context?.abortSignal,
              );
            } else {
              callback = new Function('return ' + callbackRef)();
            }
          } else if (typeof callbackRef === 'function') {
            callback = callbackRef;
          }

          if (callback && isProviderCallback) {
            this.loadedFunctionCallbacks[functionName] = callback;
          }
        }

        if (!callback) {
          throw new Error(`No callback found for function '${functionName}'`);
        }

        const result = await waitWithAbort(() => {
          const pending = Promise.resolve(callback!(args, context));
          if (onCompleted) {
            void pending.then(
              (result) => {
                if (observing) {
                  completed = { result };
                }
              },
              () => {},
            );
          }
          return pending;
        }, context?.abortSignal);
        let output: string;
        try {
          output = formatResult(result);
        } catch (error) {
          // The callback fulfilled even if its return value cannot be serialized.
          onCompleted?.(formatCallbackError(error));
          throw error;
        }
        onCompleted?.(output);
        return output;
      });
    } catch (error: any) {
      if (
        completed &&
        isCallerAbortError(error, context?.abortSignal, { requireReasonMatch: true })
      ) {
        let output: string;
        try {
          output = formatResult(completed.result);
        } catch (formatError) {
          output = formatCallbackError(formatError);
        }
        onCompleted?.(output);
      }
      throwIfAborted(context?.abortSignal);
      logger.error(`Error executing function '${functionName}': ${error.message || String(error)}`);
      return formatCallbackError(error);
    } finally {
      observing = false;
    }
  }

  private parsePromptInput(prompt: string): string | Array<Record<string, any>> {
    try {
      const parsedJson = JSON.parse(prompt);
      if (Array.isArray(parsedJson)) {
        return parsedJson;
      }
    } catch {
      // Fall through to message wrapping.
    }

    return [
      {
        type: 'message',
        role: 'user',
        content: prompt,
      },
    ];
  }

  private warnForUnsupportedConfig(config: AzureAssistantOptions) {
    const unsupportedFields = [
      config.frequency_penalty === undefined ? null : 'frequency_penalty',
      config.presence_penalty === undefined ? null : 'presence_penalty',
      ...Object.keys(config.retryOptions ?? {})
        .filter((key) => key !== 'maxRetries')
        .map((key) => `retryOptions.${key}`),
      config.seed === undefined ? null : 'seed',
      config.stop?.length ? 'stop' : null,
      config.tool_resources ? 'tool_resources' : null,
    ].filter(Boolean) as string[];

    if (unsupportedFields.length === 0) {
      return;
    }

    const warningKey = unsupportedFields.sort().join(',');
    if (this.warnedUnsupportedFields.has(warningKey)) {
      return;
    }
    this.warnedUnsupportedFields.add(warningKey);

    logger.warn(
      `[AzureFoundryAgentProvider] The Azure AI Projects v2 agent runtime ignores these per-request settings: ${unsupportedFields.join(
        ', ',
      )}. Use supported Responses API fields or SDK transport controls instead.`,
    );
  }

  private async buildResponsesBody(
    prompt: string,
    context?: CallApiContextParams,
  ): Promise<{ body: Record<string, any>; effectiveConfig: EffectiveFoundryConfig }> {
    const config = {
      ...this.assistantConfig,
      ...context?.prompt?.config,
    };

    this.warnForUnsupportedConfig(config);

    const responseFormat = maybeLoadResponseFormatFromExternalFile(
      config.response_format,
      context?.vars,
    );
    const loadedTools = config.tools
      ? await maybeLoadToolsFromExternalFile(config.tools, context?.vars)
      : undefined;
    const maxOutputTokens =
      config.max_output_tokens ?? config.max_completion_tokens ?? config.max_tokens;

    let text: Record<string, any> | undefined;
    if (responseFormat?.type === 'json_object') {
      text = { format: { type: 'json_object' } };
    } else if (responseFormat?.type === 'json_schema') {
      const schema = responseFormat.schema || responseFormat.json_schema?.schema;
      const schemaName =
        responseFormat.json_schema?.name || responseFormat.name || 'response_schema';
      const strict = responseFormat.json_schema?.strict ?? responseFormat.strict ?? true;
      text = {
        format: {
          type: 'json_schema',
          name: schemaName,
          schema,
          strict,
        },
      };
    }

    if (config.verbosity) {
      text = { ...(text || {}), verbosity: config.verbosity };
    }

    const body: Record<string, any> = {
      input: this.parsePromptInput(prompt),
      ...(config.instructions ? { instructions: config.instructions } : {}),
      ...(config.metadata ? { metadata: config.metadata } : {}),
      ...(config.modelName ? { model: config.modelName } : {}),
      ...(maxOutputTokens === undefined ? {} : { max_output_tokens: maxOutputTokens }),
      ...(config.prompt_cache_key === undefined
        ? {}
        : { prompt_cache_key: config.prompt_cache_key }),
      ...(config.prompt_cache_options === undefined
        ? {}
        : { prompt_cache_options: config.prompt_cache_options }),
      ...(config.temperature === undefined ? {} : { temperature: config.temperature }),
      ...(config.top_p === undefined ? {} : { top_p: config.top_p }),
      ...(config.tool_choice ? { tool_choice: config.tool_choice } : {}),
      ...(loadedTools ? { tools: loadedTools } : {}),
      ...(text ? { text } : {}),
      ...(config.passthrough || {}),
    };

    if (isGpt62Or63(getGpt6Variant(body.model))) {
      const reasoning = getGpt6ResponsesReasoning(
        this.assistantConfig,
        context?.prompt?.config,
        (value) => renderVarsInObject(value, context?.vars),
      );
      if (reasoning) {
        body.reasoning = reasoning;
      } else {
        delete body.reasoning;
      }
      applyGpt6RequestRules(body, body.model, 'responses');
    } else if (!('reasoning' in body)) {
      const reasoning =
        config.reasoning ?? (config.reasoning_effort && { effort: config.reasoning_effort });
      if (reasoning) {
        body.reasoning = renderVarsInObject(reasoning, context?.vars);
      }
    }

    return {
      body,
      effectiveConfig: {
        ...config,
        response_format: responseFormat,
        tools: loadedTools,
      },
    };
  }

  private getFunctionCalls(response: FoundryResponse): ResponseFunctionCallItem[] {
    return (response.output || []).filter((item): item is ResponseFunctionCallItem => {
      return (
        item?.type === 'function_call' &&
        typeof item.call_id === 'string' &&
        item.call_id.length > 0 &&
        typeof item.name === 'string' &&
        item.name.length > 0 &&
        typeof item.arguments === 'string'
      );
    });
  }

  private getCallableFunctionCalls(
    response: FoundryResponse,
    callbacks?: FunctionToolCallbacks,
  ): ResponseFunctionCallItem[] {
    if (this.responseFailureMessage(response)) {
      return [];
    }
    const functionCalls = this.getFunctionCalls(response);

    if (functionCalls.length === 0 || !callbacks || Object.keys(callbacks).length === 0) {
      return [];
    }

    // A batch is atomic: malformed or duplicate calls must not partially execute.
    const pendingCalls = response.output.filter((item) => item?.type === 'function_call');
    if (
      response.output.some((item) => !item || typeof item !== 'object') ||
      functionCalls.length !== pendingCalls.length ||
      new Set(functionCalls.map((call) => call.call_id)).size !== functionCalls.length
    ) {
      return [];
    }

    const missingCallbacks = functionCalls.filter(
      (call) => !Object.prototype.hasOwnProperty.call(callbacks, call.name),
    );
    if (missingCallbacks.length > 0) {
      logger.debug(
        `[AzureFoundryAgentProvider] Returning unresolved function calls because callbacks are missing for: ${missingCallbacks
          .map((call) => call.name)
          .join(', ')}`,
      );
      return [];
    }

    return functionCalls;
  }

  private async buildFunctionCallOutputs(
    functionCalls: ResponseFunctionCallItem[],
    response: FoundryResponse,
    agent: FoundryAgent,
    callbacks?: FunctionToolCallbacks,
    abortSignal?: AbortSignal,
    onCompleted?: (index: number, output: string) => void,
  ): Promise<Array<{ type: 'function_call_output'; call_id: string; output: string }>> {
    const callbackContext: CallbackContext = {
      threadId: response.conversation?.id || response.id,
      runId: response.id,
      assistantId: agent.id,
      provider: 'azure-foundry',
      ...(abortSignal && { abortSignal }),
    };

    return Promise.all(
      functionCalls.map(async (call, index) => ({
        type: 'function_call_output' as const,
        call_id: call.call_id,
        output: await this.executeFunctionCallback(
          call.name,
          call.arguments,
          callbackContext,
          callbacks,
          call.call_id,
          onCompleted ? (output) => onCompleted(index, output) : undefined,
        ),
      })),
    );
  }

  private async createResponseWithRetries(
    getClient: () => FoundryOpenAIClient,
    body: Record<string, any>,
    options: FoundryResponseCreateOptions,
    maxRetries: number | undefined,
    onRetry: () => void,
    retainDeliveredTarget: boolean,
    signal?: AbortSignal,
  ): Promise<FoundryResponse> {
    const retrySignal = signal ?? new AbortController().signal;
    for (let attempt = 0; ; attempt += 1) {
      throwIfAborted(signal);
      const client = getClient();
      maxRetries ??= client.maxRetries ?? 2;
      const controller = new AbortController();
      const attemptSignal = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;
      let receivedError: { status: number; headers: Headers } | undefined;
      const fetchWithTimeout = client.fetchWithTimeout;
      // The SDK reads error bodies before exposing the Response or APIError.
      // Each attempt (including tool continuations) gets its own SDK client so
      // it cannot inherit a timed-out credential promise or transport wrapper.
      client.fetchWithTimeout = async (...args) => {
        const response = await fetchWithTimeout.apply(client, args);
        if (!response.ok && !attemptSignal.aborted) {
          receivedError = { status: response.status, headers: response.headers };
        }
        return response;
      };
      // The SDK clears its fetch timeout after headers; also bound body reads
      // and credential acquisition for the complete Responses attempt.
      const timeout = setTimeout(
        () => controller.abort(),
        options.timeout ?? client.timeout ?? 600000,
      );
      let retryDelay: number;
      try {
        const request = () => {
          if (attempt > 0) {
            onRetry();
          }
          return client.responses.create(body as FoundryResponseCreateParams, {
            ...options,
            signal: attemptSignal,
          });
        };
        if (retainDeliveredTarget && signal) {
          const response = await waitForTargetResponse(request, attemptSignal);
          throwIfAborted(controller.signal);
          return response;
        }
        return await waitWithAbort(request, attemptSignal);
      } catch (error) {
        throwIfAborted(signal);
        if (controller.signal.aborted) {
          error = Object.assign(
            new DOMException('Request timed out.', 'TimeoutError'),
            receivedError,
          );
        }
        const delay = responseRetryDelay(error, client, attempt);
        if (attempt >= maxRetries || delay === undefined) {
          throw error;
        }
        retryDelay = delay;
      } finally {
        client.fetchWithTimeout = fetchWithTimeout;
        clearTimeout(timeout);
        // Release the SDK's retained fetch listener after completion, failure,
        // or when the caller or deadline stops waiting for the response.
        controller.abort();
      }
      await sleepWithAbort(retryDelay, retrySignal);
    }
  }

  private responseFailureMessage(response: FoundryResponse): string | undefined {
    if (response.error) {
      return typeof response.error === 'string'
        ? response.error
        : response.error.message || response.error.code || 'Azure Foundry agent response failed';
    }
    if (response.status && response.status !== 'completed') {
      const reason = response.incomplete_details?.reason;
      return `Azure Foundry agent response status: ${response.status}${reason ? ` (${reason})` : ''}`;
    }
    return undefined;
  }

  private getResponseTokenUsage(response: FoundryResponse): {
    tokenUsage: Partial<TokenUsage>;
    complete: boolean;
    pricingComplete: boolean;
  } {
    let complete = true;
    const count = (value: unknown, required = false): number | undefined => {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        return value;
      }
      if (required || value !== undefined) {
        complete = false;
      }
      return undefined;
    };
    // SDK response types are not runtime validation. Retain known subtotals
    // without letting absent counts look complete or malformed scalars add as strings.
    const usage = response.usage;
    const prompt = count(usage?.input_tokens, true);
    const completion = count(usage?.output_tokens, true);
    const cached = count(usage?.input_tokens_details?.cached_tokens);
    // Pricing also consumes modality counts that are absent from TokenUsage.
    // Validate supplied values before treating this response's cost as complete.
    const [inputAudio, outputAudio, inputImage, cachedAudio, cachedImage, outputImage] = [
      (usage?.input_tokens_details as any)?.audio_tokens,
      (usage?.output_tokens_details as any)?.audio_tokens,
      (usage?.input_tokens_details as any)?.image_tokens,
      (usage?.input_tokens_details as any)?.cached_tokens_details?.audio_tokens,
      (usage?.input_tokens_details as any)?.cached_tokens_details?.image_tokens,
      (usage?.output_tokens_details as any)?.image_tokens,
    ].map((value) => count(value));
    // Audio and image partition a token total; cached tokens overlap those modalities.
    // Only explicit cached children constrain the remaining cached-token capacity.
    const explicitUncachedModalities =
      (inputAudio !== undefined && cachedAudio !== undefined ? inputAudio - cachedAudio : 0) +
      (inputImage !== undefined && cachedImage !== undefined ? inputImage - cachedImage : 0);
    const cachedModalities = (cachedAudio ?? 0) + (cachedImage ?? 0);
    for (const [subtotal, parent] of [
      [cached, prompt],
      [(inputAudio ?? cachedAudio ?? 0) + (inputImage ?? cachedImage ?? 0), prompt],
      [(outputAudio ?? 0) + (outputImage ?? 0), completion],
      [cachedAudio, inputAudio],
      [cachedImage, inputImage],
      [cachedModalities, cached],
      [cachedModalities, prompt],
      [cached, prompt === undefined ? undefined : prompt - explicitUncachedModalities],
    ]) {
      // A positive child makes an omitted pricing parent material.
      if (subtotal !== undefined && subtotal > (parent ?? 0)) {
        complete = false;
      }
    }
    // Pricing can infer a missing cached breakdown for a single input modality.
    // Otherwise every cached token must fit the reported text/modality capacities.
    const canInferCachedModality =
      cachedModalities === 0 && ((inputAudio ?? 0) === 0 || (inputImage ?? 0) === 0);
    if (
      !canInferCachedModality &&
      cached !== undefined &&
      prompt !== undefined &&
      cached > prompt - (inputAudio ?? 0) - (inputImage ?? 0) + cachedModalities
    ) {
      complete = false;
    }
    const pricingComplete = complete;
    // Totals and reporting details do not affect pricing. Keep their validation
    // separate so malformed reporting fields do not discard calculable cost.
    const knownTotal = (prompt ?? 0) + (completion ?? 0);
    let total = count(usage?.total_tokens);
    if (
      total !== undefined &&
      (total < knownTotal ||
        (prompt !== undefined && completion !== undefined && total !== knownTotal))
    ) {
      complete = false;
      total = undefined;
    }
    total ??= knownTotal;
    // The shared detail helper drops malformed cache-write values before normalization.
    count((usage?.input_tokens_details as any)?.cache_write_tokens);
    const details = usage ? getOpenAICompletionTokenDetails(usage) : undefined;
    const completionDetails = Object.fromEntries(
      Object.entries(details ?? {}).flatMap(([key, value]) => {
        const validCount = count(value);
        const parent =
          key === 'cacheReadInputTokens' || key === 'cacheCreationInputTokens'
            ? prompt
            : completion;
        if (validCount !== undefined && parent !== undefined && validCount > parent) {
          complete = false;
          return [];
        }
        return validCount === undefined ? [] : [[key, validCount]];
      }),
    );
    if (
      completion !== undefined &&
      (completionDetails.acceptedPrediction ?? 0) + (completionDetails.rejectedPrediction ?? 0) >
        completion
    ) {
      complete = false;
      delete completionDetails.acceptedPrediction;
      delete completionDetails.rejectedPrediction;
    }
    // Responses cache reads and writes are separate parts of input_tokens.
    if (
      prompt !== undefined &&
      (completionDetails.cacheReadInputTokens ?? 0) +
        (completionDetails.cacheCreationInputTokens ?? 0) >
        prompt
    ) {
      complete = false;
      delete completionDetails.cacheCreationInputTokens;
    }
    return {
      tokenUsage: {
        prompt,
        completion,
        total,
        cached,
        ...(Object.keys(completionDetails).length > 0 && { completionDetails }),
      },
      complete,
      pricingComplete,
    };
  }

  private calculateResponseCost(
    response: FoundryResponse,
    config: EffectiveFoundryConfig,
  ): number | undefined {
    const usage = response.usage;
    const modelOverride = (config.passthrough as { model?: string } | undefined)?.model;
    const model = response.model || modelOverride || config.modelName || this.deploymentName;
    if (isGpt62Or63(getGpt6Variant(model)) && hasUnpricedAzureResponsesToolUsage(response)) {
      return undefined;
    }
    return calculateAzureCost(
      model,
      config,
      usage?.input_tokens,
      usage?.output_tokens,
      usage?.input_tokens_details?.cached_tokens,
      // Some Foundry models report additional modality-specific usage details.
      (usage?.input_tokens_details as any)?.audio_tokens,
      (usage?.output_tokens_details as any)?.audio_tokens,
      (usage?.input_tokens_details as any)?.image_tokens,
      (usage?.input_tokens_details as any)?.cached_tokens_details?.audio_tokens,
      (usage?.input_tokens_details as any)?.cached_tokens_details?.image_tokens,
      (usage?.output_tokens_details as any)?.image_tokens,
    );
  }

  private buildContinuationBody(
    body: Record<string, any>,
    response: FoundryResponse,
    outputs: Array<{ type: 'function_call_output'; call_id: string; output: string }>,
  ): Record<string, any> {
    const { input: _input, previous_response_id: _previousId, conversation, ...settings } = body;
    // Preserve the first turn's forced tool call, then allow a final answer.
    if (settings.tool_choice === 'required' || settings.tool_choice?.type === 'function') {
      settings.tool_choice = 'auto';
    } else if (settings.tool_choice?.type === 'allowed_tools') {
      settings.tool_choice = { ...settings.tool_choice, mode: 'auto' };
    }
    return {
      ...settings,
      input: outputs,
      ...(conversation == null ? { previous_response_id: response.id } : { conversation }),
    };
  }

  private validateResponseConfig(
    body: Record<string, any>,
    config: EffectiveFoundryConfig,
  ): string | undefined {
    const maxLoopTimeMs = config.maxPollTimeMs === undefined ? 300000 : config.maxPollTimeMs;
    if (!Number.isFinite(maxLoopTimeMs) || maxLoopTimeMs < 0) {
      return 'Azure Foundry agent maxPollTimeMs must be a finite, non-negative number.';
    }
    const timeout = config.timeoutMs;
    if (
      timeout !== undefined &&
      (!Number.isInteger(timeout) || timeout <= 0 || timeout > MAX_REQUEST_TIMEOUT_MS)
    ) {
      return `Azure Foundry agent timeoutMs must be a positive integer no greater than ${MAX_REQUEST_TIMEOUT_MS}.`;
    }
    const maxRetries = config.retryOptions?.maxRetries;
    if (maxRetries !== undefined && (!Number.isSafeInteger(maxRetries) || maxRetries < 0)) {
      return 'Azure Foundry agent retryOptions.maxRetries must be a non-negative integer.';
    }
    if (body.conversation != null && body.previous_response_id != null) {
      return 'Azure Foundry agent conversation and previous_response_id cannot be used together.';
    }
    if (body.stream || body.background) {
      return 'Azure Foundry agents require non-streaming, foreground Responses requests; stream and background are not supported.';
    }
    if (body.store != null && typeof body.store !== 'boolean') {
      return 'Azure Foundry agent store must be a boolean or null.';
    }
    if (body.store === false && Object.keys(config.functionToolCallbacks ?? {}).length > 0) {
      return 'Azure Foundry automatic function callbacks require stored responses. Remove store: false or functionToolCallbacks; stateless tool history is not supported by this provider.';
    }
    return undefined;
  }

  private async processResponse(
    response: FoundryResponse,
    effectiveConfig: EffectiveFoundryConfig,
    multiAgent: boolean,
  ): Promise<ProviderResponse> {
    const failure = this.responseFailureMessage(response);
    // Normalize any partial output without allowing response errors or callbacks
    // to bypass the invocation's failure and tool-execution policies.
    const result = await this.processor.processResponseOutput(
      response.error ? { ...response, error: null } : response,
      { ...effectiveConfig, functionToolCallbacks: undefined },
      false,
      { multiAgent },
    );
    const outputText = multiAgent ? getResponsesOutputText(response, true) : response.output_text;
    const metadata = {
      ...result.metadata,
      ...(response.status && { responseStatus: response.status }),
      ...(response.incomplete_details?.reason && {
        incompleteReason: response.incomplete_details.reason,
      }),
    };
    if (failure) {
      return {
        ...result,
        ...((result.error || (result.isRefusal && result.output === '')) &&
          outputText && { output: outputText }),
        error: failure,
        raw: response,
        metadata: {
          ...metadata,
          ...(isTransientRateLimitCode(response.error?.code) && { rateLimitKind: 'rate_limit' }),
          ...(isHardQuotaCode(response.error?.code) && { rateLimitKind: 'quota' }),
        },
      };
    }
    if (result.error && outputText) {
      return { ...result, error: undefined, output: outputText, raw: response, metadata };
    }
    return { ...result, metadata };
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const spanContext = buildChatSpanContext({
      system: 'azure',
      model: this.assistantConfig.modelName || this.deploymentName,
      providerId: this.id(),
      prompt,
      context,
    });

    return withGenAISpan(
      {
        ...spanContext,
        operationName: 'invoke_agent',
        agentName: this.resolvedAgent?.name ?? this.deploymentName,
        agentId: this.resolvedAgent?.id,
      },
      (span) => this.callApiInternal(prompt, span, context, callApiOptions),
      extractProviderResponseAttributes,
    );
  }

  private async callApiInternal(
    prompt: string,
    span: Span,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const abortSignal = callApiOptions?.abortSignal;
    const onCompletedTarget = getTargetResponseHandler(this);
    const { body, effectiveConfig } = await waitWithAbort(
      () => this.buildResponsesBody(prompt, context),
      abortSignal,
    );
    const maxLoopTimeMs =
      effectiveConfig.maxPollTimeMs === undefined ? 300000 : effectiveConfig.maxPollTimeMs;
    const configError = this.validateResponseConfig(body, effectiveConfig);
    if (configError) {
      return { error: configError };
    }
    const maxToolIterations = resolveMaxToolIterations(effectiveConfig.maxToolIterations);
    const projectScope = hashFoundryAgentCacheValue(this.projectUrl);
    const cacheKey = `azure_foundry_agent:${this.deploymentName}:${projectScope}:${hashFoundryRequest(body, effectiveConfig)}`;

    // Client-side tool behavior is absent from the serialized request body.
    // Callback closures cannot be safely represented in a persistent cache key.
    // A project URI and client ID cannot authenticate a service principal to the shared cache.
    const useCache =
      !this.#servicePrincipal &&
      isCacheEnabled() &&
      !Object.keys(effectiveConfig.functionToolCallbacks ?? {}).length &&
      effectiveConfig.maxPollTimeMs === undefined &&
      body.conversation == null &&
      body.previous_response_id == null;
    if (useCache) {
      try {
        const cache = await waitWithAbort(() => getCache(), abortSignal);
        const cachedResult = await waitWithAbort(
          () => cache.get<CachedFoundryAgentResponse>(cacheKey),
          abortSignal,
        );
        if (cachedResult) {
          logger.debug('Cache hit for Foundry agent response', {
            deploymentName: this.deploymentName,
            cacheKey,
          });
          const { __promptfooFoundryAgent: cachedAgent, ...response } = cachedResult;
          if (cachedAgent) {
            span.setAttribute(GenAIAttributes.AGENT_ID, cachedAgent.id);
            span.setAttribute(GenAIAttributes.AGENT_NAME, cachedAgent.name);
            span.updateName(`invoke_agent ${cachedAgent.name}`);
          }

          const tokenUsage = response.tokenUsage;
          return {
            ...response,
            ...(tokenUsage && {
              tokenUsage: {
                ...tokenUsage,
                ...(tokenUsage.total !== undefined && { cached: tokenUsage.total }),
                ...(tokenUsage.cached !== undefined &&
                  tokenUsage.completionDetails?.cacheReadInputTokens === undefined && {
                    completionDetails: {
                      ...tokenUsage.completionDetails,
                      cacheReadInputTokens: tokenUsage.cached,
                    },
                  }),
              },
            }),
            cached: true,
          };
        }
      } catch (error) {
        throwIfAborted(abortSignal);
        logger.warn(`Error checking cache for Azure Foundry agent response: ${error}`);
      }
    }

    const tokenUsage: TokenUsage = { numRequests: 0 };
    let knownCost = 0;
    let transportRetries = 0;
    let costComplete = true;
    let usageComplete = true;
    let completedModelAccounting: ProviderResponse | undefined;
    let responseHasAccounting = false;
    let completedResponse: ProviderResponse | undefined;
    let observingCallbacks = true;
    const completedCallbacks: Array<
      | {
          id: string;
          name: string;
          input: string;
          output: string;
          threadId: string;
          runId: string;
          assistantId: string;
        }
      | undefined
    > = [];
    const aggregateResult = (result: ProviderResponse): ProviderResponse => {
      if (!tokenUsage.numRequests) {
        return result;
      }
      return {
        ...result,
        tokenUsage,
        ...(costComplete ? { cost: knownCost } : { cost: undefined }),
        metadata: {
          ...result.metadata,
          ...(!costComplete && { costIncomplete: true, knownCost }),
          ...(!usageComplete && { usageIncomplete: true }),
          ...(transportRetries > 0 && { transportRetries }),
        },
      };
    };

    try {
      const client = await waitWithAbort(() => this.initializeClient(), abortSignal);
      const agent = await waitWithAbort(() => this.resolveAgent(client), abortSignal);
      span.setAttribute(GenAIAttributes.AGENT_ID, agent.id);
      span.setAttribute(GenAIAttributes.AGENT_NAME, agent.name);
      span.updateName(`invoke_agent ${agent.name}`);
      const responseOptions = {
        ...(effectiveConfig.timeoutMs === undefined ? {} : { timeout: effectiveConfig.timeoutMs }),
        maxRetries: 0, // The provider owns cancellable retry waits.
      };
      const tracer = getGenAITracer();
      let turnCount = 0;

      const emitTurnSpan = (callStartedAt: number, callEndedAt: number, errorMessage?: string) => {
        turnCount += 1;
        emitTurnMarkerSpan({
          tracer,
          index: turnCount,
          startTime: callStartedAt,
          endTime: callEndedAt,
          attributes: {
            'gen_ai.turn.index': turnCount,
            [GenAIAttributes.PROVIDER_NAME]: 'azure.ai.openai',
          },
          errorMessage,
          logLabel: 'AzureFoundryAgent',
        });
      };

      const requestResponse = async (
        requestBody: Record<string, any>,
      ): Promise<FoundryResponse> => {
        throwIfAborted(abortSignal);
        const turnStartedAt = Date.now();
        // Count logical Responses turns; transport retries do not add another turn.
        accumulateTokenUsage(tokenUsage, { numRequests: 1 });
        try {
          const response = await this.createResponseWithRetries(
            () => client.getOpenAIClient(),
            { ...requestBody, agent_reference: { name: agent.name, type: 'agent_reference' } },
            responseOptions,
            effectiveConfig.retryOptions?.maxRetries,
            () => {
              transportRetries += 1;
              usageComplete = false;
              costComplete = false;
            },
            Boolean(onCompletedTarget),
            abortSignal,
          );
          const responseUsage = this.getResponseTokenUsage(response);
          accumulateTokenUsage(tokenUsage, { ...responseUsage.tokenUsage, numRequests: 0 });
          usageComplete &&= responseUsage.complete;
          const responseCost = responseUsage.pricingComplete
            ? this.calculateResponseCost(response, effectiveConfig)
            : undefined;
          if (responseCost === undefined) {
            costComplete = false;
          } else {
            knownCost += responseCost;
          }
          if (onCompletedTarget) {
            // Earlier callback accounting does not make an empty retry response completed work.
            const usage = responseUsage.tokenUsage;
            responseHasAccounting = [
              responseCost,
              usage.total,
              usage.prompt,
              usage.completion,
              usage.cached,
              ...Object.values(usage.completionDetails ?? {}),
            ].some((value) => (value ?? 0) > 0);
            // A pending continuation has not supplied another completed response.
            // Keep this independent of the mutable invocation counters and flags.
            completedModelAccounting = structuredClone(
              aggregateResult({
                sessionId: response.conversation?.id || response.id,
                metadata: { responseId: response.id },
              }),
            );
          }
          emitTurnSpan(turnStartedAt, Date.now(), this.responseFailureMessage(response));
          return response;
        } catch (err) {
          costComplete = false;
          usageComplete = false;
          emitTurnSpan(turnStartedAt, Date.now(), err instanceof Error ? err.message : String(err));
          throw err;
        }
      };

      let response = await requestResponse(body);
      const startTime = Date.now();
      // Check the shared budget between turns; pending requests and callbacks
      // are allowed to finish rather than being interrupted by this limit.
      const outOfBudget = () => Date.now() - startTime >= maxLoopTimeMs;
      const toolLoopTimeoutError =
        `Azure Foundry agent tool-calling loop timed out after ${maxLoopTimeMs}ms. ` +
        'Increase maxPollTimeMs if this evaluation legitimately needs a longer tool-calling loop.';
      let functionCalls = this.getCallableFunctionCalls(
        response,
        effectiveConfig.functionToolCallbacks,
      );
      const hadCallableFunctionCalls = functionCalls.length > 0;
      let toolIterations = 0;
      while (functionCalls.length > 0 && !outOfBudget()) {
        throwIfAborted(abortSignal);
        if (toolIterations >= maxToolIterations) {
          return aggregateResult({
            error: `Azure Foundry agent tool-calling loop reached maxToolIterations (${maxToolIterations}).`,
          });
        }
        toolIterations += 1;
        const batchOffset = completedCallbacks.length;
        if (onCompletedTarget) {
          completedCallbacks.length += functionCalls.length;
        }
        const outputs = await this.buildFunctionCallOutputs(
          functionCalls,
          response,
          agent,
          effectiveConfig.functionToolCallbacks,
          abortSignal,
          onCompletedTarget
            ? (index, output) => {
                if (observingCallbacks) {
                  const call = functionCalls[index];
                  completedCallbacks[batchOffset + index] = {
                    id: call.call_id,
                    name: call.name,
                    input: call.arguments,
                    output,
                    threadId: response.conversation?.id || response.id,
                    runId: response.id,
                    assistantId: agent.id,
                  };
                }
              }
            : undefined,
        );
        throwIfAborted(abortSignal);
        // Callbacks can exhaust the budget on their own. Stop before spending
        // another round trip on outputs the loop can no longer act on.
        if (outOfBudget()) {
          return aggregateResult({ error: toolLoopTimeoutError });
        }
        logger.debug(
          `[AzureFoundryAgentProvider] Submitting ${outputs.length} function_call_output item(s)`,
        );
        response = await requestResponse(this.buildContinuationBody(body, response, outputs));
        functionCalls = this.getCallableFunctionCalls(
          response,
          effectiveConfig.functionToolCallbacks,
        );
      }

      // Check all outstanding calls, including batches with missing callbacks.
      // A final answer may still be returned when the last request ran over time.
      if (
        hadCallableFunctionCalls &&
        !this.responseFailureMessage(response) &&
        outOfBudget() &&
        response.output?.some((item) => item?.type === 'function_call')
      ) {
        return aggregateResult({ error: toolLoopTimeoutError });
      }

      const normalizeResponse = () =>
        this.processResponse(response, effectiveConfig, body.multi_agent?.enabled === true);
      // This adapter disables callbacks during normalization, so finish the finite
      // local conversion before propagating cancellation of a completed target turn.
      const result = aggregateResult(
        onCompletedTarget
          ? await normalizeResponse()
          : await waitWithAbort(normalizeResponse, abortSignal),
      );
      if (
        onCompletedTarget &&
        (!result.error || result.output !== undefined || responseHasAccounting)
      ) {
        completedResponse = structuredClone(result);
      }
      throwIfAborted(abortSignal);
      if (useCache && !result.error) {
        try {
          const cache = await waitWithAbort(() => getCache(), abortSignal);
          await waitWithAbort(
            () =>
              cache.set(cacheKey, {
                ...result,
                __promptfooFoundryAgent: { id: agent.id, name: agent.name },
              } satisfies CachedFoundryAgentResponse),
            abortSignal,
          );
        } catch (error) {
          throwIfAborted(abortSignal);
          logger.warn(`Error caching Azure Foundry agent response: ${error}`);
        }
      }
      return result;
    } catch (error: any) {
      observingCallbacks = false;
      if (
        onCompletedTarget &&
        isCallerAbortError(error, abortSignal, { requireReasonMatch: true })
      ) {
        if (completedResponse) {
          onCompletedTarget(prompt, completedResponse);
        } else if (completedModelAccounting) {
          const toolCalls = completedCallbacks.flatMap((call) => (call ? [{ ...call }] : []));
          if (toolCalls.length > 0) {
            onCompletedTarget(prompt, {
              ...completedModelAccounting,
              output: toolCalls.map((call) => call.output).join('\n'),
              metadata: { ...completedModelAccounting.metadata, toolCalls },
            });
          }
        }
      }
      // Cancellation rejects instead of returning a response; keep completed usage on its span.
      setGenAIResponseAttributes(span, { tokenUsage });
      throwIfAborted(abortSignal);
      logger.error(`Error in Azure Foundry Agent API call: ${error}`);
      return aggregateResult(this.formatError(error));
    } finally {
      observingCallbacks = false;
    }
  }

  private formatError(error: unknown): ProviderResponse {
    const errorMessage = error instanceof Error ? error.message : String(error);

    if (error instanceof HttpRateLimitError) {
      return rateLimitResponse(error);
    }

    // The OpenAI SDK throws APIError-shaped objects with `status` and a body
    // that carries the same `error.code` shape we parse for fetch-based paths.
    // Adapt to HttpRateLimitError so SDK-raised 429s share the same message
    // formatter; pass the SDK-supplied message as `details` so operator
    // context (deployment name, token counts) is preserved.
    const sdkRateLimit = rateLimitFromSdkError(error);
    if (sdkRateLimit) {
      return rateLimitResponse(sdkRateLimit, errorMessage);
    }

    let result: ProviderResponse;
    if (isContentFilterError(errorMessage)) {
      result = formatContentFilterResponse(errorMessage);
    } else if (isRateLimitOrQuotaMessage(errorMessage)) {
      result = { error: `Rate limit exceeded: ${errorMessage}` };
    } else if (isServiceError(errorMessage)) {
      result = { error: `Service error: ${errorMessage}` };
    } else {
      result = { error: `Error in Azure Foundry Agent API call: ${errorMessage}` };
    }

    if (typeof error === 'object' && error !== null) {
      const sdkError = error as { status?: unknown; response?: { status?: unknown } };
      const headers = sdkErrorHeaders(error);
      const retryAfterMs = headers && rateLimitTimingFromHeaders(headers).retryAfterMs;
      const retryVeto =
        headers?.['x-should-retry'] === 'false' ||
        (retryAfterMs !== undefined && retryAfterMs > MAX_RETRY_DELAY_MS);
      const status =
        typeof sdkError.status === 'number' ? sdkError.status : sdkError.response?.status;
      if (
        retryVeto ||
        (error instanceof DOMException &&
          error.name === 'TimeoutError' &&
          typeof status === 'number')
      ) {
        // Non-429 messages can also match the scheduler's rate-limit heuristic.
        // Preserve server vetoes and HTTP evidence, including body-read timeouts.
        result.metadata = {
          ...result.metadata,
          ...(retryVeto && { rateLimitRetryable: false }),
          ...(typeof status === 'number' && { http: { status, statusText: '', headers } }),
        };
      }
    }
    return result;
  }
}

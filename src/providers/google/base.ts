/**
 * Base class for Google AI providers.
 *
 * This abstract class provides shared functionality for both Google AI Studio
 * and Vertex AI providers, including:
 * - MCP (Model Context Protocol) client integration
 * - Function callback execution
 * - Tool normalization
 * - Resource cleanup
 *
 * Subclasses must implement:
 * - getApiEndpoint(): Returns the API endpoint URL
 * - getAuthHeaders(): Returns authentication headers
 * - callApi(): The main API call implementation
 */

import { randomUUID } from 'crypto';

import logger from '../../logger';
import {
  CallbackPathTraversalError,
  loadCallbackFromFileUrl,
  resolveCallbackPath,
  wrapError,
} from '../../util/functions/loadFunction';
import { getNunjucksEngine } from '../../util/templates';
import { resolveCallback } from '../functionCallbackExecutor';
import { McpClientSession } from '../mcp/session';
import { transformMCPToolsToGoogle } from '../mcp/transform';
import { getRequestTimeoutMs } from '../shared';
import { getTargetResponseHandler } from '../targetResponse';
import { withGenAIToolSpan } from '../tracing';
import { GoogleAuthManager } from './auth';
import { canUseTextInteractions, PREFER_INTERACTIONS_MODELS } from './routing';
import { getVertexModelDefaultRegion } from './shared';
import {
  geminiFormatAndSystemInstructions,
  loadGoogleTools,
  mergeGoogleCompletionOptions,
  resolveGoogleToolConfig,
  validateFunctionCall,
} from './util';

import type { EnvOverrides } from '../../types/env';
import type {
  ApiProvider,
  AtomicTestCase,
  CallApiContextParams,
  ProviderResponse,
} from '../../types/index';
import type { MCPClient } from '../mcp/client';
import type {
  CompletionOptions,
  GoogleProviderConfig,
  StreamedFunctionCall,
  StreamedPartialArg,
  Tool,
} from './types';

/**
 * Options for creating a Google provider instance.
 */
export interface GoogleProviderOptions {
  /** Shorthand text routes can use Interactions for compatible requests. */
  preferInteractions?: boolean;
  /** Provider configuration */
  config?: GoogleProviderConfig;
  /** Custom provider ID override */
  id?: string;
  /** Environment variable overrides */
  env?: EnvOverrides;
}

interface PendingFunctionCall {
  id?: string;
  name?: string;
  args: Record<string, unknown>;
  argsText: string;
}

const MAX_STREAMED_FUNCTION_ARG_DEPTH = 64;
const MAX_STREAMED_FUNCTION_ARG_INDEX = 10_000;
const MAX_STREAMED_FUNCTION_ARG_ARRAY_SLOTS = MAX_STREAMED_FUNCTION_ARG_INDEX + 1;

function setPartialFunctionArg(
  args: Record<string, unknown>,
  partialArg: StreamedPartialArg,
  budget: { arraySlots: number },
): boolean {
  const path = partialArg.jsonPath;
  if (!path || !/^\$(?:\.[\w$ -]+|\[\d+\]|\['[^'\\\]]*'\]|\["[^"\\\]]*"\])+$/.test(path)) {
    return false;
  }

  const segments = Array.from(
    path.matchAll(/\.([\w$ -]+)|\[(\d+)\]|\['([^'\\\]]*)'\]|\["([^"\\\]]*)"\]/g),
    (match) => (match[2] === undefined ? (match[1] ?? match[3] ?? match[4]) : Number(match[2])),
  );
  if (
    segments.length > MAX_STREAMED_FUNCTION_ARG_DEPTH ||
    segments.some(
      (segment) =>
        ['__proto__', 'prototype', 'constructor'].includes(String(segment)) ||
        (typeof segment === 'number' &&
          (!Number.isSafeInteger(segment) || segment > MAX_STREAMED_FUNCTION_ARG_INDEX)),
    )
  ) {
    return false;
  }

  let value: unknown;
  if ('stringValue' in partialArg) {
    value = partialArg.stringValue;
  } else if ('numberValue' in partialArg) {
    value = partialArg.numberValue;
  } else if ('boolValue' in partialArg) {
    value = partialArg.boolValue;
  } else if ('nullValue' in partialArg) {
    value = null;
  } else {
    return true;
  }

  let current: Record<string | number, unknown> = args;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (Array.isArray(current)) {
      // Only canonical array indices are supported, including quoted indices.
      const arrayIndex = Number(segment);
      if (
        !/^\d+$/.test(String(segment)) ||
        !Number.isSafeInteger(arrayIndex) ||
        String(arrayIndex) !== String(segment) ||
        arrayIndex > MAX_STREAMED_FUNCTION_ARG_INDEX
      ) {
        return false;
      }
      // JSON.stringify materializes sparse holes. Bound expansion across the entire response.
      const addedSlots = Math.max(0, arrayIndex + 1 - current.length);
      if (budget.arraySlots + addedSlots > MAX_STREAMED_FUNCTION_ARG_ARRAY_SLOTS) {
        return false;
      }
      budget.arraySlots += addedSlots;
    }
    const existing = current[segment];
    if (index === segments.length - 1) {
      current[segment] =
        typeof value === 'string' && typeof existing === 'string' ? existing + value : value;
      return true;
    }
    if (!existing || typeof existing !== 'object') {
      current[segment] = typeof segments[index + 1] === 'number' ? [] : {};
    }
    current = current[segment] as Record<string | number, unknown>;
  }

  return true;
}

function mergeStreamedFunctionArgs(pending: PendingFunctionCall, args: unknown): void {
  if (typeof args !== 'string') {
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      pending.args = { ...pending.args, ...args };
    }
    return;
  }

  if (pending.argsText && !args.startsWith(pending.argsText)) {
    pending.argsText += args;
    return;
  }

  try {
    const parsed = JSON.parse(args);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      pending.args = { ...pending.args, ...parsed };
      pending.argsText = '';
      return;
    }
  } catch {
    // Some streaming integrations expose cumulative or fragmented JSON strings.
  }
  pending.argsText = args;
}

function finalizeStreamedFunctionCall(
  pending: PendingFunctionCall,
): StreamedFunctionCall | undefined {
  if (pending.argsText) {
    try {
      const parsed = JSON.parse(pending.argsText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return undefined;
      }
      pending.args = { ...pending.args, ...parsed };
    } catch {
      return undefined;
    }
  }

  return pending.name ? { id: pending.id, name: pending.name, args: pending.args } : undefined;
}

function isAnonymousFunctionCallFragment(functionCall: StreamedFunctionCall): boolean {
  return functionCall.id === undefined && functionCall.name === undefined;
}

function assembleStreamedFunctionCalls(parts: any[]): StreamedFunctionCall[] | undefined {
  const completed: StreamedFunctionCall[] = [];
  const pendingById = new Map<string, PendingFunctionCall>();
  const budget = { arraySlots: 0 };
  let pendingUnnamed: PendingFunctionCall | undefined;

  for (const part of parts) {
    const functionCall = part?.functionCall as StreamedFunctionCall | undefined;
    if (!functionCall) {
      continue;
    }

    const id = functionCall.id;
    let pending = id ? pendingById.get(id) : pendingUnnamed;
    if (isAnonymousFunctionCallFragment(functionCall)) {
      // Vertex can omit the ID after the first chunk. Only associate an unambiguous continuation.
      if (pendingById.size + (pendingUnnamed ? 1 : 0) > 1) {
        return undefined;
      }
      pending = pendingUnnamed ?? pendingById.values().next().value;
    }
    if (!pending) {
      pending = { id, name: functionCall.name, args: {}, argsText: '' };
      if (id) {
        pendingById.set(id, pending);
      } else {
        pendingUnnamed = pending;
      }
    } else if (functionCall.name) {
      if (pending.name && pending.name !== functionCall.name) {
        return undefined;
      }
      pending.name = functionCall.name;
    }

    if (functionCall.args !== undefined) {
      mergeStreamedFunctionArgs(pending, functionCall.args);
    }
    for (const partialArg of functionCall.partialArgs ?? []) {
      if (!setPartialFunctionArg(pending.args, partialArg, budget)) {
        return undefined;
      }
    }

    if (functionCall.willContinue === true) {
      continue;
    }

    const complete = finalizeStreamedFunctionCall(pending);
    if (!complete) {
      return undefined;
    }
    completed.push(complete);
    if (pending.id) {
      pendingById.delete(pending.id);
    } else {
      pendingUnnamed = undefined;
    }
  }

  return pendingById.size === 0 && !pendingUnnamed ? completed : undefined;
}

function restoreStreamedFunctionCallParts(
  parts: any[],
  functionCalls: StreamedFunctionCall[],
): any[] {
  const callsById = new Map<string, StreamedFunctionCall[]>();
  const unnamedCalls: StreamedFunctionCall[] = [];
  for (const functionCall of functionCalls) {
    if (functionCall.id) {
      const calls = callsById.get(functionCall.id) ?? [];
      calls.push(functionCall);
      callsById.set(functionCall.id, calls);
    } else {
      unnamedCalls.push(functionCall);
    }
  }

  const activeCallParts = new Map<string, number>();
  let unnamedCallPart: number | undefined;
  const normalizedParts: any[] = [];

  for (const part of parts) {
    const fragment = part?.functionCall as StreamedFunctionCall | undefined;
    if (!fragment) {
      normalizedParts.push(part);
      continue;
    }

    const activeId =
      fragment.id ||
      (isAnonymousFunctionCallFragment(fragment) &&
      unnamedCallPart === undefined &&
      activeCallParts.size === 1
        ? activeCallParts.keys().next().value
        : undefined);
    const activePart = activeId ? activeCallParts.get(activeId) : unnamedCallPart;
    if (activePart !== undefined) {
      // Signatures can arrive on a continuation. Keep their association with the call.
      normalizedParts[activePart] = {
        ...normalizedParts[activePart],
        ...part,
        functionCall: normalizedParts[activePart].functionCall,
      };
      if (fragment.willContinue !== true) {
        if (activeId) {
          activeCallParts.delete(activeId);
        } else {
          unnamedCallPart = undefined;
        }
      }
      continue;
    }

    const functionCall = fragment.id ? callsById.get(fragment.id)?.shift() : unnamedCalls.shift();
    if (!functionCall) {
      continue;
    }
    if (fragment.willContinue === true) {
      if (fragment.id) {
        activeCallParts.set(fragment.id, normalizedParts.length);
      } else {
        unnamedCallPart = normalizedParts.length;
      }
    }
    normalizedParts.push({ ...part, functionCall });
  }

  return normalizedParts;
}

/**
 * Abstract base class for Google AI providers.
 *
 * Provides shared functionality for Google AI Studio and Vertex AI,
 * with abstract methods for endpoint and authentication that differ
 * between the two services.
 */
export abstract class GoogleGenericProvider implements ApiProvider {
  private readonly preferInteractions: boolean;

  #interactionScope?: { headers: string; id: string };

  protected getInteractionCacheNamespace(headers?: Record<string, string>) {
    // Compare auth only in memory. A key change starts a fresh cache namespace.
    const credentials = JSON.stringify(headers ?? {});
    if (this.#interactionScope?.headers !== credentials) {
      this.#interactionScope = { headers: credentials, id: randomUUID() };
    }
    return this.#interactionScope.id;
  }

  protected async prepareTextInteraction(
    body: Record<string, unknown>,
    config: GoogleProviderConfig,
    nativeEndpoint: boolean,
    context?: CallApiContextParams,
  ) {
    const assertions = (context?.test as AtomicTestCase | undefined)?.assert;
    if (
      this.preferInteractions &&
      nativeEndpoint &&
      canUseTextInteractions(body, config, assertions)
    ) {
      const { GoogleInteractionsProvider } = await import('./interactions');
      return GoogleInteractionsProvider.fromGenerateContent(
        this.modelName,
        body,
        { ...config, vertexai: this.isVertexMode },
        this.isVertexMode ? this.getRegion() : undefined,
      );
    }
    if (
      config.previousInteractionId ||
      config.store === true ||
      config.passthrough?.previous_interaction_id ||
      config.passthrough?.previousInteractionId ||
      config.passthrough?.store === true
    ) {
      return {
        error:
          'Gemini previousInteractionId and store: true require Interactions. This request selects GenerateContent. Remove the settings that require GenerateContent or use an explicit :interactions: provider with supported settings.',
      };
    }
    return undefined;
  }

  /** The model name (e.g., 'gemini-2.5-pro') */
  modelName: string;

  /** Provider configuration */
  config: GoogleProviderConfig;

  /** Environment variable overrides */
  env?: EnvOverrides;

  /** Whether this provider is in Vertex AI mode */
  protected isVertexMode: boolean;

  /** MCP client for tool integration */
  protected mcpClient: MCPClient | null = null;
  private mcpSession?: McpClientSession;
  /** Preserves the eager MCP startup contract for subclasses and callers. */
  protected initializationPromise: Promise<void> | null = null;

  /** Cache of loaded function callbacks */
  protected loadedFunctionCallbacks: Record<string, Function> = {};

  /** Custom provider ID function */
  protected customId?: () => string;

  constructor(modelName: string, options: GoogleProviderOptions = {}) {
    const { config, id, env } = options;
    this.preferInteractions =
      !!options.preferInteractions && PREFER_INTERACTIONS_MODELS.has(modelName);
    this.env = env;
    this.modelName = modelName;
    this.config = config || {};

    // Determine mode using auth manager
    this.isVertexMode = GoogleAuthManager.determineVertexMode(this.config, this.env);

    // Validate and warn about potential auth issues
    GoogleAuthManager.validateAndWarn(
      {
        apiKey: this.config.apiKey,
        credentials: this.config.credentials,
        projectId: this.config.projectId,
        region: this.config.region,
        vertexai: this.isVertexMode,
        googleAuthOptions: this.config.googleAuthOptions,
        keyFilename: this.config.keyFilename,
        scopes: this.config.scopes,
        strictMutualExclusivity: this.config.strictMutualExclusivity,
      },
      this.env,
    );

    // Custom ID support
    if (id) {
      this.customId = () => id;
    }

    if (this.config.mcp?.enabled) {
      this.initializationPromise = this.initializeMCP();
      void this.initializationPromise.catch(() => undefined);
    }
  }

  validateFunctionToolCall(output: string | object, vars?: CallApiContextParams['vars']): void {
    validateFunctionCall(output, this.config.tools, vars);
  }

  getAudioInputFormat(): 'google' | undefined {
    return this.modelName.startsWith('gemini') ? 'google' : undefined;
  }

  /**
   * Get the provider ID string.
   * Format: 'google:{model}' for AI Studio, 'vertex:{model}' for Vertex AI
   */
  id(): string {
    if (this.customId) {
      return this.customId();
    }
    return this.isVertexMode ? `vertex:${this.modelName}` : `google:${this.modelName}`;
  }

  /**
   * Get a string representation of the provider.
   */
  toString(): string {
    const service = this.isVertexMode ? 'Vertex AI' : 'Google AI Studio';
    return `[Google ${service} Provider ${this.modelName}]`;
  }

  /**
   * Get the API endpoint URL for requests.
   * Must be implemented by subclasses.
   */
  abstract getApiEndpoint(action?: string): string;

  /**
   * Get authentication headers for API requests.
   * Must be implemented by subclasses.
   *
   * @returns Headers object with authentication
   */
  abstract getAuthHeaders(): Promise<Record<string, string>>;

  /**
   * Make an API call with the given prompt.
   * Must be implemented by subclasses.
   */
  abstract callApi(prompt: string, context?: CallApiContextParams): Promise<ProviderResponse>;

  /**
   * Get the API key for this provider.
   * Applies Nunjucks rendering to support template variables.
   *
   * @returns The API key or undefined
   */
  requiresApiKey(): boolean {
    // Vertex AI supports OAuth/ADC authentication without an API key
    return !this.isVertexMode;
  }

  getApiKey(): string | undefined {
    const { apiKey } = GoogleAuthManager.getApiKey(this.config, this.env, this.isVertexMode);
    if (apiKey) {
      return getNunjucksEngine().renderString(apiKey, {});
    }
    return undefined;
  }

  /**
   * Get the region for Vertex AI.
   *
   * @returns The region (default: 'global' for OAuth, 'us-central1' for API key)
   */
  getRegion(): string {
    const hasApiKey = Boolean(this.getApiKey());
    const modelDefaultRegion = this.isVertexMode
      ? getVertexModelDefaultRegion(this.modelName)
      : undefined;
    return GoogleAuthManager.resolveRegion(this.config, this.env, hasApiKey, modelDefaultRegion);
  }

  /**
   * Get the project ID for Vertex AI.
   *
   * @returns Promise resolving to the project ID
   */
  async getProjectId(): Promise<string> {
    return GoogleAuthManager.resolveProjectId(
      {
        projectId: this.config.projectId,
        credentials: this.config.credentials,
        googleAuthOptions: this.config.googleAuthOptions,
        keyFilename: this.config.keyFilename,
        scopes: this.config.scopes,
      },
      this.env,
    );
  }

  /**
   * Initialize the MCP client for tool integration.
   */
  protected async initializeMCP(signal?: AbortSignal): Promise<void> {
    if (!this.config.mcp?.enabled) {
      return;
    }
    this.mcpSession ??= new McpClientSession(this.config.mcp);
    this.mcpClient = await this.mcpSession.initialize(signal);
  }

  protected prepareGenerateContent(prompt: string, context?: CallApiContextParams) {
    const promptConfig = context?.prompt?.config as Partial<GoogleProviderConfig> | undefined;
    const config = mergeGoogleCompletionOptions(this.config, promptConfig);
    const promptBasePath = promptConfig?.basePath ?? this.config.basePath;

    // Resolve files relative to the config that supplied the field.
    const basePathFor = (key: 'systemInstruction' | 'responseSchema' | 'functionToolCallbacks') =>
      promptConfig?.[key] === undefined ? this.config.basePath : promptBasePath;
    const { contents, systemInstruction } = geminiFormatAndSystemInstructions(
      prompt,
      context?.vars,
      config.systemInstruction,
      {
        basePath: basePathFor('systemInstruction'),
        useAssistantRole: config.useAssistantRole,
      },
    );
    return { config, basePathFor, contents, systemInstruction, ...resolveGoogleToolConfig(config) };
  }

  /**
   * Get all tools for the request, combining MCP tools and config tools.
   *
   * @param context - Call context with variables
   * @returns Array of Google-format tools
   */
  protected async getAllTools(
    context?: CallApiContextParams,
    options: { skipExecutableToolFiles?: boolean } = {},
  ): Promise<Tool[]> {
    await this.initializeMCP();
    // Get MCP tools if client is available
    const mcpTools = this.mcpClient ? transformMCPToolsToGoogle(this.mcpClient.getAllTools()) : [];

    // Get tools from prompt-level config first, fall back to provider config
    // This allows per-prompt tool overrides in test cases
    const promptConfig = context?.prompt?.config as CompletionOptions | undefined;
    const configTools = promptConfig?.tools ?? this.config.tools;
    const normalizedTools = await loadGoogleTools(configTools, context?.vars, options);

    return [...mcpTools, ...normalizedTools];
  }

  /**
   * Load a function from an external file.
   *
   * @param fileRef - File reference in format 'file://path/to/file:functionName'
   * @returns The loaded function
   */
  protected async loadExternalFunction(fileRef: string, basePath?: string): Promise<Function> {
    try {
      return await loadCallbackFromFileUrl(fileRef, { basePath });
    } catch (error) {
      if (error instanceof CallbackPathTraversalError) {
        throw error;
      }
      throw wrapError(`Error loading function from ${fileRef}: ${(error as Error).message}`, error);
    }
  }

  /**
   * Execute a function callback with proper error handling.
   *
   * @param functionName - Name of the function to execute
   * @param args - JSON string of function arguments
   * @param config - Config containing function callbacks
   * @returns The function result
   */
  protected async executeFunctionCallback(
    functionName: string,
    args: string,
    config: GoogleProviderConfig,
    callId?: string,
  ): Promise<any> {
    try {
      const callbacks = config.functionToolCallbacks;
      const callbackRef =
        callbacks && Object.prototype.hasOwnProperty.call(callbacks, functionName)
          ? callbacks[functionName]
          : undefined;
      const callbackBasePath =
        typeof callbackRef === 'string' && callbackRef.startsWith('file://')
          ? resolveCallbackPath('.', config.basePath)
          : undefined;
      const resolved = resolveCallback({
        name: functionName,
        reference: callbackRef,
        cache: this.loadedFunctionCallbacks,
        cacheScope: callbackBasePath,
        loadFile: (reference) => this.loadExternalFunction(reference, callbackBasePath),
        loadInline: (expression) => {
          logger.warn(
            `[GoogleProvider] Inline function string for '${functionName}' is deprecated. ` +
              `Use 'file://path/to/module.js:functionName' for better security.`,
          );
          try {
            const callback = new Function('return ' + expression)();
            if (typeof callback !== 'function') {
              throw new Error('Expression did not return a function');
            }
            return callback;
          } catch (err) {
            throw new Error(
              `Failed to parse inline function for '${functionName}': ${err}. ` +
                `Consider using 'file://' prefix to reference an external file.`,
            );
          }
        },
      });
      const callback = typeof resolved === 'function' ? resolved : await resolved;
      logger.debug(`Executing function '${functionName}' with args: ${args}`);
      return await withGenAIToolSpan({ name: functionName, arguments: args, callId }, () =>
        callback(args),
      );
    } catch (error: any) {
      logger.error(`Error executing function '${functionName}': ${error.message || String(error)}`);
      throw error;
    }
  }

  /** Keep completed target work across cancellation, including partial tool batches. */
  protected getResponseHandlers(prompt: string, signal?: AbortSignal) {
    const onTargetResponse = signal && getTargetResponseHandler(this);
    let callbackScope: object | undefined;
    const checkCancellation = (response: ProviderResponse) => {
      if (signal?.aborted && !response.error) {
        // A callback completing in the pause turn supersedes its earlier prefix.
        onTargetResponse?.(prompt, response, callbackScope && { replaces: callbackScope });
      }
      signal?.throwIfAborted();
      return response;
    };

    const runCallbacks = async (
      response: ProviderResponse,
      config: GoogleProviderConfig,
      toolsDisabled: boolean,
    ): Promise<ProviderResponse> => {
      try {
        response.output = await this.executeFunctionToolCallbacks(
          response.output,
          config,
          toolsDisabled,
          signal,
          onTargetResponse &&
            ((output) => {
              callbackScope = {};
              onTargetResponse(prompt, { ...response, output }, { scopes: [callbackScope] });
            }),
        );
      } catch (error) {
        signal?.throwIfAborted();
        return { ...response, output: undefined, error: String(error) };
      }
      return checkCancellation(response);
    };
    return { onTargetResponse, checkCancellation, runCallbacks };
  }

  /**
   * Execute explicitly configured callbacks from native parts or parseable JSON envelopes.
   */
  protected async executeFunctionToolCallbacks(
    output: ProviderResponse['output'],
    config: GoogleProviderConfig,
    toolsDisabled: boolean,
    signal?: AbortSignal,
    onInterrupted?: (output: ProviderResponse['output']) => void,
  ): Promise<ProviderResponse['output']> {
    if (toolsDisabled) {
      return output;
    }

    let parsedOutput = output;
    if (typeof output === 'string') {
      try {
        parsedOutput = JSON.parse(output);
      } catch {
        return output;
      }
    }
    const parts = Array.isArray(parsedOutput) ? parsedOutput : [parsedOutput];
    // JSON text opts into tool handling only through an explicitly mapped name.
    // A mapped opening fragment can still own later nameless continuations.
    if (
      typeof output === 'string' &&
      !parts.some(
        (part) =>
          typeof part?.functionCall?.name === 'string' &&
          config.functionToolCallbacks &&
          Object.prototype.hasOwnProperty.call(
            config.functionToolCallbacks,
            part.functionCall.name,
          ),
      )
    ) {
      return output;
    }
    const { toolConfig } = resolveGoogleToolConfig(config);
    const streamsFunctionCallArguments =
      config.streaming === true &&
      toolConfig?.functionCallingConfig?.streamFunctionCallArguments === true;
    const nativeFunctionCalls = parts.flatMap((part) =>
      part?.functionCall ? [part.functionCall] : [],
    );
    if (
      !streamsFunctionCallArguments &&
      nativeFunctionCalls.some(
        (call) => call.willContinue === true || (call.partialArgs?.length ?? 0) > 0,
      )
    ) {
      throw new Error(
        'Streamed function-call arguments require streaming: true and toolConfig.functionCallingConfig.streamFunctionCallArguments: true.',
      );
    }
    const functionCalls = streamsFunctionCallArguments
      ? assembleStreamedFunctionCalls(parts)
      : nativeFunctionCalls;
    if (!functionCalls?.length) {
      return output;
    }

    const normalizedOutput = streamsFunctionCallArguments
      ? restoreStreamedFunctionCallParts(parts, functionCalls)
      : output;
    if (!config.functionToolCallbacks) {
      return normalizedOutput;
    }

    const preparedCalls: Array<{ functionName: string; args: string; callId?: string }> = [];
    for (const functionCall of functionCalls) {
      const functionName = functionCall.name;
      if (
        typeof functionName !== 'string' ||
        !Object.prototype.hasOwnProperty.call(config.functionToolCallbacks, functionName)
      ) {
        return normalizedOutput;
      }
      try {
        const args =
          typeof functionCall.args === 'string'
            ? JSON.parse(functionCall.args)
            : (functionCall.args ?? {});
        preparedCalls.push({ functionName, args: JSON.stringify(args), callId: functionCall.id });
      } catch {
        return normalizedOutput;
      }
    }

    if (preparedCalls.length === 0) {
      return normalizedOutput;
    }

    // A mapped tool call is unfinished work. Never start it after a pause.
    signal?.throwIfAborted();
    const results: ProviderResponse['output'][] = [];
    // A later callback may reject or stay pending after the evaluator stops waiting.
    const preservePrefix = () => {
      if (results.length > 0) {
        onInterrupted?.(this.formatCallbackResults(results));
      }
    };
    signal?.addEventListener('abort', preservePrefix, { once: true });
    try {
      for (const { functionName, args, callId } of preparedCalls) {
        if (signal?.aborted) {
          break;
        }
        try {
          results.push(await this.executeFunctionCallback(functionName, args, config, callId));
        } catch (error) {
          throw new Error(
            `Function callback '${functionName}' failed after ${results.length} completed callback(s). ` +
              `Check for side effects before retrying: ${String(error)}`,
          );
        }
      }
      return this.formatCallbackResults(results);
    } finally {
      signal?.removeEventListener('abort', preservePrefix);
    }
  }

  private formatCallbackResults(results: ProviderResponse['output'][]): ProviderResponse['output'] {
    if (results.length === 1) {
      return results[0] ?? '';
    }
    return results
      .map((result) => {
        if (typeof result === 'string') {
          return result;
        }
        try {
          return JSON.stringify(result) ?? String(result);
        } catch {
          return String(result);
        }
      })
      .join('\n');
  }

  /**
   * Clean up resources (MCP client, etc.).
   * Should be called when the provider is no longer needed.
   */
  async cleanup(): Promise<void> {
    try {
      await this.mcpSession?.cleanup();
    } finally {
      this.mcpClient = this.mcpSession?.client ?? null;
    }
  }

  /**
   * Get the request timeout in milliseconds.
   */
  protected getTimeout(): number {
    return this.config.timeoutMs || getRequestTimeoutMs();
  }
}

/**
 * Default exports for the base module.
 */

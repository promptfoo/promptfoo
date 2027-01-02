import { getEnvBool, getEnvFloat, getEnvInt } from '../envars';
import {
  getCallerAbortError,
  isCallerAbortError,
  waitForPromiseWithAbort,
} from '../util/fetch/requestSignal';
import { isSafeCost, isSafeTokenCount } from '../util/numeric';
import { loadYaml } from '../util/yamlLoad';

import type {
  ApiProvider,
  CallApiContextParams,
  ProviderEmbeddingResponse,
  ProviderResponse,
} from '../types/index';

export { getCallerAbortError, isSafeCost, isSafeTokenCount };

/** An explicit bustCache setting takes precedence over the legacy debug fallback. */
export function shouldBustProviderCache(
  context?: Pick<CallApiContextParams, 'bustCache' | 'debug'>,
): boolean {
  return context?.bustCache ?? context?.debug ?? false;
}

/**
 * Mark cached responses without changing reported usage or cost. The evaluator
 * uses the cache marker to calculate incurred usage; missing counts stay unknown.
 */
export function withResponseCacheMetadata<T extends ProviderResponse | ProviderEmbeddingResponse>(
  response: T,
  cached: boolean,
): Omit<T, 'cached' | 'tokenUsage'> & Pick<ProviderResponse, 'tokenUsage'> & { cached: boolean } {
  if (!cached || !response.tokenUsage) {
    return { ...response, cached };
  }
  const base: Omit<T, 'cached' | 'tokenUsage'> = response;
  const { cached: reportedCached, ...usage } = response.tokenUsage;
  const providerCached =
    usage.completionDetails?.cacheReadInputTokens ??
    (response.cached === true ? undefined : reportedCached);
  return {
    ...base,
    cached,
    tokenUsage: {
      ...usage,
      ...(providerCached !== undefined && {
        completionDetails: { ...usage.completionDetails, cacheReadInputTokens: providerCached },
      }),
      ...(usage.total !== undefined && { cached: usage.total }),
      numRequests: 0,
      incurredTokenUsage: {},
    },
  };
}

export function throwIfAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted) {
    throw getCallerAbortError(signal);
  }
}

export function rethrowCallerAbort(error: unknown, signal?: AbortSignal | null): void {
  if (isCallerAbortError(error, signal)) {
    throwIfAborted(signal);
  }
}

export { waitForPromiseWithAbort };

/** Returns the complete model suffix after the given number of provider/type segments. */
export function modelNameFromProviderPath(providerPath: string, segments: number): string {
  return providerPath.split(':').slice(segments).join(':');
}

/**
 * The default timeout for API requests in milliseconds.
 */
export function getRequestTimeoutMs(): number {
  return getEnvInt('REQUEST_TIMEOUT_MS', 300_000);
}

/** Read a simple eval variable without evaluating template expressions. */
export function resolveDirectTestVariable(value: unknown, vars?: Record<string, unknown>): unknown {
  if (typeof value !== 'string' || getEnvBool('PROMPTFOO_DISABLE_TEMPLATING')) {
    return value;
  }
  const variable = /^\{\{\s*([A-Za-z_]\w*)\s*\}\}$/.exec(value)?.[1];
  return variable && vars && Object.prototype.hasOwnProperty.call(vars, variable)
    ? vars[variable]
    : value;
}

export function getOpenAIDefaultMaxTokens(omitDefaults?: boolean) {
  return getEnvInt('OPENAI_MAX_TOKENS') ?? (omitDefaults ? undefined : 1024);
}

export function getOpenAIDefaultTemperature(omitDefaults?: boolean) {
  return getEnvFloat('OPENAI_TEMPERATURE') ?? (omitDefaults ? undefined : 0);
}

/** Match OpenAI-compatible output-limit environment precedence. */
export function getOpenAIChatOutputLimitFromEnv(): number | undefined {
  return getOpenAICompletionTokenLimitFromEnv() ?? getEnvInt('OPENAI_MAX_TOKENS');
}

/** The defaults that apply, because neither the config nor its passthrough sets them. */
export function omitConfiguredSettings(
  defaults: Record<string, unknown>,
  config: object,
): Record<string, unknown> {
  const settings = config as Record<string, unknown> & { passthrough?: object };
  return Object.fromEntries(
    Object.entries(defaults).filter(
      ([key, value]) =>
        value !== undefined && settings[key] == null && !(key in (settings.passthrough ?? {})),
    ),
  );
}

export function getOpenAICompletionTokenLimitFromEnv(): number | undefined {
  return getEnvInt('OPENAI_MAX_COMPLETION_TOKENS');
}

/**
 * Extended timeout for long-running models (deep research, gpt-5-pro, etc.) in milliseconds.
 * These models can take significantly longer to respond due to their complex reasoning.
 */
export const LONG_RUNNING_MODEL_TIMEOUT_MS = 600_000; // 10 minutes

export interface ModelCost {
  input: number;
  output: number;
  audioInput?: number;
  audioOutput?: number;
  longContext?: {
    input: number;
    output: number;
    threshold: number;
  };
}

interface ProviderModel {
  id: string;
  cost?: ModelCost;
}

export interface ProviderConfig {
  cost?: number;
  inputCost?: number;
  outputCost?: number;
  audioCost?: number;
  audioInputCost?: number;
  audioOutputCost?: number;
  videoOutputCost?: number;
  imageInputCost?: number;
  service_tier?: string | null;
  passthrough?: object;
}

/**
 * Calculates the cost of an API call based on the model and token usage.
 *
 * @param {string} modelName The name of the model used.
 * @param {ProviderConfig} config The provider configuration.
 * @param {number | undefined} promptTokens The number of tokens in the prompt.
 * @param {number | undefined} completionTokens The number of tokens in the completion.
 * @param {ProviderModel[]} models An array of available models with their costs.
 * @returns {number | undefined} The calculated cost, or undefined if it can't be calculated.
 */
export function calculateCost(
  modelName: string,
  config: ProviderConfig,
  promptTokens: number | undefined,
  completionTokens: number | undefined,
  models: ProviderModel[],
): number | undefined {
  // A model with no catalog price is billed at the rates in its config.
  const cost = models.find((m) => m.id === modelName)?.cost;
  const rates =
    cost?.longContext && (promptTokens ?? 0) > cost.longContext.threshold ? cost.longContext : cost;
  return calculateCachedTokenCost(rates, config, promptTokens, completionTokens);
}

/** Discount only whole, nonnegative tokens within the reported prompt. */
export function clampCachedTokens(cachedTokens: number | undefined, promptTokens: number): number {
  return isSafeTokenCount(cachedTokens) ? Math.min(cachedTokens, promptTokens) : 0;
}

/** Convert prices quoted per million tokens to per-token rates. */
export function tokenRates(input: number, cachedInput: number, output: number) {
  return { input: input / 1e6, cachedInput: cachedInput / 1e6, output: output / 1e6 };
}

/** Price cache reads included in the prompt total. Custom input rates also apply to reads. */
export function calculateCachedTokenCost(
  rates: { input: number; output: number; cachedInput?: number } | undefined,
  config: ProviderConfig & { cacheReadCost?: number },
  promptTokens?: number,
  completionTokens?: number,
  cachedTokens?: number,
): number | undefined {
  const inputOverride = config.inputCost ?? config.cost;
  const input = inputOverride ?? rates?.input;
  const output = config.outputCost ?? config.cost ?? rates?.output;
  if (!isSafeTokenCount(promptTokens) || !isSafeTokenCount(completionTokens)) {
    return undefined;
  }
  const reads = clampCachedTokens(cachedTokens, promptTokens);
  const readRate = config.cacheReadCost ?? inputOverride ?? rates?.cachedInput ?? input;
  if (!isSafeCost(input) || !isSafeCost(output) || !isSafeCost(readRate)) {
    return undefined;
  }
  const cost = (promptTokens - reads) * input + reads * readRate + completionTokens * output;
  return isSafeCost(cost) ? cost : undefined;
}

/**
 * Checks if a string looks like it's attempting to be JSON.
 * This helps distinguish between actual JSON attempts and plain text that happens to start/end with brackets.
 */
function looksLikeJson(prompt: string): boolean {
  const trimmed = prompt.trim();

  // Objects starting with { are almost always JSON
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return true;
  }

  // Arrays starting with [ need more careful checking
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    // Check if the character after [ suggests it's JSON
    // Valid JSON array starts: ", {, [, whitespace, number, or true/false/null
    const afterBracket = trimmed.slice(1).trimStart();
    if (
      afterBracket.startsWith('"') ||
      afterBracket.startsWith('{') ||
      afterBracket.startsWith('[') ||
      /^[\d-]/.test(afterBracket) || // number
      /^(true|false|null)/.test(afterBracket) // boolean or null
    ) {
      return true;
    }
    // Otherwise, it's likely plain text (e.g., [INST]...[/INST])
    return false;
  }

  return false;
}

function isChatMessageArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((message) => typeof message?.role === 'string');
}

/**
 * Parses a chat prompt string into a structured format.
 *
 * @template T The expected return type of the parsed prompt.
 * @param {string} prompt The input prompt string to parse.
 * @param {T} defaultValue The fallback for plain text. An array expects chat messages by default.
 * @param acceptJson Override the expected JSON shape or leave validation to the caller.
 * @returns {T} The parsed prompt or the default value.
 * @throws {Error} If the prompt is invalid YAML or JSON (when required).
 */
export function parseChatPrompt<T>(
  prompt: string,
  defaultValue: T,
  acceptJson: 'passthrough' | ((value: unknown) => boolean) = Array.isArray(defaultValue)
    ? isChatMessageArray
    : 'passthrough',
): T {
  const trimmedPrompt = prompt.trim();
  if (trimmedPrompt.startsWith('- role:')) {
    try {
      // Try YAML - some legacy OpenAI prompts are YAML :(
      return loadYaml(prompt) as T;
    } catch (err) {
      throw new Error(`Chat Completion prompt is not a valid YAML string: ${err}\n\n${prompt}`);
    }
  } else {
    try {
      const parsed: unknown = JSON.parse(prompt);
      return acceptJson === 'passthrough' ||
        acceptJson(parsed) ||
        getEnvBool('PROMPTFOO_REQUIRE_JSON_PROMPTS')
        ? (parsed as T)
        : defaultValue;
    } catch (err) {
      if (getEnvBool('PROMPTFOO_REQUIRE_JSON_PROMPTS') || looksLikeJson(trimmedPrompt)) {
        throw new Error(`Chat Completion prompt is not a valid JSON string: ${err}\n\n${prompt}`);
      }
      // Fall back to the provided default value
      return defaultValue;
    }
  }
}

/**
 * Converts a string to title case.
 *
 * @param {string} str The input string to convert.
 * @returns {string} The input string converted to title case.
 */
export function toTitleCase(str: string) {
  return str.replace(/\w\S*/g, (txt) => txt.charAt(0).toUpperCase() + txt.substr(1).toLowerCase());
}

export function isPromptfooSampleTarget(provider: ApiProvider) {
  const url = provider.config?.url;
  return url?.includes('promptfoo.app') || url?.includes('promptfoo.dev');
}

// ==================
// OpenAI Tool Choice (Canonical Format)
// ==================

/**
 * OpenAI-native tool choice format, used as the canonical representation.
 * Providers transform this to their native format.
 */
export type OpenAIToolChoice =
  'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };

export type ToolChoiceFormat = 'openai' | 'anthropic' | 'bedrock' | 'google';

/**
 * Checks if the given value is an OpenAI tool choice format.
 * Detects string values ('auto', 'none', 'required') and
 * the object form ({ type: 'function', function: { name } }).
 */
export function isOpenAIToolChoice(obj: unknown): obj is OpenAIToolChoice {
  if (typeof obj === 'string') {
    return ['auto', 'none', 'required'].includes(obj);
  }
  if (typeof obj === 'object' && obj !== null) {
    const candidate = obj as Record<string, unknown>;
    if (
      candidate.type === 'function' &&
      typeof candidate.function === 'object' &&
      candidate.function !== null
    ) {
      const fn = candidate.function as Record<string, unknown>;
      return typeof fn.name === 'string';
    }
  }
  return false;
}

/**
 * Transforms an OpenAI tool choice to Anthropic format.
 */
export function openaiToolChoiceToAnthropic(choice: OpenAIToolChoice): {
  type: string;
  name?: string;
} {
  if (typeof choice === 'string') {
    switch (choice) {
      case 'auto':
        return { type: 'auto' };
      case 'none':
        return { type: 'none' };
      case 'required':
        return { type: 'any' };
    }
  }
  return { type: 'tool', name: choice.function.name };
}

/**
 * Transforms an OpenAI tool choice to Bedrock Converse format.
 */
export function openaiToolChoiceToBedrock(
  choice: OpenAIToolChoice,
): { auto: object } | { any: object } | { tool: { name: string } } | undefined {
  if (typeof choice === 'string') {
    switch (choice) {
      case 'auto':
        return { auto: {} };
      case 'none':
        // Bedrock doesn't have 'none', return undefined to omit toolChoice
        return undefined;
      case 'required':
        return { any: {} };
    }
  }
  return { tool: { name: choice.function.name } };
}

/**
 * Transforms an OpenAI tool choice to Google (Gemini) format.
 */
export function openaiToolChoiceToGoogle(
  choice: OpenAIToolChoice,
): { functionCallingConfig: { mode: string; allowedFunctionNames?: string[] } } | undefined {
  if (typeof choice === 'string') {
    switch (choice) {
      case 'auto':
        return { functionCallingConfig: { mode: 'AUTO' } };
      case 'none':
        return { functionCallingConfig: { mode: 'NONE' } };
      case 'required':
        return { functionCallingConfig: { mode: 'ANY' } };
    }
  }
  return {
    functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [choice.function.name] },
  };
}

/**
 * Transforms an OpenAI tool choice to the specified provider format.
 * If the input is not in OpenAI format, it's returned as-is (native passthrough).
 */
export function transformToolChoice(toolChoice: unknown, format: ToolChoiceFormat): unknown {
  // Claude takes a named function in the Chat Completions or the Responses API shape.
  const namedFunction = format === 'anthropic' ? getOpenAIFunction(toolChoice) : undefined;
  if (namedFunction) {
    return { type: 'tool', name: namedFunction.name };
  }

  // If not OpenAI format, pass through as-is (native provider format)
  if (!isOpenAIToolChoice(toolChoice)) {
    return toolChoice;
  }

  switch (format) {
    case 'openai':
      return toolChoice;
    case 'anthropic':
      return openaiToolChoiceToAnthropic(toolChoice);
    case 'bedrock':
      return openaiToolChoiceToBedrock(toolChoice);
    case 'google':
      return openaiToolChoiceToGoogle(toolChoice);
    default:
      return toolChoice;
  }
}

// ==================
// Tool Format Transformation
// ==================

/**
 * OpenAI tool format.
 * This is the canonical format for tool definitions. Use `transformToolsFormat`
 * to convert OpenAI-format tools to other provider formats (Anthropic, Bedrock, Google).
 */
export interface OpenAITool {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    /** Enables strict schema validation */
    strict?: boolean;
  };
}

/**
 * Anthropic tool format
 */
export interface AnthropicTool {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
  strict?: boolean;
}

/**
 * Bedrock Converse tool format
 */
export interface BedrockTool {
  toolSpec: {
    name: string;
    description?: string;
    inputSchema: {
      json: Record<string, unknown>;
    };
  };
}

/**
 * Google tool format (array of function declarations)
 */
export interface GoogleTool {
  functionDeclarations: Array<{
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  }>;
}

/**
 * Checks if an array contains OpenAI-format tools.
 * Returns true if the first tool has `type: 'function'` and `function.name`.
 */
export function isOpenAIToolArray(tools: unknown): tools is OpenAITool[] {
  if (!Array.isArray(tools) || tools.length === 0) {
    return false;
  }
  const first = tools[0];
  if (typeof first !== 'object' || first === null) {
    return false;
  }
  const candidate = first as Record<string, unknown>;
  return (
    candidate.type === 'function' &&
    typeof candidate.function === 'object' &&
    candidate.function !== null &&
    typeof (candidate.function as Record<string, unknown>).name === 'string'
  );
}

/**
 * Returns the function of an OpenAI function tool or tool choice. Chat Completions nests it under
 * `function`; the Responses API puts its fields at the top level.
 */
function getOpenAIFunction(value: unknown): OpenAITool['function'] | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.type !== 'function') {
    return undefined;
  }
  const fn =
    typeof candidate.function === 'object' && candidate.function !== null
      ? (candidate.function as Record<string, unknown>)
      : candidate;
  return typeof fn.name === 'string' ? (fn as unknown as OpenAITool['function']) : undefined;
}

/**
 * Transforms OpenAI function tools, in the Chat Completions or the Responses API shape, to Anthropic
 * format. Claude takes a mix of tool kinds, so any other tool passes through unchanged.
 */
export function openaiToolsToAnthropic<T>(tools: T[]): (T | AnthropicTool)[] {
  return tools.map((tool) => {
    const fn = getOpenAIFunction(tool);
    if (!fn) {
      return tool;
    }
    const strict = fn.strict === true;
    return {
      name: fn.name,
      ...(fn.description ? { description: fn.description } : {}),
      // Claude requires a strict tool's object schemas to be closed, the default one included.
      input_schema: fn.parameters || {
        type: 'object',
        properties: {},
        ...(strict ? { additionalProperties: false } : {}),
      },
      ...(strict ? { strict } : {}),
    };
  });
}

/**
 * Transforms OpenAI-format tools to Bedrock Converse format.
 */
export function openaiToolsToBedrock(tools: OpenAITool[]): BedrockTool[] {
  return tools.map((tool) => ({
    toolSpec: {
      name: tool.function.name,
      ...(tool.function.description ? { description: tool.function.description } : {}),
      inputSchema: {
        json: tool.function.parameters || { type: 'object', properties: {} },
      },
    },
  }));
}

/**
 * Sanitizes a schema for Google/Gemini compatibility.
 * - Converts type strings to uppercase (string → STRING)
 * - Removes unsupported properties (additionalProperties, $schema, default)
 * - Recursively processes nested schemas
 */
function sanitizeSchemaForGoogle(schema: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(schema)) {
    // Skip unsupported properties
    if (['additionalProperties', '$schema', 'default', '$id', '$ref'].includes(key)) {
      continue;
    }

    if (key === 'type' && typeof value === 'string') {
      // Convert type to uppercase
      result[key] = value.toUpperCase();
    } else if (key === 'properties' && typeof value === 'object' && value !== null) {
      // Recursively sanitize properties
      const sanitizedProps: Record<string, unknown> = {};
      for (const [propKey, propValue] of Object.entries(value as Record<string, unknown>)) {
        if (typeof propValue === 'object' && propValue !== null) {
          sanitizedProps[propKey] = sanitizeSchemaForGoogle(propValue as Record<string, unknown>);
        } else {
          sanitizedProps[propKey] = propValue;
        }
      }
      result[key] = sanitizedProps;
    } else if (key === 'items' && typeof value === 'object' && value !== null) {
      // Recursively sanitize array items
      result[key] = sanitizeSchemaForGoogle(value as Record<string, unknown>);
    } else {
      result[key] = value;
    }
  }

  return result;
}

/**
 * Transforms OpenAI-format tools to Google/Gemini format.
 */
export function openaiToolsToGoogle(tools: OpenAITool[]): GoogleTool[] {
  const functionDeclarations = tools.map((tool) => ({
    name: tool.function.name,
    ...(tool.function.description ? { description: tool.function.description } : {}),
    ...(tool.function.parameters
      ? { parameters: sanitizeSchemaForGoogle(tool.function.parameters) }
      : {}),
  }));
  return [{ functionDeclarations }];
}

/**
 * OpenAI history may contain either JSON-encoded or already-parsed tool arguments. Some
 * OpenAI-compatible servers send an empty string for a call that takes no arguments.
 */
export function parseToolCallArguments(args: unknown): Record<string, unknown> {
  let parsed: unknown = args === undefined ? {} : args;
  if (typeof args === 'string') {
    try {
      parsed = args.trim() === '' ? {} : JSON.parse(args);
    } catch {
      parsed = undefined;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Tool call arguments must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

export type ToolFormat = 'openai' | 'anthropic' | 'bedrock' | 'google';

/**
 * Transforms tools from OpenAI format to the specified provider format.
 * If the input is not in OpenAI format, it's returned as-is.
 */
export function transformTools(tools: unknown, format: ToolFormat): unknown {
  // Claude's conversion checks each tool, so it handles mixed lists.
  if (format === 'anthropic') {
    return Array.isArray(tools) ? openaiToolsToAnthropic(tools) : tools;
  }

  // If not OpenAI format, pass through as-is
  if (!isOpenAIToolArray(tools)) {
    return tools;
  }

  switch (format) {
    case 'openai':
      return tools; // Already in OpenAI format
    case 'bedrock':
      return openaiToolsToBedrock(tools);
    case 'google':
      return openaiToolsToGoogle(tools);
    default:
      return tools;
  }
}

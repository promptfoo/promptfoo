import { getEnvFloat, getEnvInt } from '../../envars';
import { flattenResponseTool } from '../openai/util';
import { normalizeResponsesInput } from '../responses/input';
import { getResponsesOutputText } from '../responses/stream';
import { getOpenAIChatOutputLimitFromEnv, parseChatPrompt } from '../shared';
import {
  GROK_REASONING_EFFORT_MODELS,
  GROK_REASONING_MODELS,
  getXAIRequestModel,
  getXAIRequestOption,
} from './chat';
import { isNativeXAIEndpoint, supportsXAIResponsesModel } from './routing';

import type { CallApiContextParams, ProviderOptions, ProviderResponse } from '../../types/index';

// Preserve the adapter that implements local callbacks, MCP and legacy search.
const chatOptions = [
  'search_parameters',
  'functions',
  'function_call',
  'functionToolCallbacks',
  'tool_resources',
  'seed',
  'n',
  'logprobs',
  'top_logprobs',
  'logit_bias',
  'audio',
  'modalities',
  'prediction',
  'stream_options',
  'messages',
  'showThinking',
  'organization',
];

export function canUseXAIResponses(
  modelName: string,
  { config = {} }: Pick<ProviderOptions, 'config' | 'env'> = {},
): boolean {
  return (
    supportsXAIResponsesModel(getXAIRequestModel(modelName, config)) &&
    isNativeXAIEndpoint(config.apiBaseUrl ?? 'https://api.x.ai/v1') &&
    !config.mcp?.enabled &&
    config.apiKeyRequired !== false &&
    config.passthrough?.response_format === undefined &&
    !chatOptions.some((key) => config[key] !== undefined || config.passthrough?.[key] !== undefined)
  );
}

export class XAIChatRequired extends Error {
  constructor() {
    super('This request requires Chat Completions. Use xai:chat:<model>.');
  }
}

export function getXAIInput(prompt: string, shorthand: boolean): string | unknown[] {
  let parsed;
  if (shorthand) {
    parsed = parseChatPrompt(prompt, prompt);
    if (
      Array.isArray(parsed) &&
      parsed.some(
        (item) =>
          item?.role &&
          (['tool', 'function'].includes(item.role) ||
            ['tool_calls', 'name', 'function_call', 'audio', 'refusal'].some((key) => key in item)),
      )
    ) {
      throw new XAIChatRequired();
    }
  } else {
    try {
      parsed = JSON.parse(prompt);
    } catch {
      return prompt;
    }
  }
  return Array.isArray(parsed) ? normalizeResponsesInput(parsed) : prompt;
}

function normalizeEffort(scope?: Record<string, unknown>) {
  if (scope && !('reasoning' in scope) && 'reasoning_effort' in scope) {
    return {
      ...scope,
      reasoning: scope.reasoning_effort == null ? null : { effort: scope.reasoning_effort },
    };
  }
  return scope;
}

function normalizeScope(scope?: Record<string, any>) {
  return scope?.passthrough
    ? { ...normalizeEffort(scope), passthrough: normalizeEffort(scope.passthrough) }
    : normalizeEffort(scope);
}

function getDefaultLimit(model: string, config: Record<string, any>) {
  if (
    model === 'grok-4.7' ||
    model === 'grok-build-0.1' ||
    model.startsWith('grok-code-fast') ||
    (config.passthrough?.model && GROK_REASONING_MODELS.includes(model))
  ) {
    return getOpenAIChatOutputLimitFromEnv();
  }
  return GROK_REASONING_MODELS.includes(model)
    ? getEnvInt('OPENAI_MAX_COMPLETION_TOKENS')
    : (getEnvInt('OPENAI_MAX_TOKENS') ?? (config.omitDefaults ? undefined : 1024));
}

/** Apply the Chat shorthand's existing defaults and resolve aliases across scoped overrides. */
export function applyXAIShorthandSettings(
  body: Record<string, any>,
  providerConfig: Record<string, any>,
  context?: CallApiContextParams,
) {
  const scopes = [context?.test?.options, context?.prompt?.config, providerConfig];
  const config = { ...providerConfig, ...context?.prompt?.config };
  if (!body.previous_response_id) {
    body.store ??= false;
  }
  body.temperature =
    config.passthrough?.temperature ??
    config.temperature ??
    getEnvFloat('OPENAI_TEMPERATURE') ??
    (config.omitDefaults ? undefined : 0);
  body.top_p ??= getEnvFloat('OPENAI_TOP_P');
  for (const key of [
    'metadata',
    'safety_identifier',
    'prompt_cache_key',
    'prompt_cache_retention',
    'prompt_cache_options',
  ]) {
    if (config[key] !== undefined && !(key in body)) {
      body[key] = config[key];
    }
  }
  const limit =
    getXAIRequestOption(['max_output_tokens', 'max_completion_tokens', 'max_tokens'], ...scopes) ??
    getDefaultLimit(body.model, config);
  if (limit === undefined) {
    delete body.max_output_tokens;
  } else {
    body.max_output_tokens = limit;
  }
  delete body.max_completion_tokens;
  delete body.max_tokens;
  delete body.reasoning_effort;
  const effortScopes = GROK_REASONING_EFFORT_MODELS.includes(body.model)
    ? scopes.map(normalizeScope)
    : scopes;
  body.reasoning = getXAIRequestOption('reasoning', ...effortScopes);
  if (Array.isArray(body.tools)) {
    body.tools = body.tools.map((tool: any) => {
      if (tool?.type === 'custom' && tool.custom) {
        throw new XAIChatRequired();
      }
      return tool?.type === 'function' && tool.function
        ? { strict: false, ...flattenResponseTool(tool) }
        : tool;
    });
  }
  if (body.tool_choice) {
    body.tool_choice = flattenResponseTool(body.tool_choice);
  }
}

/** Expose the function calls, finish reason, and guardrail flags that existing evals assert. */
export function applyXAIShorthandOutput(result: ProviderResponse, data: any) {
  const filtered = result.finishReason === 'content_filter';
  if (filtered) {
    result.isRefusal = true;
    result.output ||= 'Content filtered by provider';
    delete result.error;
  }
  if (result.error) {
    return;
  }
  result.guardrails = { flagged: !!result.isRefusal };
  const output = Array.isArray(data.output) ? data.output : [];
  const calls = output
    .filter((item: any) => item?.type === 'function_call')
    .map((item: any) => ({
      type: 'function',
      id: item.call_id,
      function: { name: item.name, arguments: item.arguments },
    }));
  if (data.status === 'completed') {
    result.finishReason = calls?.length ? 'tool_calls' : 'stop';
  }
  if (calls?.length && !result.isRefusal) {
    const content = getResponsesOutputText(data);
    result.output = content ? { role: 'assistant', content, tool_calls: calls } : calls;
  }
}

import { flattenResponseTool } from '../openai/util';
import { normalizeResponsesInput } from '../responses/input';
import {
  getOpenAIChatOutputLimitFromEnv,
  getOpenAIChatSamplingFromEnv,
  getOpenAICompletionTokenLimitFromEnv,
  getOpenAITokenLimitFromEnv,
  parseChatPrompt,
} from '../shared';
import {
  GROK_REASONING_EFFORT_MODELS,
  GROK_REASONING_MODELS,
  getXAIRequestModel,
  getXAIRequestOption,
  usesXAIChatLimitAliases,
} from './chat';
import { isNativeXAIEndpoint, supportsXAIResponsesModel } from './routing';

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

export function canUseXAIResponses(modelName: string, config: Record<string, any>): boolean {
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

function getOutputLimit(
  model: string,
  config: Record<string, any>,
  scopes: (object | undefined)[],
) {
  if (usesXAIChatLimitAliases(model, config)) {
    return (
      getXAIRequestOption(
        ['max_output_tokens', 'max_completion_tokens', 'max_tokens'],
        ...scopes,
      ) ?? getOpenAIChatOutputLimitFromEnv()
    );
  }
  // Older models selected a single Chat limit based on reasoning support.
  const reasoning = GROK_REASONING_MODELS.includes(model);
  const primary = reasoning ? 'max_completion_tokens' : 'max_tokens';
  const fallback = reasoning ? 'max_tokens' : 'max_completion_tokens';
  const configured =
    getXAIRequestOption(['max_output_tokens', primary], ...scopes) ??
    getXAIRequestOption(fallback, ...scopes);
  if (configured != null) {
    return configured;
  }
  return reasoning
    ? getOpenAICompletionTokenLimitFromEnv()
    : (getOpenAITokenLimitFromEnv() ?? (config.omitDefaults ? undefined : 1024));
}

/** Apply the Chat shorthand's existing defaults and resolve aliases across scoped overrides. */
export function applyXAIShorthandSettings(
  body: Record<string, any>,
  providerConfig: Record<string, any>,
  promptConfig?: Record<string, any>,
  testOptions?: object,
) {
  const scopes = [testOptions, promptConfig, providerConfig];
  const config = { ...providerConfig, ...promptConfig };
  const sampling = getOpenAIChatSamplingFromEnv();
  if (!body.previous_response_id) {
    body.store ??= false;
  }
  body.temperature =
    config.passthrough?.temperature ??
    config.temperature ??
    sampling.temperature ??
    (config.omitDefaults ? undefined : 0);
  body.top_p ??= sampling.top_p;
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
  const limit = getOutputLimit(body.model, config, scopes);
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

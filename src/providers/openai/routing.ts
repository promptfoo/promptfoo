/** GPT models whose shorthand already selects Responses on every host, including gateways. */
export function shouldDefaultToOpenAiResponses(modelName: string): boolean {
  // Some compatible gateways spell the legacy GPT-3.5 family as GPT-35.
  if (/^gpt-35(?:-|$)/.test(modelName)) {
    return false;
  }
  const version = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/.exec(modelName);
  if (!version) {
    return false;
  }
  const major = Number(version[1]);
  const minor = Number(version[2] ?? 0);
  return major > 5 || (major === 5 && minor >= 6);
}

/** Settings that need the Chat adapter to retain their behavior. */
export const sharedChatOnlyOptions = [
  'functions',
  'function_call',
  'functionToolCallbacks',
  'tool_resources',
  'showThinking',
  'seed',
  'audio',
  'modalities',
  'n',
  'logit_bias',
  'logprobs',
  'prediction',
  'stream_options',
  'messages',
];

const chatOnlyOptions = [
  ...sharedChatOnlyOptions,
  'stop',
  'frequency_penalty',
  'presence_penalty',
  'web_search_options',
];

// These fields have translations in provider config, but passthrough is the raw API body.
const chatOnlyPassthrough = [
  ...chatOnlyOptions,
  'response_format',
  'reasoning_effort',
  'verbosity',
];

export const OPENAI_SHORTHAND_TOKEN_LIMIT_FIELDS = [
  'max_output_tokens',
  'max_completion_tokens',
  'max_tokens',
] as const;

export class OpenAiChatOnlyRequestError extends Error {
  constructor() {
    super('This request requires Chat Completions. Use openai:chat:<model>.');
  }
}

export function resolveShorthandOutputLimit(provider?: object, prompt?: object, fallback?: number) {
  for (const config of [prompt, provider]) {
    if (!config) {
      continue;
    }
    const fields = config as Record<string, unknown>;
    const passthrough = fields.passthrough as Record<string, unknown> | undefined;
    for (const key of OPENAI_SHORTHAND_TOKEN_LIMIT_FIELDS) {
      const value = passthrough?.[key] === undefined ? fields[key] : passthrough[key];
      if (value !== undefined) {
        return value;
      }
    }
  }
  if (isOpenAiShortOutputLimit(fallback)) {
    throw new OpenAiChatOnlyRequestError();
  }
  return fallback;
}

/** Responses requires at least 16 output tokens. Chat allows shorter answers. */
function isOpenAiShortOutputLimit(limit: unknown): boolean {
  return typeof limit === 'number' && limit < 16;
}

export function requiresOpenAiChat(config?: object, modelName?: string): boolean {
  const fields = config as Record<string, unknown> | undefined;
  const passthrough = fields?.passthrough as Record<string, unknown> | undefined;
  const model = passthrough?.model ?? modelName;
  const mcp = fields?.mcp as { enabled?: boolean } | undefined;
  return (
    (typeof model === 'string' && /^(?:ft:)?(?:gpt-audio|gpt-5-search-api)(?:-|:|$)/.test(model)) ||
    Boolean(mcp?.enabled) ||
    chatOnlyOptions.some((name) => fields?.[name] !== undefined) ||
    chatOnlyPassthrough.some((name) => passthrough?.[name] !== undefined) ||
    isOpenAiShortOutputLimit(resolveShorthandOutputLimit(config))
  );
}

import type {
  OpenAiChatConfigInput,
  OpenAiResponsesConfigInput,
} from '../../contracts/providerConfig/openai';
import type { VarValue } from '../../types/shared';
import type { MCPConfig } from '../mcp/types';
import type {
  AssistantFunctionCallback,
  OpenAiCompletionOptions,
  OpenAiSharedOptions,
} from './types';

const shorthandTokenFields = ['max_output_tokens', 'max_completion_tokens', 'max_tokens'] as const;

export function clearShorthandOutputLimits(fields: Record<string, unknown>) {
  for (const field of shorthandTokenFields) {
    delete fields[field];
  }
}

/** Resolve aliases within each scope before applying the per-prompt override. */
export function resolveShorthandOutputLimit(provider?: object, prompt?: object, fallback?: number) {
  let passthroughReplaced = false;
  for (const config of [prompt, provider]) {
    if (!config) {
      continue;
    }
    const fields = config as Record<string, unknown>;
    const passthrough = passthroughReplaced
      ? undefined
      : (fields.passthrough as Record<string, unknown> | undefined);
    passthroughReplaced = Object.hasOwn(fields, 'passthrough');
    for (const key of shorthandTokenFields) {
      const value = passthrough?.[key] === undefined ? fields[key] : passthrough[key];
      if (value !== undefined) {
        return value;
      }
    }
  }
  return fallback;
}

/** Values rendered by renderVarsInObject at request time, with that test's variables. */
export type OpenAiRuntimeValue<T> =
  | (T extends readonly (infer V)[]
      ? OpenAiRuntimeValue<V>[]
      : T extends object
        ? { [K in keyof T]: OpenAiRuntimeValue<T[K]> }
        : T)
  | ((context: { vars: Record<string, VarValue> }) => T | undefined);

type RuntimeFields<T extends { reasoning?: unknown; reasoning_effort?: unknown }> = {
  reasoning?: OpenAiRuntimeValue<T['reasoning']>;
  reasoning_effort?: OpenAiRuntimeValue<T['reasoning_effort']>;
  /** Compatible APIs and in-process templates may add non-JSON values here. */
  passthrough?: object;
  functionToolCallbacks?: Record<string, AssistantFunctionCallback | string>;
};

/** Chat authoring fields plus the explicitly supported in-process extensions. */
export type OpenAiChatConfig = Omit<
  OpenAiChatConfigInput,
  | keyof RuntimeFields<OpenAiChatConfigInput>
  | 'mcp'
  | 'tools'
  | 'functions'
  | 'tool_choice'
  | 'response_format'
> &
  RuntimeFields<OpenAiChatConfigInput> & {
    mcp?: MCPConfig;
    functions?: OpenAiChatConfigInput['functions'] | OpenAiCompletionOptions['functions'];
    // Older compatible adapters also supply tools using these historical shapes.
    tools?: OpenAiChatConfigInput['tools'] | OpenAiCompletionOptions['tools'];
    tool_choice?: OpenAiChatConfigInput['tool_choice'] | OpenAiCompletionOptions['tool_choice'];
    response_format?:
      | OpenAiChatConfigInput['response_format']
      | OpenAiCompletionOptions['response_format'];
    parallel_tool_calls?: boolean | null;
  };

/** Responses authoring fields, independent of Chat-only settings. */
export type OpenAiResponsesConfig = Omit<
  OpenAiResponsesConfigInput,
  | keyof RuntimeFields<OpenAiResponsesConfigInput>
  | 'tools'
  | 'parallel_tool_calls'
  | 'tool_choice'
  | 'response_format'
> &
  RuntimeFields<OpenAiResponsesConfigInput> & {
    /** @deprecated Supported on routes migrated from Chat. Use max_output_tokens. */
    max_completion_tokens?: number;
    /** @deprecated Supported on routes migrated from Chat and compatible adapters. */
    max_tokens?: number;
    tools?: OpenAiResponsesConfigInput['tools'] | OpenAiCompletionOptions['tools'];
    tool_choice?:
      | OpenAiResponsesConfigInput['tool_choice']
      | OpenAiCompletionOptions['tool_choice'];
    response_format?:
      | OpenAiResponsesConfigInput['response_format']
      | OpenAiCompletionOptions['response_format'];
    parallel_tool_calls?: boolean | null;
  };

/** Billing hooks consume rates and routing, not unresolved endpoint authoring fields. */
export type OpenAiBillingConfig = OpenAiSharedOptions & {
  backgroundCompletionWindow?: string;
  passthrough?: object;
  service_tier?: string | null;
};

/** Wire requests retain compatible-provider fields; reasoning is prepared separately. */
export type OpenAiRequestBody<T> = Omit<
  T,
  'reasoning' | 'reasoning_effort' | 'max_tokens' | 'max_completion_tokens' | 'max_output_tokens'
> &
  Record<string, unknown> & {
    reasoning?: Record<string, unknown>;
    reasoning_effort?: unknown;
    max_tokens?: unknown;
    max_completion_tokens?: unknown;
    max_output_tokens?: unknown;
  };

export { shorthandTokenFields as OPENAI_SHORTHAND_TOKEN_LIMIT_FIELDS };

import cliState from '../../cliState';
import { getEnvString } from '../../envars';
import { AnthropicMessagesProvider } from './messages';
import type Anthropic from '@anthropic-ai/sdk';

import type { EnvOverrides } from '../../types/env';
import type {
  CallApiContextParams,
  CallApiOptionsParams,
  DefaultProviders,
  ProviderResponse,
} from '../../types/index';

// Must support the rubric grader's forced tool_choice.
export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5';

type AnthropicProviders = Pick<
  DefaultProviders,
  | 'gradingJsonProvider'
  | 'gradingProvider'
  | 'llmRubricProvider'
  | 'suggestionsProvider'
  | 'synthesizeProvider'
  | 'webSearchProvider'
>;

// A scope owns at most one bundle. Weak ownership allows its clients and ephemeral
// response caches to be collected after the invocation, without credential fingerprints.
const scopedProviders = new WeakMap<object, { env: EnvOverrides; providers: AnthropicProviders }>();

// LLM Rubric Provider
export class AnthropicLlmRubricProvider extends AnthropicMessagesProvider {
  constructor(
    modelName: string,
    options: { env?: EnvOverrides; config?: Record<string, any> } = {},
  ) {
    const { env, config = {} } = options;
    super(modelName, {
      env,
      config: {
        tool_choice: { type: 'tool', name: 'grade_output' },
        tools: [
          {
            name: 'grade_output',
            description: 'Grade the given output based on specific criteria',
            input_schema: {
              type: 'object',
              properties: {
                pass: {
                  type: 'boolean',
                  description: 'Whether the output passes the criteria',
                },
                score: {
                  type: 'number',
                  description: 'The score assigned to the output',
                },
                reason: {
                  type: 'string',
                  description: 'The reason for the given grade',
                },
              },
              required: ['pass', 'score', 'reason'],
            },
          },
        ],
        ...config,
        // Keep the tool-use JSON parseable even if the caller enables thinking display.
        showThinking: false,
      },
    });
  }

  // Only the actual forced call can finish this grade. Text may imitate its JSON.
  protected override binaryRubricOutput(message: Anthropic.Messages.Message): string {
    const blocks = message.content.filter(
      (block) => block.type !== 'thinking' && block.type !== 'redacted_thinking',
    );
    const [call] = blocks;
    return message.stop_reason === 'tool_use' &&
      blocks.length === 1 &&
      call.type === 'tool_use' &&
      call.name === 'grade_output'
      ? JSON.stringify(call)
      : '';
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    // Keep the grader's own tool and header configuration while linking its trace.
    const graderContext = context && {
      ...context,
      prompt: { ...context.prompt, config: undefined },
    };
    // Every return keeps the grading call's usage, cost, and other response metadata.
    const result = await super.callApi(prompt, graderContext, options);
    if (result.error) {
      return result;
    }
    if (result.isRefusal) {
      return { ...result, error: result.guardrails?.reason };
    }
    if (typeof result.output !== 'string') {
      return {
        ...result,
        error: `Anthropic LLM rubric grader - malformed non-string output\n\n${JSON.stringify(result.output)}`,
      };
    }
    try {
      const { input } = JSON.parse(result.output) as {
        type: 'tool_use';
        id: string;
        name: 'grade_output';
        input?: Partial<{ pass: boolean; score: number; reason: string }>;
      };
      // A max_tokens cutoff can return a partial call such as `{ pass: true }`.
      if (
        typeof input?.pass !== 'boolean' ||
        typeof input.score !== 'number' ||
        typeof input.reason !== 'string'
      ) {
        return {
          ...result,
          error: `Anthropic LLM rubric grader - incomplete grade_output call\n\n${result.output}`,
        };
      }
      // This adapter consumes the forced grade_output call as the final verdict.
      return {
        ...result,
        output: input,
        ...(context?.binaryRubric &&
          result.finishReason === 'tool_calls' && { finishReason: 'stop' }),
      };
    } catch (err) {
      return {
        ...result,
        error: `Anthropic LLM rubric grader - invalid JSON: ${err}\n\n${result.output}`,
      };
    }
  }
}

/** Create default Anthropic providers for the active environment scope. */
export function getAnthropicProviders(env?: EnvOverrides): AnthropicProviders {
  // Resolve every construction input before reuse, including partial explicit maps.
  // Preserve explicit empty credentials and headers when capturing the client inputs.
  const resolvedEnv = {
    ...env,
    ANTHROPIC_API_KEY: env?.ANTHROPIC_API_KEY ?? getEnvString('ANTHROPIC_API_KEY'),
    ANTHROPIC_BASE_URL: env?.ANTHROPIC_BASE_URL ?? getEnvString('ANTHROPIC_BASE_URL'),
    ANTHROPIC_OPEN_TELEMETRY_PROPAGATION:
      env?.ANTHROPIC_OPEN_TELEMETRY_PROPAGATION ??
      getEnvString('ANTHROPIC_OPEN_TELEMETRY_PROPAGATION'),
    ANTHROPIC_CUSTOM_HEADERS:
      env?.ANTHROPIC_CUSTOM_HEADERS ?? getEnvString('ANTHROPIC_CUSTOM_HEADERS'),
  };
  const scope = cliState.envScope;
  const cached = scope ? scopedProviders.get(scope) : undefined;
  if (
    cached &&
    Object.keys(cached.env).length === Object.keys(resolvedEnv).length &&
    Object.entries(resolvedEnv).every(([key, value]) => cached.env[key] === value)
  ) {
    return cached.providers;
  }
  const gradingProvider = new AnthropicMessagesProvider(DEFAULT_ANTHROPIC_MODEL, {
    env: resolvedEnv,
  });
  const llmRubricProvider = new AnthropicLlmRubricProvider(DEFAULT_ANTHROPIC_MODEL, {
    env: resolvedEnv,
  });
  const webSearchProvider = new AnthropicMessagesProvider(DEFAULT_ANTHROPIC_MODEL, {
    env: resolvedEnv,
    config: {
      tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 5 }],
    },
  });

  const providers = {
    gradingJsonProvider: gradingProvider,
    gradingProvider,
    llmRubricProvider,
    suggestionsProvider: gradingProvider,
    synthesizeProvider: gradingProvider,
    webSearchProvider,
  };
  if (scope) {
    scopedProviders.set(scope, { env: resolvedEnv, providers });
  }
  return providers;
}

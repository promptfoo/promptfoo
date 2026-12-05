import cliState from '../../cliState';
import { getEnvString } from '../../envars';
import { AnthropicMessagesProvider } from './messages';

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
        showThinking: false,
      },
    });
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
    return super.callApi(prompt, graderContext, options);
  }

  protected override buildMessageResponse(
    ...args: Parameters<AnthropicMessagesProvider['buildMessageResponse']>
  ): ProviderResponse {
    const result = super.buildMessageResponse(...args);
    if (result.isRefusal) {
      return {
        ...result,
        error: result.guardrails?.reason ?? 'Anthropic refused to grade the output',
      };
    }

    const [message] = args;
    const calls = message.content.filter((block) => block.type === 'tool_use');
    if (calls.length !== 1 || calls[0].name !== 'grade_output' || !calls[0].input) {
      return { ...result, error: 'Anthropic LLM rubric grader expected a grade_output tool call' };
    }
    return { ...result, output: calls[0].input };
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

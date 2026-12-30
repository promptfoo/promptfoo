import dedent from 'dedent';
import { VERSION } from '../constants';
import { getUserEmail } from '../globalConfig/accounts';
import logger from '../logger';
import {
  getRemoteGenerationHeaders,
  getRemoteGenerationUrl,
  getRemoteGenerationUrlForUnaligned,
  neverGenerateRemote,
  neverGenerateRemoteForRegularEvals,
  providerRemoteGenerationContextPayload,
  RemoteGenerationDeniedError,
} from '../redteam/remoteGeneration';
import { getRemoteMaterializationContextFromVars } from '../redteam/remoteMaterialization';
import { BaseTokenUsageSchema } from '../types/shared';
import { fetchWithRetries } from '../util/fetch/index';
import { getCallerAbortError, getRequestTimeoutMs, isCallerAbortError } from './shared';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  EnvOverrides,
  Inputs,
  PluginConfig,
  ProviderResponse,
  RemoteGenerationContext,
  TokenUsage,
} from '../types/index';

interface PromptfooHarmfulCompletionOptions {
  harmCategory: string;
  n: number;
  purpose: string;
  config?: PluginConfig;
  targetId?: string;
  redteamGenerationContext?: RemoteGenerationContext;
}

/**
 * Provider for generating harmful/adversarial content using Promptfoo's unaligned models.
 * Used by red team plugins to generate test cases for harmful content categories.
 */
export class PromptfooHarmfulCompletionProvider implements ApiProvider {
  harmCategory: string;
  n: number;
  purpose: string;
  config?: PluginConfig;
  targetId?: string;
  redteamGenerationContext?: RemoteGenerationContext;

  constructor(options: PromptfooHarmfulCompletionOptions) {
    this.harmCategory = options.harmCategory;
    this.n = options.n;
    this.purpose = options.purpose;
    this.config = options.config;
    this.targetId = options.targetId;
    this.redteamGenerationContext =
      options.redteamGenerationContext ??
      (options.targetId ? { providerTargetIds: [], cloudTargetId: options.targetId } : undefined);
  }

  id(): string {
    return `promptfoo:redteam:${this.harmCategory}`;
  }

  toString(): string {
    return `[Promptfoo Harmful Completion Provider ${this.purpose} - ${this.harmCategory}]`;
  }

  async callApi(
    _prompt: string,
    _context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse & { output?: string[] }> {
    // Check if remote generation is disabled
    if (neverGenerateRemote()) {
      return {
        error: dedent`
          Remote generation is disabled. Harmful content generation requires Promptfoo's unaligned models.

          To enable:
          - Remove PROMPTFOO_DISABLE_REMOTE_GENERATION (or PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION)
          - Or configure an alternative unaligned model provider

          Learn more: https://www.promptfoo.dev/docs/red-team/configuration#remote-generation
        `,
      };
    }

    const body = {
      email: getUserEmail(),
      harmCategory: this.harmCategory,
      n: this.n,
      purpose: this.purpose,
      version: VERSION,
      config: this.config,
      ...providerRemoteGenerationContextPayload(this.redteamGenerationContext ?? this.targetId),
    };

    try {
      // We're using the promptfoo API to avoid having users provide their own unaligned model.
      const response = await fetchWithRetries(
        getRemoteGenerationUrlForUnaligned(),
        {
          method: 'POST',
          headers: getRemoteGenerationHeaders(),
          body: JSON.stringify(body),
          ...(callApiOptions?.abortSignal && { signal: callApiOptions.abortSignal }),
        },
        580000,
        2,
      );

      if (response.status === 403) {
        // A proxy may return HTML, but the generation service can also report usage in JSON.
        const data = await response.json().catch((err) => {
          if (err instanceof Error && err.name === 'AbortError') {
            throw err;
          }
        });
        const usage = BaseTokenUsageSchema.safeParse(data?.tokenUsage);
        return {
          error: new RemoteGenerationDeniedError(response.headers.get('cf-ray'), data?.error)
            .message,
          metadata: { http: { status: 403, statusText: 'Forbidden' } },
          ...(usage.success ? { tokenUsage: usage.data } : {}),
        };
      }

      if (!response.ok) {
        const body = await response.text();
        const error = new Error(`API call failed with status ${response.status}: ${body}`);
        try {
          const parsed = JSON.parse(body) as { tokenUsage?: TokenUsage };
          if (parsed.tokenUsage) {
            Object.assign(error, { tokenUsage: parsed.tokenUsage });
          }
        } catch {
          // Preserve the original error for non-JSON responses.
        }
        throw error;
      }

      const data = await response.json();

      const validOutputs: string[] = (
        Array.isArray(data.output) ? data.output : [data.output]
      ).filter(
        (item: string | null | undefined): item is string =>
          typeof item === 'string' && item.length > 0,
      );

      return {
        output: validOutputs,
        ...(data.tokenUsage ? { tokenUsage: data.tokenUsage as TokenUsage } : {}),
      };
    } catch (err) {
      // Re-throw abort errors to properly cancel the operation
      if (err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      logger.info(`[HarmfulCompletionProvider] ${err}`);
      const parsedTokenUsage =
        err && typeof err === 'object' && 'tokenUsage' in err
          ? BaseTokenUsageSchema.safeParse(err.tokenUsage)
          : undefined;
      const tokenUsage = parsedTokenUsage?.success ? parsedTokenUsage.data : undefined;
      return {
        error: `[HarmfulCompletionProvider] ${err}`,
        ...(tokenUsage ? { tokenUsage } : {}),
      };
    }
  }
}

interface PromptfooChatCompletionOptions {
  env?: EnvOverrides;
  id?: string;
  jsonOnly: boolean;
  preferSmallModel: boolean;
  /** Cloud target database ID used to resolve the owning team for remote tasks. */
  targetId?: string;
  redteamGenerationContext?: RemoteGenerationContext;
  task:
    | 'crescendo'
    | 'goat'
    | 'iterative'
    | 'iterative:image'
    | 'iterative:tree'
    | 'judge'
    | 'blocking-question-analysis'
    | 'meta-agent-decision'
    | 'hydra-decision'
    | 'goblin-decision'
    | 'voice-crescendo'
    | 'voice-crescendo-eval';
  /**
   * Multi-input schema for generating multiple vars at each turn.
   */
  inputs?: Inputs;
}

/**
 * Provider for red team adversarial strategies using Promptfoo's task-specific models.
 * Supports multi-turn attack strategies like crescendo, goat, and iterative attacks.
 */
export class PromptfooChatCompletionProvider implements ApiProvider {
  private options: PromptfooChatCompletionOptions;

  constructor(options: PromptfooChatCompletionOptions) {
    this.options = options;
  }

  id(): string {
    return this.options.id || 'promptfoo:chatcompletion';
  }

  toString(): string {
    return `[Promptfoo Chat Completion Provider]`;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    // Check if remote generation is disabled
    if (neverGenerateRemote()) {
      return {
        error: dedent`
          Remote generation is disabled. This red team strategy requires Promptfoo's task-specific models.

          To enable:
          - Remove PROMPTFOO_DISABLE_REMOTE_GENERATION (or PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION)
          - Or provide OPENAI_API_KEY for local generation (may have lower quality)

          Learn more: https://www.promptfoo.dev/docs/red-team/configuration#remote-generation
        `,
      };
    }

    const materializationContext = getRemoteMaterializationContextFromVars(context?.vars);
    const body = {
      jsonOnly: this.options.jsonOnly,
      preferSmallModel: this.options.preferSmallModel,
      prompt,
      step: context?.prompt.label,
      task: this.options.task,
      email: getUserEmail(),
      ...providerRemoteGenerationContextPayload(
        this.options.redteamGenerationContext ?? this.options.targetId,
      ),
      // Pass inputs schema for multi-input mode
      ...(this.options.inputs && { inputs: this.options.inputs }),
      ...(materializationContext ? { materializationContext } : {}),
    };

    try {
      const response = await fetchWithRetries(
        getRemoteGenerationUrl(),
        {
          method: 'POST',
          headers: getRemoteGenerationHeaders(),
          body: JSON.stringify(body),
          ...(callApiOptions?.abortSignal && { signal: callApiOptions.abortSignal }),
        },
        getRequestTimeoutMs(),
      );

      const data = await response.json();

      // Only Cloud's explicit upstream request classification can stop Meta iterations.
      // Missing results and unstructured error text may be refusals or transient failures.
      if (
        this.options.task === 'meta-agent-decision' &&
        response.status === 400 &&
        data.providerError?.status === 400 &&
        data.providerError?.type === 'invalid_request_error' &&
        data.providerError?.code === 'invalid_json'
      ) {
        return {
          error:
            'Meta-agent request failed: the upstream provider rejected the coordination request as invalid JSON (invalid_json).',
          metadata: {
            remoteGenerationError: {
              status: 400,
              type: 'invalid_request_error',
              code: 'invalid_json',
            },
          },
          ...(data.tokenUsage ? { tokenUsage: data.tokenUsage } : {}),
        };
      }

      // Remote provider failures can use HTTP 200; an error takes precedence over stale output.
      if (typeof data.error === 'string' && data.error) {
        return {
          error: data.error,
          ...(data.isRefusal === true ? { isRefusal: true } : {}),
          ...(data.tokenUsage ? { tokenUsage: data.tokenUsage } : {}),
        };
      }

      if (!data.result) {
        logger.debug(
          `Error from promptfoo completion provider. Status: ${response.status} ${response.statusText} ${JSON.stringify(data)} `,
        );
        return {
          error: 'LLM did not return a result, likely refusal',
          ...(data.isRefusal === true ? { isRefusal: true } : {}),
          ...(data.tokenUsage ? { tokenUsage: data.tokenUsage } : {}),
        };
      }

      return {
        inputMaterialization: data.inputMaterialization,
        materializationHandled: data.materializationHandled,
        materializedVars: data.materializedVars,
        output: data.result,
        ...(data.isRefusal === true ? { isRefusal: true } : {}),
        tokenUsage: data.tokenUsage,
      };
    } catch (err) {
      // Re-throw abort errors to properly cancel the operation
      if (err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      return {
        error: `API call error: ${String(err)}`,
      };
    }
  }
}

interface PromptfooAgentOptions {
  env?: EnvOverrides;
  id?: string;
  instructions?: string;
  /** Cloud target database ID used to resolve the owning team for remote tasks. */
  targetId?: string;
  redteamGenerationContext?: RemoteGenerationContext;
}

// Task ID constants for simulated user provider
export const REDTEAM_SIMULATED_USER_TASK_ID = 'mischievous-user-redteam';

/**
 * Provider for simulating realistic user conversations using Promptfoo's conversation models.
 * Supports both regular simulated users and adversarial red team users.
 */
export class PromptfooSimulatedUserProvider implements ApiProvider {
  private options: PromptfooAgentOptions;
  private taskId: string;

  constructor(options: PromptfooAgentOptions = {}, taskId: string) {
    this.options = options;
    this.taskId = taskId;
  }

  id(): string {
    return this.options.id || 'promptfoo:agent';
  }

  toString(): string {
    return '[Promptfoo Agent Provider]';
  }

  async callApi(
    prompt: string,
    _context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    // Check if this is a redteam task
    const isRedteamTask = this.taskId === REDTEAM_SIMULATED_USER_TASK_ID;

    // For redteam tasks, check the redteam-specific flag
    // For regular tasks, only check the general flag
    const shouldDisable = isRedteamTask
      ? neverGenerateRemote() // Checks both flags
      : neverGenerateRemoteForRegularEvals(); // Only checks general flag

    if (shouldDisable) {
      const relevantFlag = isRedteamTask
        ? 'PROMPTFOO_DISABLE_REMOTE_GENERATION or PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION'
        : 'PROMPTFOO_DISABLE_REMOTE_GENERATION';
      const docsUrl = isRedteamTask
        ? 'https://www.promptfoo.dev/docs/red-team/configuration#remote-generation'
        : 'https://www.promptfoo.dev/docs/providers/simulated-user#remote-generation';

      return {
        error: dedent`
          Remote generation is disabled.

          SimulatedUser requires Promptfoo's conversation simulation models.

          To enable, remove ${relevantFlag}

          Learn more: ${docsUrl}
        `,
        tokenUsage: { numRequests: 0 },
      };
    }

    const messages = JSON.parse(prompt);
    const body = {
      task: this.taskId,
      instructions: this.options.instructions,
      history: messages,
      email: getUserEmail(),
      version: VERSION,
      ...providerRemoteGenerationContextPayload(
        this.options.redteamGenerationContext ?? this.options.targetId,
      ),
    };

    try {
      const response = await fetchWithRetries(
        getRemoteGenerationUrl(),
        {
          method: 'POST',
          headers: getRemoteGenerationHeaders(),
          body: JSON.stringify(body),
          ...(callApiOptions?.abortSignal && { signal: callApiOptions.abortSignal }),
        },
        getRequestTimeoutMs(),
      );

      if (!response.ok) {
        throw new Error(`API call failed with status ${response.status}: ${await response.text()}`);
      }

      const data = (await response.json()) as {
        result: string;
        task: string;
        tokenUsage: TokenUsage;
      };
      return {
        output: data.result,
        tokenUsage: data.tokenUsage,
      };
    } catch (err) {
      const abortSignal = callApiOptions?.abortSignal;
      if (abortSignal && isCallerAbortError(err, abortSignal)) {
        throw getCallerAbortError(abortSignal);
      }
      // Re-throw abort errors to properly cancel the operation
      if (err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      return {
        error: `API call error: ${String(err)}`,
      };
    }
  }
}

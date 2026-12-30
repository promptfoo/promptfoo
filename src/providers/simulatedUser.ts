import logger, { isDebugEnabled } from '../logger';
import { getSessionId } from '../redteam/util';
import {
  getProviderCallExecutionContext,
  type TargetResponseMetadata,
  withProviderCallExecutionContext,
  withTargetProviderCall,
} from '../scheduler/providerCallExecutionContext';
import { maybeLoadConfigFromExternalFile } from '../util/file';
import invariant from '../util/invariant';
import { safeJsonStringify } from '../util/json';
import { getNunjucksEngine } from '../util/templates';
import { sleep, sleepWithAbort } from '../util/time';
import {
  accumulateResponseTokenUsage,
  accumulateTokenUsage,
  createEmptyTokenUsage,
} from '../util/tokenUsageUtils';
import { PromptfooSimulatedUserProvider } from './promptfoo';
import { getCallerAbortError, isCallerAbortError } from './shared';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
  RemoteGenerationContext,
  TokenUsage,
} from '../types/index';

export type Message = {
  role: 'user' | 'assistant' | 'system';
  content: string;
};

function providerOutputToString(output: unknown): string {
  if (output == null) {
    return '';
  }
  if (typeof output === 'string') {
    return output;
  }
  return safeJsonStringify(output) ?? String(output);
}

type AgentProviderOptions = ProviderOptions & {
  config?: {
    userProvider?: ProviderOptions;
    instructions?: string;
    maxTurns?: number;
    stateful?: boolean;
    /**
     * Pre-defined conversation history to start from.
     * Can be an array of Message objects or a file:// path to JSON/YAML.
     * Useful for testing specific conversation states or reproducing bugs.
     */
    initialMessages?: Message[] | string;
    /** Cloud target database ID used to resolve target-owned redteam task context. */
    targetId?: string;
    redteamGenerationContext?: RemoteGenerationContext;
  };
};

/**
 * TODO(Will): Ideally this class is an Abstract Base Class that's implemented by the
 * Redteam and Non-Redteam SimulatedUser Providers. Address this in a follow-up PR.
 */
export class SimulatedUser implements ApiProvider {
  readonly orchestratesTargetTurns = true;
  private readonly identifier: string;
  private readonly maxTurns: number;
  private readonly rawInstructions: string;
  private readonly redteamGenerationContext?: RemoteGenerationContext;
  private readonly stateful: boolean;
  private readonly configInitialMessages?: Message[] | string;

  /**
   * Because the SimulatedUser is inherited by the RedteamMischievousUserProvider, and different
   * Cloud tasks are used for each, the taskId needs to be explicitly defined/scoped.
   */
  readonly taskId: string = 'tau';

  constructor({ id, label, config }: AgentProviderOptions) {
    this.identifier = id ?? label ?? 'agent-provider';
    this.maxTurns = config.maxTurns ?? 10;
    this.rawInstructions = config.instructions || '{{instructions}}';
    this.redteamGenerationContext =
      config.redteamGenerationContext ??
      (config.targetId ? { providerTargetIds: [], cloudTargetId: config.targetId } : undefined);
    this.stateful = config.stateful ?? false;
    this.configInitialMessages = config.initialMessages;
  }

  id() {
    return this.identifier;
  }

  /**
   * Validates that a message has the required structure.
   */
  private isValidMessage(msg: any): msg is Message {
    return (
      msg &&
      typeof msg === 'object' &&
      typeof msg.content === 'string' &&
      (msg.role === 'user' || msg.role === 'assistant' || msg.role === 'system')
    );
  }

  /**
   * Safely renders a Nunjucks template string, falling back to the original value on error.
   */
  private renderTemplate(template: unknown, vars: Record<string, any> | undefined): unknown {
    if (typeof template !== 'string') {
      return template;
    }

    try {
      return getNunjucksEngine().renderString(template, vars || {});
    } catch (err) {
      logger.warn(
        `[SimulatedUser] Failed to render template: ${template.substring(0, 100)}. Error: ${err instanceof Error ? err.message : err}`,
      );
      return template;
    }
  }

  /**
   * Validates and filters an array of messages, logging warnings for invalid entries.
   */
  private validateMessages(messages: any[]): Message[] {
    const validMessages: Message[] = [];
    for (let i = 0; i < messages.length; i++) {
      if (this.isValidMessage(messages[i])) {
        validMessages.push(messages[i]);
      } else {
        logger.warn(
          `[SimulatedUser] Invalid message at index ${i}, skipping. Expected {role: 'user'|'assistant'|'system', content: string}, got: ${JSON.stringify(messages[i]).substring(0, 100)}`,
        );
      }
    }
    return validMessages;
  }

  /**
   * Resolves initial messages from either an array or a file:// path.
   * Supports loading messages from JSON and YAML files.
   */
  private resolveInitialMessages(initialMessages: Message[] | string | undefined): Message[] {
    if (!initialMessages) {
      return [];
    }

    // If it's already an array, return it (validation happens after templating)
    if (Array.isArray(initialMessages)) {
      return initialMessages;
    }

    // If it's a string, handle different cases
    if (typeof initialMessages === 'string') {
      if (initialMessages.trim() === '') {
        return [];
      }

      // Case 1: file:// reference (JSON/YAML)
      if (initialMessages.startsWith('file://')) {
        try {
          const resolved = maybeLoadConfigFromExternalFile(initialMessages);
          if (Array.isArray(resolved)) {
            return resolved;
          }
          logger.warn(
            `[SimulatedUser] Expected array of messages from file, got: ${typeof resolved}. Value: ${JSON.stringify(resolved).substring(0, 200)}`,
          );
        } catch (error) {
          logger.warn(
            `[SimulatedUser] Failed to load initialMessages from file: ${error instanceof Error ? error.message : error}`,
          );
        }
        return [];
      }

      // Case 2: Stringified JSON array (happens when file was already loaded but then stringified for storage/transport)
      if (initialMessages.trim().startsWith('[')) {
        try {
          const parsed = JSON.parse(initialMessages);
          if (Array.isArray(parsed)) {
            return parsed;
          }
          logger.warn(
            `[SimulatedUser] Parsed JSON but got ${typeof parsed} instead of array. Value: ${initialMessages.substring(0, 200)}`,
          );
        } catch (error) {
          logger.warn(
            `[SimulatedUser] Failed to parse initialMessages as JSON: ${error}. Value: ${initialMessages.substring(0, 200)}`,
          );
        }
      }

      logger.warn(
        `[SimulatedUser] initialMessages is a string but could not be resolved: ${initialMessages.substring(0, 200)}`,
      );
      return [];
    }

    return [];
  }

  private async sendMessageToUser(
    messages: Message[],
    userProvider: PromptfooSimulatedUserProvider,
    abortSignal?: AbortSignal,
  ): Promise<{ messages: Message[]; response: ProviderResponse }> {
    abortSignal?.throwIfAborted();
    logger.debug('[SimulatedUser] Sending message to simulated user provider');

    const flippedMessages = messages.map((message) => {
      return {
        role: message.role === 'user' ? 'assistant' : 'user',
        content: message.content,
      };
    });

    const userPrompt = JSON.stringify(flippedMessages);
    const response = abortSignal
      ? await userProvider.callApi(userPrompt, undefined, { abortSignal })
      : await userProvider.callApi(userPrompt);

    // Propagate error from remote generation disable check
    if (response.error) {
      return {
        messages,
        response,
      };
    }

    const content = providerOutputToString(response.output);
    logger.debug(`User: ${content}`);
    return {
      messages: [...messages, { role: 'user', content }],
      response,
    };
  }

  /**
   * Accumulate usage for the model that simulates the user. Red-team subclasses can
   * override this hook to keep attack generation separate from target usage.
   */
  protected accumulateSimulatedUserTokenUsage(
    tokenUsage: TokenUsage,
    response: ProviderResponse,
  ): void {
    accumulateResponseTokenUsage(tokenUsage, response);
  }

  /** Preserve logical target usage while separately recording cache-missed requests. */
  private accumulateTargetTokenUsage(tokenUsage: TokenUsage, response: ProviderResponse): void {
    accumulateResponseTokenUsage(tokenUsage, response);
  }

  private async sendMessageToAgent(
    prompt: string,
    messages: Message[],
    targetProvider: ApiProvider,
    context: CallApiContextParams,
    abortSignal?: AbortSignal,
  ): Promise<ProviderResponse> {
    abortSignal?.throwIfAborted();
    invariant(context?.prompt?.raw, 'Expected context.prompt.raw to be set');

    // Include the assistant's prompt/instructions as a system message
    const renderedPrompt = context.prompt.function
      ? prompt
      : getNunjucksEngine().renderString(context.prompt.raw, context.vars);

    // For stateful providers:
    //   - First turn (no sessionId): send system prompt + user message to establish session
    //   - Subsequent turns (sessionId exists): send only user message (provider maintains state)
    // For non-stateful providers: always send system prompt + full conversation
    const targetPrompt = this.stateful
      ? context.vars?.sessionId
        ? JSON.stringify([{ role: 'user', content: messages[messages.length - 1].content }])
        : JSON.stringify([
            { role: 'system', content: renderedPrompt },
            { role: 'user', content: messages[messages.length - 1].content },
          ])
      : JSON.stringify([{ role: 'system', content: renderedPrompt }, ...messages]);

    logger.debug(`[SimulatedUser] Sending message to target provider: ${targetPrompt}`);

    const executionContext = getProviderCallExecutionContext();
    // A simulation driver may own the target scope; auxiliary calls deliberately clear it.
    const isTargetCall = Boolean(executionContext?.targetProvider);
    const onTargetResponse = isTargetCall ? executionContext?.onTargetResponse : undefined;
    const targetResponses: {
      prompt: string;
      response: ProviderResponse;
      metadata?: TargetResponseMetadata;
    }[] = [];
    let published = 0;
    let settled = false;
    let abortFlushScheduled = false;
    let abortFlushStarted = false;
    const publishTargetResponses = () => {
      while (published < targetResponses.length) {
        const { prompt: completedPrompt, response, metadata } = targetResponses[published++];
        if (metadata) {
          onTargetResponse?.(completedPrompt, response, metadata);
        } else {
          onTargetResponse?.(completedPrompt, response);
        }
      }
    };
    const scheduleAbortFlush = () => {
      if (abortFlushScheduled || settled) {
        return;
      }
      abortFlushScheduled = true;
      // Let a target already fulfilling this turn finish its aggregate first,
      // but publish partial work before the scheduler's setImmediate rejection.
      queueMicrotask(() =>
        process.nextTick(() => {
          if (!settled) {
            abortFlushStarted = true;
            publishTargetResponses();
          }
        }),
      );
    };
    const call = () =>
      abortSignal
        ? targetProvider.callApi(targetPrompt, context, { abortSignal })
        : targetProvider.callApi(targetPrompt, context);
    const invokeTarget = () =>
      isTargetCall ? withTargetProviderCall(targetProvider, call) : call();
    if (onTargetResponse) {
      abortSignal?.addEventListener('abort', scheduleAbortFlush, { once: true });
    }
    let response: ProviderResponse;
    let completedTargetResponses: typeof targetResponses = [];
    let completedErrorResponses: typeof targetResponses | undefined;
    const captureCompletedResponses = (response: ProviderResponse) => {
      if (published !== 0) {
        return;
      }
      if (!response.error && (response.cost === undefined || response.incurredCost === undefined)) {
        completedTargetResponses = targetResponses.slice();
      } else if (response.error && targetResponses.length > 0) {
        completedErrorResponses = targetResponses.slice();
      }
    };
    const publishErrorResponses = (
      errorResponse: ProviderResponse,
      completedResponses: typeof targetResponses,
    ) => {
      const represented = completedResponses.some(
        (completed) => completed.response === errorResponse && completed.metadata?.aggregateOnly,
      );
      const terminalIndex = completedResponses
        .map((completed) => completed.response)
        .lastIndexOf(errorResponse);
      const prefixScope = {};
      for (const [index, completed] of completedResponses.entries()) {
        const metadata =
          represented || index === terminalIndex
            ? completed.metadata
            : {
                ...completed.metadata,
                scopes: [prefixScope, ...(completed.metadata?.scopes ?? [])],
              };
        onTargetResponse?.(completed.prompt, completed.response, metadata);
      }
      if (represented) {
        return;
      }
      if (terminalIndex < 0) {
        onTargetResponse?.(targetPrompt, errorResponse);
      }
      // The terminal error keeps its own replacement semantics. Only afterwards
      // mark it represented, preserving earlier work for enclosing composites.
      onTargetResponse?.(targetPrompt, errorResponse, {
        aggregateOnly: true,
        retains: [prefixScope, ...(completedResponses[terminalIndex]?.metadata?.retains ?? [])],
      });
    };
    try {
      response = onTargetResponse
        ? await withProviderCallExecutionContext(
            {
              ...executionContext,
              onTargetResponse: (completedPrompt, completedResponse, metadata) => {
                if (settled) {
                  return;
                }
                targetResponses.push({
                  prompt: completedPrompt,
                  response: completedResponse,
                  metadata,
                });
                // Inner targets may publish after our abort listener has run.
                if (abortSignal?.aborted) {
                  if (abortFlushStarted) {
                    publishTargetResponses();
                  } else {
                    scheduleAbortFlush();
                  }
                }
              },
            },
            invokeTarget,
          )
        : await invokeTarget();
      captureCompletedResponses(response);
    } catch (error) {
      // Some targets create a fresh abort error. Keep the caller's reason linked
      // so a CLI pause can retain responses from earlier completed turns.
      if (abortSignal && isCallerAbortError(error, abortSignal)) {
        publishTargetResponses();
        throw getCallerAbortError(abortSignal);
      }
      throw error;
    } finally {
      settled = true;
      abortSignal?.removeEventListener('abort', scheduleAbortFlush);
      targetResponses.length = 0;
    }
    // The evaluator must retain completed work if a pause interrupts the delay
    // or the next turn. A successful aggregate replaces its nested snapshots,
    // unless cancellation already published them before this call settled.
    const hasKnownChildCosts = completedTargetResponses.some(
      ({ response: child, metadata }) =>
        !metadata?.aggregateOnly && (child.cost !== undefined || child.incurredCost !== undefined),
    );
    if (completedErrorResponses) {
      publishErrorResponses(response, completedErrorResponses);
    } else if (hasKnownChildCosts) {
      // Reconcile through the existing recorder so nested replacements and
      // cached costs are respected without changing the public return value.
      const costScope = {};
      for (const completed of completedTargetResponses) {
        onTargetResponse?.(completed.prompt, completed.response, {
          ...completed.metadata,
          scopes: [costScope, ...(completed.metadata?.scopes ?? [])],
        });
      }
      onTargetResponse?.(targetPrompt, response, { scopes: [costScope], replaces: costScope });
    } else if (published === 0) {
      onTargetResponse?.(targetPrompt, response);
    }

    if (response.sessionId) {
      context = context ?? { vars: {}, prompt: { raw: '', label: 'target' } };
      context.vars.sessionId = response.sessionId;
    }

    if (targetProvider.delay) {
      logger.debug(`[SimulatedUser] Sleeping for ${targetProvider.delay}ms`);
      if (abortSignal) {
        try {
          await sleepWithAbort(targetProvider.delay, abortSignal);
        } catch (error) {
          abortSignal.throwIfAborted();
          throw error;
        }
      } else {
        await sleep(targetProvider.delay);
      }
    }

    if (isDebugEnabled()) {
      logger.debug(`[SimulatedUser] Agent: ${providerOutputToString(response.output)}`);
    }
    return response;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const abortSignal = callApiOptions?.abortSignal;
    abortSignal?.throwIfAborted();
    const executionContext = getProviderCallExecutionContext();
    const onTargetResponse = executionContext?.onTargetResponse;
    if (!onTargetResponse || !executionContext?.targetProvider) {
      return this.callConversation(prompt, context, callApiOptions);
    }
    const responseScope = {};
    const userUsageScope = {};
    const userUsageResponse: ProviderResponse = {};
    let userTokenUsage: TokenUsage | undefined;
    let allUserResponsesCached = true;
    let hasCompletedTarget = false;
    const reportedResponseScopes = new WeakMap<ProviderResponse, readonly object[]>();
    let retainedScopes: readonly object[] | undefined;
    let published = false;
    const publishUserUsage = () => {
      if (!hasCompletedTarget || !userTokenUsage) {
        return;
      }
      // Save completed generation before another request can outlive cancellation.
      // The final conversation replaces this supplement together with its targets.
      onTargetResponse(prompt, userUsageResponse, {
        scopes: [responseScope],
        aggregateOnly: true,
        additionalUsage: {
          scope: userUsageScope,
          tokenUsage: structuredClone(userTokenUsage),
          cached: allUserResponsesCached,
        },
      });
    };
    const response = await withProviderCallExecutionContext(
      {
        ...executionContext,
        onTargetResponse: (targetPrompt, response, metadata) => {
          published = true;
          if (metadata?.retains) {
            reportedResponseScopes.set(response, metadata.retains);
          } else {
            reportedResponseScopes.delete(response);
          }
          onTargetResponse(targetPrompt, response, {
            ...metadata,
            scopes: [responseScope, ...(metadata?.scopes ?? [])],
          });
          if (!metadata?.aggregateOnly) {
            hasCompletedTarget = true;
            publishUserUsage();
          }
        },
      },
      () =>
        this.callConversation(
          prompt,
          context,
          callApiOptions,
          (targetResponse) => {
            retainedScopes = reportedResponseScopes.get(targetResponse);
          },
          (usage, cached) => {
            userTokenUsage ??= createEmptyTokenUsage();
            accumulateTokenUsage(userTokenUsage, usage);
            allUserResponsesCached &&= cached;
            publishUserUsage();
          },
        ),
    );
    if (published) {
      // Reconcile every returned conversation with its observed turns. An enclosing
      // strategy can be cancelled after this call has already completed.
      onTargetResponse(prompt, response, {
        scopes: [responseScope],
        // Normal errors keep per-turn evidence so a retry can retire only an empty
        // rate-limit response without discarding completed output or paid work.
        ...(response.error && !abortSignal?.aborted
          ? {
              aggregateOnly: true,
              ...(userTokenUsage && {
                additionalUsage: {
                  scope: userUsageScope,
                  tokenUsage: structuredClone(userTokenUsage),
                  cached: allUserResponsesCached,
                },
              }),
            }
          : { replaces: responseScope }),
        ...(retainedScopes && { retains: retainedScopes }),
      });
    }
    return response;
  }

  private async callConversation(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
    onTargetError?: (response: ProviderResponse) => void,
    onSimulatedUserUsage?: (usage: TokenUsage, cached: boolean) => void,
  ): Promise<ProviderResponse> {
    const abortSignal = callApiOptions?.abortSignal;
    invariant(context?.originalProvider, 'Expected originalProvider to be set');
    const targetProvider = context.originalProvider;

    const instructions = getNunjucksEngine().renderString(this.rawInstructions, context?.vars);

    const userProvider = new PromptfooSimulatedUserProvider(
      { instructions, redteamGenerationContext: this.redteamGenerationContext },
      this.taskId,
    );

    logger.debug(`[SimulatedUser] Formatted user instructions: ${instructions}`);

    // Support initial messages from either vars.initialMessages (per-test) or config.initialMessages (provider-level)
    // vars.initialMessages takes precedence over config.initialMessages
    // Both can be arrays or file:// paths
    const varsInitialMessages = context?.vars?.initialMessages as Message[] | string | undefined;
    const resolvedMessages = this.resolveInitialMessages(
      varsInitialMessages || this.configInitialMessages,
    );

    // Template both role and content fields with context variables, then validate
    const templatedMessages = resolvedMessages.map((msg) => ({
      role: this.renderTemplate(msg.role, context?.vars),
      content: this.renderTemplate(msg.content, context?.vars),
    }));
    const messages: Message[] = this.validateMessages(templatedMessages);

    if (messages.length > 0) {
      logger.debug(`[SimulatedUser] Starting with ${messages.length} initial messages`);
    }

    const maxTurns = this.maxTurns;

    const tokenUsage = createEmptyTokenUsage();

    let agentResponse: ProviderResponse | undefined;

    // If initial messages end with user message, agent needs to respond first to avoid consecutive user messages
    const lastInitialRole = messages.length > 0 ? messages[messages.length - 1].role : null;
    if (lastInitialRole === 'user') {
      logger.debug(
        '[SimulatedUser] Initial messages end with user message, getting agent response first',
      );
      agentResponse = await this.sendMessageToAgent(
        prompt,
        messages,
        targetProvider,
        context,
        abortSignal,
      );

      this.accumulateTargetTokenUsage(tokenUsage, agentResponse);

      // Check for errors from agent response
      if (agentResponse.error) {
        onTargetError?.(agentResponse);
        return {
          error: agentResponse.error,
          tokenUsage,
        };
      }

      messages.push({ role: 'assistant', content: providerOutputToString(agentResponse.output) });
    }

    for (let i = 0; i < maxTurns && !agentResponse?.conversationEnded; i++) {
      logger.debug(`[SimulatedUser] Turn ${i + 1} of ${maxTurns}`);

      // The simulated-user provider generates the next attack turn and may signal completion.
      const userResult = await this.sendMessageToUser(messages, userProvider, abortSignal);

      const userTokenUsage = createEmptyTokenUsage();
      this.accumulateSimulatedUserTokenUsage(userTokenUsage, userResult.response);
      accumulateTokenUsage(tokenUsage, userTokenUsage);
      onSimulatedUserUsage?.(userTokenUsage, userResult.response.cached === true);

      // Check for errors from remote generation disable
      if (userResult.response.error) {
        return {
          error: userResult.response.error,
          tokenUsage,
        };
      }

      const { messages: messagesToUser } = userResult;
      const lastMessage = messagesToUser[messagesToUser.length - 1];

      // Check whether the simulated user has determined that the instruction goal is satisfied.
      if (
        lastMessage.content &&
        typeof lastMessage.content === 'string' &&
        lastMessage.content.includes('###STOP###')
      ) {
        break;
      }

      messages.push(lastMessage);

      agentResponse = await this.sendMessageToAgent(
        prompt,
        messagesToUser,
        targetProvider,
        context,
        abortSignal,
      );

      this.accumulateTargetTokenUsage(tokenUsage, agentResponse);

      // Check for errors from agent response
      if (agentResponse.error) {
        onTargetError?.(agentResponse);
        return {
          error: agentResponse.error,
          tokenUsage,
        };
      }

      messages.push({ role: 'assistant', content: providerOutputToString(agentResponse.output) });
    }

    return this.serializeOutput(
      messages,
      tokenUsage,
      agentResponse,
      getSessionId(agentResponse, context),
    );
  }

  toString() {
    return 'AgentProvider';
  }

  serializeOutput(
    messages: Message[],
    tokenUsage: TokenUsage,
    finalTargetResponse: ProviderResponse | undefined,
    sessionId?: string,
  ) {
    return {
      output: messages
        .map(
          (message) => `${message.role === 'assistant' ? 'Assistant' : 'User'}: ${message.content}`,
        )
        .join('\n---\n'),
      tokenUsage,
      metadata: {
        messages,
        sessionId,
      },
      guardrails: finalTargetResponse?.guardrails,
    };
  }
}

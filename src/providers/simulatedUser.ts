import logger, { isDebugEnabled } from '../logger';
import { getSessionId } from '../redteam/util';
import { maybeLoadConfigFromExternalFile } from '../util/file';
import invariant from '../util/invariant';
import { safeJsonStringify } from '../util/json';
import { getNunjucksEngine } from '../util/templates';
import { sleep } from '../util/time';
import { accumulateResponseTokenUsage, createEmptyTokenUsage } from '../util/tokenUsageUtils';
import { PromptfooSimulatedUserProvider } from './promptfoo';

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
  ): Promise<{ message?: Message; response: ProviderResponse }> {
    logger.debug('[SimulatedUser] Sending message to simulated user provider');

    const flippedMessages = messages.map((message) => {
      return {
        role: message.role === 'user' ? 'assistant' : 'user',
        content: message.content,
      };
    });

    const response = await userProvider.callApi(JSON.stringify(flippedMessages));

    if (response.error) {
      return { response };
    }

    const content = providerOutputToString(response.output);
    logger.debug(`User: ${content}`);
    return {
      message: { role: 'user', content },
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

  private async sendMessageToAgent(
    prompt: string,
    messages: Message[],
    targetProvider: ApiProvider,
    context: CallApiContextParams,
  ): Promise<ProviderResponse> {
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

    const response = await targetProvider.callApi(targetPrompt, context);

    if (response.sessionId) {
      context.vars.sessionId = response.sessionId;
    }

    if (targetProvider.delay) {
      logger.debug(`[SimulatedUser] Sleeping for ${targetProvider.delay}ms`);
      await sleep(targetProvider.delay);
    }

    if (isDebugEnabled()) {
      logger.debug(`[SimulatedUser] Agent: ${providerOutputToString(response.output)}`);
    }
    return response;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    _callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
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

    // An initial user message needs a reply even when the generated-turn budget is zero.
    let replyToInitialUser = messages[messages.length - 1]?.role === 'user';
    let turns = 0;
    while (replyToInitialUser || (turns < maxTurns && !agentResponse?.conversationEnded)) {
      if (replyToInitialUser) {
        logger.debug(
          '[SimulatedUser] Initial messages end with user message, getting agent response first',
        );
        replyToInitialUser = false;
      } else {
        turns++;
        logger.debug(`[SimulatedUser] Turn ${turns} of ${maxTurns}`);
        const { message, response } = await this.sendMessageToUser(messages, userProvider);
        this.accumulateSimulatedUserTokenUsage(tokenUsage, response);
        if (!message) {
          return { error: response.error, tokenUsage };
        }
        if (message.content.includes('###STOP###')) {
          break;
        }
        messages.push(message);
      }

      agentResponse = await this.sendMessageToAgent(prompt, messages, targetProvider, context);
      accumulateResponseTokenUsage(tokenUsage, agentResponse);
      if (agentResponse.error) {
        return { error: agentResponse.error, tokenUsage };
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

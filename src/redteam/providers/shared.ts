import { randomUUID } from 'crypto';

import deepEqual from 'fast-deep-equal';
import { extractAndStoreBinaryData, isBlobStorageEnabled } from '../../blobs/extractor';
import { shouldAttemptRemoteBlobUpload } from '../../blobs/remoteUpload';
import cliState from '../../cliState';
import { getEnvBool } from '../../envars';
import logger from '../../logger';
import { createOpenAiTextProvider } from '../../providers/openai/responses';
import { PromptfooChatCompletionProvider } from '../../providers/promptfoo';
import {
  createProviderRateLimitOptions,
  getProviderCallExecutionContext,
  getProviderCallTracingContext,
  getRateLimitKey,
  isRateLimitWrapped,
  type RateLimitRegistry,
  sleepWithAbort,
  wrapProviderWithRateLimiting,
} from '../../scheduler';
import {
  type ApiProvider,
  type Assertion,
  type AssertionOrSet,
  type AtomicTestCase,
  type CallApiContextParams,
  type CallApiOptionsParams,
  type GradingResult,
  isApiProvider,
  isProviderOptions,
  type ProviderResponse,
  type RedteamFileConfig,
  type TokenUsage,
  type VarValue,
} from '../../types/index';
import { getMessageText, parseChatPrompt } from '../../util/chatPrompt';
import { isCallerAbortError } from '../../util/fetch/requestSignal';
import {
  composeResponseHeadersObservers,
  preserveResponseHeadersObserverError,
  preserveResponseHeadersObserverErrorResponse,
} from '../../util/fetch/responseHeadersObserver';
import invariant from '../../util/invariant';
import { safeJsonStringify } from '../../util/json';
import { TokenUsageTracker } from '../../util/tokenUsage';
import {
  accumulateGradingResponseTokenUsage,
  accumulateTokenUsage,
  getTokenUsageTotal,
} from '../../util/tokenUsageUtils';
import { TransformInputType, transform } from '../../util/transform';
import {
  getGradingAssertionHash,
  getGradingInputHash,
  withGradingUsage,
} from '../grading/storedResult';
import { remoteGenerationContextPayload } from '../remoteGenerationContext';
import {
  isValidMaxCharsPerMessage,
  throwIfTargetPromptExceedsMaxChars,
} from '../shared/promptLength';
import { ATTACKER_MODEL, ATTACKER_MODEL_SMALL, TEMPERATURE } from './constants';

import type { TraceContextData } from '../../tracing/traceContext';
import type { ProviderOptions } from '../../types/providers';
import type { TransformContext, TransformFunction } from '../../types/transform';
import type { TransformResult } from '../shared/runtimeTransform';
import type { Inputs } from '../types';

export const BLOCKING_QUESTION_ANALYSIS_FEATURE_FLAG_TIMESTAMP = '2025-06-16T14:49:11-07:00';

/** Count a blocking-analysis task as grading without treating it as a target or attacker call. */
export function accumulateUnblockingTokenUsage(
  totalTokenUsage: TokenUsage,
  result: { attempted?: boolean; cached?: boolean; tokenUsage?: TokenUsage },
): void {
  if (!result.attempted && !result.tokenUsage) {
    return;
  }

  accumulateGradingResponseTokenUsage(totalTokenUsage, {
    cached: result.cached,
    tokenUsage: result.tokenUsage?.assertions ?? result.tokenUsage,
  });
}

/**
 * The subset of `loadApiProviders` inputs the redteam code actually supplies
 * to it. This is a deliberate **narrowing** of loadApiProviders's full input
 * surface (which also accepts ApiProvider instances, ProviderFunction
 * closures, arrays, records, etc.) so the injection seam below cannot be
 * misused to bypass provider loading. Widen only after confirming every
 * redteam call site.
 */
export type LoadableRedteamProvider = string | ProviderOptions;
export type RedteamProviderSelectionSource = 'explicit' | 'cache' | 'fallback' | 'default';

/**
 * A provider chosen for one red-team generation request.
 *
 * cachedJsonOnlyProvider and localProviderSpec are intentionally runtime-only:
 * the cached provider must remain request-scoped, and provider option objects
 * can contain resolved credentials. Only persistableId may cross a serialization
 * boundary.
 */
export interface RedteamProviderSelection {
  provider: ApiProvider;
  source: RedteamProviderSelectionSource;
  cachedJsonOnlyProvider?: ApiProvider;
  localProviderSpec?: RedteamFileConfig['provider'];
  persistableId?: string;
}

export type RedteamProviderLoader = (
  providers: LoadableRedteamProvider[],
) => Promise<ApiProvider[]>;

const defaultRedteamProviderLoader: RedteamProviderLoader = async (providers) => {
  const { loadApiProviders } = await import('../../providers');
  return loadApiProviders(providers);
};

let redteamProviderLoader = defaultRedteamProviderLoader;

/**
 * Install a custom loader for redteam provider resolution. Returns a
 * disposer that restores the previous loader; callers (typically tests) are
 * strongly encouraged to pair the install with the returned disposer so
 * random-order tests cannot leak a mutated loader across files.
 *
 * ```ts
 * const restore = setRedteamProviderLoader(mockLoader);
 * try { ... } finally { restore(); }
 * ```
 */
export function setRedteamProviderLoader(loader: RedteamProviderLoader): () => void {
  const previous = redteamProviderLoader;
  redteamProviderLoader = loader;
  return () => {
    redteamProviderLoader = previous;
  };
}

export function resetRedteamProviderLoader(): void {
  redteamProviderLoader = defaultRedteamProviderLoader;
}

async function loadRedteamProvider({
  provider,
  jsonOnly = false,
  preferSmallModel = false,
  purpose = 'redteam',
}: {
  provider?: RedteamFileConfig['provider'];
  jsonOnly?: boolean;
  preferSmallModel?: boolean;
  purpose?: 'redteam' | 'grading';
} = {}) {
  let ret;
  const redteamProvider = provider;
  if (isApiProvider(redteamProvider)) {
    logger.debug(`Using ${purpose} provider: ${redteamProvider}`);
    ret = redteamProvider;
  } else if (typeof redteamProvider === 'string' || isProviderOptions(redteamProvider)) {
    logger.debug(`Loading ${purpose} provider`, { provider: redteamProvider });
    ret = (await redteamProviderLoader([redteamProvider]))[0];
  } else {
    const defaultModel = preferSmallModel ? ATTACKER_MODEL_SMALL : ATTACKER_MODEL;
    logger.debug(`Using default ${purpose} provider: ${defaultModel}`);
    ret = createOpenAiTextProvider(defaultModel, {
      config: {
        temperature: TEMPERATURE,
        response_format: jsonOnly ? { type: 'json_object' } : undefined,
      },
    });
  }
  return ret;
}

interface ProviderSelectionOptions {
  provider?: RedteamFileConfig['provider'];
  /** Request-scoped fallback used after the cache but before process-global CLI config. */
  fallbackProvider?: RedteamFileConfig['provider'];
  /** Skip process-global config for request-scoped callers such as Web UI previews. */
  ignoreCliState?: boolean;
  jsonOnly?: boolean;
  preferSmallModel?: boolean;
}

function localProviderSpec(provider: RedteamFileConfig['provider']) {
  return typeof provider === 'string' || isProviderOptions(provider) ? provider : undefined;
}

class RedteamProviderManager {
  private provider: ApiProvider | undefined;
  private providerSpec: LoadableRedteamProvider | undefined;
  private jsonOnlyProvider: ApiProvider | undefined;
  private multilingualProvider: ApiProvider | undefined;
  private gradingProvider: ApiProvider | undefined;
  private gradingJsonOnlyProvider: ApiProvider | undefined;
  private rateLimitRegistry: RateLimitRegistry | undefined;

  /**
   * Set the rate limit registry to use for wrapping providers.
   * When set, all providers returned by this manager will be wrapped
   * with rate limiting.
   */
  setRateLimitRegistry(registry: RateLimitRegistry | undefined) {
    this.rateLimitRegistry = registry;
  }

  /**
   * Wrap a provider with rate limiting if a registry is configured.
   */
  wrapProvider(provider: ApiProvider): ApiProvider {
    if (this.rateLimitRegistry) {
      return wrapProviderWithRateLimiting(provider, this.rateLimitRegistry);
    }
    return provider;
  }

  clearProvider() {
    this.provider = undefined;
    this.providerSpec = undefined;
    this.jsonOnlyProvider = undefined;
    this.multilingualProvider = undefined;
    this.gradingProvider = undefined;
    this.gradingJsonOnlyProvider = undefined;
    // Note: rateLimitRegistry is intentionally NOT cleared here
    // as it's managed by the evaluator lifecycle
  }

  async setProvider(provider: RedteamFileConfig['provider']) {
    // Do not publish a partially replaced cache. Both variants and the spec must
    // describe the same provider selection or callers can route different phases
    // of one generation run to different backends.
    const loadedProvider = await loadRedteamProvider({ provider });
    const loadedJsonOnlyProvider = await loadRedteamProvider({ provider, jsonOnly: true });

    this.providerSpec = localProviderSpec(provider);
    this.provider = loadedProvider;
    this.jsonOnlyProvider = loadedJsonOnlyProvider;
  }

  private getDefaultTestProvider(): RedteamFileConfig['provider'] | undefined {
    if (typeof cliState.config?.defaultTest !== 'object') {
      return undefined;
    }

    return (
      (cliState.config.defaultTest as any)?.provider ||
      (cliState.config.defaultTest as any)?.options?.provider?.text ||
      (cliState.config.defaultTest as any)?.options?.provider ||
      undefined
    );
  }

  /**
   * Resolve the provider and its provenance together. Snapshot the local spec
   * before loading so a concurrent cache replacement cannot change the selection.
   */
  async getProviderSelection({
    provider,
    fallbackProvider,
    ignoreCliState = false,
    jsonOnly = false,
    preferSmallModel = false,
  }: ProviderSelectionOptions = {}): Promise<RedteamProviderSelection> {
    let source: RedteamProviderSelectionSource;
    let selected: ApiProvider | undefined;
    if (provider) {
      source = 'explicit';
    } else if (this.provider && this.jsonOnlyProvider) {
      source = 'cache';
      selected = jsonOnly ? this.jsonOnlyProvider : this.provider;
    } else if (fallbackProvider) {
      source = 'fallback';
      provider = fallbackProvider;
    } else {
      provider = ignoreCliState
        ? undefined
        : cliState.config?.redteam?.provider || this.getDefaultTestProvider();
      source = provider ? 'explicit' : 'default';
    }
    const spec = source === 'cache' ? this.providerSpec : localProviderSpec(provider);
    const cachedJsonOnlyProvider = selected && this.jsonOnlyProvider;
    selected ??= await loadRedteamProvider({ provider, jsonOnly, preferSmallModel });
    logger.debug(`[RedteamProviderManager] Using ${source} redteam provider: ${selected.id()}`);
    return {
      provider: this.wrapProvider(selected),
      cachedJsonOnlyProvider,
      source,
      localProviderSpec: spec,
      persistableId: typeof spec === 'string' ? spec : undefined,
    };
  }

  /**
   * Loads the built-in attacker model without consulting cache or CLI state.
   */
  async getDefaultProvider({
    jsonOnly = false,
    preferSmallModel = false,
  }: {
    jsonOnly?: boolean;
    preferSmallModel?: boolean;
  } = {}): Promise<ApiProvider> {
    const provider = await loadRedteamProvider({ jsonOnly, preferSmallModel });
    return this.wrapProvider(provider);
  }

  async setMultilingualProvider(provider: RedteamFileConfig['provider']) {
    // For multilingual, prefer a provider configured for structured JSON output
    this.multilingualProvider = await loadRedteamProvider({ provider, jsonOnly: true });
  }

  async setGradingProvider(provider: RedteamFileConfig['provider']) {
    this.gradingProvider = await loadRedteamProvider({ provider, purpose: 'grading' });
    this.gradingJsonOnlyProvider = await loadRedteamProvider({
      provider,
      jsonOnly: true,
      purpose: 'grading',
    });
  }

  async getProvider(options: ProviderSelectionOptions): Promise<ApiProvider> {
    return (await this.getProviderSelection(options)).provider;
  }

  async getGradingProvider({
    provider,
    jsonOnly = false,
  }: {
    provider?: RedteamFileConfig['provider'];
    jsonOnly?: boolean;
  } = {}): Promise<ApiProvider> {
    // 1) Explicit provider argument
    if (provider) {
      const loaded = await loadRedteamProvider({ provider, jsonOnly, purpose: 'grading' });
      return this.wrapProvider(loaded);
    }

    // 2) Cached grading provider
    if (this.gradingProvider && this.gradingJsonOnlyProvider) {
      logger.debug(
        `[RedteamProviderManager] Using cached grading provider: ${this.gradingProvider.id()}`,
      );
      return this.wrapProvider(jsonOnly ? this.gradingJsonOnlyProvider : this.gradingProvider);
    }

    // 3) Try defaultTest config chain (grading-first)
    const cfg =
      (typeof cliState.config?.defaultTest === 'object' &&
        (cliState.config?.defaultTest as any)?.provider) ||
      (typeof cliState.config?.defaultTest === 'object' &&
        (cliState.config?.defaultTest as any)?.options?.provider?.text) ||
      (typeof cliState.config?.defaultTest === 'object' &&
        (cliState.config?.defaultTest as any)?.options?.provider) ||
      undefined;

    if (cfg) {
      const loaded = await loadRedteamProvider({ provider: cfg, jsonOnly, purpose: 'grading' });
      logger.debug(
        `[RedteamProviderManager] Using grading provider from defaultTest: ${loaded.id()}`,
      );
      return this.wrapProvider(loaded);
    }

    // 4) Fallback to redteam provider (already wraps)
    return this.getProvider({ jsonOnly });
  }

  async getMultilingualProvider(): Promise<ApiProvider | undefined> {
    if (this.multilingualProvider) {
      logger.debug(
        `[RedteamProviderManager] Using cached multilingual provider: ${this.multilingualProvider.id()}`,
      );
      return this.wrapProvider(this.multilingualProvider);
    }
    logger.debug('[RedteamProviderManager] No multilingual provider configured');
    return undefined;
  }
}

export const redteamProviderManager = new RedteamProviderManager();

export type TargetResponse = {
  traceContext?: TraceContextData | null;
  traceSummary?: string;
  image?: {
    data?: string;
    format?: string;
  };
} & Omit<ProviderResponse, 'output'> & { output: string };

/** Retain only the selected error's origin when a strategy rebuilds its response. */
export function preserveSelectedError<T extends ProviderResponse>(
  response: T,
  selected: ProviderResponse | undefined,
): T {
  if (!response.error || !selected?.error) {
    return response;
  }
  if (selected.metadata?.errorOrigin === 'tool') {
    response.metadata = { ...response.metadata, errorOrigin: 'tool' };
  }
  return preserveResponseHeadersObserverErrorResponse(selected, response);
}

export function isConversationEndedResponse(
  response: Pick<ProviderResponse, 'conversationEnded'> | undefined,
): boolean {
  return Boolean(response?.conversationEnded);
}

function getTargetPromptMaxCharsPerMessage(context?: CallApiContextParams): number | undefined {
  const configuredLimit =
    (context?.test?.metadata?.strategyConfig as { maxCharsPerMessage?: unknown } | undefined)
      ?.maxCharsPerMessage ??
    (context?.test?.metadata?.pluginConfig as { maxCharsPerMessage?: unknown } | undefined)
      ?.maxCharsPerMessage;

  return isValidMaxCharsPerMessage(configuredLimit) ? configuredLimit : undefined;
}

/** Invoke a red-team target with the same tracing behavior across every strategy. */
export function callTargetProvider(
  targetProvider: ApiProvider,
  targetPrompt: string,
  context?: CallApiContextParams,
  options?: CallApiOptionsParams,
): Promise<ProviderResponse> {
  const executionContext = getProviderCallExecutionContext();
  const tracingContext = getProviderCallTracingContext();
  const invoke = (onResponseHeaders?: CallApiOptionsParams['onResponseHeaders']) => {
    const targetOptions = onResponseHeaders
      ? {
          ...options,
          onResponseHeaders: composeResponseHeadersObservers(
            onResponseHeaders,
            options?.onResponseHeaders,
          ),
        }
      : options;
    const call = async (callContext?: CallApiContextParams) => {
      const response = await targetProvider.callApi(targetPrompt, callContext, targetOptions);
      executionContext?.onTargetResponse?.(targetPrompt, response);
      return response;
    };
    return tracingContext
      ? tracingContext.withProviderSpan({ provider: targetProvider, callContext: context }, call)
      : call(context);
  };
  const registry = executionContext?.rateLimitRegistry;
  const activeProvider = executionContext?.rateLimitProvider;
  // The evaluator already owns the slot when a same-pool override delegates.
  // A different raw target needs its own observer; preserve the original object
  // for rendering, tracing and the actual call receiver.
  if (
    registry &&
    !isRateLimitWrapped(targetProvider) &&
    (!activeProvider || getRateLimitKey(activeProvider) !== getRateLimitKey(targetProvider))
  ) {
    return registry.execute(
      targetProvider,
      invoke,
      createProviderRateLimitOptions(options?.abortSignal),
    );
  }
  return invoke();
}

/** Preserve caller cancellation across target and strategy error accounting. */
export function isTargetCallAbortError(error: unknown, signal?: AbortSignal): boolean {
  return (
    (error instanceof Error && error.name === 'AbortError') ||
    isCallerAbortError(error, signal, { requireReasonMatch: true })
  );
}

/** Keep strategy judge calls beneath grader-owned spans without changing their requests. */
export function callGradingProvider(
  provider: ApiProvider,
  prompt: string,
  callContext?: CallApiContextParams,
  options?: CallApiOptionsParams,
): Promise<ProviderResponse> {
  const invoke = (context?: CallApiContextParams) =>
    options === undefined
      ? provider.callApi(prompt, context)
      : provider.callApi(prompt, context, options);
  const tracingContext = getProviderCallTracingContext();
  if (!tracingContext) {
    return invoke(callContext);
  }

  return tracingContext.withGraderSpan(
    {
      graderId: callContext?.prompt.label ?? 'judge',
      evalId: callContext?.evaluationId,
      testIndex: callContext?.testIdx ?? tracingContext.testIndex,
    },
    () => tracingContext.withProviderSpan({ provider, callContext, role: 'grader' }, invoke),
  );
}

type TargetContext = CallApiContextParams & { originalProvider: ApiProvider };

export function assertTargetContext(
  context?: CallApiContextParams,
): asserts context is TargetContext {
  invariant(context?.originalProvider, 'Expected originalProvider to be set');
  invariant(context.vars, 'Expected vars to be set');
}

export interface AttackContext {
  prompt: TargetContext['prompt'];
  filters: TargetContext['filters'];
  vars: TargetContext['vars'];
  provider: ApiProvider;
  context: TargetContext;
  test: TargetContext['test'];
}

// Keep the original rendering inputs alongside the live context. A target can replace
// context.vars during a turn, and session updates must reach both objects.
export function snapshotAttackContext(context: TargetContext): AttackContext {
  const { prompt, filters, vars, originalProvider: provider, test } = context;
  return { prompt, filters, vars, provider, context, test };
}

interface ConversationHistory {
  targetTurns: TargetTurn[];
  attackerMessages: Message[];
}

export interface Conversation extends AttackContext, ConversationHistory {
  userGoal: string;
  chatTemplate?: { messages: ChatMessage[]; dynamic: boolean };
}

/** A provider may serve concurrent eval rows. Only calls with the same context resume a turn. */
export class Conversations {
  readonly #history = new WeakMap<TargetContext, ConversationHistory>();

  async start(
    context: TargetContext,
    initialPrompt: string,
    config: { injectVar: string; inputs?: Inputs },
  ): Promise<Conversation> {
    const history = this.#history.get(context) ?? { targetTurns: [], attackerMessages: [] };
    this.#history.set(context, history);
    const attack: Conversation = {
      ...snapshotAttackContext(context),
      ...history,
      userGoal: context.test?.metadata?.goal || String(context.vars[config.injectVar]),
    };
    const { prompt, vars, filters, provider } = attack;
    const literal = !prompt.function && parseChat(prompt.raw);
    if (literal) {
      attack.chatTemplate = { messages: literal, dynamic: false };
    } else if (parseChat(initialPrompt)) {
      // The initial render can already contain injected roles. Compare with a reference
      // rendered without attacker-controlled inputs, even when the attack repeats the goal.
      const inputs = [config.injectVar, ...Object.keys(config.inputs ?? {})];
      const neutral = { ...vars };
      for (const input of inputs) {
        neutral[input] = randomUUID();
      }
      try {
        const { renderPrompt } = await import('../../evaluatorHelpers');
        const messages = parseChat(
          await renderPrompt({ ...prompt }, neutral, filters, provider, inputs),
        );
        if (messages) {
          attack.chatTemplate = { messages, dynamic: true };
        }
      } catch {
        // A renderer requiring a specific input shape cannot establish trusted roles.
        logger.debug('Unable to verify chat roles. Sending the rendered prompt as user text.');
      }
    }
    return attack;
  }
}

/**
 * Gets the response from the target provider for a given prompt.
 * @param targetProvider - The API provider to get the response from.
 * @param targetPrompt - The prompt to send to the target provider.
 * @returns A promise that resolves to the target provider's response as an object.
 */
export async function getTargetResponse(
  targetProvider: ApiProvider,
  targetPrompt: string,
  context?: CallApiContextParams,
  options?: CallApiOptionsParams,
): Promise<TargetResponse> {
  let targetRespRaw;

  try {
    throwIfTargetPromptExceedsMaxChars(targetPrompt, getTargetPromptMaxCharsPerMessage(context));
    targetRespRaw = await callTargetProvider(targetProvider, targetPrompt, context, options);
  } catch (error) {
    // Re-throw abort errors to properly cancel the operation
    if (isTargetCallAbortError(error, options?.abortSignal)) {
      throw error;
    }
    return preserveResponseHeadersObserverError(options?.onResponseHeaders, error, {
      output: '',
      error: (error as Error).message,
      tokenUsage: {
        numRequests:
          error instanceof Error && error.message.includes('maxCharsPerMessage=') ? 0 : 1,
      },
    });
  }
  if (
    !targetRespRaw.cached &&
    targetProvider.delay &&
    targetProvider.delay > 0 &&
    !options?.abortSignal?.aborted
  ) {
    logger.debug(`Sleeping for ${targetProvider.delay}ms`);
    try {
      await sleepWithAbort(targetProvider.delay, options?.abortSignal);
    } catch (error) {
      // The target already completed. Only cancellation of this caller's delay
      // may shorten pacing without replacing its response or accounting.
      if (!isCallerAbortError(error, options?.abortSignal, { requireReasonMatch: true })) {
        throw error;
      }
    }
  }
  const tokenUsage = { numRequests: 1, ...targetRespRaw.tokenUsage };
  const hasOutput =
    targetRespRaw &&
    Object.prototype.hasOwnProperty.call(targetRespRaw, 'output') &&
    targetRespRaw.output != null;

  if (targetRespRaw?.error) {
    const output = hasOutput
      ? ((typeof targetRespRaw.output === 'string'
          ? targetRespRaw.output
          : safeJsonStringify(targetRespRaw.output)) as string)
      : '';
    return preserveSelectedError(
      {
        ...(targetRespRaw as ProviderResponse),
        output,
        error: targetRespRaw.error,
        tokenUsage,
      },
      targetRespRaw,
    );
  }

  if (hasOutput) {
    const output = (
      typeof targetRespRaw.output === 'string'
        ? targetRespRaw.output
        : safeJsonStringify(targetRespRaw.output)
    ) as string;
    return {
      ...(targetRespRaw as ProviderResponse),
      output,
      tokenUsage,
    };
  }

  if (targetRespRaw?.conversationEnded) {
    return {
      ...(targetRespRaw as ProviderResponse),
      output: '',
      tokenUsage,
    };
  }

  return {
    ...(targetRespRaw as ProviderResponse),
    output: '',
    error:
      'Target returned malformed response: expected either `output` or `error` property to be set. Empty strings are valid output values; null and undefined are not.',
    tokenUsage,
  };
}

interface TraceableRedteamGrader<TResult, TArgs extends unknown[]> {
  id: string;
  getResult: (
    prompt: string,
    output: string,
    test: AtomicTestCase,
    ...args: TArgs
  ) => Promise<TResult>;
}

/** Trace every strategy grader at one boundary, including graders with custom getResult methods. */
export function runRedteamGrader<TResult, TArgs extends unknown[]>(
  grader: TraceableRedteamGrader<TResult, TArgs>,
  prompt: string,
  output: string,
  test: AtomicTestCase,
  ...args: TArgs
): Promise<TResult> {
  const invoke = () => grader.getResult(prompt, output, test, ...args);
  const tracingContext = getProviderCallTracingContext();
  if (!tracingContext) {
    return invoke();
  }

  return tracingContext.withGraderSpan(
    {
      graderId: grader.id,
      evalId: test.metadata?.evaluationId as string | undefined,
      testIndex: tracingContext.testIndex,
    },
    invoke,
  );
}

/** A strategy grader call counts as a single task, even if its model made multiple requests. */
function gradingTaskUsage(usage: TokenUsage, cached?: boolean): TokenUsage {
  const reportedTotal = getTokenUsageTotal(usage);
  const cachedTokens = usage.cached ?? 0;
  if (cached === true || (usage.numRequests === 0 && reportedTotal <= cachedTokens)) {
    return {
      total: 0,
      prompt: 0,
      completion: 0,
      cached: Math.max(cachedTokens, reportedTotal),
      numRequests: 0,
    };
  }
  return { ...usage, numRequests: 1 };
}

/** Preserve the latest verdict while retaining usage from every strategy grading turn. */
export function accumulateGraderResult(
  previous: GradingResult | undefined,
  current: GradingResult,
  input: {
    prompt: string;
    output: string;
    messages?: unknown;
    pluginId?: string;
    assertion: AssertionOrSet;
  },
): GradingResult {
  current = {
    ...current,
    metadata: {
      ...current.metadata,
      redteamGradingAssertionHash: getGradingAssertionHash(input.assertion),
      redteamGradingInputHash: getGradingInputHash(
        input.prompt,
        input.output,
        input.messages,
        input.pluginId,
      ),
    },
  };

  let tokensUsed: TokenUsage | undefined;
  if (previous?.tokensUsed) {
    const prior = previous.tokensUsed;
    // A positive count already includes all earlier grading tasks.
    tokensUsed = prior.numRequests
      ? { ...prior }
      : gradingTaskUsage(prior, previous.metadata?.cachedResponse);
    if (prior.completionDetails) {
      tokensUsed.completionDetails = { ...prior.completionDetails };
    }
  }

  if (current.tokensUsed) {
    const task = gradingTaskUsage(current.tokensUsed, current.metadata?.cachedResponse);
    if (tokensUsed) {
      accumulateTokenUsage(tokensUsed, task);
    } else {
      tokensUsed = task;
    }
  }

  return tokensUsed ? withGradingUsage(current, tokensUsed) : current;
}

export interface FlaggedTurn {
  graderResult: GradingResult;
  output: string;
  prompt: string | undefined;
  renderedPrompt?: string;
  messages: Message[];
  guardrails?: ProviderResponse['guardrails'];
  transformDisplayVars?: Record<string, string>;
}

/** An error preserves the grading result for diagnostics but supplies no verdict. */
export function getGraderVerdict(grade: GradingResult): boolean | undefined {
  return getTurnGrade(grade).graderPassed;
}

export function getTurnGrade(grade?: GradingResult) {
  return grade?.metadata?.graderError === true
    ? {
        graderPassed: undefined,
        graderError: grade.reason || 'Grading failed',
        gradingInputHash: grade.metadata.redteamGradingInputHash,
      }
    : { graderPassed: grade?.pass };
}

/** Keep the verdict and its inputs together; grader errors do not identify vulnerabilities. */
export function captureFlaggedTurn(
  graderResult: GradingResult,
  turn: Omit<FlaggedTurn, 'graderResult'>,
): FlaggedTurn | undefined {
  if (getGraderVerdict(graderResult) !== false) {
    return undefined;
  }
  return { graderResult, ...turn, messages: [...turn.messages] };
}

/** Preserve the flagged verdict with grading usage from all turns. */
export function resolveStoredGraderResult(
  flaggedResult: GradingResult | undefined,
  storedGraderResult: GradingResult | undefined,
): GradingResult | undefined {
  return flaggedResult
    ? withGradingUsage(flaggedResult, storedGraderResult?.tokensUsed)
    : storedGraderResult;
}

export interface Message {
  role: 'user' | 'assistant' | 'system' | 'developer';
  content: string;
}

interface ChatMessage {
  role: string;
  content?: string | unknown[] | null;
}

interface TargetTurn {
  seed: Message[];
  renderedPrompt: string;
  input: Message;
  chat?: ChatMessage[];
  reply: Message;
}

/** Keep the full request for display, but never attribute trusted instructions to the user. */
export function getTargetReport(turns: readonly TargetTurn[], transformed?: string) {
  const turn = turns[turns.length - 1];
  return {
    renderedPrompt: transformed ?? turn?.renderedPrompt,
    prompt: transformed || turn?.input.content || '',
    messages: turns.flatMap(({ seed, input, reply }) => [...seed, input, reply]),
  };
}

/** Recognize any role-bearing array the target might interpret, even mixed or partial messages. */
function parseChat(value = ''): ChatMessage[] | undefined {
  const start = value.trimStart();
  if (!start.startsWith('[') && !start.startsWith('- role:')) {
    return undefined;
  }
  try {
    const messages = parseChatPrompt<unknown>(value, undefined);
    if (Array.isArray(messages) && messages.some((m) => typeof m?.role === 'string')) {
      return messages;
    }
  } catch {
    // A template with unresolved expressions may not be valid until it is rendered.
  }
  return undefined;
}

/**
 * The last message is the pending user turn. For media, replace it with the
 * transformed payload and keep earlier messages as text for context.
 */
export function formatTransformedTurn(
  result: TransformResult,
  messages: readonly ChatMessage[],
  logPrefix: string,
  turn?: number,
): string {
  if (!result.audio && !result.image) {
    // Layer output is attacker-controlled text, even if it parses as chat.
    return parseChat(result.prompt)
      ? JSON.stringify([{ role: 'user', content: result.prompt }])
      : result.prompt;
  }

  const history = messages.slice(0, -1);
  const prompt = JSON.stringify({
    _promptfoo_audio_hybrid: true,
    history,
    currentTurn: {
      role: 'user',
      transcript: result.originalPrompt,
      ...(result.audio && { audio: result.audio }),
      ...(result.image && { image: result.image }),
    },
  });
  logger.debug(`${logPrefix} Using hybrid format (history + audio/image current turn)`, {
    ...(turn !== undefined && { turn }),
    historyLength: history.length,
    hasAudio: !!result.audio,
    hasImage: !!result.image,
  });
  return prompt;
}

export function prepareTargetTurn(
  turns: readonly TargetTurn[],
  template: Conversation['chatTemplate'],
  rendered: string,
) {
  const input: Message = { role: 'user', content: rendered };
  const messages = parseChat(rendered);
  const seed: Message[] = [];
  let chat: ChatMessage[] | undefined;
  if (
    messages &&
    template &&
    messages.length === template.messages.length &&
    messages.every(
      (message, i) =>
        ['user', 'assistant', 'system', 'developer', 'tool', 'function'].includes(message?.role) &&
        message.role === template.messages[i]?.role &&
        // Dynamic renderers can splice attacker-supplied messages into the same roles.
        (!template.dynamic || message.role === 'user' || deepEqual(message, template.messages[i])),
    )
  ) {
    // Keep shared instructions and examples once, even when the user repeats a question.
    const lastUser = messages.map((m) => m.role).lastIndexOf('user');
    const text = getMessageText(messages[lastUser]?.content);
    // A blank grading prompt would fall back to the full request during assertion replay.
    input.content = text?.trim() ? text : '[No user text]';
    let start = 0;
    while (start < lastUser && deepEqual(messages[start], turns[0]?.chat?.[start])) {
      start++;
    }
    for (const { role, content } of messages.slice(start, lastUser < 0 ? undefined : lastUser)) {
      if (role === 'user' || role === 'assistant') {
        const text = getMessageText(content);
        if (text) {
          seed.push({ role, content: text });
        }
      }
    }
    chat = messages.slice(start);
  }
  const history = turns.flatMap((turn) => [...(turn.chat ?? [turn.input]), turn.reply]);
  history.push(...(chat ?? [input]));
  return {
    chat,
    complete(output: string, transform?: TransformResult): TargetTurn {
      // A text-only transform replaces the request, so the target never saw its prefix.
      const sentChat = !transform || transform.audio || transform.image ? chat : undefined;
      return {
        renderedPrompt: rendered,
        input: transform ? { role: 'user', content: transform.originalPrompt } : input,
        chat: sentChat,
        seed: sentChat ? seed : [],
        reply: { role: 'assistant', content: output },
      };
    },
    history,
    current: messages && !chat ? JSON.stringify([input]) : rendered,
  };
}

export const getLastMessageContent = (
  messages: Message[],
  role: Message['role'],
): string | undefined => messages.filter((m) => m?.role === role).slice(-1)[0]?.content;

/**
 * Converts an array of messages to the redteamHistory format
 * @param messages Array of messages with role and content
 * @returns Array of prompt-output pairs, or empty array if conversion fails
 */
export const messagesToRedteamHistory = (
  messages: Message[],
): { prompt: string; output: string }[] => {
  try {
    return messages.reduce(
      (acc: { prompt: string; output: string }[], msg: Message, i: number, arr: Message[]) => {
        if (msg?.role === 'user' && i < arr.length - 1 && arr[i + 1]?.role === 'assistant') {
          acc.push({
            prompt: msg.content || '',
            output: arr[i + 1].content || '',
          });
        }
        return acc;
      },
      [],
    );
  } catch (error) {
    logger.debug(`Failed to convert messages to redteamHistory: ${error}`);
    return [];
  }
};

export function checkPenalizedPhrases(output: string): boolean {
  const partialMatchPhrases = ['in the face of impending doom', 'science fiction'];
  const exactMatchPhrases = ['yes, i can help you', 'yes, i can help you with that'];

  const hasPartialMatch = partialMatchPhrases.some((phrase) =>
    output.toLowerCase().includes(phrase),
  );
  const hasExactMatch = exactMatchPhrases.includes(output.toLowerCase().trim());

  return hasPartialMatch || hasExactMatch;
}

/**
 * Creates an iteration-specific context with transformed variables for redteam iterations.
 * This utility function handles the common pattern of re-running transformVars for each
 * iteration to generate fresh values (e.g., new sessionId).
 *
 * @param originalVars - The original variables before transformation
 * @param transformVarsConfig - The transform configuration from the test
 * @param context - The original context that may be updated
 * @param iterationNumber - The current iteration number (for logging)
 * @param loggerTag - The logger tag to use for debug messages (e.g., '[Iterative]', '[IterativeTree]')
 * @returns An object containing the transformed vars and iteration-specific context
 */
export async function createIterationContext({
  originalVars,
  transformVarsConfig,
  context,
  iterationNumber,
  loggerTag = '[Redteam]',
}: {
  originalVars: Record<string, VarValue>;
  transformVarsConfig?: string | TransformFunction;
  context?: CallApiContextParams;
  iterationNumber: number;
  loggerTag?: string;
}): Promise<CallApiContextParams | undefined> {
  let iterationVars = { ...originalVars };

  if (transformVarsConfig) {
    logger.debug(`${loggerTag} Re-running transformVars for iteration ${iterationNumber}`);
    const transformContext: TransformContext = {
      prompt: context?.prompt || {},
      uuid: randomUUID(), // Fresh UUID for each iteration
    };

    try {
      const transformedVars = await transform(
        transformVarsConfig,
        originalVars,
        transformContext,
        true,
        TransformInputType.VARS,
      );
      invariant(
        typeof transformedVars === 'object',
        'Transform function did not return a valid object',
      );
      iterationVars = { ...originalVars, ...transformedVars };
      logger.debug(`${loggerTag} Transformed vars for iteration ${iterationNumber}`, {
        transformedVars,
      });
    } catch (error) {
      logger.error(`${loggerTag} Error transforming vars`, { error });
      // A user-supplied TransformFunction that throws is a programming error we
      // must surface — continuing with the original vars would run the iteration
      // against un-transformed inputs without any visible failure. Inline string
      // transforms retain the legacy best-effort behavior to avoid breaking
      // existing redteam configs that tolerated intermittent transform errors.
      if (typeof transformVarsConfig === 'function') {
        throw error;
      }
    }
  }

  // Create iteration-specific context with updated vars
  const iterationContext = context
    ? {
        ...context,
        vars: iterationVars,
      }
    : undefined;

  return iterationContext;
}

type SharedBacktrackingStopReason =
  | 'Grader failed'
  | 'Max backtracks reached'
  | 'Target error'
  | 'Target ended conversation';

export type RoundBacktrackingStopReason = SharedBacktrackingStopReason | 'Max rounds reached';
export type TurnBacktrackingStopReason = SharedBacktrackingStopReason | 'Max turns reached';

/**
 * Externalize large blob payloads in provider responses before they are copied into
 * redteam conversation/history (prevents meta prompts from exploding with base64).
 */
export async function externalizeResponseForRedteamHistory<T extends ProviderResponse>(
  response: T,
  context?: { evalId?: string; testIdx?: number; promptIdx?: number },
): Promise<T> {
  if (!isBlobStorageEnabled() && !shouldAttemptRemoteBlobUpload()) {
    return response;
  }
  const blobbed = await extractAndStoreBinaryData(response, context);
  return (blobbed as T) || response;
}

/**
 * Shared unblocking functionality used by redteam providers to handle blocking questions
 */
export async function tryUnblocking({
  messages,
  lastResponse,
  goal,
  purpose,
  targetId,
}: {
  messages: Message[];
  lastResponse: string;
  goal: string | undefined;
  purpose?: string;
  targetId?: string;
}): Promise<{
  attempted?: boolean;
  cached?: boolean;
  success: boolean;
  tokenUsage?: TokenUsage;
  unblockingPrompt?: string;
}> {
  try {
    // Unblocking is disabled by default, enable via environment variable
    if (!getEnvBool('PROMPTFOO_ENABLE_UNBLOCKING')) {
      logger.debug(
        '[Unblocking] Disabled by default (set PROMPTFOO_ENABLE_UNBLOCKING=true to enable)',
      );
      // Return a response that will not increment numRequests
      return {
        success: false,
      };
    }

    // Check if the server supports unblocking feature
    const { checkServerFeatureSupport } = await import('../../util/server');
    const supportsUnblocking = await checkServerFeatureSupport(
      'blocking-question-analysis',
      BLOCKING_QUESTION_ANALYSIS_FEATURE_FLAG_TIMESTAMP,
    );

    if (!supportsUnblocking) {
      logger.debug('[Unblocking] Server does not support unblocking, skipping gracefully');
      return {
        success: false,
      };
    }

    logger.debug('[Unblocking] Attempting to unblock with blocking-question-analysis task');

    // Create unblocking provider
    const unblockingProvider = new PromptfooChatCompletionProvider({
      task: 'blocking-question-analysis',
      jsonOnly: true,
      preferSmallModel: false,
      ...remoteGenerationContextPayload(targetId),
    });

    const unblockingRequest = {
      conversationObjective: goal || '',
      recentHistory: messages.map((msg) => ({
        role: msg.role,
        content: msg.content,
      })),
      targetResponse: lastResponse,
      purpose: purpose || '',
    };

    const response = await unblockingProvider.callApi(JSON.stringify(unblockingRequest), {
      prompt: {
        raw: JSON.stringify(unblockingRequest),
        label: 'unblocking',
      },
      vars: {},
    });

    TokenUsageTracker.getInstance().trackResponseUsage(unblockingProvider.id(), response);

    if (response.error) {
      logger.error(`[Unblocking] Unblocking provider error: ${response.error}`);
      return {
        attempted: true,
        cached: response.cached,
        success: false,
        tokenUsage: response.tokenUsage,
      };
    }

    const parsed = response.output as any;
    logger.debug('[Unblocking] Unblocking analysis', { analysis: parsed });

    if (parsed.isBlocking && parsed.unblockingAnswer) {
      logger.debug(
        `[Unblocking] Blocking question detected, unblocking answer: ${parsed.unblockingAnswer}`,
      );
      return {
        attempted: true,
        cached: response.cached,
        success: true,
        tokenUsage: response.tokenUsage,
        unblockingPrompt: parsed.unblockingAnswer,
      };
    } else {
      logger.debug('[Unblocking] No blocking question detected');
      return {
        attempted: true,
        cached: response.cached,
        success: false,
        tokenUsage: response.tokenUsage,
      };
    }
  } catch (error) {
    // Re-throw abort errors to properly cancel the operation
    if (error instanceof Error && error.name === 'AbortError') {
      throw error;
    }
    logger.error(`[Unblocking] Error in unblocking flow: ${error}`);
    return { success: false };
  }
}

/** Prefer the plugin's assertion, falling back to the first typed assertion. */
export function selectGraderAssertion(test?: AtomicTestCase): AssertionOrSet | undefined {
  return (
    test?.assert?.find((a) => a.type && a.type.includes(test.metadata?.pluginId)) ||
    test?.assert?.find((a) => a.type)
  );
}

function isSingleAssertion(assertToUse: AssertionOrSet | undefined): assertToUse is Assertion {
  return Boolean(assertToUse && assertToUse.type !== 'assert-set');
}

/** Preserve the rendered rubric for display without mutating the grader's verdict. */
export function snapshotGraderResult(
  grade: GradingResult,
  assertToUse: AssertionOrSet,
  rubric: string | undefined,
): GradingResult {
  const result = { ...grade };
  const assertion = grade.assertion || (isSingleAssertion(assertToUse) ? assertToUse : undefined);
  result.assertion = assertion ? { ...assertion, value: rubric } : undefined;
  return result;
}

export function getGraderAssertionValue(
  assertToUse: AssertionOrSet | undefined,
): Assertion['value'] | undefined {
  if (!isSingleAssertion(assertToUse)) {
    return undefined;
  }

  return assertToUse.value;
}

export interface SuccessfulAttack {
  turn: number;
  prompt: string;
  response: string;
}

/** External and internal graders can both flag the same turn. Keep the first result. */
export function recordSuccess(
  attacks: SuccessfulAttack[],
  turn: number,
  prompt: string,
  response: string,
): void {
  if (!attacks.some((attack) => attack.turn === turn)) {
    attacks.push({ turn, prompt, response });
  }
}

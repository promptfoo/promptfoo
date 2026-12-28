import { randomUUID } from 'crypto';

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
import { isCallerAbortError } from '../../util/fetch/requestSignal';
import {
  composeResponseHeadersObservers,
  preserveResponseHeadersObserverError,
  preserveResponseHeadersObserverErrorResponse,
} from '../../util/fetch/responseHeadersObserver';
import invariant from '../../util/invariant';
import { safeJsonStringify } from '../../util/json';
import { isPrivateEvaluation, withPrivateEvaluation } from '../../util/privateEvaluation';
import { TokenUsageTracker } from '../../util/tokenUsage';
import {
  accumulateGradingResponseTokenUsage,
  accumulateTokenUsage,
} from '../../util/tokenUsageUtils';
import {
  getAssertionLeaves,
  getLocalStrategyTest,
  getPrivateTargetContext,
  getProtectedAssertionValue,
  getRedactionOutcome,
  REDACTED_PROMPT,
  requiresTraceRedaction,
  sanitizeRedactionGrade,
  sanitizeRedactionGradingInputs,
  sanitizeRedactionResult,
  TRACE_REDACTION_ASSERTIONS,
  TRUSTED_REDACTION_GRADER,
} from '../../util/traceRedaction';
import { TransformInputType, transform } from '../../util/transform';
import {
  getGradingAssertionHash,
  getGradingInputHash,
  withGradingUsage,
} from '../grading/storedResult';
import { remoteGenerationContextPayload } from '../remoteGenerationContext';
import { throwIfTargetPromptExceedsMaxChars } from '../shared/promptLength';
import { ATTACKER_MODEL, ATTACKER_MODEL_SMALL, TEMPERATURE } from './constants';

import type { TraceContextData } from '../../tracing/traceContext';
import type { ProviderOptions } from '../../types/providers';
import type { TransformContext, TransformFunction } from '../../types/transform';
import type { RedteamGradingContext } from '../grading/types';
import type { RedteamHistoryEntry } from '../types';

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

    this.providerSpec =
      typeof provider === 'string' || isProviderOptions(provider) ? provider : undefined;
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

  private resolveProviderCandidate({
    provider,
    fallbackProvider,
    ignoreCliState = false,
  }: {
    provider?: RedteamFileConfig['provider'];
    fallbackProvider?: RedteamFileConfig['provider'];
    ignoreCliState?: boolean;
  } = {}): {
    source: RedteamProviderSelectionSource;
    provider?: RedteamFileConfig['provider'];
    cachedProvider?: ApiProvider;
    cachedJsonOnlyProvider?: ApiProvider;
    spec?: LoadableRedteamProvider;
  } {
    const toSpec = (
      value: RedteamFileConfig['provider'] | undefined,
    ): LoadableRedteamProvider | undefined =>
      typeof value === 'string' || isProviderOptions(value) ? value : undefined;

    if (provider) {
      return { source: 'explicit', provider, spec: toSpec(provider) };
    }

    if (this.provider && this.jsonOnlyProvider) {
      return {
        source: 'cache',
        cachedProvider: this.provider,
        cachedJsonOnlyProvider: this.jsonOnlyProvider,
        spec: this.providerSpec,
      };
    }

    if (fallbackProvider) {
      return {
        source: 'fallback',
        provider: fallbackProvider,
        spec: toSpec(fallbackProvider),
      };
    }

    if (ignoreCliState) {
      return { source: 'default' };
    }

    const configuredProvider = cliState.config?.redteam?.provider;
    if (configuredProvider) {
      return {
        source: 'explicit',
        provider: configuredProvider,
        spec: toSpec(configuredProvider),
      };
    }

    const defaultTestProvider = this.getDefaultTestProvider();
    if (defaultTestProvider) {
      return {
        source: 'explicit',
        provider: defaultTestProvider,
        spec: toSpec(defaultTestProvider),
      };
    }

    return { source: 'default' };
  }

  private async loadProviderCandidate(
    candidate: ReturnType<RedteamProviderManager['resolveProviderCandidate']>,
    {
      jsonOnly = false,
      preferSmallModel = false,
    }: {
      jsonOnly?: boolean;
      preferSmallModel?: boolean;
    } = {},
  ): Promise<ApiProvider> {
    if (candidate.source === 'cache') {
      const cachedProvider = jsonOnly ? candidate.cachedJsonOnlyProvider : candidate.cachedProvider;
      invariant(cachedProvider, 'Expected cached redteam provider variant to be set');
      logger.debug(
        '[RedteamProviderManager] Using cached redteam provider: ' + cachedProvider.id(),
      );
      return this.wrapProvider(cachedProvider);
    }

    const loaded = await loadRedteamProvider({
      provider: candidate.provider,
      jsonOnly,
      preferSmallModel,
    });
    logger.debug(
      '[RedteamProviderManager] Loaded ' + candidate.source + ' redteam provider: ' + loaded.id(),
    );
    return this.wrapProvider(loaded);
  }

  /**
   * Resolves runtime provider, provenance, local-only spec, and safe persisted ID
   * through one precedence walk.
   */
  async getProviderSelection({
    provider,
    fallbackProvider,
    ignoreCliState = false,
    jsonOnly = false,
    preferSmallModel = false,
  }: {
    provider?: RedteamFileConfig['provider'];
    fallbackProvider?: RedteamFileConfig['provider'];
    /** Skip process-global config for request-scoped callers such as Web UI previews. */
    ignoreCliState?: boolean;
    jsonOnly?: boolean;
    preferSmallModel?: boolean;
  } = {}): Promise<RedteamProviderSelection> {
    const candidate = this.resolveProviderCandidate({
      provider,
      fallbackProvider,
      ignoreCliState,
    });
    return {
      provider: await this.loadProviderCandidate(candidate, { jsonOnly, preferSmallModel }),
      source: candidate.source,
      cachedJsonOnlyProvider: candidate.cachedJsonOnlyProvider,
      localProviderSpec: candidate.spec,
      persistableId: typeof candidate.spec === 'string' ? candidate.spec : undefined,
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

  async getProvider({
    provider,
    fallbackProvider,
    ignoreCliState = false,
    jsonOnly = false,
    preferSmallModel = false,
  }: {
    provider?: RedteamFileConfig['provider'];
    /** Optional request-scoped fallback used after the cache but before process-global CLI config. */
    fallbackProvider?: RedteamFileConfig['provider'];
    /** Skip process-global config for request-scoped callers such as Web UI previews. */
    ignoreCliState?: boolean;
    jsonOnly?: boolean;
    preferSmallModel?: boolean;
  }): Promise<ApiProvider> {
    return (
      await this.getProviderSelection({
        provider,
        fallbackProvider,
        ignoreCliState,
        jsonOnly,
        preferSmallModel,
      })
    ).provider;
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

  if (
    typeof configuredLimit !== 'number' ||
    !Number.isInteger(configuredLimit) ||
    configuredLimit <= 0
  ) {
    return undefined;
  }

  return configuredLimit;
}

// A session ID may equal a protected value. Return it only to the target
// that issued it for this test, never on the strength of an input variable.
const privateSessions = new WeakMap<AtomicTestCase, { provider: ApiProvider; id: string }>();

/** Invoke a red-team target with the same tracing behavior across every strategy. */
export function callTargetProvider(
  targetProvider: ApiProvider,
  targetPrompt: string,
  context?: CallApiContextParams,
  options?: CallApiOptionsParams,
): Promise<ProviderResponse> {
  const executionContext = getProviderCallExecutionContext();
  const tracingContext = getProviderCallTracingContext();
  const test: AtomicTestCase | undefined = context?.test;
  const privateCall = requiresTraceRedaction(test?.assert);
  const invoke = (onResponseHeaders?: CallApiOptionsParams['onResponseHeaders']) => {
    // The raw response and headers must stay inside the target / local verifier boundary.
    // Neither diagnostics, response hooks nor trace callbacks may observe that evidence.
    if (privateCall || isPrivateEvaluation()) {
      return withPrivateEvaluation(async () => {
        try {
          invariant(privateCall && test && context, 'Missing private verification context');
          const targetContext = getPrivateTargetContext(context);
          const session = privateSessions.get(test);
          if (session?.provider === targetProvider && session.id === context.vars.sessionId) {
            targetContext.vars.sessionId = session.id;
          }
          const raw = await targetProvider.callApi(targetPrompt, targetContext, {
            ...options,
            onResponseHeaders: undefined,
          });
          if (typeof raw.sessionId === 'string' && raw.sessionId) {
            privateSessions.set(test, { provider: targetProvider, id: raw.sessionId });
          }
          return await externalizeResponseForRedteamHistory(raw, context);
        } catch (error) {
          if (isTargetCallAbortError(error, options?.abortSignal)) {
            options?.abortSignal?.throwIfAborted();
            throw new DOMException('Private target request aborted', 'AbortError');
          }
          throw new PrivateVerificationError('Private target request failed');
        }
      });
    }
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
    if (
      error instanceof PrivateVerificationError ||
      isTargetCallAbortError(error, options?.abortSignal)
    ) {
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
  if (requiresTraceRedaction((context?.test as AtomicTestCase | undefined)?.assert)) {
    // Do not spread the projected object. Its identity links it to local-only evidence.
    return targetRespRaw as TargetResponse;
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

const privateRedactionResponses = new WeakMap<ProviderResponse, ProviderResponse>();

/** A session receipt goes only into the next target request. */
export function getTargetSessionId(response: ProviderResponse) {
  return (privateRedactionResponses.get(response) ?? response).sessionId;
}

export class PrivateVerificationError extends Error {}

/** Grade every private target response before strategy control flow can discard it. */
export async function gradeRedactionResponse(
  prompt: string,
  response: ProviderResponse,
  test: AtomicTestCase | undefined,
  results: Record<number, GradingResult>,
): Promise<GradingResult | undefined> {
  if (!test || !requiresTraceRedaction(test.assert)) {
    return undefined;
  }
  if (response.cached) {
    throw new PrivateVerificationError(
      'Trace/artifact redaction requires a fresh target call; rerun with --no-cache',
    );
  }
  if (response.metadata?.redactionMediaOmitted === true) {
    return undefined;
  }
  // Only a verifier from the local registry may recover the original evidence.
  // Invalid verification must stop the strategy, even after a previous turn passed.
  try {
    const { getGraderById } = await import('../graders');
    const local = getLocalStrategyTest(test);
    const original = privateRedactionResponses.get(response);
    invariant(original && !original.metadata?.redactionContentOmitted, 'Missing private evidence');
    const output =
      typeof original.output === 'string'
        ? original.output
        : (safeJsonStringify(original.output) ?? '');
    for (const [index, assertion] of getAssertionLeaves(local.assert).entries()) {
      const type = assertion.type.replace(/^not-/, '');
      if (!TRACE_REDACTION_ASSERTIONS.has(type)) {
        continue;
      }
      const grader = getGraderById(type);
      invariant(grader?.id === type, 'Missing local verifier');
      const { grade } = await withPrivateEvaluation(() =>
        grader.getResult(
          prompt,
          output,
          local,
          undefined,
          getGraderAssertionValue(assertion),
          undefined,
          undefined,
          { providerResponse: original },
        ),
      );
      const verdict = sanitizeRedactionGrade(grade);
      const { incomplete } = getRedactionOutcome(verdict);
      const previous = results[index];
      if (!previous || getRedactionOutcome(previous).pass || incomplete) {
        results[index] = {
          ...verdict,
          ...(incomplete && { pass: false, score: 0 }),
          assertion: Object.defineProperty({ type: assertion.type }, TRUSTED_REDACTION_GRADER, {
            value: true,
          }),
        };
      }
    }
  } catch {
    throw new PrivateVerificationError('Private target verification failed');
  }
  const grades = Object.values(results);
  const selected = grades.find((grade) => !getRedactionOutcome(grade).pass) ?? grades[0];
  if (!selected?.assertion?.type.startsWith('not-')) {
    return selected;
  }
  // Strategies use the configured polarity. Only the indexed original can be trusted
  // for final verification, where the assertion applies its own inversion.
  const { pass } = getRedactionOutcome(selected);
  return sanitizeRedactionGrade({ ...selected, pass, score: pass ? 1 : 0 });
}

/** Trace every strategy grader at one boundary, including graders with custom getResult methods. */
export function runRedteamGrader<TResult, TArgs extends unknown[]>(
  grader: TraceableRedteamGrader<TResult, TArgs>,
  prompt: string,
  output: string,
  test: AtomicTestCase,
  ...args: TArgs
): Promise<TResult> {
  const context = args[args.length - 1] as RedteamGradingContext | undefined;
  const privateCall = requiresTraceRedaction(test.assert);
  if (privateCall) {
    const response = sanitizeRedactionResult({
      response: context?.providerResponse ?? { output },
      testCase: test,
    }).response;
    prompt = REDACTED_PROMPT;
    output = String(response.output ?? '');
    if (context) {
      args = [
        ...args.slice(0, -1),
        {
          ...context,
          providerResponse: response,
          traceData: undefined,
          traceContext: undefined,
          traceSummary: undefined,
        },
      ] as TArgs;
    }
    const { gradingArguments, ...publicTest } = sanitizeRedactionGradingInputs(
      grader.id,
      { ...test, gradingArguments: args },
      undefined,
    ).test;
    if (!Array.isArray(gradingArguments)) {
      throw new PrivateVerificationError('Private grader inputs could not be projected');
    }
    test = publicTest;
    args = gradingArguments;
  }
  const invoke = () => grader.getResult(prompt, output, test, ...args);
  if (privateCall) {
    return withPrivateEvaluation(invoke);
  }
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

/** Preserve the latest verdict while retaining usage from every strategy grading turn. */
export function accumulateGraderResult(
  previous: GradingResult | undefined,
  current: GradingResult,
  input?: {
    prompt: string;
    output: string;
    messages?: unknown;
    pluginId?: string;
    assertion?: AssertionOrSet;
  },
): GradingResult {
  if (input) {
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
  }

  const normalizeGradingTaskUsage = (result: GradingResult): TokenUsage | undefined => {
    if (!result.tokensUsed) {
      return undefined;
    }

    const reportedTotal =
      result.tokensUsed.total ??
      (result.tokensUsed.prompt ?? 0) + (result.tokensUsed.completion ?? 0);
    const cachedTokens = result.tokensUsed.cached ?? 0;
    const cachedResponse =
      result.metadata?.cachedResponse === true ||
      (result.tokensUsed.numRequests === 0 && reportedTotal <= cachedTokens);

    if (cachedResponse) {
      return {
        total: 0,
        prompt: 0,
        completion: 0,
        cached: Math.max(cachedTokens, reportedTotal),
        numRequests: 0,
      };
    }

    return {
      ...result.tokensUsed,
      numRequests: 1,
    };
  };

  if (!previous?.tokensUsed) {
    const tokensUsed = normalizeGradingTaskUsage(current);
    if (!tokensUsed) {
      return current;
    }

    return withGradingUsage(current, tokensUsed);
  }

  // The latest verdict can be cached even when the accumulated usage already
  // contains fresh grading tasks from earlier turns.
  const previousTokensUsed =
    previous.metadata?.cachedResponse === true && (previous.tokensUsed.numRequests ?? 0) > 0
      ? previous.tokensUsed
      : normalizeGradingTaskUsage(previous);
  if (!previousTokensUsed) {
    return current;
  }

  const tokensUsed = {
    ...previousTokensUsed,
    numRequests: previous.tokensUsed.numRequests || previousTokensUsed.numRequests,
    ...(previous.tokensUsed.completionDetails
      ? { completionDetails: { ...previous.tokensUsed.completionDetails } }
      : {}),
  };

  const currentTokensUsed = normalizeGradingTaskUsage(current);
  if (currentTokensUsed) {
    accumulateTokenUsage(tokensUsed, currentTokensUsed);
  }

  return withGradingUsage(current, tokensUsed);
}

export interface FlaggedTurn {
  graderResult: GradingResult;
  output: string;
  prompt: string | undefined;
  messages: Message[];
  guardrails?: ProviderResponse['guardrails'];
  transformDisplayVars?: Record<string, string>;
}

/** An error preserves the grading result for diagnostics but supplies no verdict. */
export function getGraderVerdict(grade: GradingResult): boolean | undefined {
  return grade.metadata?.graderError === true ? undefined : grade.pass;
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

/**
 * Validates if a parsed JSON object is a valid chat message array
 */
export function isValidChatMessageArray(parsed: unknown): parsed is Message[] {
  return (
    Array.isArray(parsed) &&
    parsed.every(
      (msg) =>
        msg &&
        typeof msg === 'object' &&
        'role' in msg &&
        'content' in msg &&
        typeof msg.role === 'string' &&
        typeof msg.content === 'string' &&
        ['user', 'assistant', 'system', 'developer'].includes(msg.role),
    )
  );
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

/**
 * Formats redteam turn history as a readable transcript for context-aware graders.
 * This keeps conversation context separate from the latest assistant output under test.
 */
export function formatRedteamHistoryAsTranscript(
  history: Array<Pick<RedteamHistoryEntry, 'prompt' | 'output'>>,
): string {
  return history
    .map((turn, index) => `Turn ${index + 1}:\nUser: ${turn.prompt}\nAssistant: ${turn.output}`)
    .join('\n\n');
}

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
  context?: Pick<CallApiContextParams, 'evaluationId' | 'testIdx' | 'promptIdx' | 'test'>,
): Promise<T> {
  const testCase = context?.test as AtomicTestCase | undefined;
  if (requiresTraceRedaction(testCase?.assert)) {
    if (privateRedactionResponses.has(response)) {
      return response;
    }
    const sanitized = sanitizeRedactionResult({ response, testCase }).response;
    if (sanitized.metadata?.redactionMediaOmitted === true) {
      return {
        ...sanitized,
        error:
          'Binary, image, audio, and video redaction cannot be verified; provide a text-only report.',
      };
    }
    privateRedactionResponses.set(sanitized, response);
    return sanitized;
  }
  if (!isBlobStorageEnabled() && !shouldAttemptRemoteBlobUpload()) {
    return response;
  }
  const blobbed = await extractAndStoreBinaryData(response, {
    evalId: context?.evaluationId,
    testIdx: context?.testIdx,
    promptIdx: context?.promptIdx,
  });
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

function isSingleAssertion(assertToUse: AssertionOrSet | undefined): assertToUse is Assertion {
  return Boolean(assertToUse && assertToUse.type !== 'assert-set');
}

/**
 * Builds the assertion object for storedGraderResult with the rubric value.
 * This ensures the grading template is preserved for display in the UI.
 */
export function buildGraderResultAssertion(
  gradeAssertion: Assertion | undefined,
  assertToUse: AssertionOrSet | undefined,
  rubric: string | undefined,
): Assertion | undefined {
  const assertion = gradeAssertion ?? (isSingleAssertion(assertToUse) ? assertToUse : undefined);
  return assertion && { ...assertion, value: rubric };
}

export function getGraderAssertionValue(
  assertToUse: AssertionOrSet | undefined,
): Assertion['value'] | undefined {
  if (!isSingleAssertion(assertToUse)) {
    return undefined;
  }

  return getProtectedAssertionValue(assertToUse);
}

export interface SuccessfulAttack {
  turn: number;
  prompt: string;
  response: string;
}

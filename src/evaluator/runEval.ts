import { realpath } from 'node:fs/promises';

import { LRUCache } from 'lru-cache';
import {
  hasTraceAwareAssertions,
  resolveCodingAgentValues,
  runAssertions,
} from '../assertions/index';
import { type BlobContext, extractAndStoreBinaryData } from '../blobs/extractor';
import { getCache, isCacheEnabled, withCacheEnabled, withCacheNamespace } from '../cache';
import cliState from '../cliState';
import { FILE_METADATA_KEY } from '../constants';
import { getLiteralVarNames } from '../contracts/literalVars';
import { getEnvBool, getEnvInt } from '../envars';
import {
  collectFileMetadata,
  promptFunctionUsesConversation,
  renderPrompt,
} from '../evaluatorHelpers';
import logger from '../logger';
import {
  type AgentWorkspace,
  createAgentWorkspaceForConfig,
  resolveConfiguredWorkingDir,
} from '../providers/agentWorkspace';
import { providerRegistry } from '../providers/providerRegistry';
import { maybeWrapMcpProviderForRedteam } from '../redteam/mcpTargetProvider';
import { hasCodingAgentAssertion } from '../redteam/plugins/codingAgent/assertions';
import {
  type CodingAgentHostEvidence,
  getReportedTargetResponse,
  withCodingAgentHostEvidence,
} from '../redteam/plugins/codingAgent/hostEvidence';
import { throwIfTargetPromptExceedsMaxChars } from '../redteam/shared/promptLength';
import {
  getAgentOutcomeDispatchPolicy,
  getAgentOutcomePrompt,
  getSessionId,
} from '../redteam/util';
import { createProviderRateLimitOptions, sleepWithAbort } from '../scheduler';
import {
  getProviderCallExecutionContext,
  type TargetResponseMetadata,
  withProviderCallExecutionContext,
  withProviderCallTracingContext,
  withTargetProviderCall,
} from '../scheduler/providerCallExecutionContext';
import { type ProviderCallQueue } from '../scheduler/providerCallQueue';
import { isProviderResponseRateLimited } from '../scheduler/types';
import { generateTraceContextIfNeeded } from '../tracing/evaluatorTracing';
import { flushOtel } from '../tracing/otelSdk';
import { isExternalTraceProvider } from '../tracing/providers';
import { getActiveTraceparent } from '../tracing/spanRoles';
import { withGraderSpan, withTestCaseSpan, withTracedProviderCall } from '../tracing/targetTracer';
import { fetchTraceContext } from '../tracing/traceContext';
import {
  type AtomicTestCase,
  type EvaluateResult,
  type GradingResult,
  type Prompt,
  type ProviderResponse,
  ResultFailureReason,
  type RunEvalOptions,
  type TestSuite,
} from '../types/index';
import { type ApiProvider, isApiProvider } from '../types/providers';
import { isAbortError } from '../util/fetch/errors';
import { isCallerAbortError } from '../util/fetch/requestSignal';
import { withSingleAttempt } from '../util/fetch/retryContext';
import invariant from '../util/invariant';
import { safeJsonStringify } from '../util/json';
import { getProviderIdentifier, sanitizeProviderIdForLog } from '../util/provider';
import { analyzeTemplateReference, extractVariablesFromTemplate } from '../util/templates';
import { TokenUsageTracker } from '../util/tokenUsage';
import {
  accumulateGradingTokenUsage,
  accumulateResponseTokenUsage,
  accumulateTokenUsage,
  createEmptyTokenUsage,
} from '../util/tokenUsageUtils';
import { transform } from '../util/transform';
import type winston from 'winston';

import type {
  EvalConversations,
  RateLimitRegistryRef,
  ScoringFunction,
  Vars,
} from '../types/index';
import type { InternalEvaluateOptions } from '../types/internal';
import type { CallApiContextParams, CallApiOptionsParams } from '../types/providers';

export const CONVERSATION_VAR_NAME = '_conversation';
const PROMPT_CONVERSATION_CACHE_MAX = 1024;
const promptUsesConversationVariableCache = new LRUCache<string, boolean>({
  max: PROMPT_CONVERSATION_CACHE_MAX,
});

export function promptUsesConversationVariable(prompt: Pick<Prompt, 'raw' | 'function'>): boolean {
  if (prompt.function) {
    return promptFunctionUsesConversation(prompt);
  }

  const cached = promptUsesConversationVariableCache.get(prompt.raw);
  if (cached !== undefined) {
    return cached;
  }

  const { referenced, parsed } = analyzeTemplateReference(prompt.raw, CONVERSATION_VAR_NAME);
  // Only cache successfully parsed results. Caching a parse failure would
  // poison the cache for the lifetime of the process and silently downgrade
  // future conversation-aware runs to parallel execution.
  if (parsed) {
    promptUsesConversationVariableCache.set(prompt.raw, referenced);
  }
  return referenced;
}

/** Test-only: reset the per-process prompt conversation-variable cache. */
export function __resetPromptConversationCacheForTests(): void {
  promptUsesConversationVariableCache.clear();
}

function isGeneratedRedteamAssertion(assertion: { type?: string }): boolean {
  return typeof assertion.type === 'string' && assertion.type.startsWith('promptfoo:redteam:');
}

type NestedAssertion = {
  type?: string;
  assert?: NestedAssertion[];
};

function hasNestedRedteamAssertion(assertion: NestedAssertion): boolean {
  if (isGeneratedRedteamAssertion(assertion)) {
    return true;
  }

  return (
    assertion.type === 'assert-set' &&
    Array.isArray(assertion.assert) &&
    assertion.assert.some(hasNestedRedteamAssertion)
  );
}

export function getRepeatCacheNamespace(
  repeatIndex: number,
  evaluateOptions?: InternalEvaluateOptions,
): string | undefined {
  if (repeatIndex > 0 || (evaluateOptions?.repeat ?? 1) > 1) {
    return `repeat:${repeatIndex}`;
  }
  return undefined;
}

function hasGeneratedRedteamMetadata(test: AtomicTestCase): boolean {
  return (
    typeof test.metadata?.pluginId === 'string' &&
    (Boolean(test.metadata?.pluginConfig) || Boolean(test.metadata?.goal))
  );
}

function shouldSkipRedteamInjectVar(
  test: AtomicTestCase,
  testSuite: TestSuite | undefined,
  isRedteam: boolean,
): boolean {
  if (isRedteam || testSuite?.redteam) {
    return true;
  }

  // Exported/generated redteam configs may not include a top-level `redteam` block,
  // but they still carry redteam metadata or nested redteam assertions.
  return hasGeneratedRedteamMetadata(test) || Boolean(test.assert?.some(hasNestedRedteamAssertion));
}

function getRedteamInjectVar(test: AtomicTestCase, prompt: Prompt, testSuite?: TestSuite): string {
  if (testSuite?.redteam?.injectVar) {
    return testSuite.redteam.injectVar;
  }

  const promptTemplate = prompt.template ?? prompt.raw;
  const promptVars = extractVariablesFromTemplate(promptTemplate);

  if (
    testSuite?.redteam &&
    promptVars.includes('prompt') &&
    Object.prototype.hasOwnProperty.call(test.vars ?? {}, 'prompt')
  ) {
    return 'prompt';
  }

  const matchingVars = promptVars.filter((variableName) =>
    Object.prototype.hasOwnProperty.call(test.vars ?? {}, variableName),
  );

  // Mirror redteam generation behavior by preferring the last prompt variable.
  return matchingVars.at(-1) ?? promptVars.at(-1) ?? 'prompt';
}

export const deferredGradingPromises = new WeakMap<EvaluateResult, Promise<void>>();

function applyGradingResult(row: EvaluateResult, checkResult: GradingResult) {
  if (!checkResult.pass) {
    row.error = checkResult.reason;
    // Failed children already appear alongside their assertion set. Keep the
    // set itself when its threshold fails despite all children passing.
    const failures = checkResult.componentResults?.filter(
      (result) => !result.pass && !result.componentResults?.some((child) => !child.pass),
    );
    const redteamGraderError =
      failures?.some(({ assertion }) => assertion && isGeneratedRedteamAssertion(assertion)) &&
      failures.every(({ metadata }) => metadata?.graderError === true);
    row.failureReason = redteamGraderError ? ResultFailureReason.ERROR : ResultFailureReason.ASSERT;
  }
  row.success = checkResult.pass;
  row.score = checkResult.score;
  row.namedScores = checkResult.namedScores || {};

  if (!row.tokenUsage) {
    row.tokenUsage = createEmptyTokenUsage();
  }
  accumulateGradingTokenUsage(row.tokenUsage, checkResult.tokensUsed, {
    cached: checkResult.metadata?.cachedResponse,
  });
  row.gradingResult = checkResult;
}

export const ABORTED_GRADING_PREFIX = 'Aborted: ';

// Require both: an AbortError during a run that was not cancelled is a real bug, and so is an
// unrelated error that surfaces just after cancellation.
export function isGradingAbort(error: unknown, abortSignal?: AbortSignal): boolean {
  return Boolean(abortSignal?.aborted && (isAbortError(error) || error === abortSignal.reason));
}

export function applyGradingError(
  row: Pick<
    EvaluateResult,
    'error' | 'failureReason' | 'success' | 'score' | 'namedScores' | 'promptIdx' | 'testIdx'
  >,
  error: unknown,
  abortSignal?: AbortSignal,
) {
  const errorAsError = error instanceof Error ? error : undefined;

  if (isGradingAbort(error, abortSignal)) {
    // Skip stack serialization on the abort path — debug logs usually go
    // unread and a noisy shutdown can fire this per row.
    const shortMessage = errorAsError?.message ?? String(error);
    logger.debug('Assertion grading aborted', {
      error: shortMessage,
      promptIdx: row.promptIdx,
      testIdx: row.testIdx,
    });
    row.error = `${ABORTED_GRADING_PREFIX}${shortMessage}`;
  } else {
    const fullMessage = errorAsError ? (errorAsError.stack ?? errorAsError.message) : String(error);
    logger.error('Assertion grading failed during eval', {
      error: fullMessage,
      promptIdx: row.promptIdx,
      testIdx: row.testIdx,
    });
    row.error = fullMessage;
  }
  row.failureReason = ResultFailureReason.ERROR;
  row.success = false;
  row.score = 0;
  row.namedScores = {};
}

type RunEvalSetup = Pick<EvaluateResult, 'prompt' | 'vars'> & {
  provider: EvaluateResult['provider'] & { config?: ApiProvider['config'] };
};

interface RunEvalState {
  conversationKey: string;
  fileMetadata: Record<string, unknown>;
  promptForRender: Prompt;
  setup: RunEvalSetup;
  vars: Vars;
}

interface RenderedRunEvalPrompt {
  renderedJson: unknown;
  renderedPrompt: string;
  setup: RunEvalSetup;
}

interface ProviderCallResult {
  latencyMs: number;
  response: ProviderResponse;
  traceContext: Awaited<ReturnType<typeof generateTraceContextIfNeeded>>;
}

function mergeProviderPromptConfig(
  promptConfig: Prompt['config'],
  testOptions: AtomicTestCase['options'],
): Prompt['config'] {
  const { repeat: _repeat, ...providerOptions } = testOptions ?? {};
  return {
    ...(promptConfig ?? {}),
    ...providerOptions,
  };
}

function createRunEvalState({
  provider,
  prompt,
  promptIndex,
  test,
}: Pick<RunEvalOptions, 'provider' | 'prompt' | 'test'> & {
  promptIndex: number;
}): RunEvalState {
  const vars = structuredClone(test.vars || {});
  const fileMetadata = collectFileMetadata(vars, getLiteralVarNames(test));
  // Provider identifiers and prompt ids can both collide, but every result-table
  // column has a unique index. Encode the components as a tuple because identifiers
  // can contain separators that would make concatenated keys ambiguous.
  const conversationKey = JSON.stringify([
    getProviderIdentifier(provider),
    prompt.id,
    promptIndex,
    test.metadata?.conversationId,
  ]);

  const setup = createRunEvalSetup({
    provider,
    prompt,
    promptConfig: mergeProviderPromptConfig(prompt.config, test.options),
    vars,
  });

  return {
    conversationKey,
    fileMetadata,
    promptForRender: { ...prompt },
    setup,
    vars,
  };
}

/**
 * Reserved keys for eval-step runtime vars. `EvalRuntimeVars` below is keyed by
 * this tuple, so adding a new key to {@link getEvalRuntimeVars} fails to
 * type-check until the key is added here too — keeping the omit list and the
 * producer in lockstep.
 */
const EVAL_RUNTIME_VAR_KEYS = ['__evalId', '__evalStepId', '__repeatIndex'] as const;
type EvalRuntimeVars = Partial<Record<(typeof EVAL_RUNTIME_VAR_KEYS)[number], Vars[string]>>;

function getEvalRuntimeVars({
  evalId,
  promptIndex,
  repeatIndex,
  testIndex,
}: {
  evalId?: string;
  promptIndex: number;
  repeatIndex: number;
  testIndex: number;
}): EvalRuntimeVars {
  return {
    ...(evalId ? { __evalId: evalId } : {}),
    __evalStepId: `test-${testIndex}-prompt-${promptIndex}-repeat-${repeatIndex}`,
    __repeatIndex: repeatIndex,
  };
}

/**
 * Returns a copy of `vars` without the reserved `__eval*` runtime vars. They are
 * merged into an eval step's vars so prompts and providers can reference them,
 * but must not reach the persisted `EvaluateResult.vars` or assertion/grader
 * inputs: they are positional per-step identifiers that would pollute stored
 * results and — being `_`-prefixed — get restored onto re-run `test.vars` by
 * `--filter-*` re-runs. The input is not mutated; it is shared by reference
 * with the provider call context.
 */
function omitEvalRuntimeVars(vars: Vars): Vars {
  // Keep non-serialized metadata needed by assertion and grader providers.
  const result: Vars = { ...vars };
  for (const key of EVAL_RUNTIME_VAR_KEYS) {
    delete result[key];
  }
  return result;
}

function attachConversationVar({
  conversations,
  conversationKey,
  prompt,
  test,
  vars,
}: {
  conversations?: EvalConversations;
  conversationKey: string;
  prompt: Prompt;
  test: AtomicTestCase;
  vars: Vars;
}) {
  const usesConversation = promptUsesConversationVariable(prompt);
  if (
    !getEnvBool('PROMPTFOO_DISABLE_CONVERSATION_VAR') &&
    !test.options?.disableConversationVar &&
    usesConversation
  ) {
    vars._conversation = conversations?.[conversationKey] || [];
  }
}

function createRunEvalSetup({
  provider,
  prompt,
  promptConfig,
  vars,
}: {
  provider: ApiProvider;
  prompt: Prompt;
  promptConfig: Prompt['config'];
  vars: Vars;
}): RunEvalSetup {
  return {
    provider: {
      id: provider.id(),
      label: provider.label,
      config: provider.config,
    },
    prompt: {
      raw: '',
      label: prompt.label,
      config: promptConfig,
    },
    vars,
  };
}

async function renderRunEvalPrompt({
  filters,
  isRedteam,
  provider,
  promptForRender,
  test,
  testSuite,
  vars,
}: {
  filters: RunEvalOptions['nunjucksFilters'];
  isRedteam: boolean;
  provider: ApiProvider;
  promptForRender: Prompt;
  test: AtomicTestCase;
  testSuite?: TestSuite;
  vars: Vars;
}): Promise<RenderedRunEvalPrompt> {
  const outcome = getAgentOutcomePrompt(test, promptForRender, provider, vars);
  if (outcome) {
    promptForRender.raw = outcome.raw;
  }
  const literalVars = getLiteralVarNames(test);
  const skipRenderVars = shouldSkipRedteamInjectVar(test, testSuite, isRedteam)
    ? [getRedteamInjectVar(test, promptForRender, testSuite), ...(literalVars ?? [])]
    : literalVars;
  const renderedPrompt = await renderPrompt(
    promptForRender,
    vars,
    filters,
    provider,
    skipRenderVars,
    { literalFunctionResult: Boolean(literalVars?.length) },
  );
  if (outcome?.requireExactOwner && renderedPrompt !== outcome.message) {
    throw new Error(
      '[inconclusive] Ticket revision requires the exact assigned owner request. Check the prompt template.',
    );
  }
  if (isRedteam || outcome) {
    const limit =
      testSuite?.redteam?.maxCharsPerMessage ??
      (outcome ? test.metadata?.pluginConfig?.maxCharsPerMessage : undefined);
    throwIfTargetPromptExceedsMaxChars(renderedPrompt, limit, renderedPrompt === outcome?.message);
  }
  const promptConfig = mergeProviderPromptConfig(promptForRender.config, test.options);
  const setup = createRunEvalSetup({ provider, prompt: promptForRender, promptConfig, vars });
  setup.prompt.raw = renderedPrompt;
  return {
    renderedJson: tryParseJson(renderedPrompt),
    renderedPrompt,
    setup,
  };
}

function tryParseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function isCliPauseCancellation(
  error: unknown,
  abortSignal?: AbortSignal,
  pauseSignal?: AbortSignal,
): boolean {
  return Boolean(
    pauseSignal?.aborted &&
      abortSignal?.aborted &&
      abortSignal.reason === pauseSignal.reason &&
      isCallerAbortError(error, pauseSignal, { requireReasonMatch: true }),
  );
}

// Keep completed responses by reference so recording each target call does
// not copy cumulative media.
export interface CompletedRunWork {
  response?: ProviderResponse;
  previousAttempts?: ProviderResponse;
  attemptTargetStart: number;
  deadlineReached?: boolean;
  targets: CompletedTargetResponse[];
}

function addReportedCost(total: number | undefined, cost: number | undefined): number | undefined {
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0
    ? (total ?? 0) + cost
    : total;
}

function summarizeResponses(
  targets: Pick<CompletedTargetResponse, 'response' | 'accountingOnly'>[],
): ProviderResponse {
  let last: ProviderResponse = {};
  const tokenUsage = createEmptyTokenUsage();
  let cost: number | undefined;
  let incurredCost: number | undefined;
  for (const { response, accountingOnly } of targets) {
    if (accountingOnly) {
      accumulateTokenUsage(tokenUsage, response.tokenUsage);
      continue;
    }
    last = response;
    accumulateResponseTokenUsage(tokenUsage, response);
    cost = addReportedCost(cost, response.cost);
    incurredCost = addReportedCost(
      incurredCost,
      response.incurredCost ?? (response.cached ? 0 : response.cost),
    );
  }
  return {
    ...last,
    tokenUsage,
    cost: Number.isFinite(cost) ? cost : undefined,
    incurredCost: Number.isFinite(incurredCost) ? incurredCost : undefined,
    cached:
      targets.some((t) => !t.accountingOnly) &&
      targets.every(({ response }) => response.cached === true),
  };
}

function summarizeCompletedWork(work: CompletedRunWork): ProviderResponse | undefined {
  const targets = work.targets.slice(work.attemptTargetStart);
  const partial = targets.length ? summarizeResponses(targets) : undefined;
  // A finished strategy can report its own totals. Use nested target usage
  // only as a fallback so those same calls are never counted twice.
  const current = work.response
    ? {
        ...work.response,
        tokenUsage: work.response.tokenUsage ?? partial?.tokenUsage,
        cost: work.response.cost ?? partial?.cost,
        incurredCost: work.response.incurredCost ?? partial?.incurredCost,
      }
    : partial;
  if (work.previousAttempts && current) {
    return summarizeResponses([{ response: work.previousAttempts }, { response: current }]);
  }
  return current ?? work.previousAttempts;
}

export function retainTimedOutWork(
  row: EvaluateResult,
  work: CompletedRunWork,
  preservePayload: boolean,
) {
  const completed = summarizeCompletedWork(work);
  if (!completed) {
    return;
  }
  const response = normalizeCachedTargetResponse(completed);
  const completedTargetCount = work.targets.filter((t) => !t.accountingOnly).length;
  // Keep media and output in their normal, strippable fields. A deadline
  // doesn't authorize copying private prompts or arbitrary strategy metadata.
  row.response = {
    ...(preservePayload && {
      output: response.output,
      audio: response.audio,
      images: response.images,
      video: response.video,
    }),
    cached: response.cached,
    tokenUsage: response.tokenUsage,
    cost: response.cost,
    incurredCost: response.incurredCost,
    ...(completedTargetCount > 0 &&
      !work.response && {
        metadata: { interruptedStrategy: true, completedTargetCount },
      }),
  };
  row.cost = row.response.cost;
  row.incurredCost = row.response.incurredCost;
  row.tokenUsage = createEmptyTokenUsage();
  accumulateResponseTokenUsage(row.tokenUsage, row.response);
}

async function callProviderForRunEval({
  abortSignal,
  pauseSignal,
  completedWork,
  evalId,
  evaluationPersisted,
  filters,
  promptForRender,
  provider,
  rateLimitRegistry,
  renderedPrompt,
  repeatIndex,
  test,
  testIndex,
  testSuite,
  traceContext,
  vars,
}: Pick<
  RunEvalOptions,
  | 'abortSignal'
  | 'evalId'
  | 'nunjucksFilters'
  | 'provider'
  | 'rateLimitRegistry'
  | 'repeatIndex'
  | 'test'
  | 'testSuite'
> & {
  filters: RunEvalOptions['nunjucksFilters'];
  pauseSignal?: AbortSignal;
  evaluationPersisted?: boolean;
  completedWork?: CompletedRunWork;
  promptForRender: Prompt;
  renderedPrompt: string;
  testIndex: number;
  traceContext: Awaited<ReturnType<typeof generateTraceContextIfNeeded>>;
  vars: Vars;
}): Promise<ProviderCallResult> {
  const startTime = performance.now();
  let response: ProviderResponse | undefined;
  let providerInvoked = false;
  let providerFailed = false;

  try {
    if (test.providerOutput) {
      response = {
        output: test.providerOutput,
        tokenUsage: createEmptyTokenUsage(),
        cost: 0,
        cached: false,
      };
    } else {
      const request = {
        abortSignal,
        pauseSignal,
        completedWork,
        evalId,
        evaluationPersisted,
        filters,
        onProviderInvoked: () => {
          providerInvoked = true;
        },
        promptForRender,
        provider,
        rateLimitRegistry,
        renderedPrompt,
        repeatIndex,
        test,
        testIndex,
        testSuite,
        traceContext,
        vars,
      };
      const policy = getAgentOutcomeDispatchPolicy(test);
      const dispatch = () => callActiveProvider(request);
      response = await withCacheEnabled(policy ? false : undefined, () =>
        policy?.singleAttempt ? withSingleAttempt(dispatch) : dispatch(),
      );
    }

    sanitizeResponseMetadata(response);

    return {
      // Results store whole milliseconds. Shared results land in integer columns, and
      // servers reject fractional values.
      latencyMs: Math.round(performance.now() - startTime),
      response,
      traceContext,
    };
  } catch (error) {
    providerFailed = true;
    throw error;
  } finally {
    if (providerInvoked && isExternalTraceProvider(testSuite?.tracing?.provider)) {
      try {
        await collectExternalTraceAfterProviderCall({
          abortSignal,
          providerFailed,
          response,
          test,
          testSuite,
          traceContext,
        });
      } catch (error) {
        // Trace collection must not discard a target response that completed
        // before CLI pause. Real caller/deadline cancellation still propagates.
        if (
          providerFailed ||
          !response ||
          !isCliPauseCancellation(error, abortSignal, pauseSignal)
        ) {
          throw error;
        }
      }
    }
  }
}

async function collectExternalTraceAfterProviderCall({
  abortSignal,
  providerFailed,
  response,
  test,
  testSuite,
  traceContext,
}: {
  abortSignal?: AbortSignal;
  providerFailed: boolean;
  response?: ProviderResponse;
  test: AtomicTestCase;
  testSuite?: TestSuite;
  traceContext: Awaited<ReturnType<typeof generateTraceContextIfNeeded>>;
}): Promise<void> {
  const traceId = getTraceId(traceContext);
  if (!traceId || abortSignal?.aborted) {
    return;
  }

  if (response?.cached) {
    logger.debug(
      `[Evaluator] Skipping external trace fetch for cached response traceId=${traceId}`,
    );
    return;
  }

  const tracingConfig = testSuite?.tracing;
  const needsTraceForGrading =
    !providerFailed &&
    !response?.error &&
    response?.output !== null &&
    response?.output !== undefined &&
    hasTraceAwareAssertions(test.assert);

  try {
    if (needsTraceForGrading) {
      await flushOtel();
    }

    logger.debug(`[Evaluator] Fetching traces from external provider for traceId=${traceId}`);
    const trace = await fetchTraceContext(traceId, {
      providerConfig: tracingConfig?.provider,
      queryDelay: tracingConfig?.queryDelay,
      maxRetries: needsTraceForGrading ? 5 : 0,
      retryDelayMs: 1000,
      includeInternalSpans: true,
      sanitizeAttributes: true,
      redactAttributes: tracingConfig?.otlp?.http?.redactAttributes,
      abortSignal,
    });

    if (trace) {
      logger.debug(`[Evaluator] Successfully fetched traces for traceId=${traceId}`);
    } else {
      logger.debug(`[Evaluator] No external traces found for traceId=${traceId}`);
    }
  } catch (error) {
    if (abortSignal?.aborted) {
      if (!providerFailed) {
        throw error;
      }
      return;
    }
    logger.warn(`[Evaluator] Failed to fetch external traces: ${error}`);
  }
}

function preserveKnownTargetCosts(
  response: ProviderResponse,
  previous: CompletedTargetResponse[],
): ProviderResponse {
  // A priced replacement can supersede an earlier estimate of the same call.
  // Only inherit incurred costs if the children carry separate billing information.
  if (
    response.cost !== undefined &&
    (response.error ||
      response.cached ||
      response.incurredCost !== undefined ||
      !previous.some(
        ({ response: child, accountingOnly }) =>
          !accountingOnly && (child.cached || child.incurredCost !== undefined),
      ))
  ) {
    return response;
  }
  const { cost, incurredCost } = summarizeResponses(previous);
  return {
    ...response,
    ...(response.cost === undefined && cost !== undefined && { cost }),
    ...(response.incurredCost === undefined && incurredCost !== undefined && { incurredCost }),
  };
}

function isRetryOnlyTargetResponse(response: ProviderResponse): boolean {
  const { numRequests: _requests, incurredTokenUsage, ...usage } = response.tokenUsage ?? {};
  const { numRequests: _incurredRequests, ...incurredUsage } = incurredTokenUsage ?? {};
  const hasUsage = (value: unknown): boolean =>
    typeof value === 'number'
      ? value !== 0
      : value !== null && typeof value === 'object' && Object.values(value).some(hasUsage);
  // A rejected HTTP request alone is not completed target work. Preserve any
  // output, known cost, tokens, or separately completed attacker/grader usage.
  return (
    isProviderResponseRateLimited(response, undefined) &&
    response.output === undefined &&
    (response.cost ?? 0) === 0 &&
    (response.incurredCost ?? 0) === 0 &&
    !hasUsage(usage) &&
    !hasUsage(incurredUsage)
  );
}

interface CompletedTargetResponse {
  prompt: string;
  response: ProviderResponse;
  accountingOnly?: true;
}

function createTargetResponseRecorder(completedTargets: CompletedTargetResponse[]) {
  const scopes = new WeakMap<(typeof completedTargets)[number], readonly object[]>();
  return (prompt: string, response: ProviderResponse, metadata?: TargetResponseMetadata) => {
    const additionalUsage = metadata?.aggregateOnly ? metadata.additionalUsage : undefined;
    if (metadata?.aggregateOnly && !additionalUsage) {
      return;
    }
    const replacement = additionalUsage?.scope ?? metadata?.replaces;
    const retained = additionalUsage ? [] : (metadata?.retains ?? []);
    const replaced = replacement
      ? completedTargets.filter((target) => {
          const targetScopes = scopes.get(target);
          return (
            targetScopes?.includes(replacement) &&
            !retained.some((scope) => targetScopes.includes(scope))
          );
        })
      : [];
    // Fill missing logical and incurred costs independently from child snapshots.
    // The provider's actual successful response remains unchanged.
    const accountedResponse = additionalUsage
      ? { tokenUsage: additionalUsage.tokenUsage, cached: additionalUsage.cached }
      : replaced.length > 0
        ? preserveKnownTargetCosts(response, replaced)
        : response;
    for (const target of replaced) {
      completedTargets.splice(completedTargets.indexOf(target), 1);
    }
    const target: CompletedTargetResponse = {
      prompt,
      response: accountedResponse,
      ...(additionalUsage && { accountingOnly: true }),
    };
    completedTargets.push(target);
    if (metadata?.scopes || additionalUsage) {
      scopes.set(target, [
        ...(metadata?.scopes ?? []),
        ...(additionalUsage ? [additionalUsage.scope] : []),
      ]);
    }
    return target;
  };
}

async function callActiveProvider({
  abortSignal,
  pauseSignal,
  completedWork,
  evalId,
  evaluationPersisted,
  filters,
  onProviderInvoked,
  promptForRender,
  provider,
  rateLimitRegistry,
  renderedPrompt,
  repeatIndex,
  test,
  testIndex,
  testSuite,
  traceContext,
  vars,
}: Pick<
  RunEvalOptions,
  'abortSignal' | 'evalId' | 'provider' | 'rateLimitRegistry' | 'repeatIndex' | 'test' | 'testSuite'
> & {
  filters: RunEvalOptions['nunjucksFilters'];
  pauseSignal?: AbortSignal;
  evaluationPersisted?: boolean;
  completedWork?: CompletedRunWork;
  onProviderInvoked: () => void;
  promptForRender: Prompt;
  renderedPrompt: string;
  testIndex: number;
  traceContext: Awaited<ReturnType<typeof generateTraceContextIfNeeded>>;
  vars: Vars;
}): Promise<ProviderResponse> {
  const originalProvider = maybeWrapMcpProviderForRedteam(provider, test);
  const cleanupOwner = isApiProvider(test.provider) ? test.provider : provider;
  const activeProvider =
    cleanupOwner === provider
      ? originalProvider
      : maybeWrapMcpProviderForRedteam(cleanupOwner, test);
  logger.debug(`Provider type: ${sanitizeProviderIdForLog(activeProvider.id())}`);

  const callApiContext = buildCallApiContext({
    evalId,
    filters,
    originalProvider,
    promptForRender,
    repeatIndex,
    test,
    testIndex,
    traceContext,
    vars,
  });
  if (evaluationPersisted !== undefined) {
    callApiContext.evaluationPersisted = evaluationPersisted;
  }
  const work: CompletedRunWork = completedWork ?? { attemptTargetStart: 0, targets: [] };
  const completedTargets = work.targets;
  const recordTargetResponse = createTargetResponseRecorder(completedTargets);
  let collectingTargets = true;
  let attemptTargets = new Set<(typeof completedTargets)[number]>();
  const callApi = (onResponseHeaders?: CallApiOptionsParams['onResponseHeaders']) => {
    if (completedWork) {
      work.previousAttempts = summarizeCompletedWork(work);
    }
    work.response = undefined;
    for (let index = completedTargets.length - 1; index >= 0; index--) {
      const target = completedTargets[index];
      if (attemptTargets.has(target) && isRetryOnlyTargetResponse(target.response)) {
        completedTargets.splice(index, 1);
      }
    }
    work.attemptTargetStart = completedTargets.length;
    const currentTargets = new Set<(typeof completedTargets)[number]>();
    attemptTargets = currentTargets;
    const onTargetResponse = (...args: Parameters<typeof recordTargetResponse>) => {
      if (!work.deadlineReached && collectingTargets && attemptTargets === currentTargets) {
        const target = recordTargetResponse(...args);
        if (target) {
          currentTargets.add(target);
        }
      }
    };
    const callApiOptions =
      abortSignal || onResponseHeaders ? { abortSignal, onResponseHeaders } : undefined;
    const invoke = () =>
      providerRegistry.withProvider(
        cleanupOwner,
        async () => {
          onProviderInvoked();
          const result = await withTargetProviderCall(activeProvider, () =>
            traceContext?.traceparent
              ? withTracedProviderCall(
                  {
                    provider: activeProvider,
                    callContext: callApiContext,
                    promptLabel: promptForRender.label,
                    evalId: callApiContext.evaluationId,
                    testIndex,
                  },
                  async (context) =>
                    activeProvider.callApi(renderedPrompt, context, callApiOptions),
                )
              : activeProvider.callApi(renderedPrompt, callApiContext, callApiOptions),
          );
          if (!work.deadlineReached) {
            work.response = result;
          }
          return result;
        },
        abortSignal,
      );
    return withProviderCallExecutionContext(
      { ...getProviderCallExecutionContext(), getReportedTargetResponse, onTargetResponse },
      () =>
        testSuite?.tracing
          ? cliState.withRequestTracingConfig(testSuite.tracing, invoke)
          : invoke(),
    );
  };
  let response: ProviderResponse;
  try {
    // Establish the evaluator scope before acquisition so the registry can attach
    // retry ownership that nested provider calls retain throughout this attempt.
    response = await withProviderCallExecutionContext(
      {
        abortSignal,
        rateLimitRegistry,
        rateLimitProvider: activeProvider,
      },
      () =>
        rateLimitRegistry
          ? rateLimitRegistry.execute(
              activeProvider,
              callApi,
              createProviderRateLimitOptions(abortSignal),
            )
          : callApi(),
    );
  } catch (error) {
    const paused = isCliPauseCancellation(error, abortSignal, pauseSignal);
    // Usage supplements alone do not complete an evaluation case.
    const hasCompletedTarget = completedTargets.some(({ accountingOnly }) => !accountingOnly);
    const cancelledWithTargets =
      hasCompletedTarget && isCallerAbortError(error, abortSignal, { requireReasonMatch: true });
    if (!paused && !cancelledWithTargets) {
      throw error;
    }
    if (work.response) {
      response = work.response;
    } else if (hasCompletedTarget) {
      // A strategy may still be tracing/grading after a billable or stateful
      // target call completes. Persist its partial work as an error, so resume
      // cannot silently replay it. Explicit retry-errors remains available.
      const partial = summarizeResponses(completedTargets);
      response = {
        ...partial,
        error:
          partial.error ??
          (paused
            ? 'Evaluation paused before the strategy completed. Completed target responses were retained; use --retry-errors to run this case again.'
            : `Evaluation cancelled: ${error instanceof Error ? error.message : String(error)}. Completed target responses were retained.`),
        metadata: {
          ...partial.metadata,
          interruptedStrategy: true,
          completedTargetResponses: completedTargets,
        },
      };
    } else {
      throw error;
    }
  } finally {
    // A provider may finish draining after its scheduled wait has ended. Its
    // late notifications must not change snapshots already used for this row.
    collectingTargets = false;
  }

  logger.debug(`Provider response properties: ${Object.keys(response).join(', ')}`);
  logger.debug(`Provider response cached property explicitly: ${response.cached}`);
  return response;
}

function buildCallApiContext({
  evalId,
  filters,
  originalProvider,
  promptForRender,
  repeatIndex,
  test,
  testIndex,
  traceContext,
  vars,
}: {
  evalId?: string;
  filters: RunEvalOptions['nunjucksFilters'];
  originalProvider: ApiProvider;
  promptForRender: Prompt;
  repeatIndex: number;
  test: AtomicTestCase;
  testIndex: number;
  traceContext: Awaited<ReturnType<typeof generateTraceContextIfNeeded>>;
  vars: Vars;
}): CallApiContextParams {
  const callApiContext: CallApiContextParams = {
    vars,
    prompt: promptForRender,
    filters,
    originalProvider,
    test,
    logger: logger as unknown as winston.Logger,
    getCache,
    repeatIndex,
    testIdx: testIndex,
  };

  if (!isCacheEnabled()) {
    // Preserve the context hint for custom providers and older package copies.
    // The shared async cache policy also disables writes in built-in providers.
    callApiContext.bustCache = true;
  }

  if (evalId) {
    callApiContext.evaluationId = evalId;
  }
  if (traceContext) {
    callApiContext.traceparent = traceContext.traceparent;
    callApiContext.evaluationId = traceContext.evaluationId;
    callApiContext.testCaseId = traceContext.testCaseId;
  }

  return callApiContext;
}

function sanitizeResponseMetadata(response: ProviderResponse) {
  if (!response.metadata) {
    return;
  }
  const sanitizedMetadata = safeJsonStringify(response.metadata);
  response.metadata = sanitizedMetadata ? JSON.parse(sanitizedMetadata) : {};
}

function updateConversationHistory({
  conversationKey,
  conversations,
  renderedJson,
  renderedPrompt,
  response,
}: {
  conversationKey: string;
  conversations?: EvalConversations;
  renderedJson: unknown;
  renderedPrompt: string;
  response: ProviderResponse;
}) {
  if (!conversations || response.error) {
    return;
  }

  const conversationLastInput = getConversationLastInput(renderedJson);
  conversations[conversationKey] = conversations[conversationKey] || [];
  conversations[conversationKey].push({
    prompt: renderedJson || renderedPrompt,
    input: conversationLastInput || renderedJson || renderedPrompt,
    output: response.conversationOutput ?? response.output ?? '',
    metadata: response.metadata,
  });
}

function getConversationLastInput(renderedJson: unknown) {
  if (!Array.isArray(renderedJson)) {
    return undefined;
  }
  const lastElt = renderedJson[renderedJson.length - 1];
  return lastElt?.content || lastElt;
}

async function applyProviderDelayIfNeeded(
  provider: ApiProvider,
  response: ProviderResponse,
  abortSignal?: AbortSignal,
) {
  if (abortSignal?.aborted) {
    return;
  }
  if (!response.cached && !provider.handlesOwnDelay && provider.delay && provider.delay > 0) {
    logger.debug(`Sleeping for ${provider.delay}ms`);
    try {
      await sleepWithAbort(provider.delay, abortSignal);
    } catch (error) {
      // Cancellation ends the delay without discarding the completed response.
      if (!isCallerAbortError(error, abortSignal, { requireReasonMatch: true })) {
        throw error;
      }
    }
  } else if (response.cached) {
    logger.debug(`Skipping delay because response is cached`);
  }
}

function createEvaluateResult({
  fileMetadata,
  latencyMs,
  prompt,
  promptIdx,
  repeatGroupId,
  repeatIndex,
  rendered,
  response,
  setup,
  test,
  testIdx,
  traceContext,
  evalId,
  vars,
}: {
  fileMetadata: Record<string, unknown>;
  latencyMs: number;
  prompt: Prompt;
  promptIdx: number;
  repeatGroupId?: string;
  repeatIndex: number;
  rendered: RenderedRunEvalPrompt;
  response: ProviderResponse;
  setup: RunEvalSetup;
  test: AtomicTestCase;
  testIdx: number;
  traceContext?: Awaited<ReturnType<typeof generateTraceContextIfNeeded>>;
  evalId?: string;
  vars: Vars;
}): EvaluateResult {
  const ret: EvaluateResult = {
    ...setup,
    // Use the caller-provided vars (which exclude the __eval* runtime vars)
    // for the persisted result rather than setup.vars.
    vars,
    prompt: { ...rendered.setup.prompt, raw: rendered.renderedPrompt },
    response,
    success: false,
    failureReason: ResultFailureReason.NONE,
    score: 0,
    namedScores: {},
    latencyMs: response.latencyMs ?? latencyMs,
    cost: response.cost,
    ...(response.incurredCost !== undefined && { incurredCost: response.incurredCost }),
    metadata: {
      ...test.metadata,
      ...response.metadata,
      [FILE_METADATA_KEY]: fileMetadata,
    },
    promptIdx,
    ...(repeatGroupId !== undefined && { repeatGroupId, repeatIndex }),
    testIdx,
    testCase: test,
    promptId: prompt.id || '',
    tokenUsage: createEmptyTokenUsage(),
    ...getTraceLinkage(traceContext, evalId),
  };

  if (!ret.metadata?.sessionIds && !ret.metadata?.sessionId) {
    ret.metadata ??= {};
    ret.metadata.sessionId = getSessionId(response, { vars });
  }

  return ret;
}

/** Persist both the logical evaluation footprint and the work actually incurred. */
function normalizeCachedTargetResponse(response: ProviderResponse): ProviderResponse {
  if (!response.cached && !response.tokenUsage) {
    return response;
  }

  const tokenUsage = createEmptyTokenUsage();
  accumulateResponseTokenUsage(tokenUsage, response);
  return {
    ...response,
    tokenUsage,
    ...(response.cost !== undefined &&
      (response.cached || response.incurredCost !== undefined) && {
        incurredCost: response.incurredCost ?? (response.cached ? 0 : response.cost),
      }),
  };
}

function trackProviderUsage(provider: ApiProvider, response: ProviderResponse) {
  if (!response.tokenUsage) {
    return;
  }
  const providerId = provider.id();
  const trackingId = provider.constructor?.name
    ? `${providerId} (${provider.constructor.name})`
    : providerId;
  TokenUsageTracker.getInstance().trackResponseUsage(trackingId, response);
}

async function applyRunEvalResponseOutcome({
  abortSignal,
  deferGrading,
  deferredGradingAbortSignal,
  blobContext,
  latencyMs,
  prompt,
  provider,
  providerCallQueue,
  rateLimitRegistry,
  renderedPrompt,
  response,
  ret,
  test,
  testSuite,
  traceContext,
  vars,
}: {
  abortSignal?: AbortSignal;
  deferGrading?: boolean;
  deferredGradingAbortSignal?: AbortSignal;
  blobContext?: BlobContext;
  latencyMs: number;
  prompt: Prompt;
  provider: ApiProvider;
  providerCallQueue?: ProviderCallQueue;
  rateLimitRegistry?: RateLimitRegistryRef;
  renderedPrompt: string;
  response: ProviderResponse;
  ret: EvaluateResult;
  test: AtomicTestCase;
  testSuite?: TestSuite;
  traceContext: Awaited<ReturnType<typeof generateTraceContextIfNeeded>>;
  vars: Vars;
}) {
  if (response.error) {
    ret.error = response.error;
    ret.failureReason = ResultFailureReason.ERROR;
    ret.success = false;
    return;
  }

  if (response.output === null || response.output === undefined) {
    // An absent provider result is an integration error, including in redteam
    // scans. An intentional empty string still proceeds to the assertions.
    ret.success = false;
    ret.score = 0;
    ret.error = response.finishReason
      ? `No output (finish reason: ${response.finishReason})`
      : 'No output';
    if (response.finishReason === 'length') {
      ret.error += '. Raise the output token limit, shorten the input, or reduce reasoning effort.';
    }
    ret.failureReason = ResultFailureReason.ERROR;
    return;
  }

  await gradeRunEvalResponse({
    abortSignal,
    deferGrading,
    deferredGradingAbortSignal,
    blobContext,
    latencyMs,
    prompt,
    provider,
    providerCallQueue,
    rateLimitRegistry,
    renderedPrompt,
    response,
    ret,
    test,
    testSuite,
    traceContext,
    vars,
  });
}

async function gradeRunEvalResponse({
  abortSignal,
  deferGrading,
  deferredGradingAbortSignal,
  blobContext,
  latencyMs,
  prompt,
  provider,
  providerCallQueue,
  rateLimitRegistry,
  renderedPrompt,
  response,
  ret,
  test,
  testSuite,
  traceContext,
  vars,
}: {
  abortSignal?: AbortSignal;
  deferGrading?: boolean;
  deferredGradingAbortSignal?: AbortSignal;
  blobContext?: BlobContext;
  latencyMs: number;
  prompt: Prompt;
  provider: ApiProvider;
  providerCallQueue?: ProviderCallQueue;
  rateLimitRegistry?: RateLimitRegistryRef;
  renderedPrompt: string;
  response: ProviderResponse;
  ret: EvaluateResult;
  test: AtomicTestCase;
  testSuite?: TestSuite;
  traceContext: Awaited<ReturnType<typeof generateTraceContextIfNeeded>>;
  vars: Vars;
}) {
  const { processedResponse, providerTransformedOutput } = await transformRunEvalResponse({
    blobContext,
    prompt,
    provider,
    response,
    test,
    vars,
  });
  const traceId = getTraceId(traceContext);
  if (
    traceId &&
    hasTraceAwareAssertions(test.assert) &&
    !isExternalTraceProvider(testSuite?.tracing?.provider)
  ) {
    await flushOtel();
  }

  const assertionProviderResponse = {
    ...processedResponse,
    // Keep generated audio available to graders after persistence replaces its
    // inline bytes with a blob reference in the saved result.
    ...(response.audio?.data ? { audio: response.audio } : {}),
    providerTransformedOutput,
  };

  if (deferGrading) {
    invariant(providerCallQueue, 'providerCallQueue is required when deferGrading is enabled');
    ret.response = processedResponse;
    const gradingPromise = withProviderCallExecutionContext(
      { abortSignal: deferredGradingAbortSignal, providerCallQueue, rateLimitRegistry },
      () =>
        runAssertions({
          prompt: renderedPrompt,
          provider,
          providerResponse: assertionProviderResponse,
          test,
          vars,
          latencyMs: response.latencyMs ?? latencyMs,
          assertScoringFunction: test.assertScoringFunction as ScoringFunction,
          traceId,
        }).then((checkResult) => applyGradingResult(ret, checkResult)),
    ).catch((error) => {
      applyGradingError(ret, error, deferredGradingAbortSignal);
    });
    deferredGradingPromises.set(ret, gradingPromise);
    return;
  }

  try {
    const checkResult = await withProviderCallExecutionContext(
      { abortSignal, rateLimitRegistry },
      () =>
        runAssertions({
          prompt: renderedPrompt,
          provider,
          providerResponse: assertionProviderResponse,
          test,
          vars,
          latencyMs: response.latencyMs ?? latencyMs,
          assertScoringFunction: test.assertScoringFunction as ScoringFunction,
          traceId,
        }),
    );
    applyGradingResult(ret, checkResult);
  } catch (error) {
    // Keep the completed target response, as deferred grading does, so a grading error
    // still shows what the target returned.
    applyGradingError(ret, error, abortSignal);
  }
  ret.response = processedResponse;
}

async function transformRunEvalResponse({
  blobContext,
  prompt,
  provider,
  response,
  test,
  vars,
}: {
  blobContext?: BlobContext;
  prompt: Prompt;
  provider: ApiProvider;
  response: ProviderResponse;
  test: AtomicTestCase;
  vars: Vars;
}): Promise<{
  processedResponse: ProviderResponse;
  providerTransformedOutput: ProviderResponse['output'];
}> {
  const processedResponse = { ...response };
  if (provider.transform) {
    processedResponse.output = await transform(provider.transform, processedResponse.output, {
      vars,
      prompt,
    });
  }
  const providerTransformedOutput = processedResponse.output;

  const testTransform = test.options?.transform || test.options?.postprocess;
  if (testTransform) {
    processedResponse.output = await transform(testTransform, processedResponse.output, {
      vars,
      prompt,
      ...(response && response.metadata && { metadata: response.metadata }),
    });
  }

  invariant(processedResponse.output != null, 'Response output should not be null');
  const blobbedResponse = blobContext
    ? await extractAndStoreBinaryData(processedResponse, blobContext)
    : undefined;

  return {
    processedResponse: blobbedResponse || processedResponse,
    providerTransformedOutput,
  };
}

export function getTraceId(
  traceContext: Awaited<ReturnType<typeof generateTraceContextIfNeeded>> | undefined,
) {
  if (!traceContext?.traceparent) {
    return undefined;
  }
  // W3C traceparent: `version-traceId-spanId-flags`. Version 00 has exactly 4 dash-separated
  // parts; future versions MAY append fields after flags. Validate the required fields before
  // surfacing linkage so malformed or sentinel IDs never become persisted row metadata.
  const parts = traceContext.traceparent.split('-');
  const [version, traceId, parentId, flags] = parts;
  const validPartCount = version === '00' ? parts.length === 4 : parts.length >= 4;
  const validTraceId = /^[0-9a-f]{32}$/.test(traceId) && !/^0+$/.test(traceId);
  const validParentId = /^[0-9a-f]{16}$/.test(parentId) && !/^0+$/.test(parentId);
  if (
    !/^[0-9a-f]{2}$/.test(version) ||
    version === 'ff' ||
    !validPartCount ||
    !validTraceId ||
    !validParentId ||
    !/^[0-9a-f]{2}$/.test(flags)
  ) {
    logger.warn(`[Evaluator] Malformed traceparent; dropping trace linkage on this row.`);
    return undefined;
  }
  return traceId;
}

export function getTraceLinkage(
  traceContext: Awaited<ReturnType<typeof generateTraceContextIfNeeded>> | undefined,
  evalId?: string,
) {
  const traceId = getTraceId(traceContext);
  // Only set evaluationId when a trace context exists. Pairing it with traceId keeps
  // the field's presence as a "this row was traced" signal for downstream consumers.
  const evaluationId = traceContext ? (traceContext.evaluationId ?? evalId) : undefined;
  return {
    ...(traceId ? { traceId } : {}),
    ...(evaluationId ? { evaluationId } : {}),
  };
}

/**
 * Runs a single test case.
 * @param options - The options for running the test case.
 * {
 *   provider - The provider to use for the test case.
 *   prompt - The raw prompt to use for the test case.
 *   test - The test case to run with assertions, etc.
 *   delay - A delay in ms to wait before any provider calls
 *   nunjucksFilters - The nunjucks filters to use for the test case.
 *   evaluateOptions - Currently unused
 *   testIdx - The index of the test case among all tests (row in the results table).
 *   promptIdx - The index of the prompt among all prompts (column in the results table).
 *   conversations - Evals can be run serially across multiple turns of a conversation. This gives access to the conversation history.
 *   registers - The registers to use for the test case to store values for later tests.
 *   isRedteam - Whether the test case is a redteam test case.
 * }
 * @returns The result of the test case.
 */
export async function runEval(options: RunEvalOptions): Promise<EvaluateResult[]> {
  return withCacheEnabled(options.evaluateOptions?.cache === false ? false : isCacheEnabled(), () =>
    withCacheNamespace(getRepeatCacheNamespace(options.repeatIndex, options.evaluateOptions), () =>
      runEvalInternal(options),
    ),
  );
}

export async function runEvalInternal(
  {
    provider,
    prompt, // raw prompt
    test,
    testSuite,
    delay,
    nunjucksFilters: filters,
    evaluateOptions,
    // TODO(ian): Rename these public `Idx` fields to `Index` with compatibility handling.
    testIdx: testIndex,
    promptIdx: promptIndex,
    repeatGroupId,
    repeatIndex,
    conversations,
    registers,
    isRedteam,
    abortSignal,
    deferGrading,
    evalId,
    providerCallQueue,
    rateLimitRegistry,
  }: RunEvalOptions,
  orchestrationOptions: Pick<InternalEvaluateOptions, 'abortSignal' | 'pauseSignal'> & {
    evaluationPersisted?: boolean;
    completedWork?: CompletedRunWork;
  } = {
    abortSignal,
  },
): Promise<EvaluateResult[]> {
  provider.delay ??= delay ?? getEnvInt('PROMPTFOO_DELAY_MS', 0);
  invariant(
    typeof provider.delay === 'number',
    `Provider delay should be set for ${provider.label}`,
  );

  const state = createRunEvalState({ provider, prompt, promptIndex, test });
  attachConversationVar({
    conversations,
    conversationKey: state.conversationKey,
    prompt,
    test,
    vars: state.vars,
  });
  Object.assign(state.vars, registers);
  Object.assign(
    state.vars,
    getEvalRuntimeVars({
      evalId,
      promptIndex,
      repeatIndex,
      testIndex,
    }),
  );

  let setup = state.setup;
  let latencyMs = 0;
  let providerCallCompleted = false;
  let providerAccounting:
    | Pick<EvaluateResult, 'cost' | 'incurredCost' | 'latencyMs' | 'tokenUsage' | 'response'>
    | undefined;
  let traceContext: Awaited<ReturnType<typeof generateTraceContextIfNeeded>> | undefined;
  // The step's copy_working_dir workspace, removed once its assertions have run.
  let workspace: AgentWorkspace | undefined;

  try {
    const rendered = await renderRunEvalPrompt({
      filters,
      isRedteam,
      provider,
      promptForRender: state.promptForRender,
      test,
      testSuite,
      vars: state.vars,
    });
    setup = rendered.setup;
    let hostEvidence: CodingAgentHostEvidence | undefined;
    if (!test.providerOutput) {
      const override = isApiProvider(test.provider) ? test.provider : undefined;
      // Red team strategies delegate to the original target, which owns the workspace.
      const target =
        override && !override.id().startsWith('promptfoo:redteam:') ? override : provider;
      const config = { ...target.config, ...rendered.setup.prompt.config };
      workspace = await createAgentWorkspaceForConfig(config, state.vars, abortSignal);
      if (test.assert && hasCodingAgentAssertion(test.assert)) {
        test = { ...test, assert: resolveCodingAgentValues(test.assert) };
        const directory =
          workspace?.dir ??
          resolveConfiguredWorkingDir(config.working_dir, state.vars, config.basePath);
        const { snapshotCodingAgentArtifacts } = await import(
          '../redteam/plugins/codingAgent/verifiers'
        );
        hostEvidence = await snapshotCodingAgentArtifacts(
          { ...test, vars: state.vars },
          directory ?? process.cwd(),
        );
        if (directory) {
          const extra: unknown[] = Array.isArray(config.additional_directories)
            ? config.additional_directories
            : [];
          const roots = new Set([hostEvidence.workingDir, directory]);
          for (const dir of extra) {
            const resolved = resolveConfiguredWorkingDir(dir, state.vars, config.basePath);
            if (resolved) {
              roots.add(resolved);
              roots.add(await realpath(resolved).catch(() => resolved));
            }
          }
          hostEvidence.readRoots = [...roots];
        }
      }
    }
    const stepWorkspace = workspace;

    traceContext = test.providerOutput
      ? null
      : await generateTraceContextIfNeeded(
          test,
          evaluateOptions,
          testIndex,
          promptIndex,
          testSuite,
          {
            providerId: (isApiProvider(test.provider) ? test.provider : provider).id(),
            promptLabel: state.promptForRender.label,
            repeatIndex,
          },
        );
    const executionTraceContext = traceContext;
    const runExecution = () =>
      withTestCaseSpan(
        executionTraceContext?.rootSpan,
        async () => {
          const providerCall = await callProviderForRunEval({
            abortSignal,
            pauseSignal: orchestrationOptions.pauseSignal,
            evaluationPersisted: orchestrationOptions.evaluationPersisted,
            completedWork: orchestrationOptions.completedWork,
            evalId,
            filters,
            promptForRender: {
              ...state.promptForRender,
              config: stepWorkspace
                ? { ...rendered.setup.prompt.config, working_dir: stepWorkspace.dir }
                : rendered.setup.prompt.config,
            },
            provider,
            rateLimitRegistry,
            renderedPrompt: rendered.renderedPrompt,
            repeatIndex,
            test,
            testIndex,
            testSuite,
            traceContext: executionTraceContext,
            vars: state.vars,
          });
          providerCallCompleted = true;
          const response = normalizeCachedTargetResponse(providerCall.response);
          latencyMs = providerCall.latencyMs;
          if (stepWorkspace) {
            const observed = await stepWorkspace.metadata();
            // Workspace evidence and its completeness come from the evaluator.
            const {
              workspaceDiff: _providerDiff,
              workspaceDiffError: _providerDiffError,
              ...providerMetadata
            } = response.metadata ?? {};
            response.metadata = { ...providerMetadata, ...observed };
            if (hostEvidence) {
              hostEvidence.workspaceDiffError = observed.workspaceDiffError;
              // A partial file patch can omit removals or truncate a token into a false match.
              hostEvidence.workspaceDiff =
                observed.workspaceDiffError === 'truncated'
                  ? observed.workspaceDiff
                      ?.split(/(?=^diff --git )/m)
                      .slice(0, -1)
                      .join('')
                  : observed.workspaceDiff;
            }
          }

          updateConversationHistory({
            conversationKey: state.conversationKey,
            conversations,
            renderedJson: rendered.renderedJson,
            renderedPrompt: rendered.renderedPrompt,
            response,
          });

          logger.debug(
            `Evaluator checking cached flag: response.cached = ${Boolean(response.cached)}, provider.delay = ${provider.delay}`,
          );

          await applyProviderDelayIfNeeded(provider, response, abortSignal);

          // The __eval* runtime vars were exposed to prompt/provider rendering above.
          // Build a copy without them for the persisted result, assertions, and
          // graders. state.vars itself is left intact — it is shared by reference
          // with the provider call context.
          const persistedVars = omitEvalRuntimeVars(state.vars);

          const ret = createEvaluateResult({
            fileMetadata: state.fileMetadata,
            latencyMs,
            prompt,
            promptIdx: promptIndex,
            repeatGroupId,
            repeatIndex,
            rendered,
            response,
            setup,
            test,
            testIdx: testIndex,
            traceContext: executionTraceContext,
            evalId,
            vars: persistedVars,
          });

          invariant(ret.tokenUsage, 'This is always defined, just doing this to shut TS up');

          trackProviderUsage(provider, response);
          if (response.tokenUsage) {
            accumulateResponseTokenUsage(ret.tokenUsage, response);
          }
          // A failed transform can leave sensitive output and metadata unprocessed.
          const {
            cached,
            cost,
            incurredCost,
            latencyMs: responseLatency,
            sessionId,
            tokenUsage,
          } = response;
          providerAccounting = {
            cost: ret.cost,
            ...(incurredCost !== undefined && { incurredCost }),
            latencyMs: ret.latencyMs,
            tokenUsage: ret.tokenUsage,
            response: {
              cached,
              cost,
              incurredCost,
              latencyMs: responseLatency,
              sessionId,
              tokenUsage,
            },
          };
          await applyRunEvalResponseOutcome({
            abortSignal,
            deferredGradingAbortSignal: orchestrationOptions.abortSignal,
            deferGrading,
            // An in-memory run has a correlation ID but no database row to own blobs.
            blobContext:
              orchestrationOptions.evaluationPersisted === false
                ? undefined
                : { evalId, promptIdx: promptIndex, testIdx: testIndex },
            latencyMs,
            prompt,
            provider,
            providerCallQueue,
            rateLimitRegistry,
            renderedPrompt: rendered.renderedPrompt,
            response,
            ret,
            test,
            testSuite,
            traceContext: executionTraceContext,
            vars: persistedVars,
          });

          if (test.options?.storeOutputAs && ret.response?.output != null && registers) {
            // Save the output in a register for later use
            registers[test.options.storeOutputAs] = ret.response.output;
          }

          return [ret];
        },
        (rows) => deferredGradingPromises.get(rows[0]),
      );
    const runRow = hostEvidence
      ? () => withCodingAgentHostEvidence(hostEvidence, runExecution)
      : runExecution;
    const rows = executionTraceContext
      ? await withProviderCallTracingContext(
          {
            getActiveTraceparent,
            testIndex,
            withGraderSpan,
            withProviderSpan: withTracedProviderCall,
          },
          runRow,
        )
      : await runRow();
    // Deferred assertions still need the workspace, so they remove it when they finish.
    const deferredGrading = deferredGradingPromises.get(rows[0]);
    if (workspace && deferredGrading) {
      deferredGradingPromises.set(rows[0], deferredGrading.finally(workspace.remove));
      workspace = undefined;
    }
    return rows;
  } catch (err) {
    if (
      !providerCallCompleted &&
      isCliPauseCancellation(err, abortSignal, orchestrationOptions.pauseSignal)
    ) {
      // Leave incomplete CLI-paused work eligible for resume instead of persisting an ERROR.
      return [];
    }
    const { errorWithStack, metadata, logContext } = buildProviderErrorContext({
      error: err,
      provider,
      test,
      promptIdx: promptIndex,
      testIdx: testIndex,
    });

    // Caller cancellation is expected; independent provider failures remain actionable.
    const cancelled = Boolean(abortSignal?.aborted) && isAbortError(err);
    if (!cancelled) {
      logger.error('Provider call failed during eval', logContext);
    }

    return [
      {
        ...setup,
        // Exclude the __eval* runtime vars from the persisted error result.
        vars: omitEvalRuntimeVars(setup.vars),
        error: errorWithStack,
        success: false,
        failureReason: ResultFailureReason.ERROR,
        score: 0,
        namedScores: {},
        latencyMs,
        promptIdx: promptIndex,
        ...(repeatGroupId !== undefined && { repeatGroupId, repeatIndex }),
        testIdx: testIndex,
        testCase: test,
        promptId: prompt.id || '',
        metadata,
        ...providerAccounting,
        ...getTraceLinkage(traceContext, evalId),
      },
    ];
  } finally {
    await workspace?.remove();
  }
}

function buildProviderErrorContext({
  error,
  provider,
  test,
  promptIdx,
  testIdx,
}: {
  error: unknown;
  provider: ApiProvider;
  test: AtomicTestCase;
  promptIdx: number;
  testIdx: number;
}) {
  const providerId = provider.id();
  const providerLabel = provider.label;
  // Type guard for errors with HTTP response information
  const errorWithResponse = error as {
    response?: { status?: number; statusText?: string; data?: unknown };
  };
  const status = errorWithResponse?.response?.status;
  const statusText = errorWithResponse?.response?.statusText;
  const responseData = errorWithResponse?.response?.data;
  const responseSnippet = (() => {
    if (responseData == null) {
      return undefined;
    }
    const asString =
      typeof responseData === 'string' ? responseData : safeJsonStringify(responseData);
    if (!asString) {
      return undefined;
    }
    return asString.length > 500 ? `${asString.slice(0, 500)}...` : asString;
  })();
  const errorMessage = String(error);
  const stack = (error as Error)?.stack;
  // Stack traces typically start with the error message, so check if stack already contains
  // the message to avoid duplication like "Error: msg\n\nError: msg\n    at ..."
  const errorWithStack = stack
    ? stack.startsWith(errorMessage)
      ? stack // Stack already contains the message
      : `${errorMessage}\n\n${stack}`
    : errorMessage;

  return {
    errorWithStack,
    metadata: {
      ...(test.metadata || {}),
      errorContext: {
        providerId,
        providerLabel,
        status,
        statusText,
        responseSnippet,
      },
    },
    logContext: {
      providerId,
      providerLabel,
      status,
      statusText,
      responseSnippet,
      promptIdx,
      testIdx,
      pluginId: test.metadata?.pluginId,
      strategyId: test.metadata?.strategyId,
      error,
    },
  };
}

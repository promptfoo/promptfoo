import async from 'async';
import cliState from '../cliState';
import { getLiteralVarNames } from '../contracts/literalVars';
import { getEnvInt } from '../envars';
import { handleConversationRelevance } from '../external/assertions/deepeval';
import { matchesConversationRelevance } from '../external/matchers/deepeval';
import logger from '../logger';
import { matchesClassification } from '../matchers/classification';
import { matchesSelectBest } from '../matchers/comparison';
import { matchesClosedQa, matchesFactuality, matchesLlmRubric } from '../matchers/llmGrading';
import { matchesModeration } from '../matchers/moderation';
import {
  matchesAnswerRelevance,
  matchesContextFaithfulness,
  matchesContextRecall,
  matchesContextRelevance,
} from '../matchers/rag';
import { matchesSimilarity } from '../matchers/similarity';
import { isPackagePath, loadFromPackage } from '../providers/packageParser';
import { runPython } from '../python/pythonUtils';
import {
  getProviderCallExecutionContext,
  getProviderCallTracingContext,
} from '../scheduler/providerCallExecutionContext';
import { generateSpanId, generateTraceparent } from '../tracing/evaluatorTracing';
import { getTraceStore } from '../tracing/store';
import {
  type ApiProvider,
  type Assertion,
  type AssertionType,
  type AssertionValue,
  type AtomicTestCase,
  BaseTokenUsageSchema,
  type CallApiContextParams,
  CompletionTokenDetailsSchema,
  type GradingResult,
  type TraceData,
  type VarValue,
} from '../types/index';
import { isAbortError } from '../util/fetch/errors';
import { isJavascriptFile } from '../util/fileExtensions';
import invariant from '../util/invariant';
import { getNunjucksEngine } from '../util/templates';
import { sleep } from '../util/time';
import { transform } from '../util/transform';
import { handleAnswerRelevance } from './answerRelevance';
import { AssertionsResult } from './assertionsResult';
import { handleBleuScore } from './bleu';
import { handleClassifier } from './classifier';
import {
  handleContains,
  handleContainsAll,
  handleContainsAny,
  handleIContains,
  handleIContainsAll,
  handleIContainsAny,
} from './contains';
import { handleContextFaithfulness } from './contextFaithfulness';
import { handleContextRecall } from './contextRecall';
import { handleContextRelevance } from './contextRelevance';
import { handleCost } from './cost';
import { handleEquals } from './equals';
import { handleFinishReason } from './finishReason';
import { handleIsValidFunctionCall } from './functionToolCall';
import { handleGEval } from './geval';
import { handleGleuScore } from './gleu';
import { handleGuardrails } from './guardrails';
import { handleContainsHtml, handleIsHtml } from './html';
import { handleJavascript } from './javascript';
import { handleContainsJson, handleIsJson } from './json';
import { handleLatency } from './latency';
import { handleLevenshtein } from './levenshtein';
import { handleFactualityOrClosedQa, handleRubric } from './modelGraded';
import { handleModeration } from './moderation';
import { handleIsValidOpenAiToolsCall } from './openai';
import { handlePerplexity, handlePerplexityScore } from './perplexity';
import { handlePiScorer } from './pi';
import { handleRedteam } from './redteam';
import { handleIsRefusal } from './refusal';
import { handleRegex } from './regex';
import { handleRougeScore } from './rouge';
import { handleScript } from './script';
import { handleSearchRubric } from './searchRubric';
import { handleSimilar } from './similar';
import { handleSkillUsed } from './skill';
import { handleContainsSql, handleIsSql } from './sql';
import { handleStartsWith } from './startsWith';
import { handleToolCallF1 } from './toolCallF1';
import { handleTraceErrorSpans } from './traceErrorSpans';
import { handleTraceSpanCount } from './traceSpanCount';
import { handleTraceSpanDuration } from './traceSpanDuration';
import {
  handleTrajectoryGoalSuccess,
  handleTrajectoryStepCount,
  handleTrajectoryToolArgsMatch,
  handleTrajectoryToolSequence,
  handleTrajectoryToolUsed,
} from './trajectory';
import {
  coerceString,
  getFinalTest,
  processFileReference,
  resolveAssertionFileUrl,
  resolveJavaScriptFileFunction,
} from './utils';
import { handleWebhook } from './webhook';
import { handleWordCount } from './wordCount';
import { handleIsXml } from './xml';

import type {
  AssertionOrSet,
  AssertionParams,
  AssertionValueFunctionContext,
  BaseAssertionTypes,
  ProviderResponse,
  ScoringFunction,
} from '../types/index';

const DEFAULT_ASSERTIONS_MAX_CONCURRENCY = 3;
const DEFAULT_TRACE_FETCH_MAX_ATTEMPTS = 6;
const DEFAULT_TRACE_FETCH_RETRY_DELAY_MS = 250;
const DEFAULT_TRACE_FETCH_STABLE_POLLS = 2;
const MAX_TRACE_FETCH_MAX_ATTEMPTS = 30;
const MAX_TRACE_FETCH_RETRY_DELAY_MS = 5000;
const MAX_TRACE_FETCH_STABLE_POLLS = 10;

export const MODEL_GRADED_ASSERTION_TYPES = new Set<AssertionType>([
  'agent-rubric',
  'answer-relevance',
  'context-faithfulness',
  'context-recall',
  'context-relevance',
  'factuality',
  'llm-rubric',
  'model-graded-closedqa',
  'model-graded-factuality',
  'search-rubric',
  'trajectory:goal-success',
]);

const TRACE_AWARE_ASSERTION_TYPES = new Set<AssertionType>([
  'javascript',
  'python',
  'ruby',
  'trace-error-spans',
  'trace-span-count',
  'trace-span-duration',
  'trajectory:goal-success',
  'trajectory:step-count',
  'trajectory:tool-args-match',
  'trajectory:tool-sequence',
  'trajectory:tool-used',
]);

/** Resolve static verifier settings before a target can change receipt or configuration files. */
export function resolveCodingAgentValues<T extends AssertionOrSet>(assertions: T[]): T[] {
  return assertions.map((assertion) => {
    if (assertion.type === 'assert-set') {
      return { ...assertion, assert: resolveCodingAgentValues(assertion.assert) };
    }
    const value = assertion.value;
    return assertion.type.startsWith('promptfoo:redteam:coding-agent:') &&
      typeof value === 'string' &&
      value.startsWith('file://') &&
      /\.(?:json|ya?ml)$/.test(value)
      ? { ...assertion, value: processFileReference(value) }
      : assertion;
  });
}

export function assertionUsesTrace(assertion: AssertionOrSet): boolean {
  if (assertion.type === 'assert-set') {
    return assertion.assert.some(assertionUsesTrace);
  }

  return TRACE_AWARE_ASSERTION_TYPES.has(getAssertionBaseType(assertion));
}

function assertionMayNeedTraceContext(assertion: AssertionOrSet): boolean {
  if (assertionUsesTrace(assertion)) {
    return true;
  }

  if (assertion.type === 'assert-set') {
    return assertion.assert.some(assertionMayNeedTraceContext);
  }

  if (assertion.type.startsWith('promptfoo:redteam:coding-agent:')) {
    return true;
  }

  return typeof assertion.value === 'string'
    ? assertion.value.startsWith('file://') || isPackagePath(assertion.value)
    : false;
}

export function hasTraceAwareAssertions(assertions?: AssertionOrSet[]): boolean {
  return Boolean(assertions?.some(assertionMayNeedTraceContext));
}

async function loadTraceData(traceId: string): Promise<TraceData | null> {
  const traceStore = getTraceStore();
  const maxAttempts = Math.min(
    MAX_TRACE_FETCH_MAX_ATTEMPTS,
    Math.max(1, getEnvInt('PROMPTFOO_TRACE_FETCH_MAX_ATTEMPTS', DEFAULT_TRACE_FETCH_MAX_ATTEMPTS)),
  );
  const retryDelayMs = Math.min(
    MAX_TRACE_FETCH_RETRY_DELAY_MS,
    Math.max(
      0,
      getEnvInt('PROMPTFOO_TRACE_FETCH_RETRY_DELAY_MS', DEFAULT_TRACE_FETCH_RETRY_DELAY_MS),
    ),
  );
  const stablePolls = Math.min(
    MAX_TRACE_FETCH_STABLE_POLLS,
    Math.max(1, getEnvInt('PROMPTFOO_TRACE_FETCH_STABLE_POLLS', DEFAULT_TRACE_FETCH_STABLE_POLLS)),
  );

  let lastSpanCount = -1;
  let stableObservations = 0;
  let latestTrace: TraceData | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    latestTrace = await traceStore.getTrace(traceId, { sanitizeAttributes: false });

    const spanCount = latestTrace?.spans?.length ?? 0;
    if (spanCount > 0) {
      stableObservations = spanCount === lastSpanCount ? stableObservations + 1 : 1;
      lastSpanCount = spanCount;

      if (stableObservations >= stablePolls || attempt === maxAttempts - 1) {
        return latestTrace;
      }
    } else {
      stableObservations = 0;
      lastSpanCount = spanCount;
    }

    if (attempt < maxAttempts - 1) {
      await sleep(retryDelayMs);
    }
  }

  return latestTrace;
}

type AssertionHandler = (params: AssertionParams) => GradingResult | Promise<GradingResult>;

const ASSERTION_HANDLERS: Record<BaseAssertionTypes, AssertionHandler> = {
  'agent-rubric': handleRubric,
  'answer-relevance': handleAnswerRelevance,
  bleu: handleBleuScore,
  classifier: handleClassifier,
  contains: handleContains,
  'contains-all': handleContainsAll,
  'contains-any': handleContainsAny,
  'contains-html': handleContainsHtml,
  'contains-json': handleContainsJson,
  'contains-sql': handleContainsSql,
  'contains-xml': handleIsXml,
  'context-faithfulness': handleContextFaithfulness,
  'context-recall': handleContextRecall,
  'context-relevance': handleContextRelevance,
  'conversation-relevance': handleConversationRelevance,
  cost: handleCost,
  equals: handleEquals,
  factuality: handleFactualityOrClosedQa,
  'finish-reason': handleFinishReason,
  'g-eval': handleGEval,
  gleu: handleGleuScore,
  guardrails: handleGuardrails,
  icontains: handleIContains,
  'icontains-all': handleIContainsAll,
  'icontains-any': handleIContainsAny,
  'is-html': handleIsHtml,
  'is-json': handleIsJson,
  'is-refusal': handleIsRefusal,
  'is-sql': handleIsSql,
  'is-valid-function-call': handleIsValidFunctionCall,
  'is-valid-openai-function-call': handleIsValidFunctionCall,
  'is-valid-openai-tools-call': handleIsValidOpenAiToolsCall,
  'is-xml': handleIsXml,
  javascript: handleJavascript,
  latency: handleLatency,
  levenshtein: handleLevenshtein,
  'llm-rubric': handleRubric,
  meteor: async (params: AssertionParams) => {
    const { handleMeteorAssertion } = await import('./meteor.js');
    return handleMeteorAssertion(params);
  },
  'model-graded-closedqa': handleFactualityOrClosedQa,
  'model-graded-factuality': handleFactualityOrClosedQa,
  moderation: handleModeration,
  perplexity: handlePerplexity,
  'perplexity-score': handlePerplexityScore,
  pi: handlePiScorer,
  python: handleScript,
  regex: handleRegex,
  ruby: handleScript,
  'rouge-l': handleRougeScore,
  'rouge-n': handleRougeScore,
  'rouge-s': handleRougeScore,
  'search-rubric': handleSearchRubric,
  'skill-used': handleSkillUsed,
  similar: handleSimilar,
  'similar:cosine': handleSimilar,
  'similar:dot': handleSimilar,
  'similar:euclidean': handleSimilar,
  'starts-with': handleStartsWith,
  'tool-call-f1': handleToolCallF1,
  'trajectory:goal-success': handleTrajectoryGoalSuccess,
  'trajectory:tool-args-match': handleTrajectoryToolArgsMatch,
  'trajectory:step-count': handleTrajectoryStepCount,
  'trajectory:tool-sequence': handleTrajectoryToolSequence,
  'trajectory:tool-used': handleTrajectoryToolUsed,
  'trace-error-spans': handleTraceErrorSpans,
  'trace-span-count': handleTraceSpanCount,
  'trace-span-duration': handleTraceSpanDuration,
  webhook: handleWebhook,
  'word-count': handleWordCount,
};

const nunjucks = getNunjucksEngine();

/**
 * Renders a metric name template with test variables.
 * @param metric - The metric name, possibly containing Nunjucks template syntax
 * @param vars - The test variables to use for rendering
 * @returns The rendered metric name, or the original if rendering fails
 */
export function renderMetricName(
  metric: string | undefined,
  vars: Record<string, unknown>,
): string | undefined {
  if (!metric) {
    return metric;
  }
  try {
    const rendered = nunjucks.renderString(metric, vars);
    if (rendered === '' && metric !== '') {
      logger.debug(`Metric template "${metric}" rendered to empty string`);
    }
    return rendered;
  } catch (error) {
    logger.warn(
      `Failed to render metric template "${metric}": ${error instanceof Error ? error.message : error}`,
    );
    return metric;
  }
}

/**
 * Tests whether an assertion is inverse e.g. "not-equals" is inverse of "equals"
 * or "not-contains" is inverse of "contains".
 * @param assertion - The assertion to test
 * @returns true if the assertion is inverse, false otherwise
 */
export function isAssertionInverse(assertion: Assertion): boolean {
  return assertion.type.startsWith('not-');
}

/**
 * Returns the base type of an assertion i.e. "not-equals" returns "equals"
 * and "equals" returns "equals".
 * @param assertion - The assertion to get the base type.
 * @returns The base type of the assertion.
 */
export function getAssertionBaseType(assertion: Assertion): AssertionType {
  const inverse = isAssertionInverse(assertion);
  return inverse ? (assertion.type.slice(4) as AssertionType) : (assertion.type as AssertionType);
}

// Zero-weight assertions record their scores without failing the test.
function applyAssertionWeight(result: GradingResult, weight: number | undefined): GradingResult {
  return weight === 0 ? { ...result, pass: true } : result;
}

// Even ordinary argument names can contain credentials after interpolation.
async function runTemplatedTrajectory(
  handler: AssertionHandler,
  params: AssertionParams,
): Promise<GradingResult> {
  // An omitted selector counts all steps. A missing variable must not do the same.
  if (
    params.baseType === 'trajectory:step-count' &&
    Object.entries(params.renderedValue ?? {}).some(
      ([key, value]) => value === '' && ['type', 'pattern', 'name'].includes(key),
    )
  ) {
    throw new Error('trajectory:step-count selector rendered empty');
  }

  let result: GradingResult;
  try {
    result = await handler(params);
  } catch (error) {
    if (params.baseType !== 'trajectory:goal-success' || !params.assertionValueContext.trace) {
      throw error;
    }
    // The evaluator stores the entire error stack. Never attach the original prompt.
    const signal = getProviderCallExecutionContext()?.abortSignal;
    const safeError = new Error('Failed to grade a templated trajectory goal');
    if (isAbortError(error) || (signal?.aborted && error === signal.reason)) {
      safeError.name = 'AbortError';
    }
    throw safeError;
  }

  const { type } = params.assertion;
  const outcome = result.metadata?.graderError ? 'grader error' : result.pass ? 'passed' : 'failed';
  result.reason = `${type} ${outcome} with templated expectations`;

  // Preserve a known mismatch position without copying tool names or arguments.
  const step = result.metadata?.trajectoryMismatchStep;
  if (
    type === 'trajectory:tool-sequence' &&
    !result.pass &&
    Number.isSafeInteger(step) &&
    step > 0
  ) {
    result.reason += ` at step ${step}`;
  }

  // A judge can echo the goal in arbitrary provider metadata, including raw choices.
  // Keep just the grader flags and the prompt marker used for token accounting.
  if (result.metadata?.renderedGradingPrompt !== undefined) {
    result.metadata = {
      renderedGradingPrompt: '[Redacted templated trajectory goal]',
      ...(result.metadata.cachedResponse === true && { cachedResponse: true }),
      ...(result.metadata.graderError === true && { graderError: true }),
    };
  }
  if (result.tokensUsed) {
    // A judge can supply completion details in its verdict. Invalid details must
    // not discard the provider's request count or other valid usage totals.
    result.tokensUsed = BaseTokenUsageSchema.safeParse({
      ...result.tokensUsed,
      completionDetails: CompletionTokenDetailsSchema.safeParse(result.tokensUsed.completionDetails)
        .data,
    }).data;
  }
  return result;
}

/**
 * Execute a single assertion against provider output.
 *
 * This is a core API for programmatic assertion execution. Use this when:
 * - Running assertions independently outside of the main evaluate() flow
 * - Implementing custom evaluation pipelines
 * - Testing specific provider outputs
 * - Building custom grading systems
 *
 * @param params Configuration for assertion execution
 * @param params.prompt The prompt that was sent to the provider (optional, for context)
 * @param params.provider The API provider instance (optional, for context in assertions)
 * @param params.assertion The assertion to run (e.g., `{ type: 'contains', value: 'expected' }`)
 * @param params.test The test case context containing variables and configuration
 * @param params.vars Template variables from the test (overrides test.vars if provided)
 * @param params.providerResponse The provider's response to evaluate
 * @param params.latencyMs Provider response latency in milliseconds (optional)
 * @param params.traceId Distributed trace ID for debugging (optional)
 * @param params.traceData Trace spans with timing information (optional)
 *
 * @returns GradingResult with pass/fail status, score, and reason
 *
 * @example Basic usage
 * ```typescript
 * import { assertions } from 'promptfoo';
 *
 * const result = await assertions.runAssertion({
 *   assertion: { type: 'contains', value: '4' },
 *   test: { vars: { question: 'What is 2+2?' } },
 *   providerResponse: { output: 'The answer is 4' }
 * });
 *
 * console.log(`Pass: ${result.pass}, Score: ${result.score}`);
 * ```
 *
 * @see runAssertions for batch assertion execution
 * @see evaluate for full evaluation pipeline
 */
async function runAssertionInternal({
  prompt,
  provider,
  assertion,
  test,
  vars,
  latencyMs,
  providerResponse,
  traceId,
  traceData,
  claimStoredGradingUsage,
}: {
  prompt?: string;
  provider?: ApiProvider;
  assertion: Assertion;
  test: AtomicTestCase;
  vars?: Record<string, VarValue>;
  providerResponse: ProviderResponse;
  latencyMs?: number;
  assertIndex?: number;
  traceId?: string;
  traceData?: TraceData | null;
  claimStoredGradingUsage?: () => boolean;
}): Promise<GradingResult> {
  // Use resolved vars if provided, otherwise fall back to test.vars
  const resolvedVars = vars || test.vars || {};

  const { cost, logProbs, output: originalOutput } = providerResponse;
  let output = originalOutput;

  invariant(assertion.type, 'Assertion must have a type');

  if (assertion.transform) {
    output = await transform(assertion.transform, output, {
      vars: resolvedVars,
      prompt: { label: prompt },
      ...(providerResponse?.metadata && { metadata: providerResponse.metadata }),
    });
  }

  const context: AssertionValueFunctionContext = {
    prompt,
    vars: resolvedVars,
    test,
    logProbs,
    provider,
    providerResponse,
    ...(assertion.config ? { config: structuredClone(assertion.config) } : {}),
    ...(providerResponse?.metadata && { metadata: providerResponse.metadata }),
  };

  // Add trace data if traceId is available
  if (traceId && assertionMayNeedTraceContext(assertion)) {
    try {
      const resolvedTraceData = traceData === undefined ? await loadTraceData(traceId) : traceData;
      if (resolvedTraceData) {
        context.trace = {
          traceId: resolvedTraceData.traceId,
          evaluationId: resolvedTraceData.evaluationId,
          testCaseId: resolvedTraceData.testCaseId,
          metadata: resolvedTraceData.metadata,
          spans: resolvedTraceData.spans || [],
        };
      }
    } catch (error) {
      logger.debug(`Failed to fetch trace data for assertion: ${error}`);
    }
  }

  // Render assertion values
  type ValueFromScriptType = string | boolean | number | GradingResult | object | undefined;
  let renderedValue = assertion.value;
  let valueFromScript: ValueFromScriptType;
  const baseType = getAssertionBaseType(assertion);
  const trajectory = baseType.startsWith('trajectory:');
  let templatedTrajectory = false;
  // Only walk configured data. The general-purpose renderer also executes functions.
  const renderTrajectoryValue = <T>(value: T): T => {
    if (typeof value === 'string') {
      try {
        const rendered = nunjucks.renderString(value, resolvedVars);
        templatedTrajectory ||= rendered !== value;
        return rendered as T;
      } catch {
        // A filter error may include the value it tried to parse.
        throw new Error(`Failed to render ${assertion.type} template`);
      }
    }
    if (Array.isArray(value)) {
      return value.map(renderTrajectoryValue) as T;
    }
    if (value && typeof value === 'object') {
      const prototype = Object.getPrototypeOf(value);
      if (prototype === Object.prototype || prototype === null) {
        return Object.fromEntries(
          Object.entries(value).map(([key, child]) => [key, renderTrajectoryValue(child)]),
        ) as T;
      }
    }
    return value;
  };
  const loadValue = (reference: string) => {
    const value = processFileReference(reference);
    const graded =
      MODEL_GRADED_ASSERTION_TYPES.has(baseType) || baseType === 'g-eval' || baseType === 'pi';
    return typeof value === 'string' && graded ? nunjucks.renderString(value, resolvedVars) : value;
  };
  const scriptFailure = (reason: string): GradingResult =>
    applyAssertionWeight({ pass: false, score: 0, reason, assertion }, assertion.weight);
  if (typeof renderedValue === 'string') {
    if (renderedValue.startsWith('file://')) {
      const { filePath, functionName } = resolveAssertionFileUrl(renderedValue);

      if (isJavascriptFile(filePath)) {
        // Load errors (missing file or export) are config mistakes and still throw.
        const assertionFunction = await resolveJavaScriptFileFunction(filePath, functionName);
        try {
          valueFromScript = await assertionFunction(output, context);
        } catch (error) {
          return scriptFailure(
            `Custom function threw error: ${(error as Error)?.message ?? String(error)}`,
          );
        }
        logger.debug(`Javascript script ${filePath} output: ${valueFromScript}`);
      } else if (filePath.endsWith('.py') || filePath.endsWith('.rb')) {
        try {
          const runScript = filePath.endsWith('.py')
            ? runPython
            : (await import('../ruby/rubyUtils.js')).runRuby;
          valueFromScript = await runScript<ValueFromScriptType>(
            filePath,
            functionName || 'get_assert',
            [output, context],
          );
          logger.debug(`Script ${filePath} output: ${valueFromScript}`);
        } catch (error) {
          return scriptFailure((error as Error).message);
        }
      } else {
        renderedValue = loadValue(renderedValue);
      }
    } else if (isPackagePath(renderedValue)) {
      const basePath = cliState.basePath || '';
      const requiredModule = await loadFromPackage(renderedValue, basePath);
      if (typeof requiredModule !== 'function') {
        throw new Error(
          `Assertion malformed: ${renderedValue} must be a function. Received: ${typeof requiredModule}`,
        );
      }

      try {
        valueFromScript = await Promise.resolve(requiredModule(output, context));
      } catch (error) {
        return scriptFailure(
          `Custom function threw error: ${(error as Error)?.message ?? String(error)}`,
        );
      }
    } else if (
      !getLiteralVarNames(test)?.length ||
      !['javascript', 'python', 'ruby'].includes(baseType)
    ) {
      // A script reads a generated row's literal vars from its context, not from its source.
      renderedValue = nunjucks.renderString(renderedValue, resolvedVars);
    }
  } else if (Array.isArray(renderedValue)) {
    renderedValue = renderedValue.map((v) => {
      if (typeof v === 'string' && v.startsWith('file://')) {
        return loadValue(v);
      }
      if (trajectory) {
        return renderTrajectoryValue(v);
      }
      return typeof v === 'string' ? nunjucks.renderString(v, resolvedVars) : v;
    });
  } else if (trajectory) {
    renderedValue = renderTrajectoryValue(renderedValue);
  }

  // Centralized script output resolution
  // Script assertion types (javascript, python, ruby) interpret renderedValue as code to execute
  // All other types should use the script output as the comparison value
  const SCRIPT_RESULT_ASSERTIONS = new Set(['javascript', 'python', 'ruby']);

  if (valueFromScript !== undefined && !SCRIPT_RESULT_ASSERTIONS.has(baseType)) {
    // Validate the script result type - only javascript/python/ruby can return functions
    if (typeof valueFromScript === 'function') {
      throw new Error(
        `Script for "${assertion.type}" assertion returned a function. ` +
          `Only javascript/python/ruby assertion types can return functions. ` +
          `For other assertion types, return the expected value (string, number, array, or object).`,
      );
    }

    // Boolean results are also valid JSON Schemas for JSON assertions.
    if (
      typeof valueFromScript === 'boolean' &&
      baseType !== 'is-json' &&
      baseType !== 'contains-json'
    ) {
      throw new Error(
        `Script for "${assertion.type}" assertion returned a boolean. ` +
          `Only javascript/python/ruby, is-json, and contains-json assertion types can return boolean values. ` +
          `For other assertion types, return the expected value (string, number, array, or object).`,
      );
    }

    // Check if it's a GradingResult object (has 'pass' property)
    if (
      valueFromScript &&
      typeof valueFromScript === 'object' &&
      !Array.isArray(valueFromScript) &&
      'pass' in valueFromScript
    ) {
      throw new Error(
        `Script for "${assertion.type}" assertion returned a GradingResult. ` +
          `Only javascript/python/ruby assertion types can return GradingResult objects. ` +
          `For other assertion types, return the expected value (string, number, array, or object).`,
      );
    }

    // Update renderedValue with the script output
    // Type assertion is now safe because we've validated the type
    renderedValue = valueFromScript as AssertionValue;
  }

  // Construct CallApiContextParams for model-graded assertions that need originalProvider
  // Generate traceparent for grader calls to link them to the main trace
  const activeTraceparent = getProviderCallTracingContext()?.getActiveTraceparent();
  const graderTraceparent = traceId
    ? activeTraceparent?.split('-')[1] === traceId
      ? activeTraceparent
      : generateTraceparent(traceId, generateSpanId())
    : undefined;
  const providerCallContext: CallApiContextParams | undefined = provider
    ? {
        originalProvider: provider,
        prompt: { raw: prompt || '', label: '' },
        vars: resolvedVars,
        ...(graderTraceparent && { traceparent: graderTraceparent }),
      }
    : undefined;

  const finalTest = getFinalTest(
    vars === undefined ? test : { ...test, vars: resolvedVars },
    assertion,
  );

  const assertionParams: AssertionParams = {
    assertion,
    baseType: getAssertionBaseType(assertion),
    providerCallContext,
    assertionValueContext: context,
    cost,
    inverse: isAssertionInverse(assertion),
    latencyMs,
    logProbs,
    output,
    outputString: coerceString(output),
    prompt,
    provider,
    providerResponse,
    renderedValue,
    test: finalTest,
    valueFromScript,
  };

  // Check for redteam assertions first
  if (assertionParams.baseType.startsWith('promptfoo:redteam:')) {
    return handleRedteam(assertionParams, claimStoredGradingUsage);
  }

  const handler = ASSERTION_HANDLERS[assertionParams.baseType as keyof typeof ASSERTION_HANDLERS];
  if (handler) {
    const result = templatedTrajectory
      ? await runTemplatedTrajectory(handler, assertionParams)
      : await handler(assertionParams);

    // Store rendered assertion value in metadata if it differs from the original template
    // This allows the UI to display substituted variable values instead of raw templates
    if (
      renderedValue !== undefined &&
      renderedValue !== assertion.value &&
      typeof renderedValue === 'string'
    ) {
      result.metadata = result.metadata || {};
      result.metadata.renderedAssertionValue = renderedValue;
    }

    return applyAssertionWeight(result, assertion.weight);
  }

  throw new Error(`Unknown assertion type: ${assertion.type}`);
}

export async function runAssertion(
  options: Parameters<typeof runAssertionInternal>[0],
): Promise<GradingResult> {
  if (!options.traceId) {
    return runAssertionInternal(options);
  }

  const tracingContext = getProviderCallTracingContext();
  if (!tracingContext) {
    return runAssertionInternal(options);
  }

  return tracingContext.withGraderSpan(
    {
      graderId: options.assertion.type,
      evalId: options.test.metadata?.evaluationId as string | undefined,
      testIndex: tracingContext.testIndex,
    },
    () => runAssertionInternal(options),
  );
}

/**
 * Execute multiple assertions in batch against provider output.
 *
 * This function runs all assertions defined in a test case and returns aggregated results.
 * It handles:
 * - Multiple assertion types (contains, regex, LLM-graded, etc.)
 * - Nested assertion-sets with logical operators
 * - Custom scoring functions
 * - Combined pass/fail and scoring logic
 *
 * @param params Configuration for batch assertion execution
 * @param params.assertScoringFunction Custom scoring function (optional)
 * @param params.latencyMs Provider response latency in milliseconds
 * @param params.prompt The prompt that was sent to the provider (optional)
 * @param params.provider The API provider instance (optional)
 * @param params.providerResponse The provider's response to evaluate
 * @param params.test The test case with assertions to run
 * @param params.vars Template variables (overrides test.vars if provided)
 * @param params.traceId Distributed trace ID (optional)
 *
 * @returns GradingResult aggregating all assertion results. The returned result
 *          includes `componentResults` and `namedScores` rather than a nested
 *          `results` array.
 *
 * @example Basic usage
 * ```typescript
 * import { assertions } from 'promptfoo';
 *
 * const result = await assertions.runAssertions({
 *   assertions: [
 *     { type: 'contains', value: '4' },
 *     { type: 'regex', value: '^The answer is' }
 *   ],
 *   test: { vars: { question: 'What is 2+2?' } },
 *   providerResponse: { output: 'The answer is 4' }
 * });
 *
 * console.log(`All passed: ${result.pass}`);
 * console.log(`Average score: ${result.score}`);
 * result.componentResults.forEach((r) => {
 *   console.log(`  ${r.assertion?.type}: ${r.pass ? '✓' : '✗'} (${r.score})`);
 * });
 * ```
 *
 * @see runAssertion for single assertion execution
 * @see evaluate for full evaluation pipeline
 */
export async function runAssertions({
  assertScoringFunction,
  latencyMs,
  prompt,
  provider,
  providerResponse,
  test,
  vars,
  traceId,
}: {
  assertScoringFunction?: ScoringFunction;
  latencyMs?: number;
  prompt?: string;
  provider?: ApiProvider;
  providerResponse: ProviderResponse;
  test: AtomicTestCase;
  vars?: Record<string, VarValue>;
  traceId?: string;
}): Promise<GradingResult> {
  if (!test.assert || test.assert.length < 1) {
    return AssertionsResult.noAssertsResult();
  }

  const mainAssertResult = new AssertionsResult({
    threshold: test.threshold,
  });
  if (test.assert.length === 1 && test.assert[0].type === 'select-best') {
    // The comparison keeps the winner's score and zeros the others.
    return mainAssertResult.testResult(assertScoringFunction, 1);
  }
  const subAssertResults: AssertionsResult[] = [];
  const asserts: {
    assertion: Assertion;
    assertResult: AssertionsResult;
    index: number;
  }[] = test.assert
    .map((assertion, i) => {
      if (assertion.type === 'assert-set') {
        const subAssertResult = new AssertionsResult({
          threshold: assertion.threshold,
          parentAssertionSet: {
            assertionSet: assertion,
            index: i,
          },
        });

        subAssertResults.push(subAssertResult);

        return assertion.assert.map((subAssert, j) => {
          return {
            assertion: subAssert,
            assertResult: subAssertResult,
            index: j,
          };
        });
      }

      return { assertion, assertResult: mainAssertResult, index: i };
    })
    .flat();

  const shouldPreloadTrace =
    !!traceId && hasTraceAwareAssertions(asserts.map(({ assertion }) => assertion));
  let preloadedTraceData: TraceData | null | undefined;
  if (shouldPreloadTrace && traceId) {
    try {
      preloadedTraceData = await loadTraceData(traceId);
    } catch (error) {
      logger.debug(`Failed to preload trace data for assertions: ${error}`);
      preloadedTraceData = null;
    }
  }

  // Serialize when the grouping queue is active: concurrent dispatch can
  // reorder provider enqueues and split same-judge groups.
  // Read at call time: --env-file and the config's `env:` block are applied after this module is imported.
  // async rejects a limit below 1, which would fail every assertion.
  const concurrency = getProviderCallExecutionContext()?.providerCallQueue
    ? 1
    : Math.max(
        1,
        getEnvInt('PROMPTFOO_ASSERTIONS_MAX_CONCURRENCY', DEFAULT_ASSERTIONS_MAX_CONCURRENCY),
      );

  // All assertions (including assertion sets) share one historical strategy cost.
  // Keep ownership local to this run so replaying a saved response starts fresh.
  let storedGradingUsageClaimed = false;
  const claimStoredGradingUsage = () => {
    if (storedGradingUsageClaimed) {
      return false;
    }
    storedGradingUsageClaimed = true;
    return true;
  };

  const runAndRecordAssertion = async ({
    assertion,
    assertResult,
    index,
  }: (typeof asserts)[number]) => {
    if (assertion.type.startsWith('select-') || assertion.type === 'max-score') {
      // Select-type and max-score assertions are handled separately because they depend on multiple outputs.
      return;
    }

    const result = await runAssertion({
      prompt,
      provider,
      providerResponse,
      assertion,
      test,
      vars,
      latencyMs,
      assertIndex: index,
      traceId,
      traceData: preloadedTraceData,
      claimStoredGradingUsage,
    });

    assertResult.addResult({
      index,
      result,
      metric: renderMetricName(assertion.metric, vars || test.vars || {}),
      weight: assertion.weight,
    });
  };

  const activeAssertions = new Set<Promise<void>>();
  try {
    await async.forEachOfLimit(asserts, concurrency, async (entry) => {
      const pending = runAndRecordAssertion(entry);
      activeAssertions.add(pending);
      try {
        await pending;
      } finally {
        activeAssertions.delete(pending);
      }
    });
  } finally {
    // async stops scheduling on the first error, but active graders still need their workspace.
    await Promise.allSettled(activeAssertions);
  }

  await async.forEach(subAssertResults, async (subAssertResult) => {
    const result = await subAssertResult.testResult();
    const {
      index,
      assertionSet: { metric, weight },
    } = subAssertResult.parentAssertionSet!;

    mainAssertResult.addResult({
      index,
      result,
      metric: renderMetricName(metric, vars || test.vars || {}),
      weight,
    });
  });

  return mainAssertResult.testResult(assertScoringFunction);
}

export async function runCompareAssertion(
  test: AtomicTestCase,
  assertion: Assertion,
  outputs: string[],
  context?: CallApiContextParams,
): Promise<GradingResult[]> {
  invariant(typeof assertion.value === 'string', 'select-best must have a string value');
  // The matcher needs options and vars, not the assertion list. A runtime assertion can
  // contain a provider with a circular SDK client, which getFinalTest cannot deep-clone.
  test = getFinalTest({ ...test, assert: undefined }, assertion);
  const resolvedVars = context?.vars ?? test.vars ?? {};
  const renderedCriteria = nunjucks.renderString(assertion.value, resolvedVars);
  const comparisonResults = await matchesSelectBest(
    renderedCriteria,
    outputs,
    test.options,
    test.vars,
    context,
  );
  // The runtime assertion may contain a live grader and secrets. Results only need
  // the comparison criteria and scoring labels, so keep provider config out of memory.
  const safeAssertion: Assertion = {
    type: assertion.type,
    value: assertion.value,
    metric: assertion.metric,
    weight: assertion.weight,
  };
  return comparisonResults.map((result) => ({
    ...result,
    ...(renderedCriteria !== assertion.value && {
      metadata: {
        ...result.metadata,
        renderedAssertionValue: renderedCriteria,
      },
    }),
    assertion: safeAssertion,
  }));
}

// These exports are used by the node.js package (index.ts)
export default {
  runAssertion,
  runAssertions,
  matchesSimilarity,
  matchesClassification,
  matchesLlmRubric,
  matchesFactuality,
  matchesClosedQa,
  matchesAnswerRelevance,
  matchesContextRecall,
  matchesContextRelevance,
  matchesContextFaithfulness,
  matchesComparisonBoolean: matchesSelectBest,
  matchesModeration,
  matchesConversationRelevance,
};

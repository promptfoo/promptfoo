import { z } from 'zod';
import { ProviderEnvOverridesSchema } from '../contracts/env';
import {
  BaseTokenUsageSchema,
  type NormalizedTokenUsage,
  type NunjucksFilterMap,
  type TokenUsage,
  type VarValue,
} from '../contracts/shared';
import { hasTraceCredentialPath } from '../contracts/traceProviderEndpoint';
import { PromptConfigSchema, PromptSchema } from '../contracts/validators/prompts';
import { NunjucksFilterMapSchema, StringOrFunctionSchema } from '../contracts/validators/shared';
import { isJavascriptFile, JAVASCRIPT_EXTENSIONS } from '../validation/fileExtensions';
import { parseFilterRange } from '../validation/filterRange';
import { ApiProviderSchema, ProviderOptionsSchema, ProvidersSchema } from '../validators/providers';
import {
  CONFIG_PROVIDER_INPUT_ERROR,
  hasValidConfigProviders,
  normalizeConfigProviderAlias,
} from './configAliases';

import type { ResultFailureReason } from './results';

export { ProvidersSchema };

import { RedteamConfigSchema } from '../validators/redteam';

export {
  EVENT_SOURCES,
  type EventSource,
  EventSourceSchema,
  isCliEventSource,
} from './eventSource';

import type { EnvOverrides } from '../contracts/env';
import type { Prompt, PromptFunction } from '../contracts/prompts';
import type {
  PluginConfig,
  RedteamAssertionTypes,
  RedteamFileConfig,
  StrategyConfig,
} from '../redteam/types';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ImageOutput,
  ProviderOptions,
  ProviderResponse,
  ProvidersConfig,
} from './providers';
import type { TraceData } from './tracing';

/**
 * Minimal interface for RateLimitRegistry to avoid circular dependency.
 * The actual implementation is in scheduler/rateLimitRegistry.ts.
 */
export interface RateLimitRegistryRef {
  execute: <T>(
    provider: ApiProvider,
    callFn: (onResponseHeaders?: CallApiOptionsParams['onResponseHeaders']) => Promise<T>,
    options?: {
      abortSignal?: AbortSignal;
      getHeaders?: (result: T) => Record<string, string> | undefined;
      isRateLimited?: (result: T | undefined, error?: Error) => boolean;
      getRetryAfter?: (result: T | undefined, error?: Error) => number | undefined;
    },
  ) => Promise<T>;
  dispose: () => void;
}

/**
 * Minimal interface for deferred provider-call queues used by serial grading orchestration.
 */
export interface ProviderCallQueueRef {
  enqueue: <T>(providerId: string, call: () => Promise<T>, abortSignal?: AbortSignal) => Promise<T>;
}

export * from '../redteam/types';
export * from './agent';
export * from './prompts';
export * from './providers';
export * from './shared';
export * from './tracing';

export type { EnvOverrides };

const FilterRangeSchema = z
  .string()
  .superRefine((value, ctx) => {
    try {
      parseFilterRange(value);
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          error instanceof Error
            ? error.message
            : '--filter-range must be specified in start:end format using zero-based indices',
      });
    }
  })
  .optional();

export const MAX_SUGGESTIONS_COUNT = 50;

export const CommandLineOptionsSchema = z.object({
  // Shared with TestSuite
  description: z.string().optional(),
  prompts: z.array(z.string()).optional(),
  providers: z.array(z.string()),
  output: z.array(z.string()),

  // Shared with EvaluateOptions
  maxConcurrency: z.coerce.number().int().positive().optional(),
  repeat: z.coerce.number().int().positive().optional(),
  delay: z.coerce.number().int().nonnegative().prefault(0),

  // Command line only
  vars: z.string().optional(),
  tests: z.string().optional(),
  config: z.array(z.string()).optional(),
  assertions: z.string().optional(),
  modelOutputs: z.string().optional(),
  verbose: z.boolean().optional(),
  grader: z.string().optional(),
  tableCellMaxLength: z.coerce.number().int().positive().optional(),
  write: z.boolean().optional(),
  cache: z.boolean().optional(),
  table: z.boolean().optional(),
  share: z.boolean().optional(),
  noShare: z.boolean().optional(),
  progressBar: z.boolean().optional(),
  watch: z.boolean().optional(),
  safeMode: z.boolean().optional(),
  filterErrorsOnly: z.string().optional(),
  filterFailing: z.string().optional(),
  filterFailingOnly: z.string().optional(),
  filterFirstN: z.coerce.number().int().positive().optional(),
  filterMetadata: z.union([z.string(), z.array(z.string())]).optional(),
  filterPattern: z.string().optional(),
  filterPrompts: z.string().optional(),
  filterProviders: z.string().optional(),
  filterRange: FilterRangeSchema,
  filterSample: z.coerce.number().int().positive().optional(),
  filterSampleSeed: z.coerce.number().int().safe().optional(),
  filterTargets: z.string().optional(),
  var: z.record(z.string(), z.string()).optional(),
  tags: z.record(z.string(), z.string()).optional(),

  generateSuggestions: z.boolean().optional(),
  suggestionsCount: z.coerce.number().int().positive().max(MAX_SUGGESTIONS_COUNT).optional(),
  promptPrefix: z.string().optional(),
  promptSuffix: z.string().optional(),
  retryErrors: z.boolean().optional(),

  envPath: z.union([z.string(), z.array(z.string())]).optional(),

  // Extension hooks
  extension: z.array(z.string()).optional(),
});

export type CommandLineOptions = z.infer<typeof CommandLineOptionsSchema>;

export interface CsvRow {
  [key: string]: string;
}

export type VarMapping = Record<string, string>;

// Exported for:
// 1. Testing key overlap in merged schemas (see test/types/index.test.ts)
// 2. External consumers who need to validate grading config independently
export const GradingConfigSchema = z.object({
  rubricPrompt: z
    .union([
      z.string(),
      z.array(z.string()),
      z.array(
        z.object({
          role: z.string(),
          content: z.string(),
        }),
      ),
    ])
    .optional(),
  provider: z
    .union([z.string(), z.any(), z.record(z.string(), z.union([z.string(), z.any()])).optional()])
    .optional(),
  factuality: z
    .object({
      subset: z.number().optional(),
      superset: z.number().optional(),
      agree: z.number().optional(),
      disagree: z.number().optional(),
      differButFactual: z.number().optional(),
    })
    .optional(),
});

export type GradingConfig = z.infer<typeof GradingConfigSchema>;

export const OutputConfigSchema = z.object({
  /**
   * @deprecated in > 0.38.0. Use `transform` instead.
   */
  postprocess: StringOrFunctionSchema.optional(),
  transform: StringOrFunctionSchema.optional(),
  transformVars: StringOrFunctionSchema.optional(),

  // The name of the variable to store the output of this test case
  storeOutputAs: z.string().optional(),
});

export type OutputConfig = z.infer<typeof OutputConfigSchema>;

export type EvalConversations = Record<
  string,
  { prompt: string | object; input: string; output: string | object; metadata?: object }[]
>;

export type EvalRegisters = Record<string, VarValue>;

export interface RunEvalOptions {
  provider: ApiProvider;
  prompt: Prompt;
  delay: number;

  test: AtomicTestCase;
  testSuite?: TestSuite;
  nunjucksFilters?: NunjucksFilterMap;
  evaluateOptions?: EvaluateOptions;

  testIdx: number;
  promptIdx: number;
  repeatIndex: number;
  /** Stable identifier shared by repeated executions of the same expanded test case. */
  repeatGroupId?: string;

  conversations?: EvalConversations;
  registers?: EvalRegisters;
  isRedteam: boolean;

  concurrency?: number;

  /**
   * Evaluation ID for tracking blob references in the database.
   * When set, allows blob storage to record references for access control.
   */
  evalId?: string;

  /**
   * AbortSignal that can be used to cancel the evaluation
   * This is passed to the provider's callApi function
   */
  abortSignal?: AbortSignal;

  /**
   * Rate limit registry for adaptive concurrency control.
   * When provided, provider calls are wrapped with rate limiting and retry logic.
   */
  rateLimitRegistry?: RateLimitRegistryRef;

  /**
   * Defers assertion grading so the evaluator can group model-graded provider
   * calls across rows. Intended for serial evaluation orchestration.
   */
  deferGrading?: boolean;

  /**
   * Queue used while deferred grading is active to group grader provider calls.
   */
  providerCallQueue?: ProviderCallQueueRef;
}

export const EvaluateOptionsSchema = z.object({
  cache: z.boolean().optional(),
  delay: z.number().optional(),
  generateSuggestions: z.boolean().optional(),
  suggestionsCount: z.coerce.number().int().positive().max(MAX_SUGGESTIONS_COUNT).optional(),
  /**
   * @deprecated This option has been removed as of 2024-08-21.
   * @description Use `maxConcurrency: 1` or the CLI option `-j 1` instead to run evaluations serially.
   * @author mldangelo
   */
  interactiveProviders: z.boolean().optional(),
  maxConcurrency: z.number().optional(),
  progressCallback: z
    .custom<
      (
        completed: number,
        total: number,
        index: number,
        evalStep: RunEvalOptions,
        metrics: PromptMetrics,
      ) => void
    >((v) => typeof v === 'function')
    .optional(),
  repeat: z.number().optional(),
  showProgressBar: z.boolean().optional(),
  /**
   * Timeout in milliseconds for each individual test case/provider API call.
   * When reached, that specific test is marked as an error.
   * Default is 0 (no timeout).
   */
  timeoutMs: z.number().optional(),
  /**
   * Maximum total runtime in milliseconds for the entire evaluation process.
   * When reached, all remaining tests are marked as errors and the evaluation ends.
   * Default is 0 (no limit).
   */
  maxEvalTimeMs: z.number().optional(),
  isRedteam: z.boolean().optional(),
  /**
   * When true, suppresses informational output like "Starting evaluation" messages.
   * Useful for internal evaluations like provider validation.
   */
  silent: z.boolean().optional(),
  /**
   * Zero-based test index range in start:end format (end exclusive).
   * Persisted on the eval record so resume runs reproduce the original slice.
   */
  filterRange: FilterRangeSchema,
});
export type EvaluateOptions = z.infer<typeof EvaluateOptionsSchema> & {
  abortSignal?: AbortSignal;
};

/** Runtime options stored with an evaluation for reproducible resume and retry behavior. */
export type EvalRuntimeOptions = Partial<EvaluateOptions> & {
  /** @internal Limit on top-level tests after range filtering. */
  filterFirstN?: number;
  /** @internal Test description pattern applied before the range and limit. */
  filterPattern?: string;
  /** @internal Normalized value of --filter-providers or --filter-targets. */
  providerFilter?: string;
  /** @internal Older evaluations selected providers by result ID or label only. */
  providerSelectorMode?: 'runtime-first';
};

const PromptMetricsSchema = z.object({
  score: z.number(),
  testPassCount: z.number(),
  testFailCount: z.number(),
  testErrorCount: z.number(),
  testCacheHitCount: z.number().optional(),
  assertPassCount: z.number(),
  assertFailCount: z.number(),
  totalLatencyMs: z.number(),
  tokenUsage: BaseTokenUsageSchema,
  namedScores: z.record(z.string(), z.number()),
  namedScoresCount: z.record(z.string(), z.number()),
  namedScoreWeights: z.record(z.string(), z.number()).optional(),
  redteam: z
    .object({
      pluginPassCount: z.record(z.string(), z.number()),
      pluginFailCount: z.record(z.string(), z.number()),
      strategyPassCount: z.record(z.string(), z.number()),
      strategyFailCount: z.record(z.string(), z.number()),
    })
    .optional(),
  cost: z.number(),
  incurredCost: z.number().optional(),
});
export type PromptMetrics = z.infer<typeof PromptMetricsSchema>;

// Used for final prompt display
export const CompletedPromptSchema = PromptSchema.extend({
  provider: z.string(),
  metrics: PromptMetricsSchema.optional(),
});

export type CompletedPrompt = z.infer<typeof CompletedPromptSchema>;

// Used when building prompts index from files.
export interface PromptWithMetadata {
  id: string;
  prompt: Prompt;
  recentEvalDate: Date;
  recentEvalId: string;
  evals: {
    id: string;
    datasetId: string;
    metrics: CompletedPrompt['metrics'];
  }[];
  count: number;
}

// The server returns ISO formatted strings for dates, so we need to adjust the type here
export type ServerPromptWithMetadata = Omit<PromptWithMetadata, 'recentEvalDate'> & {
  recentEvalDate: string;
};

// Compatibility exports for existing public and source consumers.
export { isResultFailureReason, ResultFailureReason } from './results';

export interface EvaluateResult {
  id?: string; // on the new version 2, this is stored per-result
  description?: string; // on the new version 2, this is stored per-result // FIXME(ian): The EvalResult model doesn't pass this through, but that's ok since we can use testCase.description?
  promptIdx: number; // on the new version 2, this is stored per-result
  testIdx: number; // on the new version 2, this is stored per-result
  testCase: AtomicTestCase; // on the new version 2, this is stored per-result
  promptId: string; // on the new version 2, this is stored per-result
  provider: Pick<ProviderOptions, 'id' | 'label'>;
  prompt: Prompt;
  vars: Vars;
  response?: ProviderResponse;
  error?: string | null;
  failureReason: ResultFailureReason;
  success: boolean;
  score: number;
  latencyMs: number;
  gradingResult?: GradingResult | null;
  namedScores: Record<string, number>;
  cost?: number;
  incurredCost?: number;
  metadata?: Record<string, any>;
  tokenUsage?: NormalizedTokenUsage;
  /**
   * Eval ID this result belongs to, surfaced when tracing is enabled so consumers
   * can pass it to `/api/traces/evaluation/:evaluationId` without re-deriving it.
   * Absent when tracing is disabled — its presence implies a trace context exists.
   */
  evaluationId?: string;
  /** W3C trace ID generated for this row when tracing is enabled. */
  traceId?: string;
  /** Zero-based execution index when this row is part of a repeated test. */
  repeatIndex?: number;
  /** Stable identifier shared by repeated executions of the same expanded test case. */
  repeatGroupId?: string;
}

export interface EvaluateTableOutput {
  cost: number;
  failureReason: ResultFailureReason;
  gradingResult?: GradingResult | null;
  id: string;
  latencyMs: number;
  metadata?: Record<string, any>;
  namedScores: Record<string, number>;
  pass: boolean;
  prompt: string;
  provider?: string;
  response?: ProviderResponse;
  score: number;
  testCase: AtomicTestCase;
  text: string;
  tokenUsage?: Partial<TokenUsage>;
  error?: string | null;
  audio?: ProviderResponse['audio'];
  video?: ProviderResponse['video'];
  images?: ImageOutput[];
}

export interface EvaluateTableRow {
  description?: string;
  outputs: EvaluateTableOutput[];
  vars: string[];
  test: AtomicTestCase;
  testIdx: number;
}

export interface EvaluateTable {
  head: {
    prompts: CompletedPrompt[];
    vars: string[];
  };
  body: EvaluateTableRow[];
}

export interface EvaluateStats {
  successes: number;
  failures: number;
  errors: number;
  tokenUsage: NormalizedTokenUsage;
  durationMs?: number;
  generationDurationMs?: number;
  evaluationDurationMs?: number;
  /**
   * Rows served from the response cache. Disclosed alongside the latency/token
   * stats so an all-cached re-run is distinguishable from a freshly measured one.
   */
  cacheHits?: number;
}

export interface RepeatStabilityConfidenceInterval {
  /** Confidence level used for this interval. */
  confidenceLevel: 0.95;
  lower: number;
  upper: number;
}

export interface RepeatStabilityGroup {
  repeatGroupId: string;
  promptIdx: number;
  provider: Pick<ProviderOptions, 'id' | 'label'>;
  description?: string;
  promptLabel?: string;
  repetitions: number;
  passed: number;
  failed: number;
  errors: number;
  cached: number;
  passRate?: number;
  passRateConfidenceInterval?: RepeatStabilityConfidenceInterval;
  unstable: boolean;
}

export interface RepeatStabilitySummary {
  totalGroups: number;
  unstableGroups: number;
  groupsWithErrors: number;
  cachedResults: number;
  groups: RepeatStabilityGroup[];
}

export interface GraderCalibrationBin {
  /** Confidence bin index: bin m holds confidences in [m / binCount, (m + 1) / binCount). */
  index: number;
  lower: number;
  upper: number;
  count: number;
  /** Mean top label confidence of the bin's assertions; omitted when the bin is empty. */
  meanConfidence?: number;
  /** Fraction of the bin's assertions whose predicted class was the expected class. */
  accuracy?: number;
}

export interface GraderCalibrationClassStats {
  label: string;
  /** Assertions whose expected class is this label. */
  support: number;
  /** Assertions whose predicted class (argmax of the retained distribution) is this label. */
  predicted: number;
  truePositives: number;
  /** Omitted when the label was never predicted. */
  precision?: number;
  /** Omitted when the label has no support. */
  recall?: number;
  /** Omitted unless both precision and recall are defined and not both zero. */
  f1?: number;
}

/**
 * Confusion matrix and calibration summary over an eval's `classifier`
 * assertions, computed from the distributions for each class retained in
 * grading result metadata. Only classifier assertions with a retained
 * distribution and a known expected class are scored; every other
 * classifier assertion (inverse `not-classifier`, grader failure, results
 * graded before retention, invalid distribution (a score outside [0, 1],
 * a score that is not finite, or scores that do not sum to 1 within
 * tolerance), no expected class) is counted in `excludedAssertions`.
 */
export interface GraderCalibrationSummary {
  scoredAssertions: number;
  excludedAssertions: number;
  /** Sorted union of expected and predicted labels over scored assertions. */
  labels: string[];
  /**
   * confusionMatrix[expected][predicted] = count. Filled with zeros over
   * `labels` up to 128 labels; past that the matrix is sparse, holding
   * only observed cells, so a missing cell or row reads as zero. A dense
   * matrix is quadratic in the label count and would let a large label
   * set expand a small eval's summary without bound.
   */
  confusionMatrix: Record<string, Record<string, number>>;
  perClass: GraderCalibrationClassStats[];
  /** Top label accuracy over scored assertions. */
  accuracy: number;
  /** Mean multiclass Brier score over scored assertions (lower is better). */
  brierScore: number;
  /** Top label expected calibration error over 10 confidence bins of equal width. */
  expectedCalibrationError: number;
  bins: GraderCalibrationBin[];
}

export interface EvaluateSummaryV3 {
  version: 3;
  timestamp: string;
  results: EvaluateResult[];
  prompts: CompletedPrompt[];
  stats: EvaluateStats;
  repeatStability?: RepeatStabilitySummary;
  graderCalibration?: GraderCalibrationSummary;
}

export interface EvaluateSummaryV2 {
  version: number;
  timestamp: string;
  results: EvaluateResult[];
  table: EvaluateTable;
  stats: EvaluateStats;
}

export type EvalTableDTO = {
  table: EvaluateTable;
  totalCount: number;
  filteredCount: number;
  filteredMetrics: PromptMetrics[] | null;
  config: Partial<UnifiedConfig>;
  author: string | null;
  version: number;
  id: string;
  stats?: EvaluateStats;
};

export interface ResultSuggestion {
  type: string;
  action: 'replace-prompt' | 'pre-filter' | 'post-filter' | 'note';
  value: string;
}

export interface GradingResult {
  // Whether the test passed or failed
  pass: boolean;

  // Test score, typically between 0 and 1
  score: number;

  // Plain text reason for the result
  reason: string;

  // Map of labeled metrics to values
  namedScores?: Record<string, number> | null;

  // Total weight contributing to each named score
  namedScoreWeights?: Record<string, number> | null;

  // Record of tokens usage for this assertion
  tokensUsed?: TokenUsage;

  // List of results for each component of the assertion
  componentResults?: GradingResult[] | null;

  // The assertion that was evaluated
  // TODO(Will): Can we move to this being required?
  assertion?: Assertion;

  // User comment
  comment?: string;

  // Actions for the user to take
  suggestions?: ResultSuggestion[];

  // Additional info
  metadata?: {
    pluginId?: string;
    strategyId?: string;
    // Context value for context-related assertions (context-faithfulness, context-recall, context-relevance)
    context?: string | string[];
    contextUnits?: string[];
    // Raw textual responses returned by one or more LLM grader phases
    graderOutputs?: Record<string, string>;
    // Rendered assertion value with substituted variables (for display in UI)
    renderedAssertionValue?: string;
    // Full grading prompt sent to the grading LLM (for debugging)
    renderedGradingPrompt?: string;
    // True when the complete grading response was reused without running a new task.
    cachedResponse?: boolean;
    // Full score distribution for each class returned by a classification
    // grading provider (`classifier` assertions). Retained so stored results
    // can feed confusion matrix and calibration summaries; without it only
    // the expected class's score survives grading.
    classification?: Record<string, number>;
    // False only when a custom scoring function replaced the root
    // component list AssertionsResult.testResult() flattened with a list
    // of its own, so the final list never underwent flattening and holds
    // no flattened copies. Absent means the list is the flattened one
    // (including results stored before this marker existed).
    componentResultsFlattened?: boolean;
    // Indexes of root component entries a custom scoring function added
    // to the flattened list it received, recorded by
    // AssertionsResult.testResult() for a mixed list. Those entries are
    // genuine evaluations, never flattened copies, so summaries must
    // not apply copy quotas to them; the retained flattened entries
    // keep the flattened reading. Absent on a purely flattened or
    // purely raw list (see componentResultsFlattened).
    componentResultsRawEntries?: number[];
    // Indexes of root component entries that are flattened copies,
    // recorded by AssertionsResult.testResult() whether or not a
    // custom scoring function ran or changed the list: editing a
    // copy in place breaks the content match copy quotas rely on
    // just as filtering the copy out does, and an unscored aggregate
    // result embedded as a component of an outer aggregation, as
    // when a JS grader returns a runAssertions result, is otherwise
    // indistinguishable from a raw list a custom grader returned.
    // Summaries skip exactly those entries instead of inferring copy
    // quotas from the retained groups, which would consume an
    // independent identical sibling when the scorer filtered the
    // copy itself out. Absent on a purely raw list (see
    // componentResultsFlattened), on an unscored result that emitted
    // no copies, and on results stored before this recording, where
    // quota inference still applies.
    componentResultsCopyEntries?: number[];
    // The same recorded copy roles for nested component lists inside
    // the root list, keyed by the holding entry's index path from the
    // root list (for example "0" or "0.2"). A scorer that mutates
    // inside an assert-set, by adding a child beneath a group in it or
    // editing an entry in place, breaks copy quotas for the set's own
    // list even when the root roles are recorded, and a scorer that
    // returns a fresh wrapper holding the flattened list it received
    // relocates its copies under a raw group; summaries skip exactly
    // the recorded entries in each listed list instead of inferring
    // quotas, or reading the list as raw, there. Recorded on an
    // unscored aggregate root for the same reason as the root roles.
    // Absent when no retained nested list needed recording.
    componentResultsNestedCopyEntries?: Record<string, number[]>;
    // Copy-to-original provenance for the recorded copy entries
    // above, written by the same AssertionsResult.testResult() call
    // that recorded them, while object identity still resolved
    // exactly. Each entry names a recorded copy by its index path
    // from this result's component list and the original occurrence
    // it stands for by its index path in the same list, so a result
    // reloaded from persistence resolves copy identity positionally
    // instead of by content matching, which cannot tell identical
    // evaluations apart. Absent on results stored before this
    // recording: those keep the recorded indexes, and a null
    // original path marks a copy with no recorded original, either
    // a legacy copy carried into a newer aggregate or a copy whose
    // genuine occurrence was already gone when its roles were
    // recorded. A legacy copy whose original a later scoring
    // function removes stays skipped, a bounded undercount confined
    // to pre-recording results mutated that way. Malformed
    // provenance is ignored wholesale on read. Like the copy
    // indexes above, this record is trusted as stored: a nested
    // aggregate a scoring function returns can carry its own
    // self-consistent record, and summaries apply it as recorded.
    // Each wrapping level records paths for its nested copies, so
    // stored path length grows with nesting depth, bounded by the
    // copy count at each level.
    componentResultCopyProvenance?: Array<{
      copyPath: number[];
      originalPath: number[] | null;
    }>;
    // Index path of the retained component a scoring function
    // promoted to the aggregate root (see promotedComponentResult),
    // from this result's component list. Leading -1 segments climb
    // to an ancestor aggregate and the remaining segments descend
    // from there, for a retained occurrence that survives outside
    // this result's own list, as the flattened copy beside it.
    // Summaries check that occurrence directly instead of content
    // matching the root against retained entries, which cannot tell
    // identical twins apart. Absent on results stored before this
    // recording, where the content search remains as the legacy
    // reading.
    promotedComponentPath?: number[];
    // True only when a custom scoring function selected an existing
    // component as the final verdict, so AssertionsResult
    // .testResult() copied that component's assertion and
    // classification onto the aggregate root while retaining the
    // component itself in the root list. Summaries score the
    // retained component and not the root again: selecting a
    // verdict is not another classifier execution. Absent on every
    // other result, including a selected component the final list
    // no longer holds, where the root is the surviving occurrence.
    promotedComponentResult?: true;
    promotedComponentChildContext?: true;
    promotedComponentExternalSelectionToken?: string;
    // Set by LLM-grader matchers when a transport/parse failure prevents a real
    // evaluation. Callers that support inverse semantics (e.g. `not-g-eval`)
    // must not flip such results to a pass — a grader error is not evidence
    // that the criterion was or was not met. `true`-literal so the field is
    // only meaningful when present; never set `false` explicitly.
    graderError?: true;
    [key: string]: any;
  };
}

function isFiniteNumberRecord(value: unknown): value is Record<string, number> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    // Custom tags can disguise built-in containers as ordinary records.
    !(Symbol.toStringTag in value) &&
    Object.prototype.toString.call(value) === '[object Object]' &&
    Object.values(value).every((entry) => Number.isFinite(entry))
  );
}

function hasValidGradingResultFields(result: any): boolean {
  return (
    typeof result === 'object' &&
    result !== null &&
    typeof result.pass === 'boolean' &&
    Number.isFinite(result.score) &&
    typeof result.reason === 'string' &&
    (result.namedScores == null || isFiniteNumberRecord(result.namedScores)) &&
    (result.namedScoreWeights == null || isFiniteNumberRecord(result.namedScoreWeights)) &&
    (typeof result.tokensUsed === 'undefined' || typeof result.tokensUsed === 'object') &&
    (result.componentResults == null || Array.isArray(result.componentResults)) &&
    (typeof result.assertion === 'undefined' ||
      result.assertion === null ||
      typeof result.assertion === 'object') &&
    (typeof result.comment === 'undefined' || typeof result.comment === 'string')
  );
}

export function isGradingResult(result: any): result is GradingResult {
  try {
    const ancestors = new WeakSet<object>();
    const validated = new WeakSet<object>();
    const frames = [{ result, nextChild: -1 }];

    // Traverse one indexed child at a time without consuming the JavaScript call stack.
    while (frames.length > 0) {
      const frame = frames[frames.length - 1];
      const current = frame.result;
      if (frame.nextChild === -1) {
        if (validated.has(current)) {
          frames.pop();
          continue;
        }
        if (!hasValidGradingResultFields(current) || ancestors.has(current)) {
          return false;
        }
        ancestors.add(current);
        frame.nextChild = 0;
      }

      const components = current.componentResults;
      if (components != null && frame.nextChild < components.length) {
        // Ignore custom iterators and reject a sparse entry as soon as it is visited.
        const index = frame.nextChild++;
        if (!Object.prototype.hasOwnProperty.call(components, index)) {
          return false;
        }
        frames.push({ result: components[index], nextChild: -1 });
      } else {
        ancestors.delete(current);
        validated.add(current);
        frames.pop();
      }
    }
    return true;
  } catch {
    return false;
  }
}

export const BaseAssertionTypesSchema = z.enum([
  'agent-rubric',
  'answer-relevance',
  'bleu',
  'classifier',
  'contains',
  'contains-all',
  'contains-any',
  'contains-html',
  'contains-json',
  'contains-sql',
  'contains-xml',
  'context-faithfulness',
  'context-recall',
  'context-relevance',
  'conversation-relevance',
  'cost',
  'equals',
  'factuality',
  'finish-reason',
  'g-eval',
  'gleu',
  'guardrails',
  'icontains',
  'icontains-all',
  'icontains-any',
  'is-html',
  'is-json',
  'is-refusal',
  'is-sql',
  'is-valid-function-call',
  'is-valid-openai-function-call',
  'is-valid-openai-tools-call',
  'is-xml',
  'javascript',
  'latency',
  'levenshtein',
  'llm-rubric',
  'pi',
  'meteor',
  'model-graded-closedqa',
  'model-graded-factuality',
  'moderation',
  'perplexity',
  'perplexity-score',
  'python',
  'regex',
  'rouge-l',
  'rouge-n',
  'rouge-s',
  'ruby',
  'similar',
  'similar:cosine',
  'similar:dot',
  'similar:euclidean',
  'starts-with',
  'tool-call-f1',
  'skill-used',
  'trajectory:goal-success',
  'trajectory:tool-args-match',
  'trajectory:step-count',
  'trajectory:tool-sequence',
  'trajectory:tool-used',
  'trace-error-spans',
  'trace-span-count',
  'trace-span-duration',
  'search-rubric',
  'webhook',
  'word-count',
]);

export type BaseAssertionTypes = z.infer<typeof BaseAssertionTypesSchema>;

type NotPrefixed<T extends string> = `not-${T}`;

// The 'human' assertion type is added via the web UI to allow manual grading.
// The 'select-best' assertion type compares all variations for a given test case
// and selects the highest scoring one after all other assertions have completed.
// The 'max-score' assertion type selects the output with the highest aggregate score
// from other assertions.
export type SpecialAssertionTypes = 'select-best' | 'human' | 'max-score';

export const SpecialAssertionTypesSchema = z.enum(['select-best', 'human', 'max-score']);

export const NotPrefixedAssertionTypesSchema = BaseAssertionTypesSchema.transform(
  (baseType) => `not-${baseType}` as NotPrefixed<BaseAssertionTypes>,
);

export const AssertionTypeSchema = z.union([
  BaseAssertionTypesSchema,
  NotPrefixedAssertionTypesSchema,
  SpecialAssertionTypesSchema,
  z.custom<RedteamAssertionTypes>(),
]);

export type AssertionType = z.infer<typeof AssertionTypeSchema>;

export const AssertionSetSchema = z.object({
  type: z.literal('assert-set'),
  // Sub assertions to be run for this assertion set
  assert: z.array(z.lazy(() => AssertionSchema)),
  // The weight of this assertion compared to other assertions in the test case. Defaults to 1.
  weight: z.number().optional(),
  // Tag this assertion result as a named metric
  metric: z.string().optional(),
  // The required score for this assert set. If not provided, the test case is graded pass/fail.
  threshold: z.number().optional(),

  // An external mapping of arbitrary strings to values that is defined
  // for every assertion in the set and passed into each assert
  config: z.record(z.string(), z.any()).optional(),
});

export type AssertionSet = z.infer<typeof AssertionSetSchema>;

// TODO(ian): maybe Assertion should support {type: config} to make the yaml cleaner
export const AssertionSchema = z.object({
  // Type of assertion
  type: AssertionTypeSchema,

  // The expected value, if applicable
  value: z.custom<AssertionValue>().optional(),

  // An external mapping of arbitrary strings to values that is passed
  // to the assertion for custom asserts
  config: z.record(z.string(), z.any()).optional(),

  // The threshold value, only applicable for similarity (cosine distance)
  threshold: z.number().optional(),

  // The weight of this assertion compared to other assertions in the test case. Defaults to 1.
  weight: z.number().optional(),

  // Some assertions (similarity, llm-rubric, agent-rubric) require a grading provider
  provider: z.custom<GradingConfig['provider']>().optional(),

  // Override the grading rubric
  rubricPrompt: z.custom<GradingConfig['rubricPrompt']>().optional(),

  // Tag this assertion result as a named metric
  metric: z.string().optional(),

  // Process the output before running the assertion
  transform: StringOrFunctionSchema.optional(),

  // Extract context from the output using a transform
  contextTransform: StringOrFunctionSchema.optional(),

  // Opt-in string normalization for equals/contains; true selects NFC.
  normalizeUnicode: z.union([z.boolean(), z.enum(['NFC', 'NFD', 'NFKC', 'NFKD'])]).optional(),
});

export type Assertion = z.infer<typeof AssertionSchema>;

/**
 * Schema for validating individual assertions (regular or assert-set).
 * Used for runtime validation of user-provided config.
 */
export const AssertionOrSetSchema = z.union([AssertionSetSchema, AssertionSchema]);
export type AssertionOrSet = z.infer<typeof AssertionOrSetSchema>;

export interface AssertionValueFunctionContext {
  prompt: string | undefined;
  vars: Record<string, VarValue>;
  test: AtomicTestCase;
  logProbs: number[] | undefined;
  config?: Record<string, any>;
  provider: ApiProvider | undefined;
  providerResponse: ProviderResponse | undefined;
  trace?: TraceData;
  /** Shortcut to providerResponse?.metadata for convenience */
  metadata?: ProviderResponse['metadata'];
}

export type AssertionValueFunction = (
  output: string,
  context: AssertionValueFunctionContext,
) => AssertionValueFunctionResult | Promise<AssertionValueFunctionResult>;

export type AssertionValue = string | string[] | number | boolean | object | AssertionValueFunction;

export type AssertionValueFunctionResult = boolean | number | GradingResult;

export interface AssertionParams {
  assertion: Assertion;
  baseType: AssertionType;
  /** Context passed to provider.callApi() for model-graded assertions */
  providerCallContext?: CallApiContextParams;
  /** Context passed to assertion value functions */
  assertionValueContext: AssertionValueFunctionContext;
  cost?: number;
  inverse: boolean;
  logProbs?: number[];
  latencyMs?: number;
  output: string | object;
  outputString: string;
  prompt?: string;
  provider?: ApiProvider;
  providerResponse: ProviderResponse;
  renderedValue?: AssertionValue;
  test: AtomicTestCase;
  valueFromScript?: string | boolean | number | GradingResult | object;
}

// Used when building prompts index from files.
export const TestCasesWithMetadataPromptSchema = z.object({
  prompt: CompletedPromptSchema,
  id: z.string(),
  evalId: z.string(),
});

export type TestCasesWithMetadataPrompt = z.infer<typeof TestCasesWithMetadataPromptSchema>;

const ProviderPromptMapSchema = z.record(
  z.string(),
  z.union([z.string().transform((value) => [value]), z.array(z.string())]),
);

// Metadata is a key-value store for arbitrary data
const MetadataSchema = z.record(z.string(), z.any());

// Vars represents template variables - allowing primitives, arrays, and objects
export type Vars = Record<string, VarValue>;

// Helper to check if a value is a valid VarValue (string, number, boolean, object, or array)
// Rejects null, undefined, symbols, and functions
function isValidVarValue(value: unknown): boolean {
  if (value === null || value === undefined) {
    return false;
  }
  const type = typeof value;
  if (type === 'symbol' || type === 'function') {
    return false;
  }
  return type === 'string' || type === 'number' || type === 'boolean' || type === 'object';
}

// VarsSchema uses z.custom to match the Vars type with runtime validation
// Enforces plain objects only (no arrays, Maps, Dates, etc.)
export const VarsSchema = z.custom<Vars>((data) => {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return false;
  }
  // Ensure it's a plain object (not Map, Date, Set, etc.)
  if (Object.getPrototypeOf(data) !== Object.prototype && Object.getPrototypeOf(data) !== null) {
    return false;
  }
  return Object.values(data as Record<string, unknown>).every(isValidVarValue);
});

export type ScoringFunction = (
  namedScores: Record<string, number>,
  context?: {
    threshold?: number;
    parentAssertionSet?: {
      index: number;
      assertionSet: AssertionSet;
    };
    componentResults?: GradingResult[];
    tokensUsed?: {
      total: number;
      prompt: number;
      completion: number;
      cached?: number;
      numRequests?: number;
      completionDetails?: TokenUsage['completionDetails'];
    };
  },
) => Promise<GradingResult> | GradingResult;

// Each test case is graded pass/fail with a score.  A test case represents a unique input to the LLM after substituting `vars` in the prompt.
// HEADS UP: When you add a property here, you probably need to load it from `defaultTest` in evaluator.ts.
export const TestCaseSchema = z.object({
  // Optional description of what you're testing
  description: z.string().optional(),

  // Key-value pairs to substitute in the prompt
  vars: VarsSchema.optional(),

  // Override the provider.
  provider: z.union([z.string(), ProviderOptionsSchema, ApiProviderSchema]).optional(),

  // Filter which providers this test runs against. Array of provider labels or IDs. Supports wildcards (e.g., 'openai:*').
  providers: z.array(z.string()).optional(),

  // Filter to specific prompts by label or ID. If not provided, test runs against all prompts.
  prompts: z.array(z.string()).optional(),

  // Output related from running values in Vars with provider. Having this value would skip running the prompt through the provider, and go straight to the assertions
  providerOutput: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),

  // Optional list of automatic checks to run on the LLM output
  assert: z.array(z.union([AssertionSetSchema, AssertionSchema])).optional(),

  // Optional scoring function to run on the LLM output
  assertScoringFunction: z
    .union([
      z
        .string()
        .regex(new RegExp(`^file://.*\\.(${JAVASCRIPT_EXTENSIONS?.join('|')}|py)(?::[\\w.]+)?$`)),
      z.custom<ScoringFunction>(),
    ])
    .optional(),

  // Additional configuration settings for the prompt
  // Use object spread instead of z.intersection() to generate a flat JSON Schema.
  // z.intersection() generates allOf with additionalProperties:false in each sub-schema,
  // causing validation errors for properties defined in other sub-schemas.
  // See: https://github.com/colinhacks/zod/issues/4564
  // Use catchall(z.any()) to allow provider-specific options (like response_format, temperature)
  options: z
    .object({
      ...PromptConfigSchema.shape,
      ...OutputConfigSchema.shape,
      ...GradingConfigSchema.shape,
      // If true, do not expand arrays of variables into multiple eval cases.
      disableVarExpansion: z.boolean().optional(),
      // If true, do not include an implicit `_conversation` variable in the prompt.
      disableConversationVar: z.boolean().optional(),
      // If true, skip defaultTest assertions for this test case while still inheriting other defaults.
      disableDefaultAsserts: z.boolean().optional(),
      // If true, run this without concurrency no matter what
      runSerially: z.boolean().optional(),

      // Number of times to repeat this specific test case.
      repeat: z.number().int().positive().safe().optional(),
    })
    .catchall(z.any())
    .optional(),

  // The required score for this test case.  If not provided, the test case is graded pass/fail.
  threshold: z.number().optional(),

  // Use catchall(z.any()) to allow arbitrary metadata keys while still typing known internal properties.
  // Don't use z.intersection() here as it generates allOf with additionalProperties:false
  // which would reject custom metadata keys. See: https://github.com/colinhacks/zod/issues/4564
  metadata: z
    .object({
      pluginConfig: z.custom<PluginConfig>().optional(),
      strategyConfig: z.custom<StrategyConfig>().optional(),
    })
    .catchall(z.any())
    .optional(),
});

export type TestCase = z.infer<typeof TestCaseSchema>;

export type TestCaseWithPlugin = TestCase & { metadata: { pluginId: string } };

export const TestCaseWithVarsFileSchema = TestCaseSchema.extend({
  vars: z.union([VarsSchema, z.string(), z.array(z.string())]).optional(),
});

export type TestCaseWithVarsFile = z.infer<typeof TestCaseWithVarsFileSchema>;

export const TestCasesWithMetadataSchema = z.object({
  id: z.string(),
  testCases: z.union([z.string(), z.array(z.union([z.string(), TestCaseSchema]))]),
  recentEvalDate: z.date(),
  recentEvalId: z.string(),
  count: z.number(),
  prompts: z.array(TestCasesWithMetadataPromptSchema),
});

export type TestCasesWithMetadata = z.infer<typeof TestCasesWithMetadataSchema>;

export const ScenarioSchema = z.object({
  // Optional description of what you're testing
  description: z.string().optional(),

  // Default test case config
  config: z.array(TestCaseSchema.partial()),

  // Optional list of automatic checks to run on the LLM output
  tests: z.array(TestCaseSchema),
});

export type Scenario = z.infer<typeof ScenarioSchema>;

// Same as a TestCase, except the `vars` object has been flattened into its final form.
export const AtomicTestCaseSchema = TestCaseSchema.extend({
  vars: VarsSchema.optional(),
}).strict();

export type AtomicTestCase = z.infer<typeof AtomicTestCaseSchema>;

/**
 * Configuration schema for test generators that accept parameters
 *
 * @example
 * ```yaml
 * tests:
 *   - path: file://test_cases.py:generate_tests
 *     config:
 *       dataset: truthfulqa
 *       split: validation
 *       max_rows: 100
 * ```
 */
export const TestGeneratorConfigSchema = z.object({
  /** Path to the test generator function (e.g., file://path/to/tests.py:function_name) */
  path: z.string(),
  /**
   * Configuration object passed to the generator function
   * Common configuration options include:
   * - dataset: string - Dataset identifier
   * - split: string - Dataset split (train/validation/test)
   * - max_rows: number - Maximum number of test cases to generate
   * - languages: string[] - Array of target languages
   * - difficulty: string - Difficulty level (basic/intermediate/advanced)
   * - categories: string[] - Array of test categories
   * - data: object - Custom data configuration
   *
   * Values can reference external files using file:// paths
   */
  config: z
    .record(
      z.string(),
      z.union([
        z.string(),
        z.number(),
        z.boolean(),
        z.array(z.union([z.string(), z.number(), z.boolean()])),
        z.record(z.string(), z.any()),
        z.any(), // Allow for complex nested structures and file:// references
      ]),
    )
    .optional(),
});

export type TestGeneratorConfig = z.infer<typeof TestGeneratorConfigSchema>;

export const DerivedMetricSchema = z.object({
  // The name of this metric
  name: z.string(),

  // The function to calculate the metric - either a mathematical expression or a function that takes the scores and returns a number
  value: z.union([
    z.string(),
    z.function({
      input: [z.record(z.string(), z.number()), z.custom<RunEvalOptions>()],
      output: z.number(),
    }),
  ]),
});
export type DerivedMetric = z.infer<typeof DerivedMetricSchema>;

const TraceProviderEndpointSchema = z.url().refine((endpoint) => {
  const url = new URL(endpoint);
  const hasCredentialPath = hasTraceCredentialPath(url.pathname);
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    !hasCredentialPath
  );
}, 'Trace provider endpoint must use HTTP or HTTPS without credentials, query parameters, or fragments');

const TraceProviderAuthSchema = z
  .object({
    token: z.string().min(1).optional(),
    username: z.string().min(1).optional(),
    password: z.string().min(1).optional(),
  })
  .refine(
    ({ token, username, password }) =>
      !(token && (username || password)) && Boolean(username) === Boolean(password),
    'Configure either a bearer token or both basic-auth credentials',
  );

const TraceProviderConfigSchema = z.discriminatedUnion('id', [
  z.object({
    id: z.literal('tempo'),
    endpoint: TraceProviderEndpointSchema,
    auth: TraceProviderAuthSchema.optional(),
    headers: z.record(z.string(), z.string()).optional(),
    timeout: z.number().int().positive().max(300_000).optional(),
  }),
  z.object({
    id: z.literal('braintrust'),
    endpoint: TraceProviderEndpointSchema,
    projectId: z.uuid(),
    auth: z.object({ token: z.string().min(1) }),
    headers: z.record(z.string(), z.string()).optional(),
    timeout: z.number().int().positive().max(300_000).optional(),
  }),
  z.object({
    id: z.literal('langfuse'),
    endpoint: TraceProviderEndpointSchema,
    auth: z
      .object({
        username: z.string().min(1),
        password: z.string().min(1),
        token: z.never().optional(),
      })
      .strict(),
    headers: z.record(z.string(), z.string()).optional(),
    timeout: z.number().int().positive().max(300_000).optional(),
  }),
]);

const TraceQueryDelaySchema = z.number().int().nonnegative().max(300_000);

// The test suite defines the "knobs" that we are tuning in prompt engineering: providers and prompts
export const TestSuiteSchema = z.object({
  // Optional tags to describe the test suite
  tags: z.record(z.string(), z.string()).optional(),

  // Optional description of what your LLM is trying to do
  description: z.string().optional(),

  // One or more LLM APIs to use
  providers: z.array(ApiProviderSchema),

  // One or more prompt strings
  prompts: z.array(PromptSchema),

  // Optional prompt-filter overrides keyed by provider label or ID.
  // Otherwise each provider uses its own prompts filter, or all prompts when absent.
  providerPromptMap: ProviderPromptMapSchema.optional(),
  // Test cases
  tests: z.array(TestCaseSchema).optional(),

  // scenarios
  scenarios: z.array(ScenarioSchema).optional(),

  // Sets the default properties for each test case. Useful for setting an assertion, on all test cases, for example.
  defaultTest: z
    .union([
      z.string().refine((val) => val.startsWith('file://'), {
        error: 'defaultTest string must start with file://',
      }),
      TestCaseSchema.omit({ description: true }),
    ])
    .optional(),

  // Nunjucks filters
  nunjucksFilters: NunjucksFilterMapSchema.optional(),

  // Envar overrides
  env: ProviderEnvOverridesSchema.optional(),

  // Metrics to calculate after the eval has been completed
  derivedMetrics: z.array(DerivedMetricSchema).optional(),

  // Extensions that are called at various plugin points
  extensions: z
    .array(
      z
        .string()
        .refine((value) => value.startsWith('file://'), {
          error: 'Extension must start with file://',
        })
        .refine(
          (value) => {
            const parts = value.split(':');
            return parts.length === 3 && parts.every((part) => part.trim() !== '');
          },
          {
            error: 'Extension must be of the form file://path/to/file.py:function_name',
          },
        )
        .refine(
          (value) => {
            const parts = value.split(':');
            return (
              (parts[1].endsWith('.py') || isJavascriptFile(parts[1])) &&
              (parts.length === 3 || parts.length === 2)
            );
          },
          {
            error:
              'Extension must be a python (.py) or javascript (.js, .ts, .mjs, .cjs, etc.) file followed by a colon and function name',
          },
        ),
    )
    .nullable()
    .optional(),

  // Redteam configuration - used only when generating redteam tests
  redteam: z.custom<RedteamFileConfig>().optional(),

  // Tracing configuration (simplified version for parsed TestSuite)
  tracing: z
    .object({
      enabled: z.boolean(),
      failOnReceiverStartFailure: z.boolean().optional(),
      commandToolNames: z.array(z.string()).optional(),
      otlp: z
        .object({
          http: z
            .object({
              enabled: z.boolean(),
              port: z.number(),
              host: z.string().optional(),
              acceptFormats: z.array(z.enum(['protobuf', 'json'])).optional(),
              redactAttributes: z.array(z.string()).optional(),
            })
            .optional(),
          grpc: z
            .object({
              enabled: z.boolean(),
              port: z.number(),
            })
            .optional(),
        })
        .optional(),
      storage: z
        .object({
          // Mirror TestSuiteConfigSchema's prefault so a resolved suite that sets `storage`
          // with `retentionDays` but omits `type` doesn't fail validation (sqlite is the
          // only supported store). Without this the prefault on the config schema never
          // reaches resolved-suite validation and emits a spurious error.
          type: z.string().prefault('sqlite'),
          retentionDays: z.number(),
        })
        .optional(),
      forwarding: z
        .object({
          enabled: z.boolean(),
          endpoint: z.string(),
          headers: z.record(z.string(), z.string()).optional(),
        })
        .optional(),
      provider: TraceProviderConfigSchema.optional(),
      queryDelay: TraceQueryDelaySchema.optional(),
    })
    .optional(),
  /** Directory for local references, retained when replaying a saved evaluation. */
  basePath: z.string().optional(),
});

export type TestSuite = z.infer<typeof TestSuiteSchema>;

// TestSuiteConfig = Test Suite, but before everything is parsed and resolved.  Providers are just strings, prompts are filepaths, tests can be filepath or inline.
export const TestSuiteConfigSchema = z.object({
  // Optional tags to describe the test suite
  tags: z.record(z.string(), z.string()).optional(),

  // Optional description of what you're trying to test
  description: z.string().optional(),

  // One or more LLM APIs to use, for example: openai:gpt-4o-mini, openai:gpt-4o, localai:chat:vicuna
  providers: ProvidersSchema,

  // One or more prompt files to load
  prompts: z.union([
    z.string(),
    z.array(
      z.union([
        z.string(),
        z.object({
          id: z.string(),
          label: z.string().optional(),
          raw: z.string().optional(),
        }),
        PromptSchema,
      ]),
    ),
    z.record(z.string(), z.string()),
  ]),

  // Path to a test file, OR list of LLM prompt variations (aka "test case")
  tests: z
    .union([
      z.string(),
      z.array(z.union([z.string(), TestCaseSchema, TestGeneratorConfigSchema])),
      TestGeneratorConfigSchema,
    ])
    .optional(),

  // Scenarios, groupings of data and tests to be evaluated
  scenarios: z.array(z.union([z.string(), ScenarioSchema])).optional(),

  // Sets the default properties for each test case. Useful for setting an assertion, on all test cases, for example.
  defaultTest: z
    .union([
      z.string().refine((val) => val.startsWith('file://'), {
        error: 'defaultTest string must start with file://',
      }),
      TestCaseSchema.omit({ description: true }),
    ])
    .optional(),

  // Path to write output. Writes to console/web viewer if not set.
  outputPath: z.union([z.string(), z.array(z.string())]).optional(),

  // Determines whether or not sharing is enabled.
  sharing: z
    .union([
      z.boolean(),
      z.object({
        apiBaseUrl: z.string().optional(),
        appBaseUrl: z.string().optional(),
      }),
    ])
    .optional(),

  // Nunjucks filters
  nunjucksFilters: z.record(z.string(), z.string()).optional(),

  // Envvar overrides
  env: z
    .union([
      ProviderEnvOverridesSchema,
      z.record(
        z.string(),
        z.union([
          z.string(),
          z.number().transform((n) => String(n)),
          z.boolean().transform((b) => String(b)),
        ]),
      ),
    ])
    .optional(),

  // Metrics to calculate after the eval has been completed
  derivedMetrics: z.array(DerivedMetricSchema).optional(),

  // Extension that is called at various plugin points
  extensions: z.array(z.string()).nullable().optional(),

  // Any other information about this configuration.
  metadata: MetadataSchema.optional(),

  // Redteam configuration - used only when generating redteam tests
  redteam: RedteamConfigSchema.optional(),

  // Write results to disk so they can be viewed in web viewer
  writeLatestResults: z.boolean().optional(),

  // Tracing configuration
  tracing: z
    .object({
      enabled: z.boolean().prefault(false),

      // When the OTLP receiver fails to start (e.g. port already in use),
      // throw and fail the eval instead of silently continuing without traces.
      failOnReceiverStartFailure: z.boolean().optional(),

      // Extra tool names (case-insensitive) that should normalize spans to the
      // `command` trajectory step type. The defaults are `shell`, `exec_command`,
      // and `local_shell`. Add `bash`, `terminal`, etc. if your provider uses
      // a different name for its shell tool.
      commandToolNames: z.array(z.string()).optional(),

      // OTLP receiver configuration
      otlp: z
        .object({
          http: z
            .object({
              enabled: z.boolean().prefault(true),
              port: z.number().prefault(4318),
              host: z.string().prefault('127.0.0.1'),
              acceptFormats: z.array(z.enum(['protobuf', 'json'])).prefault(['json', 'protobuf']),
              // Attribute keys (case-insensitive substring match) whose values are
              // replaced with [REDACTED] before persistence to the trace store.
              redactAttributes: z.array(z.string()).optional(),
            })
            .optional(),
          grpc: z
            .object({
              enabled: z.boolean().prefault(false),
              port: z.number().prefault(4317),
            })
            .optional(),
        })
        .optional(),

      // Storage configuration
      storage: z
        .object({
          type: z.enum(['sqlite']).prefault('sqlite'),
          retentionDays: z.number().prefault(30),
        })
        .optional(),

      // Optional: Forward traces to another collector
      forwarding: z
        .object({
          enabled: z.boolean().prefault(false),
          endpoint: z.string(),
          headers: z.record(z.string(), z.string()).optional(),
        })
        .optional(),

      provider: TraceProviderConfigSchema.optional(),
      queryDelay: TraceQueryDelaySchema.optional(),
    })
    .optional(),
  /** Directory for local references, retained when replaying a saved evaluation. */
  basePath: z.string().optional(),
});

export type TestSuiteConfig = z.infer<typeof TestSuiteConfigSchema>;

/** Input fields shared by complete runtime configs and incomplete editor drafts. */
const UnifiedConfigInputSchema = TestSuiteConfigSchema.extend({
  evaluateOptions: EvaluateOptionsSchema.optional(),
  commandLineOptions: CommandLineOptionsSchema.partial().optional(),
  providers: ProvidersSchema.optional(),
  targets: ProvidersSchema.optional(),
});

export const UnifiedConfigSchema = UnifiedConfigInputSchema.refine(
  (data) => hasValidConfigProviders(data),
  { message: CONFIG_PROVIDER_INPUT_ERROR },
).transform((data) => {
  const config = normalizeConfigProviderAlias(data);

  // Handle null extensions, undefined extensions, or empty arrays by deleting the field
  if (
    config.extensions === null ||
    config.extensions === undefined ||
    (Array.isArray(config.extensions) && config.extensions.length === 0)
  ) {
    delete config.extensions;
  }

  return config;
});

export type UnifiedConfig = z.infer<typeof UnifiedConfigSchema>;

export interface EvalWithMetadata {
  id: string;
  date: Date;
  config: Partial<UnifiedConfig>;
  results: EvaluateSummaryV3;
  description?: string;
}

// node.js package interface
export type EvaluateTestSuite = {
  prompts: (string | object | PromptFunction)[];
  providers: ProvidersConfig;
  writeLatestResults?: boolean;
  /**
   * Author to attribute the evaluation to.
   * When the user is logged into cloud with a stored email, that identity
   * takes precedence and this option is ignored. Otherwise resolution is:
   * this option > stored user email > PROMPTFOO_AUTHOR env var > null.
   */
  author?: string;
} & Omit<TestSuiteConfig, 'prompts' | 'providers'>;

export type EvaluateTestSuiteWithEvaluateOptions = EvaluateTestSuite & {
  evaluateOptions: EvaluateOptions;
};

export interface SharedResults {
  data: ResultsFile;
}

// promptfoo's internal results format
export interface ResultsFile {
  version: number;
  createdAt: string;
  results: EvaluateSummaryV3 | EvaluateSummaryV2;
  config: Partial<UnifiedConfig>;
  author: string | null;
  prompts?: CompletedPrompt[];
  /** Persisted display order for table variable columns. */
  vars?: string[];
  // Included by readResult() in util.
  datasetId?: string | null;
  /** Stored traces, present only when the evaluation has any. */
  traces?: TraceData[];
}

// The eval results list returned by the server and used for the eval picker
export interface ResultLightweight {
  evalId: string;
  datasetId: string | null;
  createdAt: number;
  description: string | null;
  numTests: number;
  isRedteam?: boolean;
}

export type ResultLightweightWithLabel = ResultLightweight & { label: string };

export type EvalSummary = ResultLightweightWithLabel & {
  isRedteam: boolean;
  passRate: number;
  label: string;
  providers: {
    id: string;
    label: string | null;
  }[];
  attackSuccessRate?: number;
};

export interface OutputMetadata {
  promptfooVersion: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  exportedAt: string;
  evaluationCreatedAt?: string;
  author?: string;
}

export interface ExportedBlobAsset {
  hash: string;
  mimeType: string;
  sizeBytes: number;
  data: string;
}

// File exported as --output option
export interface OutputFile {
  evalId: string | null;
  results: EvaluateSummaryV3 | EvaluateSummaryV2;
  config: Partial<UnifiedConfig>;
  shareableUrl: string | null;
  metadata?: OutputMetadata;
  vars?: string[];
  runtimeOptions?: EvalRuntimeOptions;
  traces?: TraceData[];
  blobAssets?: ExportedBlobAsset[];
}

// Live eval job state
export interface Job {
  evalId: string | null;
  status: 'in-progress' | 'complete' | 'error';
  progress: number;
  total: number;
  result: EvaluateSummaryV3 | EvaluateSummaryV2 | null;
  logs: string[];
}

// used for writing eval results
export const OutputFileExtension = z.enum([
  'csv',
  'html',
  'json',
  'jsonl',
  'txt',
  'xml',
  'yaml',
  'yml',
]);
export type OutputFileExtension = z.infer<typeof OutputFileExtension>;

export interface LoadApiProviderContext {
  options?: ProviderOptions;
  basePath?: string;
  env?: EnvOverrides;
}

export const EvalResultsFilterMode = z.enum([
  'all',
  'failures',
  'different',
  'highlights',
  'errors',
  'passes',
  'user-rated',
]);

export type EvalResultsFilterMode = z.infer<typeof EvalResultsFilterMode>;

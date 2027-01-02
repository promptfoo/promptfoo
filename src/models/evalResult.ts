import { type AnyColumn, and, eq, getTableColumns, gte, inArray, lt, ne, sql } from 'drizzle-orm';
import { extractAndStoreBinaryData, isBlobStorageEnabled } from '../blobs/extractor';
import { AgentOutcomeCaseSchema } from '../contracts/agentOutcomes';
import { getDb } from '../database/index';
import { evalResultsTable } from '../database/tables';
import { getResultIndexKey } from '../evaluator/resultIndex';
import {
  getStripFlags,
  persistRepeatMetadata,
  persistTraceMetadata,
  projectGradingResult,
  projectOutputMetadata,
  projectPrompt,
  projectProviderResponse,
  projectTestCase,
  redactSensitiveResultFieldsForDb,
  sanitizeForDb,
  sanitizeForDbWithSecrets,
  sanitizeGradingResultForDb,
  sanitizeProvider,
  serializeResultProviderRefs,
  surfaceRepeatMetadata,
  surfaceTraceMetadata,
} from '../evaluator/resultProcessing';
import { hashPrompt } from '../prompts/utils';
import {
  type AtomicTestCase,
  type CompletedPrompt,
  type EvaluateResult,
  type GradingResult,
  isResultFailureReason,
  type Prompt,
  type ProviderOptions,
  type ProviderResponse,
  ResultFailureReason,
} from '../types/index';
import { updatePromptResultCounts } from '../util/eval/promptMetrics';
import { getCurrentTimestamp } from '../util/time';
import {
  accumulateGradingTokenUsage,
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../util/tokenUsageUtils';
import { invalidateEvaluationCache } from './evalMutation';
import { clearCountCache } from './evalPerformance';

function assignedPluginId(test: AtomicTestCase) {
  const trial = test.metadata?.agentOutcome;
  return trial ? AgentOutcomeCaseSchema.safeParse(trial).data?.pluginId : undefined;
}

// The plugin index must track the assigned trial even when a manual test omits
// the duplicate pluginId, or a provider overwrites it in merged response metadata.
export function persistResultMetadata(
  row: Pick<
    EvaluateResult,
    'testCase' | 'metadata' | 'traceId' | 'evaluationId' | 'repeatIndex' | 'repeatGroupId'
  >,
) {
  const pluginId = assignedPluginId(row.testCase);
  const metadata = pluginId ? { ...row.metadata, pluginId } : row.metadata;
  return persistTraceMetadata(
    persistRepeatMetadata(metadata, row.repeatIndex, row.repeatGroupId),
    row.traceId,
    row.evaluationId,
  );
}

export default class EvalResult {
  static async createFromEvaluateResult(
    evalId: string,
    result: EvaluateResult,
    opts?: { persist: boolean },
  ) {
    const persist = opts?.persist == null ? true : opts.persist;
    const {
      prompt,
      error,
      score,
      latencyMs,
      success,
      provider,
      gradingResult,
      namedScores,
      cost,
      failureReason,
      testCase,
    } = serializeResultProviderRefs(result);

    const processedResponse = persist
      ? await extractAndStoreBinaryData(result.response, {
          evalId,
          testIdx: result.testIdx,
          promptIdx: result.promptIdx,
        })
      : result.response;

    // Sanitize all JSON fields to remove circular references and non-serializable values.
    // `testCase` and `prompt` can contain a resolved runtime provider under
    // `options.provider` or `config.provider` (used for llm-rubric judging); that
    // provider may hold a live SDK client with credentials (Anthropic apiKey, etc.)
    // and circular references — see `sanitizeForDbWithSecrets`. Other fields go
    // through the lighter `sanitizeForDb` which only strips circular refs /
    // non-serializable values.
    const args = {
      id: crypto.randomUUID(),
      evalId,
      testCase: sanitizeForDbWithSecrets(testCase),
      promptIdx: result.promptIdx,
      testIdx: result.testIdx,
      prompt: sanitizeForDbWithSecrets(prompt),
      promptId: hashPrompt(prompt),
      error: error?.toString(),
      success,
      score: score == null ? 0 : score,
      response: sanitizeForDb(processedResponse || null),
      gradingResult: sanitizeForDb(gradingResult || null),
      namedScores: sanitizeForDb(namedScores),
      provider: sanitizeProvider(provider),
      latencyMs,
      cost,
      metadata: sanitizeForDb(persistResultMetadata(result)),
      failureReason,
    };
    if (persist) {
      const db = await getDb();

      const redacted = redactSensitiveResultFieldsForDb({
        response: args.response,
        gradingResult: args.gradingResult,
        metadata: args.metadata,
      });
      args.response = redacted.response;
      args.gradingResult = redacted.gradingResult;
      args.metadata = redacted.metadata;
      const dbResult = await db.insert(evalResultsTable).values(args).returning();
      clearCountCache(evalId);
      return new EvalResult({ ...dbResult[0], persisted: true });
    }
    return new EvalResult(args);
  }

  static async createManyFromEvaluateResult(results: EvaluateResult[], evalId: string) {
    const db = await getDb();
    const returnResults: EvalResult[] = [];
    const processedResults: EvaluateResult[] = [];
    for (const result of results) {
      const processedResponse = isBlobStorageEnabled()
        ? await extractAndStoreBinaryData(result.response, {
            evalId,
            testIdx: result.testIdx,
            promptIdx: result.promptIdx,
          })
        : result.response;
      processedResults.push({
        ...serializeResultProviderRefs(result),
        response: processedResponse ?? undefined,
      });
    }

    await db.transaction(async (tx) => {
      for (const result of processedResults) {
        // See `createFromEvaluateResult` for why `testCase` and `prompt` go
        // through the credential-redacting sanitizer while the other fields
        // stay on the lighter `sanitizeForDb`. Trace and repeat linkage travel inside
        // metadata; strip the top-level fields so the DB write only carries known-schema columns.
        const {
          traceId: _traceId,
          evaluationId: _evaluationId,
          repeatIndex: _repeatIndex,
          repeatGroupId: _repeatGroupId,
          ...rest
        } = result;
        const sanitizedResult = {
          ...rest,
          testCase: sanitizeForDbWithSecrets(result.testCase),
          prompt: sanitizeForDbWithSecrets(result.prompt),
          ...redactSensitiveResultFieldsForDb({
            response: sanitizeForDb(result.response),
            gradingResult: sanitizeForDb(result.gradingResult),
            metadata: sanitizeForDb(persistResultMetadata(result)),
          }),
          namedScores: sanitizeForDb(result.namedScores),
          provider: result.provider ? sanitizeProvider(result.provider) : result.provider,
        };
        const dbResult = await tx
          .insert(evalResultsTable)
          .values({ ...sanitizedResult, evalId, id: crypto.randomUUID() })
          .returning()
          .get();
        returnResults.push(new EvalResult({ ...dbResult, persisted: true }));
      }
    });
    clearCountCache(evalId);
    return returnResults;
  }

  static async findById(id: string) {
    const db = await getDb();
    const result = await db.select().from(evalResultsTable).where(eq(evalResultsTable.id, id));
    return result.length > 0 ? new EvalResult({ ...result[0], persisted: true }) : null;
  }

  static async findManyByEvalId(evalId: string, opts?: { testIdx?: number }) {
    const db = await getDb();
    const results = await db
      .select()
      .from(evalResultsTable)
      .where(
        and(
          eq(evalResultsTable.evalId, evalId),
          opts?.testIdx == null ? undefined : eq(evalResultsTable.testIdx, opts.testIdx),
        ),
      );
    return results.map((result) => new EvalResult({ ...result, persisted: true }));
  }

  static async findManyByEvalIdAndTestIndices(evalId: string, testIndices: number[]) {
    if (!testIndices.length) {
      return [];
    }

    const db = await getDb();
    // A search can match a valid artifact on a row with another malformed artifact.
    // Decode in JS so that SQLite's JSON depth limit cannot hide a readable provider output.
    const objectColumn = <T extends AnyColumn>(column: T) =>
      sql`${column}`.mapWith((raw: string): T['_']['data'] | null => {
        try {
          const value = JSON.parse(raw);
          return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
        } catch {
          return null;
        }
      });
    const results = await db
      .select({
        ...getTableColumns(evalResultsTable),
        testCase: objectColumn(evalResultsTable.testCase),
        prompt: objectColumn(evalResultsTable.prompt),
        provider: objectColumn(evalResultsTable.provider),
        response: objectColumn(evalResultsTable.response),
        gradingResult: objectColumn(evalResultsTable.gradingResult),
        namedScores: objectColumn(evalResultsTable.namedScores),
        metadata: objectColumn(evalResultsTable.metadata),
      })
      .from(evalResultsTable)
      .where(
        and(
          eq(evalResultsTable.evalId, evalId),
          testIndices.length === 1
            ? eq(evalResultsTable.testIdx, testIndices[0])
            : inArray(
                evalResultsTable.testIdx,
                // Full exports can exceed SQLite's bound parameter limit.
                sql`(SELECT value FROM json_each(${JSON.stringify(testIndices)}))`,
              ),
        ),
      );

    return results.map((result) => {
      const { response, gradingResult } = result;
      if (response && 'images' in response) {
        response.images = Array.isArray(response.images)
          ? response.images.filter((image) => image && typeof image === 'object')
          : undefined;
      }
      if (gradingResult?.componentResults) {
        gradingResult.componentResults = Array.isArray(gradingResult.componentResults)
          ? gradingResult.componentResults.filter(
              (component) => component && typeof component === 'object',
            )
          : undefined;
      }
      return new EvalResult({
        ...result,
        testCase: result.testCase ?? {},
        prompt: typeof result.prompt?.raw === 'string' ? result.prompt : { raw: '', label: '' },
        provider: result.provider ?? { id: '' },
        persisted: true,
      });
    });
  }

  /** Only the identifiers needed to scope retries and clean up replaced errors. */
  static async getErrorIndexRows(evalId: string) {
    const db = await getDb();
    const { id, testIdx, promptIdx } = evalResultsTable;
    return db
      .select({ id, testIdx, promptIdx })
      .from(evalResultsTable)
      .where(
        and(
          eq(evalResultsTable.evalId, evalId),
          eq(evalResultsTable.failureReason, ResultFailureReason.ERROR),
        ),
      )
      .all();
  }

  /**
   * Returns a set of completed (testIdx,promptIdx) pairs for a given eval.
   * Key format: `${testIdx}:${promptIdx}`
   *
   * @param evalId - The evaluation ID to query
   * @param opts.excludeErrors - If true, excludes results with ERROR failureReason (used in retry mode)
   * @param opts.restoreOutcomesFor - On resume, replace pass, fail and error counts in the
   * supplied prompts for columns with saved rows. Rows can commit before prompt metrics flush.
   */
  static async getCompletedIndexPairs(
    evalId: string,
    opts?: { excludeErrors?: boolean; restoreOutcomesFor?: CompletedPrompt[] },
  ): Promise<Set<string>> {
    const db = await getDb();
    const whereClause = opts?.excludeErrors
      ? and(
          eq(evalResultsTable.evalId, evalId),
          // Exclude ERROR results so they can be retried
          // This prevents resume mode from skipping ERROR results during retry
          ne(evalResultsTable.failureReason, ResultFailureReason.ERROR),
        )
      : eq(evalResultsTable.evalId, evalId);

    const { testIdx, promptIdx, success, failureReason } = evalResultsTable;
    const rows = await db
      .select({ testIdx, promptIdx, success, failureReason })
      .from(evalResultsTable)
      .where(whereClause);
    const ret = new Set<string>();
    const restored = new Set<number>();
    for (const row of rows) {
      ret.add(getResultIndexKey(row));
      const metrics = opts?.restoreOutcomesFor?.[row.promptIdx]?.metrics;
      if (!metrics) {
        continue;
      }
      if (!restored.has(row.promptIdx)) {
        restored.add(row.promptIdx);
        metrics.testPassCount = 0;
        metrics.testFailCount = 0;
        metrics.testErrorCount = 0;
      }
      updatePromptResultCounts(metrics, {
        success: row.success,
        failureReason: isResultFailureReason(row.failureReason)
          ? row.failureReason
          : ResultFailureReason.NONE,
      });
    }
    return ret;
  }

  // This is a generator that yields batches of results from the database
  // These are batched by test Id, not just results to ensure we get all results for a given test
  static async *findManyByEvalIdBatched(
    evalId: string,
    opts?: {
      batchSize?: number;
    },
  ): AsyncGenerator<EvalResult[]> {
    const db = await getDb();
    const batchSize = opts?.batchSize || 100;
    let offset = 0;

    while (true) {
      const nextResult = await db
        .select({ testIdx: evalResultsTable.testIdx })
        .from(evalResultsTable)
        .where(and(eq(evalResultsTable.evalId, evalId), gte(evalResultsTable.testIdx, offset)))
        .orderBy(evalResultsTable.testIdx)
        .limit(1)
        .get();

      if (!nextResult) {
        break;
      }

      offset = nextResult.testIdx;
      const results = await db
        .select()
        .from(evalResultsTable)
        .where(
          and(
            eq(evalResultsTable.evalId, evalId),
            gte(evalResultsTable.testIdx, offset),
            lt(evalResultsTable.testIdx, offset + batchSize),
          ),
        )
        .all();

      yield results.map((result) => new EvalResult({ ...result, persisted: true }));
      offset += batchSize;
    }
  }

  id: string;
  evalId: string;
  description?: string | null;
  promptIdx: number;
  testIdx: number;
  testCase: AtomicTestCase;
  prompt: Prompt;
  promptId: string;
  error?: string | null;
  success: boolean;
  score: number;
  response: ProviderResponse | undefined;
  gradingResult: GradingResult | null;
  namedScores: Record<string, number>;
  provider: ProviderOptions;
  latencyMs: number;
  cost: number;
  // biome-ignore lint/suspicious/noExplicitAny: I think this can truly be any?
  metadata: Record<string, any>;
  traceId?: string;
  evaluationId?: string;
  repeatIndex?: number;
  repeatGroupId?: string;
  failureReason: ResultFailureReason;
  persisted: boolean;
  pluginId?: string;

  constructor(opts: {
    id: string;
    evalId: string;
    promptIdx: number;
    testIdx: number;
    testCase: AtomicTestCase;
    prompt: Prompt;
    promptId?: string | null;
    error?: string | null;
    success: boolean;
    score: number;
    response: ProviderResponse | null;
    gradingResult: GradingResult | null;
    namedScores?: Record<string, number> | null;
    provider: ProviderOptions;
    latencyMs?: number | null;
    cost?: number | null;
    // biome-ignore lint/suspicious/noExplicitAny: I think this can truly be any?
    metadata?: Record<string, any> | null;
    failureReason: ResultFailureReason | number;
    persisted?: boolean;
  }) {
    this.id = opts.id;
    this.evalId = opts.evalId;

    this.promptIdx = opts.promptIdx;
    this.testIdx = opts.testIdx;
    this.testCase = opts.testCase;
    this.prompt = opts.prompt;
    this.promptId = opts.promptId || hashPrompt(opts.prompt);
    this.error = opts.error;
    this.score = opts.score;
    this.success = opts.success;
    this.response = opts.response || undefined;
    this.gradingResult = opts.gradingResult;
    this.namedScores = opts.namedScores || {};
    this.provider = opts.provider;
    this.latencyMs = opts.latencyMs || 0;
    this.cost = opts.cost || 0;
    const surfacedTrace = surfaceTraceMetadata(opts.metadata);
    const surfacedRepeat = surfaceRepeatMetadata(surfacedTrace.metadata);
    this.metadata = surfacedRepeat.metadata;
    this.traceId = surfacedTrace.traceId;
    this.evaluationId = surfacedTrace.evaluationId;
    this.repeatIndex = surfacedRepeat.repeatIndex;
    this.repeatGroupId = surfacedRepeat.repeatGroupId;
    this.failureReason = isResultFailureReason(opts.failureReason)
      ? opts.failureReason
      : ResultFailureReason.NONE;
    this.persisted = opts.persisted || false;
    this.pluginId = assignedPluginId(opts.testCase) ?? opts.testCase.metadata?.pluginId;
  }

  async save() {
    const db = await getDb();
    // Trace/repeat linkage and `pluginId` aren't schema columns — `pluginId` is re-derived
    // from testCase metadata, while linkage travels inside the metadata JSON. Drizzle would
    // drop them silently, but excluding them explicitly keeps the payload aligned with the schema.
    const {
      traceId: _traceId,
      evaluationId: _evaluationId,
      repeatIndex: _repeatIndex,
      repeatGroupId: _repeatGroupId,
      pluginId: _pluginId,
      ...rest
    } = serializeResultProviderRefs(this);
    const persistedValues = {
      ...rest,
      error: this.error ?? null,
      gradingResult: sanitizeGradingResultForDb(rest.gradingResult),
      metadata: persistResultMetadata(this),
    };
    //check if this exists in the db
    if (this.persisted) {
      await db
        .update(evalResultsTable)
        .set({ ...persistedValues, updatedAt: getCurrentTimestamp() })
        .where(eq(evalResultsTable.id, this.id))
        .run();
    } else {
      const result = await db.insert(evalResultsTable).values(persistedValues).returning();
      this.id = result[0].id;
      this.persisted = true;
    }
    invalidateEvaluationCache(this.evalId);
  }

  toEvaluateResult(stripFlags = getStripFlags(), { forExport = false } = {}): EvaluateResult {
    const {
      shouldStripPromptText,
      shouldStripResponseOutput,
      shouldStripTestVars,
      shouldStripGradingResult,
      shouldStripMetadata,
    } = stripFlags;

    // In-memory results bypass DB redaction. Keep original headers for runtime hooks,
    // but redact the response and its metadata copies together before projecting output.
    const fields = forExport && !this.persisted ? redactSensitiveResultFieldsForDb(this) : this;
    const response = projectProviderResponse(fields.response, {
      stripMetadata: shouldStripMetadata,
      stripOutput: shouldStripResponseOutput,
    });

    const prompt = projectPrompt(this.prompt, shouldStripPromptText);

    const testCase = projectTestCase(this.testCase, {
      stripMetadata: shouldStripMetadata,
      stripVars: shouldStripTestVars,
      stripOutput: shouldStripResponseOutput,
      stripPromptText: shouldStripPromptText,
    });
    // Mirror the live accounting in the evaluator: a response counts as one provider
    // request even when it reports no token usage, and a grading result counts as one
    // assertion request (with its tokens folded in when present).
    const tokenUsage = createEmptyTokenUsage();
    if (this.response) {
      accumulateResponseTokenUsage(tokenUsage, this.response);
    }
    if (this.gradingResult) {
      accumulateGradingTokenUsage(tokenUsage, this.gradingResult.tokensUsed, {
        cached: this.gradingResult.metadata?.cachedResponse,
      });
    }

    return {
      cost: this.cost,
      ...(this.response?.incurredCost !== undefined && {
        incurredCost: this.response.incurredCost,
      }),
      description: this.description || undefined,
      error: this.error || undefined,
      gradingResult: shouldStripGradingResult
        ? null
        : projectGradingResult(fields.gradingResult, shouldStripPromptText),
      id: this.id,
      latencyMs: this.latencyMs,
      namedScores: this.namedScores,
      prompt,
      promptId: this.promptId,
      promptIdx: this.promptIdx,
      ...(this.traceId ? { traceId: this.traceId } : {}),
      ...(this.evaluationId ? { evaluationId: this.evaluationId } : {}),
      ...(this.repeatGroupId !== undefined && {
        repeatGroupId: this.repeatGroupId,
        repeatIndex: this.repeatIndex,
      }),
      provider: { id: this.provider.id, label: this.provider.label },
      response,
      score: this.score,
      success: this.success,
      testCase,
      testIdx: this.testIdx,
      tokenUsage,
      vars: shouldStripTestVars ? {} : this.testCase.vars || {},
      metadata: shouldStripMetadata
        ? {}
        : projectOutputMetadata(
            fields.metadata,
            shouldStripResponseOutput,
            fields.response?.metadata,
            this.testCase.metadata,
          ),
      failureReason: this.failureReason,
    };
  }
}

/** Normalize an `EvalResult` model instance or a plain `EvaluateResult` to `EvaluateResult`. */
export function asEvaluateResult(
  result: EvalResult | EvaluateResult,
  stripFlags = getStripFlags(),
): EvaluateResult {
  return 'toEvaluateResult' in result ? result.toEvaluateResult(stripFlags) : result;
}

// Compatibility exports for existing source consumers. New callers use evaluator/resultProcessing.
export {
  getStripFlags,
  PROMPTFOO_METADATA_KEY,
  persistRepeatMetadata,
  persistTraceMetadata,
  projectPrompt,
  projectTracesForOutput,
  sanitizeProvider,
  sanitizeResultForJsonlArtifact,
  stripRepeatLinkageFromMetadata,
  stripTraceLinkageFromMetadata,
  toSerializableProviderRef,
} from '../evaluator/resultProcessing';

export { getResultIndexKey };

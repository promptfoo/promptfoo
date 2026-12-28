import { isDeepStrictEqual } from 'node:util';

import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { extractAndStoreBinaryData, isBlobStorageEnabled } from '../blobs/extractor';
import { HUMAN_ASSERTION_TYPE } from '../constants';
import { getDb } from '../database/index';
import { evalResultsTable, evalsTable } from '../database/tables';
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
import { outcomeSql } from '../util/calculateFilteredMetrics';
import { updatePromptResultCounts } from '../util/eval/promptMetrics';
import { getCurrentTimestamp } from '../util/time';
import {
  accumulateGradingTokenUsage,
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../util/tokenUsageUtils';
import { invalidateEvaluationCache, notifyEvaluationChanged } from './evalMutation';
import { clearCountCache } from './evalPerformance';

function resolveRatingComponents(
  update: GradingResult,
  previous: NonNullable<GradingResult['componentResults']>,
  ratingChanged: boolean,
) {
  if (update.componentResults !== undefined) {
    return update.componentResults;
  }
  if (!ratingChanged) {
    return previous;
  }

  // A score or verdict edit without components should also update an existing human rating.
  const reason =
    typeof update.reason === 'string'
      ? update.reason
      : 'Manual result (overrides all other grading results)';
  return previous.map((component) =>
    component.assertion?.type === HUMAN_ASSERTION_TYPE
      ? { ...component, pass: update.pass, score: update.score, reason }
      : component,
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
      metadata,
      failureReason,
      testCase,
      traceId,
      evaluationId,
      repeatIndex,
      repeatGroupId,
    } = serializeResultProviderRefs(result);

    // Persist trace and repeat linkage inside a private metadata namespace so they
    // survive EvalResult round-trips without a Drizzle schema migration.
    const persistedMetadata = persistTraceMetadata(
      persistRepeatMetadata(metadata, repeatIndex, repeatGroupId),
      traceId,
      evaluationId,
    );

    const processedResponse = await extractAndStoreBinaryData(result.response, {
      evalId,
      testIdx: result.testIdx,
      promptIdx: result.promptIdx,
    });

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
      metadata: sanitizeForDb(persistedMetadata),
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
            metadata: sanitizeForDb(
              persistTraceMetadata(
                persistRepeatMetadata(result.metadata, result.repeatIndex, result.repeatGroupId),
                result.traceId,
                result.evaluationId,
              ),
            ),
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

  /** Commit a manual rating and its prompt totals together, then refresh cached views. */
  static async updateRating(
    evalId: string,
    id: string,
    update: GradingResult,
    echoedComponents?: unknown,
  ) {
    const db = await getDb();
    const target = and(eq(evalResultsTable.id, id), eq(evalResultsTable.evalId, evalId));
    const saved = await db.transaction(async (tx) => {
      const [row] = await tx
        .select({ result: evalResultsTable, prompts: evalsTable.prompts })
        .from(evalResultsTable)
        .innerJoin(evalsTable, eq(evalsTable.id, evalResultsTable.evalId))
        .where(target);
      if (!row) {
        return 'missing-result' as const;
      }
      const { result, prompts } = row;
      const metrics = prompts?.[result.promptIdx]?.metrics;
      if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) {
        return 'missing-metrics' as const;
      }

      const passChange = Number(update.pass) - Number(result.success);
      const scoreChange = update.score - result.score;
      const stored = result.gradingResult?.componentResults;
      const previous = Array.isArray(stored)
        ? stored.filter((component) => component !== null && typeof component === 'object')
        : [];
      if (
        echoedComponents !== undefined &&
        (passChange !== 0 || scoreChange !== 0 || !isDeepStrictEqual(echoedComponents, previous))
      ) {
        return 'invalid-components' as const;
      }
      const componentResults = resolveRatingComponents(
        update,
        previous,
        passChange !== 0 || scoreChange !== 0,
      );
      // Partial annotations must keep prior evidence such as the grader's reason and token usage.
      const gradingResult = {
        ...(update.componentResults === undefined &&
          !passChange &&
          !scoreChange &&
          result.gradingResult),
        ...update,
        componentResults,
      };
      const updated = componentResults ?? [];
      // Historical counters used truthiness, even for non-boolean legacy verdicts.
      const assertPassChange =
        updated.filter((component) => component.pass).length -
        previous.filter((component) => component.pass).length;
      // The evaluator counts unsuccessful provider errors separately from assertion failures.
      const nonPassingCount =
        result.failureReason === ResultFailureReason.ERROR ? 'testErrorCount' : 'testFailCount';
      const deltas = [
        ['testPassCount', passChange],
        [nonPassingCount, -passChange],
        ['score', scoreChange],
        ['assertPassCount', assertPassChange],
        ['assertFailCount', updated.length - previous.length - assertPassChange],
      ] as const;
      let metricsChanged = false;
      for (const [key, delta] of deltas) {
        if (delta === 0) {
          continue;
        }
        // An absent historical total cannot be inferred from a single row.
        const current = metrics[key];
        if (!Number.isFinite(current) || !Number.isFinite(current + delta)) {
          return 'missing-metrics' as const;
        }
        metrics[key] = current + delta;
        metricsChanged = true;
      }

      const rating = {
        gradingResult: sanitizeGradingResultForDb(gradingResult),
        success: gradingResult.pass,
        score: gradingResult.score,
        updatedAt: getCurrentTimestamp(),
      };
      await tx.update(evalResultsTable).set(rating).where(target);
      if (metricsChanged) {
        await tx.update(evalsTable).set({ prompts }).where(eq(evalsTable.id, evalId));
      }
      return new EvalResult({ ...result, ...rating, persisted: true });
    });
    if (saved instanceof EvalResult) {
      notifyEvaluationChanged(evalId);
    }
    return saved;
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
    const results = await db
      .select()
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

    return results.map((result) => new EvalResult({ ...result, persisted: true }));
  }

  /** Only the identifiers needed to scope retries and clean up replaced errors. */
  static async getErrorIndexRows(evalId: string) {
    const db = await getDb();
    const { id, testIdx, promptIdx } = evalResultsTable;
    return db
      .select({ id, testIdx, promptIdx })
      .from(evalResultsTable)
      .where(and(eq(evalResultsTable.evalId, evalId), outcomeSql.errors))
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
          sql`NOT (${outcomeSql.errors})`,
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
    this.pluginId = opts.testCase.metadata?.pluginId;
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
      metadata: persistTraceMetadata(
        persistRepeatMetadata(this.metadata, this.repeatIndex, this.repeatGroupId),
        this.traceId,
        this.evaluationId,
      ),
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

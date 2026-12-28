import { and, eq, gte, inArray, lt, ne, sql } from 'drizzle-orm';
import { extractAndStoreBinaryData, isBlobStorageEnabled } from '../blobs/extractor';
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
import { sanitizeRedactionResult } from '../util/verifierPrivacy';
import { invalidateEvaluationCache } from './evalMutation';
import { clearCountCache } from './evalPerformance';

import type { BlobContext } from '../blobs';

/** Externalize only projected responses, before opening the batch transaction. */
export async function prepareBatchResult(
  input: EvaluateResult,
  evalId: string,
  deferReference?: BlobContext['deferReference'],
): Promise<EvaluateResult> {
  const result = serializeResultProviderRefs(input);
  const response = isBlobStorageEnabled()
    ? await extractAndStoreBinaryData(result.response, {
        evalId,
        testIdx: result.testIdx,
        promptIdx: result.promptIdx,
        deferReference,
      })
    : result.response;
  return { ...result, response: response ?? undefined };
}

/** Prepare a result for batch writes after serializing its provider references. */
function sanitizeBatchResultForDb(result: EvaluateResult) {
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
  return {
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
}

export default class EvalResult {
  static async createFromEvaluateResult(
    evalId: string,
    result: EvaluateResult,
    opts?: { persist: boolean },
  ) {
    result = serializeResultProviderRefs(result);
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
    } = result;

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

  static async createManyFromEvaluateResult(
    results: EvaluateResult[],
    evalId: string,
    options?: { mediaPrepared?: boolean },
  ) {
    const db = await getDb();
    const returnResults: EvalResult[] = [];
    const processedResults: EvaluateResult[] = [];
    for (const input of results) {
      processedResults.push(
        options?.mediaPrepared
          ? serializeResultProviderRefs(input)
          : await prepareBatchResult(input, evalId),
      );
    }

    await db.transaction(async (tx) => {
      for (const result of processedResults) {
        const sanitizedResult = sanitizeBatchResultForDb(result);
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
    const { evalId, persisted } = opts;
    opts = sanitizeRedactionResult(opts);
    this.id = opts.id;
    this.evalId = evalId;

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
    this.persisted = persisted || false;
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
      evalId: this.evalId,
      error: rest.error ?? null,
      cost: rest.cost ?? null,
      latencyMs: rest.latencyMs ?? null,
      gradingResult: sanitizeGradingResultForDb(rest.gradingResult),
      metadata: persistTraceMetadata(
        persistRepeatMetadata(rest.metadata, this.repeatIndex, this.repeatGroupId),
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

    // Check ownership before optional output stripping can remove the only privacy marker.
    const row = sanitizeRedactionResult(this);
    const fields = forExport && !this.persisted ? redactSensitiveResultFieldsForDb(row) : row;
    const response = projectProviderResponse(fields.response, {
      stripMetadata: shouldStripMetadata,
      stripOutput: shouldStripResponseOutput,
    });

    const prompt = projectPrompt(row.prompt, shouldStripPromptText);

    const testCase = projectTestCase(row.testCase, {
      stripMetadata: shouldStripMetadata,
      stripVars: shouldStripTestVars,
      stripOutput: shouldStripResponseOutput,
      stripPromptText: shouldStripPromptText,
    });
    // Mirror the live accounting in the evaluator: a response counts as one provider
    // request even when it reports no token usage, and a grading result counts as one
    // assertion request (with its tokens folded in when present).
    const tokenUsage = createEmptyTokenUsage();
    if (row.response) {
      accumulateResponseTokenUsage(tokenUsage, row.response);
    }
    if (row.gradingResult) {
      accumulateGradingTokenUsage(tokenUsage, row.gradingResult.tokensUsed, {
        cached: row.gradingResult.metadata?.cachedResponse,
      });
    }

    return {
      cost: row.cost,
      ...(row.response?.incurredCost !== undefined && {
        incurredCost: row.response.incurredCost,
      }),
      description: row.description || undefined,
      error: row.error || undefined,
      gradingResult: shouldStripGradingResult
        ? null
        : projectGradingResult(fields.gradingResult, shouldStripPromptText),
      id: row.id,
      latencyMs: row.latencyMs,
      namedScores: row.namedScores,
      prompt,
      promptId: row.promptId,
      promptIdx: row.promptIdx,
      ...(row.traceId ? { traceId: row.traceId } : {}),
      ...(row.evaluationId ? { evaluationId: row.evaluationId } : {}),
      ...(row.repeatGroupId !== undefined && {
        repeatGroupId: row.repeatGroupId,
        repeatIndex: row.repeatIndex,
      }),
      provider: { id: row.provider.id, label: row.provider.label },
      response,
      score: row.score,
      success: row.success,
      testCase,
      testIdx: row.testIdx,
      tokenUsage: row.testCase.metadata?.privatePrompts === true ? undefined : tokenUsage,
      vars: testCase.vars || {},
      metadata: shouldStripMetadata
        ? {}
        : projectOutputMetadata(
            fields.metadata,
            shouldStripResponseOutput,
            fields.response?.metadata,
            row.testCase.metadata,
          ),
      failureReason: row.failureReason,
    };
  }
}

/** Normalize an `EvalResult` model instance or a plain `EvaluateResult` to `EvaluateResult`. */
export function asEvaluateResult(
  result: EvalResult | EvaluateResult,
  stripFlags = getStripFlags(),
): EvaluateResult {
  return 'toEvaluateResult' in result
    ? result.toEvaluateResult(stripFlags)
    : sanitizeRedactionResult(result);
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

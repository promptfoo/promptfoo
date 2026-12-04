import { setTimeout as delay } from 'node:timers/promises';

import { asc, eq, sql } from 'drizzle-orm';
import { getDatabaseLockRetryDelay, getDb, getDbIfExists } from '../database/index';
import { spansTable, tracesTable } from '../database/tables';
import logger from '../logger';
import { sanitizeTraceAttributes } from './sanitizeAttributes';
import { isRelevantSpan, matchesSpanFilter } from './spanFilter';
import { SPAN_ROLE_ATTRIBUTE } from './spanRoles';

import type { TraceData } from '../types/tracing';

// A downgrade marker only: its absence never establishes complete or reliable evidence.
export const UNRELIABLE_SPAN_ATTRIBUTE = 'promptfoo.trace.evidence.unreliable';
const UNRELIABLE_SPAN_ATTRIBUTE_PATH = `$."${UNRELIABLE_SPAN_ATTRIBUTE}"`;

interface StoreTraceData extends Omit<TraceData, 'spans'> {
  evaluationId: string;
  testCaseId: string;
  metadata?: Record<string, any>;
}

export interface SpanData {
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTime: number;
  endTime?: number;
  attributes?: Record<string, any>;
  statusCode?: number;
  statusMessage?: string;
}

export interface ParsedTrace {
  traceId: string;
  span: SpanData;
}

export interface TraceAttributeSanitizationOptions {
  sanitizeAttributes?: boolean;
}

export interface TraceSpanQueryOptions extends TraceAttributeSanitizationOptions {
  earliestStartTime?: number;
  maxSpans?: number;
  maxDepth?: number;
  includeInternalSpans?: boolean;
  spanFilter?: string[];
}

export interface AddSpansOptions {
  skipTraceCheck?: boolean;
  warnIfMissingTrace?: boolean;
  abortSignal?: AbortSignal;
  /** Unix timestamp in milliseconds by which the span insert must finish. */
  deadline?: number;
}

function serializeSpan(
  span: typeof spansTable.$inferSelect,
  shouldSanitizeAttributes = true,
  rawAttributes = span.attributes || undefined,
): SpanData {
  return {
    spanId: span.spanId,
    parentSpanId: span.parentSpanId ?? undefined,
    name: span.name,
    startTime: span.startTime,
    endTime: span.endTime ?? undefined,
    attributes:
      rawAttributes === undefined
        ? undefined
        : shouldSanitizeAttributes
          ? sanitizeTraceAttributes(rawAttributes)
          : rawAttributes,
    statusCode: span.statusCode ?? undefined,
    statusMessage: span.statusMessage ?? undefined,
  };
}

function computeDepth(
  span: SpanData,
  spanMap: Map<string, SpanData>,
  depthCache: Map<string, number>,
): number {
  if (depthCache.has(span.spanId)) {
    return depthCache.get(span.spanId)!;
  }

  if (!span.parentSpanId || !spanMap.has(span.parentSpanId)) {
    depthCache.set(span.spanId, 0);
    return 0;
  }

  const currentDepth = computeDepth(spanMap.get(span.parentSpanId)!, spanMap, depthCache) + 1;
  depthCache.set(span.spanId, currentDepth);
  return currentDepth;
}

export class TraceStore {
  private db: Awaited<ReturnType<typeof getDb>> | null = null;

  private async getDatabase() {
    if (!this.db) {
      logger.debug('[TraceStore] Initializing database connection');
      this.db = await getDb();
    }
    return this.db;
  }

  async createTrace(trace: StoreTraceData): Promise<void> {
    try {
      logger.debug(
        `[TraceStore] Creating trace ${trace.traceId} for evaluation ${trace.evaluationId}`,
      );
      await (await this.getDatabase())
        .insert(tracesTable)
        .values({
          id: crypto.randomUUID(),
          traceId: trace.traceId,
          evaluationId: trace.evaluationId,
          testCaseId: trace.testCaseId,
          createdAt: Date.now(),
          metadata: trace.metadata,
        })
        .onConflictDoNothing({ target: tracesTable.traceId })
        .run();
      logger.debug(`[TraceStore] Successfully created or found existing trace ${trace.traceId}`);
    } catch (error) {
      logger.error(`[TraceStore] Failed to create trace: ${error}`);
      throw error;
    }
  }

  async addSpans(
    traceId: string,
    spans: SpanData[],
    options?: AddSpansOptions,
  ): Promise<{ stored: boolean; reason?: string }> {
    try {
      logger.debug(`[TraceStore] Adding ${spans.length} spans to trace ${traceId}`);
      const db = await this.getDatabase();

      // Only verify trace exists if not skipping the check (for OTLP scenarios)
      if (options?.skipTraceCheck) {
        logger.debug(`[TraceStore] Skipping trace existence check for OTLP scenario`);
      } else {
        logger.debug(`[TraceStore] Verifying trace ${traceId} exists`);
        const trace = await db
          .select()
          .from(tracesTable)
          .where(eq(tracesTable.traceId, traceId))
          .limit(1);

        if (trace.length === 0) {
          const message =
            `[TraceStore] Trace ${traceId} not found, skipping ${spans.length} spans. ` +
            `This may indicate spans arrived before trace was created.`;
          if (options?.warnIfMissingTrace === false) {
            logger.debug(message);
          } else {
            logger.warn(message);
          }
          return { stored: false, reason: `Trace ${traceId} not found` };
        }
        logger.debug(`[TraceStore] Trace ${traceId} found, proceeding with span insertion`);
      }

      const spanRecords = spans.map((span) => {
        logger.debug(`[TraceStore] Preparing span ${span.spanId} (${span.name}) for insertion`);
        return {
          id: crypto.randomUUID(),
          traceId,
          spanId: span.spanId,
          parentSpanId: span.parentSpanId,
          name: span.name,
          startTime: span.startTime,
          endTime: span.endTime,
          attributes: span.attributes,
          statusCode: span.statusCode,
          statusMessage: span.statusMessage,
        };
      });

      if (spanRecords.length === 0) {
        return { stored: true };
      }

      // Keep the first payload, but preserve a loss report from any delivery of the span.
      const insert = db
        .insert(spansTable)
        .values(spanRecords)
        .onConflictDoUpdate({
          target: [spansTable.traceId, spansTable.spanId],
          set: {
            attributes: sql`json_set(coalesce(${spansTable.attributes}, '{}'), ${UNRELIABLE_SPAN_ATTRIBUTE_PATH}, json('true'))`,
          },
          setWhere: sql`json_type(excluded.attributes, ${UNRELIABLE_SPAN_ATTRIBUTE_PATH}) = 'true'
            AND json_type(${spansTable.attributes}, ${UNRELIABLE_SPAN_ATTRIBUTE_PATH}) IS NOT 'true'`,
        });
      const { abortSignal, deadline } = options ?? {};
      if (abortSignal || deadline !== undefined) {
        const checkWrite = () => {
          abortSignal?.throwIfAborted();
          // Native SQLite calls can block the event loop past the abort timer.
          if (deadline !== undefined && Date.now() >= deadline) {
            throw new DOMException('Span write deadline exceeded', 'TimeoutError');
          }
        };
        // This idempotent insert can safely replay after a lock at BEGIN or COMMIT.
        for (let attempt = 1; ; attempt++) {
          checkWrite();
          try {
            await db.runGuardedWrite(insert, checkWrite, deadline);
            break;
          } catch (error) {
            checkWrite();
            const backoff = getDatabaseLockRetryDelay(error, attempt);
            if (backoff === undefined) {
              throw error;
            }
            await delay(Math.min(backoff, (deadline ?? Infinity) - Date.now()), undefined, {
              signal: abortSignal,
            });
          }
        }
      } else {
        await insert.run();
      }
      logger.debug(
        `[TraceStore] Successfully added ${spanRecords.length} spans to trace ${traceId}`,
      );
      return { stored: true };
    } catch (error) {
      logger.error(`[TraceStore] Failed to add spans: ${error}`);
      throw error;
    }
  }

  async getTracesByEvaluation(
    evaluationId: string,
    options: TraceAttributeSanitizationOptions = {},
  ): Promise<TraceData[]> {
    const { sanitizeAttributes: shouldSanitize = true } = options;

    try {
      logger.debug(`[TraceStore] Fetching traces for evaluation ${evaluationId}`);
      const db = (this.db ??= await getDbIfExists());
      if (!db) {
        return [];
      }

      // Get all traces for the evaluation
      const traces = await db
        .select()
        .from(tracesTable)
        .where(eq(tracesTable.evaluationId, evaluationId));
      logger.debug(`[TraceStore] Found ${traces.length} traces for evaluation ${evaluationId}`);

      // Get spans for each trace
      const tracesWithSpans = await Promise.all(
        traces.map(async (trace) => {
          logger.debug(`[TraceStore] Fetching spans for trace ${trace.traceId}`);
          const spans = await db
            .select()
            .from(spansTable)
            .where(eq(spansTable.traceId, trace.traceId));
          logger.debug(`[TraceStore] Found ${spans.length} spans for trace ${trace.traceId}`);

          return {
            traceId: trace.traceId,
            evaluationId: trace.evaluationId,
            testCaseId: trace.testCaseId,
            metadata: trace.metadata ?? undefined,
            spans: spans.map((span) => serializeSpan(span, shouldSanitize)),
          };
        }),
      );

      logger.debug(`[TraceStore] Returning ${tracesWithSpans.length} traces with spans`);
      return tracesWithSpans;
    } catch (error) {
      logger.error(`[TraceStore] Failed to get traces for evaluation: ${error}`);
      throw error;
    }
  }

  async getTrace(
    traceId: string,
    options: TraceAttributeSanitizationOptions = {},
  ): Promise<TraceData | null> {
    const { sanitizeAttributes: shouldSanitize = true } = options;

    try {
      logger.debug(`[TraceStore] Fetching trace ${traceId}`);
      const db = await this.getDatabase();

      const traces = await db
        .select()
        .from(tracesTable)
        .where(eq(tracesTable.traceId, traceId))
        .limit(1);

      if (traces.length === 0) {
        logger.debug(`[TraceStore] Trace ${traceId} not found`);
        return null;
      }

      const trace = traces[0];
      logger.debug(`[TraceStore] Found trace ${traceId}, fetching spans`);
      const spans = await db.select().from(spansTable).where(eq(spansTable.traceId, traceId));
      logger.debug(`[TraceStore] Found ${spans.length} spans for trace ${traceId}`);

      return {
        traceId: trace.traceId,
        evaluationId: trace.evaluationId,
        testCaseId: trace.testCaseId,
        metadata: trace.metadata ?? undefined,
        spans: spans.map((span) => serializeSpan(span, shouldSanitize)),
      };
    } catch (error) {
      logger.error(`[TraceStore] Failed to get trace: ${error}`);
      throw error;
    }
  }

  async setTraceEvidence(
    traceId: string,
    evidence: 'complete' | 'partial' | 'unavailable',
    captureSpanIds?: string[],
  ): Promise<void> {
    try {
      const db = await this.getDatabase();
      // Capture IDs in the same statement as the status. A failed write cannot certify
      // completeness without the matching target-call snapshot. Bound stored seeds
      // independently of the SDK's bounded active-span membership.
      const metadata =
        evidence !== 'unavailable' && captureSpanIds !== undefined
          ? sql`json_set(coalesce(${tracesTable.metadata}, '{}'), '$.promptfooTraceEvidence', ${evidence}, '$.promptfooTraceSpanIds', json((SELECT json_group_array(span_id) FROM (SELECT span_id FROM (SELECT ${spansTable.spanId} AS span_id FROM ${spansTable} WHERE ${spansTable.traceId} = ${traceId} LIMIT 10000) UNION SELECT value AS span_id FROM json_each(${JSON.stringify(captureSpanIds)})))))`
          : sql`json_remove(json_set(coalesce(${tracesTable.metadata}, '{}'), '$.promptfooTraceEvidence', ${evidence}), '$.promptfooTraceSpanIds')`;
      const update = db
        .update(tracesTable)
        .set({ metadata })
        .where(eq(tracesTable.traceId, traceId));
      // Keep the initial partial status if a concurrent writer or reader holds a lock.
      await db.runGuardedWrite(update, () => {}, Date.now());
    } catch (error) {
      // New rows remain partial if their collection status cannot be saved.
      logger.warn('[TraceStore] Could not save trace collection status', { traceId, error });
    }
  }

  async getTraceMetadata(traceId: string): Promise<Record<string, any> | undefined> {
    try {
      logger.debug(`[TraceStore] Fetching metadata for trace ${traceId}`);
      const traces = await (await this.getDatabase())
        .select({ metadata: tracesTable.metadata })
        .from(tracesTable)
        .where(eq(tracesTable.traceId, traceId))
        .limit(1);

      return traces.length > 0 ? (traces[0].metadata ?? {}) : undefined;
    } catch (error) {
      logger.error(`[TraceStore] Failed to get trace metadata: ${error}`);
      throw error;
    }
  }

  async deleteOldTraces(retentionDays: number): Promise<void> {
    try {
      logger.debug(`[TraceStore] Deleting traces older than ${retentionDays} days`);
      const db = await this.getDatabase();
      const cutoffTime = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
      const cutoffCondition = sql`(
    (
      typeof(${tracesTable.createdAt}) in ('integer', 'real')
      and ${tracesTable.createdAt} < ${cutoffTime}
    )
    or (
      typeof(${tracesTable.createdAt}) = 'text'
      and (
        (
          cast(${tracesTable.createdAt} as integer) > 1000000000000
          and cast(${tracesTable.createdAt} as integer) < ${cutoffTime}
        )
        or datetime(${tracesTable.createdAt}) < datetime(${new Date(cutoffTime).toISOString().slice(0, 19).replace('T', ' ')})
      )
    )
  )`;

      // `spans.trace_id` is FK-enforced without ON DELETE CASCADE.
      await db.transaction(async (tx) => {
        await tx
          .delete(spansTable)
          .where(
            sql`${spansTable.traceId} in (
              select ${tracesTable.traceId}
              from ${tracesTable}
              where ${cutoffCondition}
            )`,
          )
          .run();

        await tx.delete(tracesTable).where(cutoffCondition).run();
      });

      logger.debug(`[TraceStore] Successfully deleted traces older than ${retentionDays} days`);
    } catch (error) {
      logger.error(`[TraceStore] Failed to delete old traces: ${error}`);
      throw error;
    }
  }

  async getSpans(traceId: string, options: TraceSpanQueryOptions = {}): Promise<SpanData[]> {
    const {
      earliestStartTime,
      maxSpans,
      maxDepth,
      includeInternalSpans = true,
      spanFilter,
      sanitizeAttributes: shouldSanitize = true,
    } = options;

    try {
      logger.debug(`[TraceStore] Fetching spans for trace ${traceId}`);
      const rows = await (await this.getDatabase())
        .select()
        .from(spansTable)
        .where(eq(spansTable.traceId, traceId))
        .orderBy(asc(spansTable.startTime), asc(spansTable.spanId));

      const rowsBySpanId = new Map(rows.map((row) => [row.spanId, row]));
      const graderOwnedSpanIds = new Map<string, boolean>();
      const spanMap = new Map<string, SpanData>();
      const depthCache = new Map<string, number>();

      for (const row of rows) {
        if (earliestStartTime && row.startTime < earliestStartTime) {
          continue;
        }

        const rawAttributes = row.attributes ?? {};

        if (!includeInternalSpans) {
          let ancestor: typeof spansTable.$inferSelect | undefined = row;
          const visitedSpanIds = new Set<string>();
          let belongsToGrader = false;

          while (ancestor && !visitedSpanIds.has(ancestor.spanId)) {
            const cached = graderOwnedSpanIds.get(ancestor.spanId);
            if (cached !== undefined) {
              belongsToGrader = cached;
              break;
            }

            visitedSpanIds.add(ancestor.spanId);
            if (ancestor.attributes?.[SPAN_ROLE_ATTRIBUTE] === 'grader') {
              belongsToGrader = true;
              break;
            }

            ancestor = ancestor.parentSpanId ? rowsBySpanId.get(ancestor.parentSpanId) : undefined;
          }

          for (const spanId of visitedSpanIds) {
            graderOwnedSpanIds.set(spanId, belongsToGrader);
          }

          if (belongsToGrader) {
            continue;
          }
        }

        const spanData = serializeSpan(row, shouldSanitize, rawAttributes);

        const hasExplicitFilter = Boolean(spanFilter?.length);

        if (hasExplicitFilter && !matchesSpanFilter(spanData.name, spanFilter!)) {
          continue;
        }

        if (
          !includeInternalSpans &&
          !hasExplicitFilter &&
          !isRelevantSpan({ attributes: rawAttributes, statusCode: spanData.statusCode })
        ) {
          continue;
        }

        spanMap.set(spanData.spanId, spanData);
      }

      let spans = Array.from(spanMap.values());

      if (maxDepth !== undefined) {
        spans = spans.filter((span) => computeDepth(span, spanMap, depthCache) < maxDepth);
      }

      if (maxSpans !== undefined) {
        spans = spans.slice(0, maxSpans);
      }

      logger.debug(`[TraceStore] Returning ${spans.length} spans for trace ${traceId}`);
      return spans;
    } catch (error) {
      logger.error(`[TraceStore] Failed to fetch spans for trace ${traceId}: ${error}`);
      throw error;
    }
  }
}

// Singleton instance
let traceStore: TraceStore | null = null;

export function getTraceStore(): TraceStore {
  if (!traceStore) {
    logger.debug('[TraceStore] Creating new TraceStore instance');
    traceStore = new TraceStore();
  }
  return traceStore;
}

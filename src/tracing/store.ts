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

type StoredSpan = typeof spansTable.$inferSelect | SpanData;

interface MemoryTrace {
  trace: StoreTraceData;
  spans: Map<string, SpanData>;
}

function attributesForStorage({ attributes }: SpanData) {
  // Scrub URL credentials but retain untruncated assertion inputs.
  return (
    attributes &&
    sanitizeTraceAttributes(attributes, {
      sanitizeSensitiveAttributes: false,
      truncateValues: false,
    })
  );
}

function serializeMemoryTrace({ trace, spans }: MemoryTrace, sanitize: boolean): TraceData {
  return {
    ...trace,
    spans: Array.from(spans.values(), (span) => serializeSpan(span, sanitize)),
  };
}

function serializeSpan(
  span: StoredSpan,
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
  const ancestors: string[] = [];
  let current: SpanData | undefined = span;
  let depth = -1;

  while (current) {
    const cachedDepth = depthCache.get(current.spanId);
    if (cachedDepth !== undefined) {
      depth = cachedDepth;
      break;
    }
    // Revisiting a span before unwinding means this path has no finite root depth.
    depthCache.set(current.spanId, Infinity);
    ancestors.push(current.spanId);
    current = current.parentSpanId ? spanMap.get(current.parentSpanId) : undefined;
  }

  for (let i = ancestors.length - 1; i >= 0; i--) {
    depthCache.set(ancestors[i], ++depth);
  }
  return depth;
}

export class TraceStore {
  private db: Awaited<ReturnType<typeof getDb>> | null = null;

  // Exporters and OTLP requests carry IDs, not the evaluator's async context. Route
  // those IDs only until the last flush. Afterwards only the owning eval can read
  // the traces and releasing that object also releases its private data.
  private readonly memoryByOwner = new WeakMap<object, Map<string, MemoryTrace>>();
  private readonly activeEvaluations = new Map<string, Map<string, MemoryTrace>>();
  private readonly activeTraces = new Map<string, MemoryTrace>();

  beginInMemoryEvaluation(evaluation: { id: string }): () => void {
    const { id } = evaluation;
    if (this.activeEvaluations.has(id)) {
      throw new Error('An in-memory evaluation with this ID is already tracing');
    }
    const traces = new Map<string, MemoryTrace>();
    this.memoryByOwner.set(evaluation, traces);
    this.activeEvaluations.set(id, traces);
    return () => {
      this.activeEvaluations.delete(id);
      for (const traceId of traces.keys()) {
        this.activeTraces.delete(traceId);
      }
    };
  }

  isInMemoryEvaluation(id: string): boolean {
    return this.activeEvaluations.has(id);
  }

  private async getDatabase() {
    if (!this.db) {
      logger.debug('[TraceStore] Initializing database connection');
      this.db = await getDb();
    }
    return this.db;
  }

  async createTrace(trace: StoreTraceData): Promise<void> {
    if (this.activeTraces.has(trace.traceId)) {
      return;
    }
    const memory = this.activeEvaluations.get(trace.evaluationId);
    if (memory) {
      const entry = { trace, spans: new Map<string, SpanData>() };
      memory.set(trace.traceId, entry);
      this.activeTraces.set(trace.traceId, entry);
      return;
    }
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
    } catch {
      // Drizzle includes bound parameters (including test variables) in its error.
      throw new Error('Failed to create trace');
    }
  }

  async addSpans(
    traceId: string,
    spans: SpanData[],
    options?: AddSpansOptions,
  ): Promise<{ stored: boolean; reason?: string }> {
    const { abortSignal, deadline } = options ?? {};
    const checkWrite = () => {
      abortSignal?.throwIfAborted();
      if (deadline !== undefined && Date.now() >= deadline) {
        throw new DOMException('Span write deadline exceeded', 'TimeoutError');
      }
    };
    checkWrite();
    const memory = this.activeTraces.get(traceId);
    if (memory) {
      for (const span of spans) {
        const existing = memory.spans.get(span.spanId);
        if (existing && span.attributes?.[UNRELIABLE_SPAN_ATTRIBUTE] === true) {
          existing.attributes = { ...existing.attributes, [UNRELIABLE_SPAN_ATTRIBUTE]: true };
        } else if (!existing) {
          memory.spans.set(span.spanId, { ...span, attributes: attributesForStorage(span) });
        }
      }
      return { stored: true };
    }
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
        return {
          id: crypto.randomUUID(),
          traceId,
          spanId: span.spanId,
          parentSpanId: span.parentSpanId,
          name: span.name,
          startTime: span.startTime,
          endTime: span.endTime,
          attributes: attributesForStorage(span),
          statusCode: span.statusCode,
          statusMessage: span.statusMessage,
        };
      });

      if (spanRecords.length === 0) {
        return { stored: true };
      }

      // Keep the first payload, but preserve a loss report from any delivery of the span.
      // Keep each statement below SQLite's portable variable limit.
      const batchSize = 90;
      const insert = (offset: number) =>
        db
          .insert(spansTable)
          .values(spanRecords.slice(offset, offset + batchSize))
          .onConflictDoUpdate({
            target: [spansTable.traceId, spansTable.spanId],
            set: {
              attributes: sql`json_set(coalesce(${spansTable.attributes}, '{}'), ${UNRELIABLE_SPAN_ATTRIBUTE_PATH}, json('true'))`,
            },
            setWhere: sql`json_type(excluded.attributes, ${UNRELIABLE_SPAN_ATTRIBUTE_PATH}) = 'true'
            AND json_type(${spansTable.attributes}, ${UNRELIABLE_SPAN_ATTRIBUTE_PATH}) IS NOT 'true'`,
          });
      const first = insert(0);
      const rest = [];
      for (let offset = batchSize; offset < spanRecords.length; offset += batchSize) {
        rest.push(insert(offset));
      }
      if (abortSignal || deadline !== undefined) {
        // This idempotent insert can safely replay after a lock at BEGIN or COMMIT.
        for (let attempt = 1; ; attempt++) {
          checkWrite();
          try {
            await db.runGuardedWrite(rest.length ? [first, ...rest] : first, checkWrite, deadline);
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
      } else if (rest.length) {
        await db.batch([first, ...rest]);
      } else {
        await first.run();
      }
      logger.debug(
        `[TraceStore] Successfully added ${spanRecords.length} spans to trace ${traceId}`,
      );
      return { stored: true };
    } catch (error) {
      checkWrite();
      // Preserve the orphan-span signal for the local exporter without its SQL payload.
      if (error instanceof Error && error.message.includes('FOREIGN KEY')) {
        throw new Error('FOREIGN KEY constraint failed');
      }
      throw new Error('Failed to add spans');
    }
  }

  async getTracesByEvaluation(
    evaluation: string | { id: string; persisted: boolean },
    options: TraceAttributeSanitizationOptions = {},
  ): Promise<TraceData[]> {
    const { sanitizeAttributes: shouldSanitize = true } = options;

    if (typeof evaluation !== 'string' && !evaluation.persisted) {
      const traces = this.memoryByOwner.get(evaluation);
      return traces
        ? Array.from(traces.values(), (t) => serializeMemoryTrace(t, shouldSanitize))
        : [];
    }
    const evaluationId = typeof evaluation === 'string' ? evaluation : evaluation.id;
    try {
      logger.debug(`[TraceStore] Fetching traces for evaluation ${evaluationId}`);
      const db = (this.db ??= await getDbIfExists());
      if (!db) {
        return [];
      }

      const traces = await db
        .select()
        .from(tracesTable)
        .where(eq(tracesTable.evaluationId, evaluationId));

      if (!traces.length) {
        return [];
      }

      // Keep traces with no spans and avoid repeating trace metadata for every span.
      const byId = new Map<string, TraceData>();
      for (const { traceId, testCaseId, metadata } of traces) {
        byId.set(traceId, {
          traceId,
          evaluationId,
          testCaseId,
          metadata: metadata ?? undefined,
          spans: [],
        });
      }
      const spans = await db
        .select({ span: spansTable })
        .from(spansTable)
        .innerJoin(tracesTable, eq(tracesTable.traceId, spansTable.traceId))
        .where(eq(tracesTable.evaluationId, evaluationId));
      for (const { span } of spans) {
        byId.get(span.traceId)?.spans.push(serializeSpan(span, shouldSanitize));
      }
      return Array.from(byId.values());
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

    const memory = this.activeTraces.get(traceId);
    if (memory) {
      return serializeMemoryTrace(memory, shouldSanitize);
    }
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
    const memory = this.activeTraces.get(traceId);
    if (memory) {
      const metadata = (memory.trace.metadata ??= {});
      metadata.promptfooTraceEvidence = evidence;
      if (evidence !== 'unavailable' && captureSpanIds) {
        metadata.promptfooTraceSpanIds = [...new Set([...memory.spans.keys(), ...captureSpanIds])];
      } else {
        delete metadata.promptfooTraceSpanIds;
      }
      return;
    }
    try {
      const db = await this.getDatabase();
      // Capture IDs in the same statement as the status. A failed write cannot certify
      // completeness without the matching target-call snapshot. Bound stored seeds
      // independently of the SDK's bounded active-span membership.
      const initial = sql`coalesce(${tracesTable.metadata}, '{}')`;
      const stored = sql`SELECT ${spansTable.spanId} AS id FROM ${spansTable}
        WHERE ${spansTable.traceId} = ${traceId}`;
      const limit = 10_000;
      const metadata =
        evidence !== 'unavailable' && captureSpanIds
          ? sql`json_set(${initial},
              '$.promptfooTraceEvidence', CASE WHEN EXISTS (${stored} LIMIT 1 OFFSET ${limit})
                THEN 'partial' ELSE ${evidence} END,
              '$.promptfooTraceSpanIds', json((SELECT json_group_array(id) FROM (
                SELECT id FROM (${stored} LIMIT ${limit})
                UNION SELECT value FROM json_each(${JSON.stringify(captureSpanIds)})
              )))
            )`
          : sql`json_remove(json_set(${initial}, '$.promptfooTraceEvidence', ${evidence}), '$.promptfooTraceSpanIds')`;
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
    const memory = this.activeTraces.get(traceId);
    if (memory) {
      return memory.trace.metadata ?? {};
    }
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
      const memory = this.activeTraces.get(traceId);
      const rows: StoredSpan[] = memory
        ? Array.from(memory.spans.values()).sort(
            (a, b) => a.startTime - b.startTime || a.spanId.localeCompare(b.spanId),
          )
        : await (await this.getDatabase())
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
          let ancestor: StoredSpan | undefined = row;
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

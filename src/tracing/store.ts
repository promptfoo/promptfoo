import { asc, eq, sql } from 'drizzle-orm';
import { getDb, getDbIfExists } from '../database/index';
import { spansTable, tracesTable } from '../database/tables';
import logger from '../logger';
import { sanitizeTraceAttributes } from './sanitizeAttributes';
import { isRelevantSpan, matchesSpanFilter } from './spanFilter';
import { SPAN_ROLE_ATTRIBUTE } from './spanRoles';

import type { TraceData } from '../types/tracing';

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
    const memory = this.activeTraces.get(traceId);
    if (memory) {
      for (const span of spans) {
        if (!memory.spans.has(span.spanId)) {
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
        logger.debug(`[TraceStore] Preparing span ${span.spanId} (${span.name}) for insertion`);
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

      // Ten parameters per span must fit SQLite's portable limit of 999 per statement.
      const batchSize = 90;
      const insert = (offset: number) =>
        db
          .insert(spansTable)
          .values(spanRecords.slice(offset, offset + batchSize))
          .onConflictDoNothing({ target: [spansTable.traceId, spansTable.spanId] });

      if (spanRecords.length <= batchSize) {
        await insert(0).run();
      } else {
        // libSQL batches are atomic and retain the connection's lock retry policy.
        const rest = [];
        for (let offset = batchSize; offset < spanRecords.length; offset += batchSize) {
          rest.push(insert(offset));
        }
        await db.batch([insert(0), ...rest]);
      }
      logger.debug(
        `[TraceStore] Successfully added ${spanRecords.length} spans to trace ${traceId}`,
      );
      return { stored: true };
    } catch (error) {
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

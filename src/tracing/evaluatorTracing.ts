import { randomBytes } from 'crypto';

import { ROOT_CONTEXT, type Span, SpanKind, TraceFlags, trace } from '@opentelemetry/api';
import cliState from '../cliState';
import { getEnvBool } from '../envars';
import logger from '../logger';
import telemetry from '../telemetry';
import { getGenAITracer, PromptfooAttributes } from './genaiTracer';
import {
  SPAN_ROLE_ATTRIBUTE,
  TEST_CASE_OUTCOME_ATTRIBUTES,
  TEST_CASE_SPAN_NAME,
} from './spanRoles';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';

import type { TestCase, TestSuite } from '../types/index';
import type { InternalEvaluateOptions } from '../types/internal';
import type { trackLocalTrace } from './otelSdk';
import type { OTLPReceiverTracePolicy } from './otlpReceiver';

// Shared OTLP receiver lifecycle state: whether it is started, the in-flight start/stop
// promises that serialize concurrent callers, and a refcount of the evaluations using it.
let otlpReceiverStarted = false;
let otlpReceiverStartPromise: Promise<void> | null = null;
let otlpReceiverStopPromise: Promise<void> | null = null;
let otlpReceiverUsers = 0;
const DEFAULT_OTLP_ACCEPT_FORMATS = ['json', 'protobuf'] as const;

/** Keys that a local export or OTLP ingestion could put on this still-open case span. */
function getTestCaseSpanAttributeKeys(span: Span | undefined): string[] | undefined {
  const recorded = span as (Span & Partial<ReadableSpan>) | undefined;
  if (
    !recorded?.isRecording() ||
    recorded.attributes?.[SPAN_ROLE_ATTRIBUTE] !== 'test_case' ||
    !recorded.resource ||
    recorded.resource.asyncAttributesPending ||
    !recorded.resource.attributes
  ) {
    return undefined;
  }
  return [
    ...new Set([
      ...Object.keys(recorded.resource.attributes),
      ...Object.keys(recorded.attributes),
      ...Object.values(TEST_CASE_OUTCOME_ATTRIBUTES),
      'otel.scope.name',
      'otel.scope.version',
      'otel.span.kind',
      'otel.span.kind_code',
    ]),
  ];
}

/**
 * Reset module state (for testing purposes).
 * This should be called between test runs to ensure clean state.
 */
export function resetTracingState(): void {
  otlpReceiverStarted = false;
  otlpReceiverStartPromise = null;
  otlpReceiverStopPromise = null;
  otlpReceiverUsers = 0;
  cliState.setActiveOtlpReceiver();
  logger.debug('[EvaluatorTracing] Tracing state reset');
}

/**
 * Generate a 16-byte trace ID
 */
export function generateTraceId(): string {
  return randomBytes(16).toString('hex');
}

/**
 * Generate an 8-byte span ID
 */
export function generateSpanId(): string {
  return randomBytes(8).toString('hex');
}

/**
 * Generate W3C Trace Context format traceparent header
 * Format: version-trace-id-parent-id-trace-flags
 */
export function generateTraceparent(
  traceId: string,
  spanId: string,
  sampled: boolean = true,
): string {
  return `00-${traceId}-${spanId}-${sampled ? '01' : '00'}`;
}

/**
 * Check if the OTLP receiver has been started
 */
export function isOtlpReceiverStarted(): boolean {
  return otlpReceiverStarted;
}

function requestsTracing(test: Pick<TestCase, 'metadata'>): boolean {
  return test.metadata?.tracingEnabled === true;
}

// Resource setup precedes scenario expansion. Check both metadata sources without
// materializing the config × test pairs, respecting explicit test overrides.
export function isTracingEnabledForSuite(suite: TestSuite): boolean {
  return (
    getEnvBool('PROMPTFOO_TRACING_ENABLED', false) ||
    suite.tracing?.enabled === true ||
    (typeof suite.defaultTest === 'object' && requestsTracing(suite.defaultTest)) ||
    suite.tests?.some(requestsTracing) === true ||
    suite.scenarios?.some(({ config, tests }) => {
      if (!config.length) {
        return false;
      }
      const inherited = config.some(requestsTracing);
      return (tests ?? [{}]).some((test) => (test.metadata?.tracingEnabled ?? inherited) === true);
    }) === true
  );
}

export async function beginInMemoryTracing(evaluation: { id: string }): Promise<() => void> {
  const { getTraceStore } = await import('./store');
  return getTraceStore().beginInMemoryEvaluation(evaluation);
}

async function pruneTraceStoreIfNeeded(testSuite: TestSuite, evaluationId?: string): Promise<void> {
  // Default retention is only materialized on parsed configs. Keep ad-hoc suites
  // opt-in so tests and programmatic callers do not prune unexpectedly.
  const retentionDays = testSuite.tracing?.storage?.retentionDays;
  if (typeof retentionDays !== 'number' || retentionDays <= 0) {
    return;
  }

  try {
    const { getTraceStore } = await import('./store');
    const store = getTraceStore();
    if (evaluationId && store.isInMemoryEvaluation(evaluationId)) {
      return;
    }
    await store.deleteOldTraces(retentionDays);
    logger.debug(`[EvaluatorTracing] Pruned trace store entries older than ${retentionDays} days`);
  } catch (pruneError) {
    logger.warn(
      `[EvaluatorTracing] Failed to prune old traces: ${
        pruneError instanceof Error ? pruneError.message : pruneError
      }`,
    );
  }
}

async function registerOtlpReceiverTracePolicyIfAvailable(
  tracePolicy: OTLPReceiverTracePolicy | null,
): Promise<void> {
  if (!tracePolicy) {
    return;
  }

  const { registerOTLPReceiverTracePolicy } = await import('./otlpReceiver');
  registerOTLPReceiverTracePolicy(tracePolicy);
}

/**
 * Ensure the shared OTLP receiver is running for this evaluation when tracing is enabled.
 * Starts it on first use; otherwise joins the already-running receiver via a refcount.
 * Registers this evaluation's trace policy (redaction / command tool names), prunes expired
 * traces when retention is configured, and honors `tracing.failOnReceiverStartFailure`.
 * Returns whether this caller acquired the receiver (the caller must release it accordingly).
 */
export async function startOtlpReceiverIfNeeded(
  testSuite: TestSuite,
  evaluationId?: string,
): Promise<boolean> {
  logger.debug('[EvaluatorTracing] Checking tracing configuration', {
    tracing: testSuite.tracing?.provider
      ? { ...testSuite.tracing, provider: { id: testSuite.tracing.provider.id } }
      : testSuite.tracing,
    testSuiteKeys: Object.keys(testSuite),
  });

  const httpTracing = testSuite.tracing?.otlp?.http;
  const commandToolNames = testSuite.tracing?.commandToolNames;
  const tracingEnabled = isTracingEnabledForSuite(testSuite);
  if (tracingEnabled) {
    await pruneTraceStoreIfNeeded(testSuite, evaluationId);
  }

  if (tracingEnabled && httpTracing?.enabled) {
    let acceptFormats = httpTracing.acceptFormats;
    const normalized = (acceptFormats ?? []).filter(
      (format): format is (typeof DEFAULT_OTLP_ACCEPT_FORMATS)[number] =>
        format === 'json' || format === 'protobuf',
    );
    acceptFormats = normalized.length > 0 ? normalized : [...DEFAULT_OTLP_ACCEPT_FORMATS];
    const redactAttributes = httpTracing.redactAttributes;
    const tracePolicy: {
      evaluationId: string;
      commandToolNames?: string[];
      redactAttributes?: string[];
    } | null = evaluationId
      ? {
          evaluationId,
          commandToolNames: testSuite.tracing?.commandToolNames,
          redactAttributes: testSuite.tracing?.otlp?.http?.redactAttributes,
        }
      : null;

    if (otlpReceiverStopPromise !== null) {
      await otlpReceiverStopPromise;
    }

    while (true) {
      if (otlpReceiverStarted) {
        otlpReceiverUsers += 1;
        logger.debug(
          `[EvaluatorTracing] OTLP receiver already started; preserving active receiver defaults for ${otlpReceiverUsers} active evaluations`,
        );
        break;
      }
      const pendingStart = otlpReceiverStartPromise;
      if (pendingStart === null) {
        break;
      }
      try {
        await pendingStart;
      } catch {
        // The initiating evaluation applies its failure policy. A waiter may retry below.
      }
    }
    if (otlpReceiverStarted) {
      await registerOtlpReceiverTracePolicyIfAvailable(tracePolicy);
      return true;
    }

    telemetry.record('feature_used', {
      feature: 'tracing',
    });
    const startPromise = (async () => {
      logger.debug('[EvaluatorTracing] Tracing configuration detected, starting OTLP receiver');
      const { startOTLPReceiver } = await import('./otlpReceiver');
      const requestedPort = httpTracing.port ?? 4318;
      const host = httpTracing.host || '127.0.0.1';
      logger.debug(
        `[EvaluatorTracing] Starting OTLP receiver on ${host}:${requestedPort}` +
          (redactAttributes && redactAttributes.length > 0
            ? ` (redact: ${redactAttributes.join(',')})`
            : ''),
      );
      const port = await startOTLPReceiver(requestedPort, host, acceptFormats, {
        commandToolNames,
        redactAttributes,
        ...(tracePolicy ? { tracePolicy } : {}),
      });
      cliState.setActiveOtlpReceiver({ host, port, acceptFormats });
      otlpReceiverStarted = true;
      otlpReceiverUsers += 1;
      logger.info(
        `[EvaluatorTracing] OTLP receiver successfully started on port ${port} for tracing`,
      );
    })();
    otlpReceiverStartPromise = startPromise;

    try {
      await startPromise;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (testSuite.tracing?.failOnReceiverStartFailure === true) {
        logger.error(
          `[EvaluatorTracing] Failed to start OTLP receiver and tracing.failOnReceiverStartFailure is true: ${message}`,
        );
        throw new Error(
          `Failed to start OTLP tracing receiver: ${message}. Set tracing.failOnReceiverStartFailure: false to swallow this error and continue without traces.`,
        );
      }
      logger.error(`[EvaluatorTracing] Failed to start OTLP receiver: ${message}`);
      return false;
    } finally {
      otlpReceiverStartPromise = null;
    }
    return true;
  } else {
    if (otlpReceiverStarted) {
      logger.debug('[EvaluatorTracing] OTLP receiver already started, skipping initialization');
    } else {
      logger.debug('[EvaluatorTracing] Tracing not enabled or OTLP HTTP receiver not configured');
      logger.debug(`[EvaluatorTracing] tracing.enabled: ${testSuite.tracing?.enabled}`);
      logger.debug(
        `[EvaluatorTracing] tracing.otlp.http.enabled: ${testSuite.tracing?.otlp?.http?.enabled}`,
      );
    }
  }
  return false;
}

/**
 * Stop the OTLP receiver if it was started
 */
export async function stopOtlpReceiverIfNeeded(
  receiverAcquired: boolean = true,
  evaluationId?: string,
): Promise<void> {
  if (!receiverAcquired) {
    return;
  }

  // This evaluation is finished with the receiver — drop its registered trace policy so the
  // shared receiver's policy map doesn't grow unbounded across evaluations. Safe to do now:
  // the caller has already flushed/awaited span export before stopping.
  if (evaluationId) {
    const { deregisterOTLPReceiverTracePolicy } = await import('./otlpReceiver');
    deregisterOTLPReceiverTracePolicy(evaluationId);
  }

  if (otlpReceiverUsers > 0) {
    otlpReceiverUsers -= 1;
  }
  if (otlpReceiverUsers > 0) {
    logger.debug(
      `[EvaluatorTracing] Preserving OTLP receiver for ${otlpReceiverUsers} active evaluations`,
    );
    return;
  }

  if (otlpReceiverStarted && !otlpReceiverStopPromise) {
    otlpReceiverStarted = false;
    const stopPromise = (async () => {
      try {
        logger.debug('[EvaluatorTracing] Stopping OTLP receiver');
        const { stopOTLPReceiver } = await import('./otlpReceiver');
        await stopOTLPReceiver();
        cliState.setActiveOtlpReceiver();
        logger.info('[EvaluatorTracing] OTLP receiver stopped successfully');
      } catch (error) {
        otlpReceiverStarted = true;
        logger.error(`[EvaluatorTracing] Failed to stop OTLP receiver: ${error}`);
      }
    })();
    otlpReceiverStopPromise = stopPromise;

    try {
      await stopPromise;
    } finally {
      otlpReceiverStopPromise = null;
    }
  }
}

/**
 * Check if tracing is enabled for a test case
 *
 * Tracing is enabled if any of the following are true:
 * 1. Test case metadata has `tracingEnabled: true`
 * 2. TestSuite YAML config has `tracing.enabled: true`
 * 3. Environment variable `PROMPTFOO_TRACING_ENABLED` is set to true
 */
export function isTracingEnabled(test: TestCase, testSuite?: TestSuite): boolean {
  const metadataEnabled = test.metadata?.tracingEnabled === true;
  const yamlConfigEnabled = testSuite?.tracing?.enabled === true;
  const envEnabled = getEnvBool('PROMPTFOO_TRACING_ENABLED', false);

  const result = metadataEnabled || yamlConfigEnabled || envEnabled;

  logger.debug(
    `[EvaluatorTracing] isTracingEnabled check: metadata=${metadataEnabled}, yamlConfig=${yamlConfigEnabled}, env=${envEnabled}, result=${result}`,
  );
  return result;
}

/**
 * Generate trace context and create trace record if tracing is enabled
 */
export interface EvaluationTraceContext {
  targetSpanId?: string;
  traceparent?: string;
  evaluationId?: string;
  testCaseId?: string;
  rootSpan?: Span;
  localExport?: ReturnType<typeof trackLocalTrace>;
  externalTraceCollected?: boolean;
  traceEvidence?: { traceUnavailable: boolean; traceIncomplete: boolean };
  setTraceEvidence?: (
    evidence: 'complete' | 'partial' | 'unavailable',
    captureSpanIds?: string[],
  ) => Promise<void>;
}

interface TraceExecutionMetadata {
  evalId?: string;
  providerId?: string;
  promptLabel?: string;
  repeatIndex?: number;
}

export async function generateTraceContextIfNeeded(
  test: TestCase,
  evaluateOptions: InternalEvaluateOptions | undefined,
  testIdx: number,
  promptIdx: number,
  testSuite?: TestSuite,
  executionMetadata: TraceExecutionMetadata = {},
): Promise<EvaluationTraceContext | null> {
  const tracingEnabled = isTracingEnabled(test, testSuite);

  if (tracingEnabled) {
    logger.debug('[EvaluatorTracing] Tracing enabled for test case');
  }

  if (!tracingEnabled) {
    return null;
  }

  // Import trace store dynamically to avoid circular dependencies
  logger.debug('[EvaluatorTracing] Importing trace store');
  const { getTraceStore } = await import('./store');
  const traceStore = getTraceStore();

  // Get evaluation ID from test metadata (set by Evaluator class)
  let evaluationId =
    executionMetadata.evalId || test.metadata?.evaluationId || evaluateOptions?.eventSource;
  if (!evaluationId) {
    logger.warn(
      '[EvaluatorTracing] No evaluation ID found in test metadata or evaluateOptions, trace will not be linked to evaluation',
    );
    evaluationId = `eval-${Date.now()}`;
  }
  const testCaseId = test.metadata?.testCaseId || (test as any).id || `${testIdx}-${promptIdx}`;

  const rootAttributes: Record<string, string | number> = {
    [SPAN_ROLE_ATTRIBUTE]: 'test_case',
    [PromptfooAttributes.EVAL_ID]: evaluationId,
    [PromptfooAttributes.TEST_INDEX]: testIdx,
    'promptfoo.test_case.id': testCaseId,
    'promptfoo.prompt.index': promptIdx,
  };
  if (executionMetadata.providerId) {
    rootAttributes[PromptfooAttributes.PROVIDER_ID] = executionMetadata.providerId;
  }
  if (executionMetadata.promptLabel) {
    rootAttributes[PromptfooAttributes.PROMPT_LABEL] = executionMetadata.promptLabel;
  }
  if (executionMetadata.repeatIndex !== undefined) {
    rootAttributes['promptfoo.repeat.index'] = executionMetadata.repeatIndex;
  }

  const candidateRootSpan = getGenAITracer().startSpan(
    TEST_CASE_SPAN_NAME,
    { kind: SpanKind.INTERNAL, attributes: rootAttributes },
    ROOT_CONTEXT,
  );
  const rootSpanContext = candidateRootSpan.spanContext();
  const rootSpan = trace.isSpanContextValid(rootSpanContext) ? candidateRootSpan : undefined;
  const traceId = rootSpan ? rootSpanContext.traceId : generateTraceId();
  const spanId = rootSpan ? rootSpanContext.spanId : generateSpanId();
  const traceparent = generateTraceparent(
    traceId,
    spanId,
    rootSpan ? (rootSpanContext.traceFlags & TraceFlags.SAMPLED) !== 0 : true,
  );
  logger.debug(`[EvaluatorTracing] Generated trace context: traceId=${traceId}, spanId=${spanId}`);

  // Store trace association in trace store
  try {
    logger.debug(`[EvaluatorTracing] Creating trace record for traceId=${traceId}`);
    const testCaseSpanAttributeKeys = getTestCaseSpanAttributeKeys(rootSpan);
    await traceStore.createTrace({
      traceId,
      evaluationId: evaluationId || '',
      testCaseId: testCaseId || '',
      metadata: {
        // Only the evaluator can confirm that the row's spans were collected.
        promptfooTraceEvidence: 'partial',
        testCaseSpanId: spanId,
        localBodyAttributeLossTracked: true,
        ...(testCaseSpanAttributeKeys && { testCaseSpanAttributeKeys }),
        // A failed collection write must not expose later graders as target evidence.
        promptfooTraceSpanIds: [],
        testIdx,
        promptIdx,
        ...(executionMetadata.providerId && { providerId: executionMetadata.providerId }),
        ...(executionMetadata.repeatIndex !== undefined && {
          repeatIndex: executionMetadata.repeatIndex,
        }),
        vars: test.vars,
        commandToolNames: testSuite?.tracing?.commandToolNames,
        otlpHttpRedactAttributes: testSuite?.tracing?.otlp?.http?.redactAttributes,
      },
    });
    logger.debug('[EvaluatorTracing] Trace record created successfully');
  } catch {
    logger.error(`[EvaluatorTracing] Failed to create trace ${traceId}`);
  }

  logger.debug(
    `[EvaluatorTracing] Trace context ready: ${traceparent} for test case ${testCaseId}`,
  );

  return {
    traceparent,
    evaluationId,
    testCaseId,
    ...(rootSpan && { rootSpan }),
    setTraceEvidence: (evidence, captureSpanIds) =>
      traceStore.setTraceEvidence(traceId, evidence, captureSpanIds),
  };
}

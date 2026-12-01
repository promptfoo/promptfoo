import { randomBytes } from 'crypto';

import { ROOT_CONTEXT, type Span, SpanKind, TraceFlags, trace } from '@opentelemetry/api';
import cliState from '../cliState';
import { getEnvBool } from '../envars';
import logger from '../logger';
import telemetry from '../telemetry';
import { getGenAITracer, PromptfooAttributes } from './genaiTracer';
import { SPAN_ROLE_ATTRIBUTE } from './spanRoles';

import type { TestCase, TestSuite } from '../types/index';
import type { InternalEvaluateOptions } from '../types/internal';
import type { OTLPReceiverTracePolicy } from './otlpReceiver';

type SharedReceiverState =
  | { phase: 'stopped' }
  | { phase: 'starting' | 'stopping'; pending: Promise<void> }
  | { phase: 'running'; users: number };

let receiver: SharedReceiverState = { phase: 'stopped' };
const DEFAULT_OTLP_ACCEPT_FORMATS = ['json', 'protobuf'] as const;

/**
 * Reset module state (for testing purposes).
 * This should be called between test runs to ensure clean state.
 */
export function resetTracingState(): void {
  receiver = { phase: 'stopped' };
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
  return receiver.phase === 'running';
}

async function pruneTraceStoreIfNeeded(testSuite: TestSuite): Promise<void> {
  // Default retention is only materialized on parsed configs. Keep ad-hoc suites
  // opt-in so tests and programmatic callers do not prune unexpectedly.
  const retentionDays = testSuite.tracing?.storage?.retentionDays;
  if (typeof retentionDays !== 'number' || retentionDays <= 0) {
    return;
  }

  try {
    const { getTraceStore } = await import('./store');
    await getTraceStore().deleteOldTraces(retentionDays);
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
  const tracingEnabled =
    getEnvBool('PROMPTFOO_TRACING_ENABLED', false) ||
    testSuite.tracing?.enabled === true ||
    (typeof testSuite.defaultTest === 'object' &&
      testSuite.defaultTest?.metadata?.tracingEnabled === true) ||
    testSuite.tests?.some((test) => test.metadata?.tracingEnabled === true) === true;
  if (tracingEnabled) {
    await pruneTraceStoreIfNeeded(testSuite);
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

    while (receiver.phase === 'starting' || receiver.phase === 'stopping') {
      // The initiating evaluation applies its failure policy. A waiter may retry.
      await receiver.pending.catch(() => undefined);
    }
    if (receiver.phase === 'running') {
      receiver.users += 1;
      logger.debug(
        `[EvaluatorTracing] OTLP receiver already started; preserving active receiver defaults for ${receiver.users} active evaluations`,
      );
      await registerOtlpReceiverTracePolicyIfAvailable(tracePolicy);
      return true;
    }

    telemetry.record('feature_used', {
      feature: 'tracing',
    });
    const startPromise = (async () => {
      logger.debug('[EvaluatorTracing] Tracing configuration detected, starting OTLP receiver');
      const { startOTLPReceiver } = await import('./otlpReceiver');
      const port = httpTracing.port || 4318;
      const host = httpTracing.host || '127.0.0.1';
      logger.debug(
        `[EvaluatorTracing] Starting OTLP receiver on ${host}:${port}` +
          (redactAttributes && redactAttributes.length > 0
            ? ` (redact: ${redactAttributes.join(',')})`
            : ''),
      );
      await startOTLPReceiver(port, host, acceptFormats, {
        commandToolNames,
        redactAttributes,
        ...(tracePolicy ? { tracePolicy } : {}),
      });
      cliState.setActiveOtlpReceiver({ host, port, acceptFormats });
      receiver = { phase: 'running', users: 1 };
      logger.info(
        `[EvaluatorTracing] OTLP receiver successfully started on port ${port} for tracing`,
      );
    })();
    receiver = { phase: 'starting', pending: startPromise };

    try {
      await startPromise;
    } catch (error) {
      receiver = { phase: 'stopped' };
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
    }
    return true;
  } else {
    if (receiver.phase === 'running') {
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

  if (receiver.phase === 'stopping') {
    return receiver.pending;
  }
  if (receiver.phase !== 'running') {
    return;
  }
  if (receiver.users > 1) {
    receiver.users -= 1;
    logger.debug(
      `[EvaluatorTracing] Preserving OTLP receiver for ${receiver.users} active evaluations`,
    );
    return;
  }

  const pending = (async () => {
    try {
      logger.debug('[EvaluatorTracing] Stopping OTLP receiver');
      const { stopOTLPReceiver } = await import('./otlpReceiver');
      await stopOTLPReceiver();
      cliState.setActiveOtlpReceiver();
      receiver = { phase: 'stopped' };
      logger.info('[EvaluatorTracing] OTLP receiver stopped successfully');
    } catch (error) {
      receiver = { phase: 'running', users: 0 };
      logger.error(`[EvaluatorTracing] Failed to stop OTLP receiver: ${error}`);
    }
  })();
  receiver = { phase: 'stopping', pending };
  return pending;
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
  traceparent?: string;
  evaluationId?: string;
  testCaseId?: string;
  rootSpan?: Span;
}

interface TraceExecutionMetadata {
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
    logger.debug(`[EvaluatorTracing] Test metadata: ${JSON.stringify(test.metadata)}`);
  }

  if (!tracingEnabled) {
    return null;
  }

  // Import trace store dynamically to avoid circular dependencies
  logger.debug('[EvaluatorTracing] Importing trace store');
  const { getTraceStore } = await import('./store');
  const traceStore = getTraceStore();

  // Get evaluation ID from test metadata (set by Evaluator class)
  let evaluationId = test.metadata?.evaluationId || evaluateOptions?.eventSource;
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
    'promptfoo.test_case',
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
    await traceStore.createTrace({
      traceId,
      evaluationId: evaluationId || '',
      testCaseId: testCaseId || '',
      metadata: {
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
  } catch (error) {
    logger.error(`[EvaluatorTracing] Failed to create trace: ${error}`);
  }

  logger.debug(
    `[EvaluatorTracing] Trace context ready: ${traceparent} for test case ${testCaseId}`,
  );

  return {
    traceparent,
    evaluationId,
    testCaseId,
    ...(rootSpan && { rootSpan }),
  };
}

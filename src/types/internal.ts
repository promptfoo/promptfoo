import type { EventSource } from './eventSource';
import type { EvalRegisters, EvaluateOptions, PluginConfig, RunEvalOptions } from './index';
import type { TokenUsage } from './shared';

/**
 * Internal orchestration metadata that should not be accepted from reusable
 * package callers. Process-lifecycle behavior keys off `eventSource`, so keep it
 * separate from the public `EvaluateOptions` surface.
 */
export type InternalEvaluateOptions = EvaluateOptions & {
  /** Host policy can restrict the explicitly configured arms. An empty list disables proposals. */
  allowedMetaTicketRevisions?: readonly NonNullable<PluginConfig['metaTicketRevision']>[];
  eventSource?: EventSource;
  /** CLI-owned graceful pause; ordinary caller cancellation retains its error rows. */
  pauseSignal?: AbortSignal;
  /** CLI recovery reuses saved columns; this is neither configurable nor persisted. */
  restorePromptColumns?: boolean;
  generationEventId?: string;
  generationTokenUsage?: TokenUsage;
};

/** Routing assigns storage destinations after it knows which columns run each row. */
export type InternalRunEvalOptions = RunEvalOptions & {
  registerHandoffs?: EvalRegisters[];
};

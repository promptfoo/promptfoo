import type { EventSource } from './eventSource';
import type { EvaluateOptions, PluginConfig } from './index';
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
  /** The CLI's pre-retry ERROR snapshot. Only the CLI retains the physical storage keys. */
  retryErrorRows?: readonly { id: string; testIdx: number; promptIdx: number }[];
  generationEventId?: string;
  generationTokenUsage?: TokenUsage;
};

import type { EventSource } from './eventSource';
import type { EvaluateOptions, VarValue } from './index';
import type { TokenUsage } from './shared';

/**
 * Internal orchestration metadata that should not be accepted from reusable
 * package callers. Process-lifecycle behavior keys off `eventSource`, so keep it
 * separate from the public `EvaluateOptions` surface.
 */
export type InternalEvaluateOptions = EvaluateOptions & {
  eventSource?: EventSource;
  /** CLI-owned graceful pause; ordinary caller cancellation retains its error rows. */
  pauseSignal?: AbortSignal;
  /** CLI recovery reuses saved columns; this is neither configurable nor persisted. */
  restorePromptColumns?: boolean;
  // Null means a replay whose saved evaluation has no matrix fingerprint.
  expectedMatrixValuesFingerprint?: string | null;
  generationEventId?: string;
  generationTokenUsage?: TokenUsage;
  matrixValuesFingerprintError?: string;
  varValuesBasePath?: string;
  varValuesFileCache?: Map<string, VarValue[]>;
};

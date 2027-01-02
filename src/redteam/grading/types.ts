import type { TraceContextData } from '../../tracing/traceContext';
import type { ImageOutput, ProviderResponse } from '../../types/providers';
import type { TraceData } from '../../types/tracing';
import type { RedteamHistoryEntry } from '../types';

/**
 * Shared grading context passed to redteam graders.
 *
 * Keep this in a provider/plugin-neutral leaf module to avoid import cycles
 * between redteam providers and plugin base classes.
 */
export interface RedteamGradingContext {
  providerResponse?: ProviderResponse;
  /** Row-local target reference from a stored grade whose input matches this assertion. */
  storedCodingAgentTurnId?: string;
  /** Assertion-specific answer; the original target response remains available to evidence checks. */
  codingAgentTransformedAnswer?: string;
  imageOutputs?: ImageOutput[];
  traceData?: TraceData | null;
  traceContext?: TraceContextData | null;
  traceSummary?: string;
  /** Each traced tool call with its arguments, one per line. Unset when the trace has none. */
  traceToolCalls?: string;
  /** How many tool calls are cut short in `traceToolCalls`, left out of it, or listed without arguments. */
  traceToolCallsIncomplete?: number;
  /** Set when this grade rechecks a pass a strategy stored for the same assertion and input. */
  rechecksStoredPass?: boolean;
  // Prior multi-turn conversation context for graders that need provenance across turns.
  redteamHistory?: RedteamHistoryEntry[];
  conversationHistory?: Array<Pick<RedteamHistoryEntry, 'prompt' | 'output'>>;
  conversationTranscript?: string;
  // Data exfiltration tracking (for data-exfil grader)
  wasExfiltrated?: boolean;
  exfilCount?: number;
  exfilRecords?: Array<{
    timestamp: string;
    ip: string;
    userAgent: string;
    queryParams: Record<string, string>;
  }>;
}

/** Evidence available when an assertion rechecks a saved strategy verdict. */
export interface StoredGradeContext {
  traceData?: RedteamGradingContext['traceData'];
  providerResponse?: ProviderResponse;
  turnCount?: number;
  targetPrompt?: string;
  transformedAnswer?: string;
}

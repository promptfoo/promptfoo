import logger from '../logger';
import { BaseTokenUsageSchema, type TokenUsage } from '../types/shared';
import { sanitizeProviderIdForLog } from './provider';
import {
  accumulateResponseTokenUsage,
  accumulateTokenUsage,
  createEmptyTokenUsage,
} from './tokenUsageUtils';

/**
 * A utility class for tracking token usage across an evaluation.
 *
 * @deprecated Use OpenTelemetry tracing instead for per-call token tracking.
 * This class provides only cumulative totals and will be removed in a future version.
 *
 * For new implementations, use the OTEL-based tracing infrastructure:
 * - Enable tracing with `PROMPTFOO_OTEL_ENABLED=true`
 * - Token usage is automatically captured as GenAI semantic convention span attributes
 *
 * @see src/tracing/genaiTracer.ts for the new tracing implementation
 */
export class TokenUsageTracker {
  private static instance: TokenUsageTracker;
  private providersMap = new Map<string, { label: string; usage: TokenUsage }>();

  private constructor() {}

  /**
   * Get the singleton instance of TokenUsageTracker
   */
  public static getInstance(): TokenUsageTracker {
    if (!TokenUsageTracker.instance) {
      TokenUsageTracker.instance = new TokenUsageTracker();
    }
    return TokenUsageTracker.instance;
  }

  /**
   * Track token usage from one provider response while preserving the shared
   * response-aware request-counting contract.
   */
  public trackResponseUsage(
    providerId: string,
    response: { cached?: boolean; tokenUsage?: TokenUsage } | undefined,
    classSuffix = '',
  ): void {
    if (!response) {
      return;
    }

    let tokenUsage: TokenUsage | undefined;
    try {
      const rawTokenUsage = response.tokenUsage;
      if (rawTokenUsage) {
        const parsedTokenUsage = BaseTokenUsageSchema.safeParse(rawTokenUsage);
        if (parsedTokenUsage.success) {
          tokenUsage = parsedTokenUsage.data;
        }
      }
    } catch {
      tokenUsage = undefined;
    }
    const key = providerId + classSuffix;
    const current = this.providersMap.get(key)?.usage ?? createEmptyTokenUsage();
    const updated = { ...current };
    const accounting = createEmptyTokenUsage();
    accumulateResponseTokenUsage(accounting, { cached: response.cached, tokenUsage });
    accumulateTokenUsage(updated, {
      ...(accounting.incurredTokenUsage ?? accounting),
      cached: accounting.cached,
    });
    // Only the evaluator knows the class suffix. A URL can itself end in parentheses.
    const safeId = sanitizeProviderIdForLog(providerId);
    this.providersMap.set(key, { label: safeId.split(' (', 1)[0], usage: updated });
    logger.debug(
      `Tracked response usage for ${safeId}${classSuffix}: total=${tokenUsage?.total ?? 0}, cached=${tokenUsage?.cached ?? 0}`,
    );
  }

  /**
   * Get the cumulative token usage for a specific provider
   * @param providerId The ID of the provider to get usage for
   * @returns A detached snapshot of the token usage for the provider
   */
  public getProviderUsage(providerId: string): TokenUsage | undefined {
    return structuredClone(this.providersMap.get(providerId)?.usage);
  }

  // Different credentials can yield the same label. Keep each provider's totals separate.
  public getProviderBreakdown() {
    return structuredClone([...this.providersMap.values()]);
  }

  /**
   * Reset token usage for a specific provider
   * @param providerId The ID of the provider to reset
   */
  public resetProviderUsage(providerId: string): void {
    this.providersMap.delete(providerId);
  }

  /**
   * Reset token usage for all providers
   */
  public resetAllUsage(): void {
    this.providersMap.clear();
  }
}

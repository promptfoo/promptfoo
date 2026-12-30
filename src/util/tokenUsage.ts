import { AsyncLocalStorage } from 'node:async_hooks';

import logger from '../logger';
import { BaseTokenUsageSchema, type TokenUsage } from '../types/shared';
import { sanitizeProviderIdForLog } from './provider';
import {
  accumulateResponseTokenUsage,
  accumulateTokenUsage,
  createEmptyTokenUsage,
} from './tokenUsageUtils';

// CLI hooks and package callers can mix CJS and ESM copies. Share the
// async context and result lookup while keeping totals local to each run.
const USAGE = Symbol.for('promptfoo.tokenUsage.v2');
type Totals = Map<string, TokenUsage>;
type UsageState = {
  active: AsyncLocalStorage<{ totals?: Totals }>;
  byEvaluation: WeakMap<object, Totals>;
};
const shared = globalThis as { [USAGE]?: UsageState };
const usage: UsageState = (shared[USAGE] ??= {
  active: new AsyncLocalStorage(),
  byEvaluation: new WeakMap(),
});

/** Own provider accounting for one evaluation, including its async cleanup. */
export async function withTokenUsageTracking<T extends object>(
  run: () => Promise<T>,
  evaluation?: T,
): Promise<T> {
  // Only the engine for this particular record shares the outer registry lifetime.
  const active = usage.active.getStore()?.totals;
  if (evaluation && active && usage.byEvaluation.get(evaluation) === active) {
    return run();
  }
  const totals: Totals = new Map();
  const state: { totals?: Totals } = { totals };
  try {
    const evaluation = await usage.active.run(state, run);
    usage.byEvaluation.set(evaluation, totals);
    return evaluation;
  } finally {
    // Timed-out provider work can outlive the evaluation and inherit its context.
    state.totals = undefined;
  }
}

export function bindTokenUsage(evaluation: object) {
  const totals = usage.active.getStore()?.totals;
  if (totals) {
    usage.byEvaluation.set(evaluation, totals);
  }
}

export function getProviderTokenUsage(evaluation: object): ReadonlyMap<string, TokenUsage> {
  return structuredClone(usage.byEvaluation.get(evaluation) ?? new Map());
}

/** Add incurred tokens and cache hits to this evaluation's provider totals. */
export function trackResponseUsage(
  providerId: string,
  response: { cached?: boolean; tokenUsage?: TokenUsage } | undefined,
): void {
  const totals = usage.active.getStore()?.totals;
  if (!totals || !response) {
    return;
  }
  // Provider getters may throw. Keep readable counters even if the cache flag is broken.
  function read<T>(getter: () => T): T | undefined {
    try {
      return getter();
    } catch {
      return undefined;
    }
  }
  const cached = read(() => response.cached);
  const tokenUsage = read(() => {
    const raw = response.tokenUsage;
    return raw && BaseTokenUsageSchema.safeParse(raw).data;
  });
  const updated = totals.get(providerId) ?? createEmptyTokenUsage();
  const accounting = createEmptyTokenUsage();
  accumulateResponseTokenUsage(accounting, { cached, tokenUsage });
  accumulateTokenUsage(updated, {
    ...(accounting.incurredTokenUsage ?? accounting),
    cached: accounting.cached,
  });
  totals.set(providerId, updated);
  logger.debug(
    `Tracked response usage for ${sanitizeProviderIdForLog(providerId)}: total=${tokenUsage?.total ?? 0}, cached=${tokenUsage?.cached ?? 0}`,
  );
}

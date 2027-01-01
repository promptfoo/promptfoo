import type { GradingResult } from '../types/index';

/** Matchers tag a judge that could not answer, including inside assertion sets. */
export function graderFailed(result?: GradingResult | null): boolean {
  return (
    result?.metadata?.graderError === true ||
    (Array.isArray(result?.componentResults) && result.componentResults.some(graderFailed))
  );
}

interface GradingEvidence {
  metadata?: { cachedResponse?: boolean };
  componentResults?: GradingEvidence[] | null;
}

export interface RepeatCacheEvidence {
  repeatCached?: true;
  response?: { cached?: boolean };
  gradingResult?: GradingEvidence | null;
}

/** Keep cached repeats out of confidence intervals even after grading details are stripped. */
export function isCachedRepeatResult(result: RepeatCacheEvidence): boolean {
  if (result.repeatCached === true || result.response?.cached === true) {
    return true;
  }
  if (!result.gradingResult) {
    return false;
  }

  // Mixed aggregates can retain cached components without being fully cached themselves.
  const pending = [result.gradingResult];
  const visited = new Set<GradingEvidence>();
  for (let index = 0; index < pending.length; index++) {
    const gradingResult = pending[index];
    if (!gradingResult || typeof gradingResult !== 'object' || visited.has(gradingResult)) {
      continue;
    }
    visited.add(gradingResult);
    if (gradingResult.metadata?.cachedResponse === true) {
      return true;
    }
    const components = gradingResult.componentResults;
    if (Array.isArray(components)) {
      for (let childIndex = 0; childIndex < components.length; childIndex++) {
        pending.push(components[childIndex]);
      }
    }
  }
  return false;
}

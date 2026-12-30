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
  if (!result.gradingResult?.componentResults?.length) {
    return result.gradingResult?.metadata?.cachedResponse === true;
  }

  // Mixed aggregates can retain cached components without being fully cached themselves.
  // Set iteration visits newly added components once, even in cyclic or shared graphs.
  const grades = new Set([result.gradingResult]);
  for (const grade of grades) {
    if (grade?.metadata?.cachedResponse === true) {
      return true;
    }
    if (Array.isArray(grade?.componentResults)) {
      for (const child of grade.componentResults) {
        grades.add(child);
      }
    }
  }
  return false;
}

import { distance } from 'fastest-levenshtein';
import invariant from '../util/invariant';

import type { AssertionParams, GradingResult } from '../types/index';

export function handleLevenshtein({
  assertion,
  renderedValue,
  outputString,
  inverse,
}: AssertionParams): GradingResult {
  invariant(
    typeof renderedValue === 'string',
    '"levenshtein" assertion type must have a string value',
  );
  const threshold = assertion.threshold ?? 5;
  invariant(
    typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= 0,
    '"levenshtein" assertion threshold must be a finite, non-negative number',
  );
  const levDistance = distance(outputString, renderedValue);
  const pass = levDistance <= threshold !== inverse;
  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass
      ? 'Assertion passed'
      : `Levenshtein distance ${levDistance} is ${
          inverse ? 'less than or equal to' : 'greater than'
        } threshold ${threshold}`,
    assertion,
  };
}

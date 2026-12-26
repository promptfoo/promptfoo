import { normalizeFinishReason } from '../util/finishReason';

import type { AssertionParams, GradingResult } from '../types/index';

export function handleFinishReason({
  assertion,
  inverse = false,
  renderedValue,
  providerResponse,
}: AssertionParams): GradingResult {
  const value = renderedValue ?? assertion.value;
  if (typeof value !== 'string') {
    throw new Error('Invariant failed: "finish-reason" assertion type must have a string value');
  }

  // Preserve the old missing-value check for custom providers that return false or 0.
  // Other non-strings must still error before a negated assertion can pass.
  const finishReason: unknown = providerResponse.finishReason || undefined;
  if (finishReason !== undefined && typeof finishReason !== 'string') {
    throw new TypeError('Provider finishReason must be a string');
  }

  const actual = normalizeFinishReason(finishReason);
  const matches = actual !== undefined && actual === normalizeFinishReason(value);
  const pass = matches !== inverse;

  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass
      ? 'Assertion passed'
      : actual === undefined
        ? 'Provider did not supply stop/finish reason'
        : `Expected finish reason ${inverse ? 'not ' : ''}"${value}" but got "${finishReason}"`,
    assertion,
  };
}

import invariant from '../util/invariant';

import type { AssertionParams, GradingResult } from '../types/index';

function checkBoundary(
  { assertion, renderedValue, outputString, inverse }: AssertionParams,
  boundary: 'start' | 'end',
): GradingResult {
  const value =
    boundary === 'start' && Number.isFinite(renderedValue) ? String(renderedValue) : renderedValue;
  invariant(
    typeof value === 'string' && value.length > 0,
    boundary === 'start'
      ? '"starts-with" assertion type must have a non-empty string or finite number value'
      : '"ends-with" assertion type must have a string value',
  );
  const matches =
    boundary === 'start' ? outputString.startsWith(value) : outputString.endsWith(value);
  const pass = matches !== inverse;
  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass
      ? 'Assertion passed'
      : `Expected output to ${inverse ? 'not ' : ''}${boundary} with "${renderedValue}"`,
    assertion,
  };
}

export const handleStartsWith = (params: AssertionParams) => checkBoundary(params, 'start');
export const handleEndsWith = (params: AssertionParams) => checkBoundary(params, 'end');

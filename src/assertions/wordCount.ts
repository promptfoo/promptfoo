import invariant from '../util/invariant';

import type { AssertionParams, GradingResult } from '../types/index';

/**
 * Handles word-count assertion
 *
 * Supports the following formats:
 * 1. Exact count: value: 50
 * 2. Range: value: { min: 20, max: 50 }
 * 3. Min only: value: { min: 10 }
 * 4. Max only: value: { max: 100 }
 */
export const handleWordCount = ({
  assertion,
  renderedValue,
  valueFromScript,
  outputString,
  inverse,
}: AssertionParams): GradingResult => {
  const value = valueFromScript ?? renderedValue;

  invariant(value != null, '"word-count" assertion must have a value');

  /**
   * Counts whitespace-delimited words, excluding empty strings.
   */
  const wordCount = outputString.trim().match(/\S+/g)?.length ?? 0;

  let pass: boolean;
  let reason = 'Assertion passed';

  // Handle object format: { min: X, max: Y }
  if (typeof value === 'object' && !Array.isArray(value)) {
    const { min, max } = value as { min?: number; max?: number };

    invariant(
      min !== undefined || max !== undefined,
      '"word-count" assertion object must have "min" and/or "max" properties',
    );
    invariant(
      (min === undefined || Number.isFinite(min)) && (max === undefined || Number.isFinite(max)),
      '"word-count" assertion min/max must be finite numbers',
    );

    if (min !== undefined && max !== undefined) {
      invariant(
        min <= max,
        `"word-count" assertion: min (${min}) must be less than or equal to max (${max})`,
      );
      // Range check
      const basePass = wordCount >= min && wordCount <= max;
      pass = inverse ? !basePass : basePass;
      if (!pass) {
        reason = inverse
          ? `Expected word count to not be between ${min} and ${max}, but got ${wordCount}`
          : `Word count ${wordCount} is not between ${min} and ${max}`;
      }
    } else if (min === undefined) {
      // Max only
      const basePass = wordCount <= max!;
      pass = inverse ? !basePass : basePass;
      if (!pass) {
        reason = inverse
          ? `Expected word count to be greater than ${max}, but got ${wordCount}`
          : `Word count ${wordCount} is greater than maximum ${max}`;
      }
    } else {
      // Min only
      const basePass = wordCount >= min;
      pass = inverse ? !basePass : basePass;
      if (!pass) {
        reason = inverse
          ? `Expected word count to be less than ${min}, but got ${wordCount}`
          : `Word count ${wordCount} is less than minimum ${min}`;
      }
    }
  } else {
    // Handle number format: exact count. Number('') is 0, so a blank template variable
    // would otherwise expect zero words instead of reporting the missing value.
    const expectedCount =
      typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')
        ? Number(value)
        : Number.NaN;
    invariant(
      Number.isFinite(expectedCount),
      '"word-count" assertion value must be a number or an object with min/max properties',
    );

    const basePass = wordCount === expectedCount;
    pass = inverse ? !basePass : basePass;
    if (!pass) {
      reason = inverse
        ? `Expected word count to not equal ${expectedCount}, but got ${wordCount}`
        : `Word count ${wordCount} does not equal expected ${expectedCount}`;
    }
  }

  return {
    pass,
    score: pass ? 1 : 0,
    reason,
    assertion,
  };
};

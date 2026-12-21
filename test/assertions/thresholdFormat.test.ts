import { describe, expect, it } from 'vitest';
import { formatAgainstThreshold } from '../../src/assertions/thresholdFormat';

const fixed = (value: number, digits: number) => value.toFixed(digits);

describe('formatAgainstThreshold', () => {
  it.each([
    // Reads clearly already: keep the default precision.
    [0.4, 0.5, '0.40'],
    [0.75, 0.75, '0.75'],
    // Rounds onto the threshold.
    [0.746, 0.75, '0.746'],
    [0.7501, 0.75, '0.7501'],
    // Rounds across a threshold with more digits than the default precision.
    [0.749, 0.7491, '0.749'],
    [0.754, 0.753, '0.754'],
    // Floating-point noise around the threshold counts as the threshold.
    [0.1 * 3 * 2.5, 0.75, '0.75'],
    [Number.NaN, 0.5, 'NaN'],
  ])('formats %s against %s as %s', (value, threshold, expected) => {
    expect(formatAgainstThreshold(value, threshold, fixed, 2)).toBe(expected);
  });
});

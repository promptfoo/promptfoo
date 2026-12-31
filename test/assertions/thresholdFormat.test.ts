import { describe, expect, it } from 'vitest';
import { formatAgainstThreshold } from '../../src/assertions/thresholdFormat';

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
    [100000000000000.12, 100000000000000.12, '100000000000000.12'],
    [2e-20, 1e-20, '2e-20'],
    [Number.NaN, 0.5, 'NaN'],
  ])('formats %s against %s as %s', (value, threshold, expected) => {
    expect(formatAgainstThreshold(value, threshold, 'toFixed')).toBe(expected);
  });

  it('compares exactly, so a value just past a precise threshold stays past it', () => {
    const text = formatAgainstThreshold(0.0020512345678912, 0.00205123456789119, 'toPrecision');
    expect(Number(text)).toBeGreaterThan(0.00205123456789119);
  });

  it('preserves a sub-epsilon difference for fixed decimals too', () => {
    const value = 0.1 * 3 * 2.5;
    expect(formatAgainstThreshold(value, 0.75, 'toFixed')).toBe(String(value));
  });
});

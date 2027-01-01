import { expect, it } from 'vitest';
import { formatDuration } from '../../src/util/formatDuration';

it.each([
  [0, '0s'],
  [59.9, '59s'],
  [60, '1m 0s'],
  [65, '1m 5s'],
  [3599, '59m 59s'],
  [3600, '1h 0m 0s'],
  [90062, '25h 1m 2s'],
] as const)('formats %s seconds as %s', (seconds, expected) => {
  expect(formatDuration(seconds)).toBe(expected);
});

it.each([NaN, Infinity, -0.1])('displays %s as zero', (seconds) => {
  expect(formatDuration(seconds)).toBe('0s');
});

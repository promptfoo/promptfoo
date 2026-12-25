import { expect, it } from 'vitest';
import { formatDataGridDate, formatDuration, isValidDuration } from './date';

it('accepts zero and fractional durations and rejects coerced values', () => {
  expect(isValidDuration(0)).toBe(true);
  expect(isValidDuration(0.5)).toBe(true);
  expect(isValidDuration('1000')).toBe(false);
  expect(isValidDuration(null)).toBe(false);
});

it.each([NaN, Infinity, -1])('rejects the invalid duration %s', (ms) => {
  expect(isValidDuration(ms)).toBe(false);
  expect(formatDuration(ms)).toBeNull();
});

it.each([
  [0, '0ms'],
  [500.4, '500ms'],
  [500.6, '501ms'],
  [999, '999ms'],
  [1000, '1.0s'],
  [1500, '1.5s'],
  [59999, '60.0s'],
  [60000, '1m'],
  [119500, '2m'],
  [125000, '2m 5s'],
  [3600000, '1h'],
  [3661000, '1h 1m'],
  [7200000, '2h'],
] as const)('formats %s milliseconds as %s', (ms, text) => {
  expect(formatDuration(ms)).toBe(text);
});

it('formats an ISO date, Date or timestamp in the local timezone', () => {
  const localTime = new Date(2024, 0, 15, 10, 30);
  for (const date of [localTime.toISOString(), localTime, localTime.getTime()]) {
    const formatted = formatDataGridDate(date);
    expect(formatted).toContain('January 15, 2024');
    expect(formatted).toContain('10:30');
  }
});

it('formats a zero timestamp like the equivalent Date', () => {
  const epoch = formatDataGridDate(new Date(0));
  expect(epoch).not.toBe('');
  expect(formatDataGridDate(0)).toBe(epoch);
});

it('leaves absent or invalid dates blank', () => {
  expect(formatDataGridDate(null)).toBe('');
  expect(formatDataGridDate(undefined)).toBe('');
  expect(formatDataGridDate('')).toBe('');
  expect(formatDataGridDate('invalid')).toBe('');
});

import { expect, it } from 'vitest';
import { ellipsize } from '../../src/util/text';

it('reserves space for the ellipsis only when the text exceeds the limit', () => {
  expect(ellipsize('hello', 5)).toBe('hello');
  expect(ellipsize('hello', 10)).toBe('hello');
  expect(ellipsize('hello world', 8)).toBe('hello...');
});

it('keeps output within the limit when three dots barely fit or would overflow', () => {
  expect(ellipsize('hello', 4)).toBe('h...');
  expect(ellipsize('hello', 3)).toBe('...');
  expect(ellipsize('hello', 2)).toBe('he');
  expect(ellipsize('hello', 0)).toBe('');
  expect(ellipsize('hello', -1)).toBe('');
});

it('does not split emoji surrogate pairs at truncation boundaries', () => {
  expect(ellipsize('😀hello', 1)).toBe('');
  expect(ellipsize('😀hello', 2)).toBe('😀');
  expect(ellipsize('😀hello', 4)).toBe('...');
  expect(ellipsize('😀hello', 5)).toBe('😀...');
  expect(ellipsize('A😀BCDE', 5)).toBe('A...');
  expect(ellipsize('A😀BCDE', 5.5)).toBe('A...');
  expect(ellipsize('A😀BCDE', 6)).toBe('A😀...');
});

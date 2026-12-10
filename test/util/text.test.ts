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

it('keeps surrogate pairs intact when adding an ellipsis', () => {
  expect(ellipsize('abcd😀long', 8)).toBe('abcd...');
  expect(ellipsize('A😀BCDE', 5.5)).toBe('A...');
  expect(ellipsize('abcd😀long', 9)).toBe('abcd😀...');
});

it('keeps surrogate pairs intact when there is no room for an ellipsis', () => {
  expect(ellipsize('a😀bc', 2)).toBe('a');
});

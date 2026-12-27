import { expect, it } from 'vitest';
import { operatorFilterFn } from './data-table-filter';

function matches(cell: unknown, filter: unknown) {
  const row = { getValue: (id: string) => (id === 'name' ? cell : undefined) };
  return operatorFilterFn(row, 'name', filter);
}

it.each([
  ['contains', 'BETA', 'delta'],
  ['startsWith', 'ALPHA', 'beta'],
  ['endsWith', 'GAMMA', 'beta'],
  ['equals', 'ALPHA-BETA-gamma', 'beta'],
  ['notEquals', 'beta', 'ALPHA-BETA-gamma'],
  ['isAny', ['other', 'alpha-BETA-gamma'], ['alpha', 'gamma']],
] as const)('compares text case-insensitively with %s', (operator, accepted, rejected) => {
  expect(matches('Alpha-beta-Gamma', { operator, value: accepted })).toBe(true);
  expect(matches('Alpha-beta-Gamma', { operator, value: rejected })).toBe(false);
});

it.each([
  ['gt', ['10']],
  ['gte', ['2', '10']],
  ['lt', ['1']],
  ['lte', ['1', '2']],
] as const)('compares numeric strings with %s', (operator, accepted) => {
  const values = ['1', '2', '10', 'unknown', '', '  ', null, undefined];
  expect(values.filter((cell) => matches(cell, { operator, value: '2' }))).toEqual(accepted);
});

it('treats numeric zero as an applied threshold', () => {
  expect(matches(1, { operator: 'gt', value: 0 })).toBe(true);
  expect(matches(0, { operator: 'gt', value: 0 })).toBe(false);
});

it('leaves rows visible when no filter value has been set', () => {
  expect(matches('a', null)).toBe(true);
  expect(matches('a', undefined)).toBe(true);
  expect(matches('a', { operator: 'equals', value: '' })).toBe(true);
  expect(matches('a', { operator: 'isAny', value: [] })).toBe(true);
});

it('treats a missing text cell as blank', () => {
  expect(matches(null, { operator: 'contains', value: 'null' })).toBe(false);
  expect(matches(undefined, { operator: 'equals', value: 'undefined' })).toBe(false);
});

import { expect, it } from 'vitest';
import { getMissingAssertionVariables } from './assertionPrerequisites';

const context = { type: 'context-faithfulness' };

it.each([
  'context-faithfulness',
  'context-relevance',
  'not-context-faithfulness',
  'not-context-relevance',
])('requires query and context for %s', (type) => {
  expect(getMissingAssertionVariables([{ type }], {})).toEqual(['query', 'context']);
});

it('requires context if any assertion, including one in a set, lacks a usable transform', () => {
  const transformed = { ...context, contextTransform: 'output.context' };
  const blank = { type: 'assert-set', assert: [{ ...context, contextTransform: '  ' }] };
  expect(getMissingAssertionVariables([transformed], {})).toEqual(['query']);
  expect(getMissingAssertionVariables([transformed, blank], {})).toEqual(['query', 'context']);
});

it('ignores unrelated assertions and defers external variables', () => {
  expect(getMissingAssertionVariables(undefined, {})).toEqual([]);
  expect(getMissingAssertionVariables([{ type: 'contains', value: 'x' }], {})).toEqual([]);
  expect(getMissingAssertionVariables([context], {}, true)).toEqual([]);
});

it('requires usable text throughout each variable array', () => {
  expect(getMissingAssertionVariables([context], { query: ['a', 'b'], context: 'c' })).toEqual([]);
  expect(getMissingAssertionVariables([context], { query: 'q', context: ['  '] })).toEqual([
    'context',
  ]);
  for (const query of ['  ', 123, {}, [], ['a', 2]]) {
    expect(getMissingAssertionVariables([context], { query, context: 'c' })).toEqual(['query']);
  }
});

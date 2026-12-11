import { expect, it } from 'vitest';
import { formatToolsAsJSDocs } from './discovery';

it('describes discovered tools in order, including typed parameters and parameterless tools', () => {
  const tools = [
    {
      name: 'search',
      description: 'Find matching documents.',
      arguments: [
        { name: 'query', type: 'string', description: 'Search terms.' },
        { name: 'limit', type: 'number', description: 'Maximum hits.' },
      ],
    },
    null,
    { name: 'list', description: 'List all documents.' },
  ];

  expect(formatToolsAsJSDocs(tools)).toBe(`/**
 * Find matching documents.
 * @param {string} query - Search terms.
 * @param {number} limit - Maximum hits.
 */
search(query: string, limit: number)

/**
 * List all documents.
 */
list()`);
});

it('omits tool documentation when discovery returns no list', () => {
  expect(formatToolsAsJSDocs(undefined)).toBe('');
  // @ts-expect-error malformed discovery result
  expect(formatToolsAsJSDocs('not a list')).toBe('');
});

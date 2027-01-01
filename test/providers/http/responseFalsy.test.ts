import { describe, expect, it } from 'vitest';
import { call, provider, rawGet, reply } from './setup';

const responseCases = [
  { name: 'false', body: 'false', json: false },
  { name: 'zero', body: '0', json: 0 },
  { name: 'empty JSON string', body: '""', json: '' },
  { name: 'null', body: 'null', json: null },
  { name: 'object', body: '{"answer":false}', json: { answer: false } },
  { name: 'invalid JSON', body: 'not JSON', json: null },
  { name: 'empty response body', body: '', json: null },
];

const parsers = [
  { name: 'expression', transformResponse: 'JSON.stringify({ json, text })' },
  {
    name: 'arrow function string',
    transformResponse: '(json, text) => JSON.stringify({ json, text })',
  },
  {
    name: 'function',
    transformResponse: (json: unknown, text: string) => JSON.stringify({ json, text }),
  },
];

describe.each([
  ['structured', { method: 'GET' }],
  ['raw', rawGet],
] as const)('%s HTTP response transform inputs', (_, config) => {
  describe.each(parsers)('$name parser', ({ transformResponse }) => {
    it.each(responseCases)('preserves $name and the raw body', async ({ body, json }) => {
      reply(body);
      const result = await call(provider({ ...config, transformResponse }));
      expect(result.error).toBeUndefined();
      expect(result.output).toBe(JSON.stringify({ json, text: body }));
      expect(fetch).toHaveBeenCalledOnce();
    });
  });
});

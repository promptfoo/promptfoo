import { describe, expect, it } from 'vitest';
import { OpenAiResponsesProvider } from '../../../../src/providers/openai/responses';

import type { OpenAiResponsesConfig } from '../../../../src/providers/openai/config';

async function text(response_format?: OpenAiResponsesConfig['response_format']) {
  const { body } = await new OpenAiResponsesProvider('gpt-4.1', {
    config: { response_format },
  }).getOpenAiBody('Return JSON');
  return body.text;
}

describe('Responses text format', () => {
  it.each([undefined, 'text', 'json_object'] as const)(
    'encodes %s as text.format',
    async (type) => {
      expect(await text(type && { type })).toEqual({ format: { type: type ?? 'text' } });
    },
  );

  const schema = { type: 'object', properties: { score: { type: 'number' } } };
  it.each([
    [{ schema }, 'response_schema'],
    [{ name: 'scorecard', schema }, 'scorecard'],
    [{ json_schema: { name: 'report', schema } }, 'report'],
  ] as const)('flattens schema %j into a named strict Responses format', async (fields, name) => {
    expect(await text({ type: 'json_schema', ...fields })).toEqual({
      format: { type: 'json_schema', name, schema, strict: true },
    });
  });
});

it.each([
  [false, undefined, false],
  [false, true, true],
  [true, false, false],
  [false, null, false],
] as const)('uses flat strict %j unless nested strict is %j', async (strict, nested, expected) => {
  const schema = { type: 'object' };
  const fields =
    nested === undefined ? { schema } : { json_schema: { name: 'x', schema, strict: nested } };
  expect(await text({ type: 'json_schema', strict, ...fields })).toMatchObject({
    format: { strict: expected },
  });
});

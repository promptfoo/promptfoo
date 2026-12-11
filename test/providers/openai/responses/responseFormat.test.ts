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

  it.each(['{{ schema }}', '{{ schema | dump | safe }}'])(
    'keeps the inserted Responses schema literal for %s',
    async (template) => {
      const schema = {
        type: 'object',
        properties: {
          answer: {
            type: 'string',
            description: 'Return {{literal}} exactly',
            enum: ['{{literal}}'],
          },
        },
      };
      const provider = new OpenAiResponsesProvider('gpt-4.1', {
        config: {
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'report', schema: template as unknown as typeof schema },
          },
        },
      });
      const { body } = await provider.getOpenAiBody('Return JSON', {
        vars: { schema, literal: 'wrong' },
        prompt: { raw: 'Return JSON', label: 'test' },
      });
      expect(body.text).toEqual({
        format: { type: 'json_schema', name: 'report', schema, strict: true },
      });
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

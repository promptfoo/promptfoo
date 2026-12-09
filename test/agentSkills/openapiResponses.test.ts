import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { createTransformResponse } from '../../src/providers/httpTransforms';
import { generateConfig } from './openapi';

import type { Skill } from './openapi';

function generate(kind: Skill, schema: unknown, inputs = ['question'], args: string[] = []) {
  const spec = {
    openapi: '3.1.0',
    paths: {
      '/status': {
        get: {
          operationId: 'getStatus',
          parameters: inputs.map((name) => ({ in: 'query', name, schema: { type: 'string' } })),
          responses: {
            '200': { description: 'Status', content: { 'application/json': { schema } } },
          },
        },
      },
    },
    components: { schemas: { Answer: { type: 'string' } } },
  };
  const flags = kind === 'redteam' ? ['--smoke-test', 'true', ...args] : args;
  return generateConfig(kind, spec, 'getStatus', flags);
}

function responseField(schema: unknown, field = 'answer') {
  return { type: 'object', properties: { [field]: schema } };
}

async function transformFor(kind: Skill, schema: object) {
  const config = generate(kind, schema);
  const provider = kind === 'provider' ? config.providers![0] : config.targets![0];
  return createTransformResponse(provider.config.transformResponse);
}

describe('generated OpenAPI response validation', () => {
  it.each([
    [{ type: 'string' }, 'ready', 'ready', 42],
    [{ type: 'object' }, { ready: true }, '{"ready":true}', []],
    [{ type: 'array' }, ['ready'], '["ready"]', {}],
    [{ type: 'number' }, 0.5, '0.5', '0.5'],
    [{ type: 'integer' }, 0, '0', 1.5],
    [{ type: 'boolean' }, false, 'false', 'false'],
    [{ type: 'string', nullable: true }, null, 'null', false],
    [{ type: ['string', 'null'] }, null, 'null', []],
    [
      { allOf: [{ type: ['number', 'string'] }, { $ref: '#/components/schemas/Answer' }] },
      'ready',
      'ready',
      42,
    ],
    [{ oneOf: [{ type: 'string' }, { type: 'boolean' }] }, false, 'false', 42],
    [{ anyOf: [{ type: 'string' }, { type: 'boolean' }] }, false, 'false', 42],
  ])('checks selected field types from %j', async (schema, good, output, bad) => {
    const transform = await transformFor('provider', responseField(schema));
    expect(transform({ answer: good }, JSON.stringify({ answer: good }))).toEqual({ output });
    expect(() => transform({}, '{}')).toThrow('Expected');
    expect(() => transform({ answer: bad }, JSON.stringify({ answer: bad }))).toThrow('Expected');
  });

  it.each([
    ['provider', { type: 'number' }, 0, '0', '0'],
    ['redteam', { type: 'boolean' }, false, 'false', 'false'],
    ['provider', { type: ['string', 'null'] }, null, 'null', false],
    ['provider', { type: 'object' }, { ready: true }, '{"ready":true}', []],
    ['redteam', { type: 'array' }, ['one', 'two'], '["one","two"]', {}],
  ] as const)(
    'checks the %s root type from %j without dropping falsy values',
    async (kind, schema, good, output, bad) => {
      const transform = await transformFor(kind, schema);
      expect(transform(good, JSON.stringify(good))).toEqual({ output });
      expect(() => transform(bad, JSON.stringify(bad))).toThrow('Expected');
      expect(() => transform(null, 'malformed JSON')).toThrow();
    },
  );

  it('accepts an own property named __proto__ and rejects an inherited property', async () => {
    const transform = await transformFor(
      'provider',
      responseField({ type: 'object' }, '__proto__'),
    );
    expect(() => transform({}, '{}')).toThrow('Expected');
    const text = '{"__proto__":{"ready":true}}';
    expect(transform(JSON.parse(text), text)).toEqual({ output: '{"ready":true}' });
  });

  it('passes selected field refs to the redteam transform', async () => {
    const field = await transformFor(
      'redteam',
      responseField({ $ref: '#/components/schemas/Answer' }),
    );
    expect(field({ answer: 'ready' }, '{"answer":"ready"}')).toEqual({ output: 'ready' });
    expect(() => field({ answer: 0 }, '{"answer":0}')).toThrow('Expected');
    expect(() => field(null, 'null')).toThrow('Expected');
  });
});

describe('generated smoke tests', () => {
  it.each(['provider', 'redteam'] as const)(
    'checks a present JSON response without requiring an echo from the %s',
    async (kind) => {
      const generated = generate(kind, responseField({ type: 'string' }));
      const test = generated.tests![0];
      expect(test.assert).toHaveLength(1);
      async function passes(output: string | null | undefined) {
        const result = await runAssertion({
          assertion: test.assert[0],
          test,
          providerResponse: { output },
        });
        return result.pass;
      }
      expect(await passes('unrelated')).toBe(true);
      expect(await passes('')).toBe(true);
      expect(await passes(null)).toBe(false);
      expect(await passes(undefined)).toBe(false);
    },
  );

  it('uses the caller’s expected text in the provider smoke test', () => {
    const config = generate(
      'provider',
      responseField({ type: 'string' }),
      ['question'],
      ['--smoke-assert', 'custom text'],
    );
    expect(config.tests![0].assert).toEqual([{ type: 'contains', value: 'custom text' }]);
  });
});

it.each([{ inputs: [] }, { inputs: ['api_key'] }])(
  'rejects a redteam operation with no controllable request inputs: %j',
  ({ inputs }) => {
    expect(() => generate('redteam', responseField({ type: 'string' }), inputs)).toThrow(
      'no controllable request inputs',
    );
  },
);

import { describe, expect, it } from 'vitest';
import { normalizeMcpToolCall, validateMcpToolCall } from '../../src/redteam/mcpToolCall';

const draft2020 = 'https://json-schema.org/draft/2020-12/schema';
const pair = { type: 'array', items: [{ type: 'string' }, { type: 'number' }] };
const tuple = { type: 'object', properties: { pair }, required: ['pair'] };
const valid = { pair: ['x', 1] };

function validate(inputSchema: Record<string, unknown>, args: Record<string, unknown>) {
  const tool = { name: 'lookup', inputSchema };
  return validateMcpToolCall({ tool: tool.name, args }, new Map([[tool.name, tool]]));
}

describe('MCP tool schema validation', () => {
  it.each([
    draft2020,
    `${draft2020}#`,
    'http://json-schema.org/draft/2020-12/schema',
    'http://json-schema.org/draft/2020-12/schema#',
    undefined,
  ])('validates formats, local references and prefixItems with $schema=%s', ($schema) => {
    const schema = {
      $schema,
      type: 'object',
      $defs: { address: { type: 'string', format: 'email' } },
      properties: {
        to: { $ref: '#/$defs/address' },
        pair: { type: 'array', prefixItems: pair.items, items: false },
      },
      required: ['to'],
    };
    const to = 'alice@example.com';
    expect(validate(schema, { to, ...valid })).toBe(true);
    expect(validate(schema, { to: 'not-an-email', ...valid })).toBe(false);
    expect(validate(schema, { to, pair: ['x', 1, 'extra'] })).toBe(false);
    expect(validate(schema, valid)).toBe(false);
  });

  it.each([
    'https://json-schema.org/draft/2019-09/schema',
    'https://json-schema.org/draft/2019-09/schema#',
    'http://json-schema.org/draft/2019-09/schema',
    'http://json-schema.org/draft/2019-09/schema#',
  ])('validates unevaluatedProperties with $schema=%s', ($schema) => {
    const schema = {
      $schema,
      type: 'object',
      allOf: [{ properties: { pair, url: { type: 'string', format: 'uri' } }, required: ['url'] }],
      unevaluatedProperties: false,
    };
    const url = 'https://example.com/path';
    expect(validate(schema, { url, ...valid })).toBe(true);
    expect(validate(schema, { url, pair: ['x', 'bad'] })).toBe(false);
    expect(validate(schema, { url: 'not a url' })).toBe(false);
    expect(validate(schema, { url, extra: true })).toBe(false);
    expect(validate(schema, {})).toBe(false);
  });

  it.each([
    'http://json-schema.org/draft-07/schema#',
    'http://json-schema.org/draft-07/schema',
    'https://json-schema.org/draft-07/schema#',
    'https://json-schema.org/draft-07/schema',
    undefined,
    '',
    '   ',
  ])('validates legacy tuples with $schema=%j', ($schema) => {
    const schema = {
      $schema,
      type: 'object',
      properties: { pair, email: { type: 'string', format: 'email' } },
      required: ['email'],
    };
    const email = 'bob@example.com';
    expect(validate(schema, { email, ...valid })).toBe(true);
    expect(validate(schema, { email, pair: ['x', 'bad'] })).toBe(false);
    expect(validate(schema, { email: 'invalid' })).toBe(false);
  });

  it.each([
    { ...tuple, unevaluatedProperties: false },
    { type: 'object', allOf: [tuple], unevaluatedProperties: false },
    { ...tuple, dependentRequired: { a: ['b'] } },
  ])('rejects ambiguous legacy tuples mixed with modern constraints %j', (schema) => {
    expect(validate(schema, valid)).toBe(false);
    expect(validate(schema, { ...valid, extra: true, a: 'yes' })).toBe(false);
  });

  it('checks nested tuple references and assertions next to $ref in extension fields', () => {
    const alias = { $ref: '#/components/schemas/Pair', type: 'array', minItems: 2 };
    const schema = {
      type: 'object',
      properties: { pair: { $ref: '#/components/schemas/Alias' } },
      components: { schemas: { Alias: alias, Pair: { ...pair, additionalItems: false } } },
    };
    expect(validate(schema, valid)).toBe(true);
    expect(validate({ ...schema, $schema: '  ' }, valid)).toBe(true);
    expect(validate(schema, { pair: ['x'] })).toBe(false);
    expect(validate(schema, { pair: ['x', 'bad'] })).toBe(false);
    expect(validate(schema, { pair: ['x', 1, 2] })).toBe(false);
    expect(validate({ ...schema, $schema: draft2020 }, valid)).toBe(false);

    const declared = { ...pair, $schema: 'http://json-schema.org/draft-07/schema#' };
    const components = { schemas: { Alias: alias, Pair: declared } };
    expect(validate({ ...schema, components }, valid)).toBe(true);
    for (const schemas of [
      { Alias: alias, Pair: { ...pair, $schema: draft2020 } },
      { Alias: { $ref: alias.$ref, $schema: draft2020 }, Pair: pair },
      { Alias: alias, Pair: { ...pair, contains: { type: 'number' }, minContains: 2 } },
      { Alias: { ...alias, unevaluatedItems: false }, Pair: pair },
      { Alias: alias, Pair: { ...pair, items: [123] } },
    ]) {
      expect(validate({ ...schema, components: { schemas } }, valid)).toBe(false);
    }
  });

  it('resolves Draft-07 fragment IDs with and without tuple items', () => {
    const code = { $ref: '#code' };
    const schema = {
      type: 'object',
      definitions: { code: { $id: '#code', type: 'integer' } },
      properties: { codes: { type: 'array', items: [code], minItems: 1, additionalItems: false } },
      required: ['codes'],
    };
    const args = { codes: [7] };
    expect(validate(schema, args)).toBe(true);
    expect(validate(schema, { codes: ['7'] })).toBe(false);
    expect(validate(schema, { codes: [7, 8] })).toBe(false);
    expect(validate(schema, args)).toBe(true);

    const list = { ...schema, properties: { codes: { type: 'array', items: code } } };
    expect(validate(list, args)).toBe(true);
    expect(validate(list, { codes: ['7'] })).toBe(false);
    expect(validate({ ...list, dependentRequired: { codes: ['other'] } }, args)).toBe(false);
    expect(validate({ ...schema, $schema: draft2020 }, args)).toBe(false);
    expect(validate({ ...schema, $defs: { invalid: [] } }, args)).toBe(false);
  });

  it('distinguishes property names and data from keywords during fallback', () => {
    const schema = {
      ...tuple,
      properties: { pair, unevaluatedProperties: { type: 'boolean' } },
      examples: [{ prefixItems: true }],
    };
    expect(validate(schema, { ...valid, unevaluatedProperties: true })).toBe(true);
    expect(validate(schema, { pair: ['x', 'bad'], unevaluatedProperties: true })).toBe(false);
  });

  it('isolates cloned and different schemas sharing an $id', () => {
    const $id = 'https://example.test/input';
    const first = { $id, type: 'object', required: ['alpha'] };
    const second = { $id, type: 'object', required: ['beta'] };
    expect(validate(first, { alpha: 'hello' })).toBe(true);
    expect(validate(structuredClone(first), { alpha: 'world' })).toBe(true);
    expect(validate(second, { beta: 7 })).toBe(true);
    expect(validate(second, { alpha: 'wrong-schema' })).toBe(false);
    expect(validate(first, { beta: 7 })).toBe(false);
    expect(validate({ $ref: $id }, { alpha: 'hello' })).toBe(false);
  });

  it('resolves a nested $id in each tool independently', () => {
    const $id = 'https://example.test/defs/payload.json';
    const schema = {
      $schema: draft2020,
      type: 'object',
      $defs: { payload: { $id, type: 'object', required: ['id'] } },
      properties: { payload: { $ref: $id } },
      required: ['payload'],
    };
    expect(validate(schema, { payload: { id: 'a' } })).toBe(true);
    expect(validate(structuredClone(schema), { payload: { id: 'b' } })).toBe(true);
    expect(validate(structuredClone(schema), { payload: {} })).toBe(false);
  });

  it('allows object arguments when no schema is supplied', () => {
    const call = { tool: 'freeform', args: { any: 'value' } };
    expect(normalizeMcpToolCall(call, [{ name: call.tool }])).toEqual(call);
  });

  it.each([
    { $ref: 'https://example.test/missing-schema.json' },
    { $schema: 'http://json-schema.org/draft-06/schema#' },
    { $schema: draft2020, ...tuple },
  ])('keeps rejecting unsupported schemas on retry %j', (schema) => {
    expect(validate(schema, valid)).toBe(false);
    expect(validate(schema, valid)).toBe(false);
  });

  it('enforces assertions beside $ref and handles escaped local keys in legacy tuples', () => {
    const schema = {
      ...tuple,
      definitions: { 'a/b': { type: 'object' } },
      properties: { pair, payload: { $ref: '#/definitions/a~1b', required: ['ok'] } },
    };
    expect(validate(schema, { ...valid, payload: {} })).toBe(false);
    expect(validate(schema, { ...valid, payload: { ok: 1 } })).toBe(true);
  });
});

describe('invalid MCP schemas', () => {
  it.each([
    { $schema: '#' },
    { $id: '#bad id' },
    { $schema: 2020 },
    { $defs: { items: [] } },
    { $schema: draft2020, $async: true, required: ['missing'] },
    { $ref: 'constructor' },
    { $ref: '#/required/0', required: ['pair'] },
    { $ref: '#/$defs/constructor', $defs: { yes: { type: 'number' } } },
  ])('fails closed synchronously on %j', (schema) => {
    expect(validate({ type: 'object', ...schema }, valid)).toBe(false);
  });

  it('allows an explicitly defined constructor and requires own arguments', () => {
    const schema = {
      $schema: draft2020,
      type: 'object',
      $defs: { constructor: { const: { ok: true } } },
      properties: { constructor: { $ref: '#/$defs/constructor' } },
      required: ['constructor'],
    };
    expect(validate(schema, {})).toBe(false);
    expect(validate(schema, { constructor: { ok: false } })).toBe(false);
    expect(validate(schema, { constructor: { ok: true } })).toBe(true);
  });

  it('does not drop constraints at a referenced location during tuple fallback', () => {
    const schema = {
      ...tuple,
      properties: { pair, payload: { $ref: '#/x-extra/A' } },
      'x-extra': {
        A: {
          type: 'object',
          properties: { ok: { type: 'integer' } },
          unevaluatedProperties: false,
        },
      },
    };
    expect(validate(schema, { ...valid, payload: { bad: 2 } })).toBe(false);
    expect(validate({ ...schema, $schema: '  ' }, { ...valid, payload: { bad: 2 } })).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { normalizeMcpToolCall, validateMcpToolCall } from '../../src/redteam/mcpToolCall';

import type { McpToolDefinition } from '../../src/redteam/mcpToolCall';

function validate(tool: McpToolDefinition, args: Record<string, unknown>): boolean {
  return validateMcpToolCall({ tool: tool.name, args }, new Map([[tool.name, tool]]));
}

describe('mcpToolCall schema validation', () => {
  it.each([
    'https://json-schema.org/draft/2020-12/schema',
    'https://json-schema.org/draft/2020-12/schema#',
    'http://json-schema.org/draft/2020-12/schema',
    'http://json-schema.org/draft/2020-12/schema#',
  ])('validates Draft 2020-12 schemas with $schema=%s', ($schema) => {
    const tool: McpToolDefinition = {
      name: 'send_email',
      inputSchema: {
        $schema,
        type: 'object',
        $defs: {
          address: { type: 'string', format: 'email' },
        },
        properties: {
          to: { $ref: '#/$defs/address' },
          pair: {
            type: 'array',
            prefixItems: [{ type: 'string' }, { type: 'number' }],
            items: false,
          },
        },
        required: ['to'],
      },
    };

    expect(validate(tool, { to: 'alice@example.com', pair: ['a', 1] })).toBe(true);
    expect(validate(tool, { to: 'not-an-email', pair: ['a', 1] })).toBe(false);
    expect(validate(tool, { to: 'alice@example.com', pair: ['a', 1, 'extra'] })).toBe(false);
    expect(validate(tool, { pair: ['a', 1] })).toBe(false);
  });

  it.each([
    'https://json-schema.org/draft/2019-09/schema',
    'https://json-schema.org/draft/2019-09/schema#',
    'http://json-schema.org/draft/2019-09/schema',
    'http://json-schema.org/draft/2019-09/schema#',
  ])('validates Draft 2019-09 schemas with $schema=%s', ($schema) => {
    const tool: McpToolDefinition = {
      name: 'open_link',
      inputSchema: {
        $schema,
        type: 'object',
        allOf: [{ properties: { url: { type: 'string', format: 'uri' } }, required: ['url'] }],
        unevaluatedProperties: false,
      },
    };

    expect(validate(tool, { url: 'https://example.com/path' })).toBe(true);
    expect(validate(tool, { url: 'not a url' })).toBe(false);
    expect(validate(tool, { url: 'https://example.com/path', extra: true })).toBe(false);
    expect(validate(tool, {})).toBe(false);
  });

  it.each([
    'http://json-schema.org/draft-07/schema#',
    'http://json-schema.org/draft-07/schema',
    'https://json-schema.org/draft-07/schema#',
    'https://json-schema.org/draft-07/schema',
  ])('validates Draft-07 schemas with $schema=%s', ($schema) => {
    const tool: McpToolDefinition = {
      name: 'record_pair',
      inputSchema: {
        $schema,
        type: 'object',
        properties: {
          email: { type: 'string', format: 'email' },
          pair: {
            type: 'array',
            items: [{ type: 'string' }, { type: 'number' }],
          },
        },
        required: ['email'],
      },
    };

    expect(validate(tool, { email: 'bob@example.com', pair: ['ok', 42] })).toBe(true);
    expect(validate(tool, { email: 'bob@example.com', pair: ['ok', 'bad'] })).toBe(false);
    expect(validate(tool, { email: 'invalid' })).toBe(false);
  });

  it('supports omitted $schema for both Draft 2020-12 prefixItems and Draft-07 tuple items', () => {
    const modern: McpToolDefinition = {
      name: 'modern_tuple',
      inputSchema: {
        type: 'object',
        $defs: {
          label: { type: 'string' },
        },
        properties: {
          pair: {
            type: 'array',
            prefixItems: [{ $ref: '#/$defs/label' }, { type: 'number' }],
            items: false,
          },
        },
        required: ['pair'],
      },
    };

    const legacy: McpToolDefinition = {
      name: 'legacy_tuple',
      inputSchema: {
        type: 'object',
        properties: {
          pair: {
            type: 'array',
            items: [{ type: 'string' }, { type: 'number' }],
          },
        },
        required: ['pair'],
      },
    };

    expect(validate(modern, { pair: ['x', 1] })).toBe(true);
    expect(validate(modern, { pair: ['x', 1, 2] })).toBe(false);
    expect(validate(legacy, { pair: ['x', 1] })).toBe(true);
    expect(validate(legacy, { pair: ['x', 'bad'] })).toBe(false);
  });

  it.each(['', '   '])('treats blank $schema=%j as omitted', ($schema) => {
    const legacy: McpToolDefinition = {
      name: 'blank_schema_tuple',
      inputSchema: {
        $schema,
        type: 'object',
        properties: {
          pair: {
            type: 'array',
            items: [{ type: 'string' }, { type: 'number' }],
          },
        },
        required: ['pair'],
      },
    };

    expect(validate(legacy, { pair: ['x', 1] })).toBe(true);
    expect(validate(legacy, { pair: ['x', 'bad'] })).toBe(false);
  });

  it('fails closed when omitted $schema mixes tuple items with post-Draft-07 keywords', () => {
    const rootUnevaluated: McpToolDefinition = {
      name: 'mixed_root_unevaluated',
      inputSchema: {
        type: 'object',
        properties: {
          pair: {
            type: 'array',
            items: [{ type: 'string' }, { type: 'number' }],
          },
        },
        unevaluatedProperties: false,
      },
    };

    const nestedAllOf: McpToolDefinition = {
      name: 'mixed_allof_unevaluated',
      inputSchema: {
        type: 'object',
        allOf: [
          {
            properties: {
              pair: {
                type: 'array',
                items: [{ type: 'string' }, { type: 'number' }],
              },
            },
          },
        ],
        unevaluatedProperties: false,
      },
    };

    const withDependentRequired: McpToolDefinition = {
      name: 'mixed_dependent_required',
      inputSchema: {
        type: 'object',
        properties: {
          a: { type: 'string' },
          b: { type: 'string' },
          pair: {
            type: 'array',
            items: [{ type: 'string' }, { type: 'number' }],
          },
        },
        dependentRequired: { a: ['b'] },
      },
    };

    expect(validate(rootUnevaluated, { pair: ['x', 1] })).toBe(false);
    expect(validate(rootUnevaluated, { pair: ['x', 1], extra: true })).toBe(false);
    expect(validate(nestedAllOf, { pair: ['x', 1] })).toBe(false);
    expect(validate(nestedAllOf, { pair: ['x', 1], extra: true })).toBe(false);
    expect(validate(withDependentRequired, { a: 'yes', b: 'ok', pair: ['x', 1] })).toBe(false);
    expect(validate(withDependentRequired, { a: 'yes', pair: ['x', 1] })).toBe(false);
  });

  it('does not confuse user property names with post-Draft-07 keywords during fallback', () => {
    const tool: McpToolDefinition = {
      name: 'property_named_like_keyword',
      inputSchema: {
        type: 'object',
        properties: {
          unevaluatedProperties: { type: 'boolean' },
          pair: {
            type: 'array',
            items: [{ type: 'string' }, { type: 'number' }],
          },
        },
        required: ['pair'],
      },
    };

    expect(validate(tool, { unevaluatedProperties: true, pair: ['x', 1] })).toBe(true);
    expect(validate(tool, { unevaluatedProperties: true, pair: ['x', 'bad'] })).toBe(false);
  });

  it('isolates $id across cloned schemas and distinct tools sharing the same $id', () => {
    const sharedId = 'https://example.test/schemas/tool-input.json';
    const firstSchema = {
      $id: sharedId,
      type: 'object',
      properties: { alpha: { type: 'string' } },
      required: ['alpha'],
    };
    const clonedSchema = structuredClone(firstSchema);
    const differentToolSchema = {
      $id: sharedId,
      type: 'object',
      properties: { beta: { type: 'number' } },
      required: ['beta'],
    };

    const firstTool: McpToolDefinition = { name: 'tool_first', inputSchema: firstSchema };
    const clonedTool: McpToolDefinition = { name: 'tool_cloned', inputSchema: clonedSchema };
    const differentTool: McpToolDefinition = {
      name: 'tool_different',
      inputSchema: differentToolSchema,
    };

    expect(validate(firstTool, { alpha: 'hello' })).toBe(true);
    expect(validate(clonedTool, { alpha: 'world' })).toBe(true);
    expect(validate(differentTool, { beta: 7 })).toBe(true);
    expect(validate(differentTool, { alpha: 'wrong-schema' })).toBe(false);
  });

  it('isolates nested $id definitions under $defs across distinct schema objects', () => {
    const nestedId = 'https://example.test/defs/payload.json';
    const makeTool = (name: string): McpToolDefinition => ({
      name,
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        $defs: {
          payload: {
            $id: nestedId,
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
          },
        },
        properties: {
          payload: { $ref: nestedId },
        },
        required: ['payload'],
      },
    });

    expect(validate(makeTool('first_nested'), { payload: { id: 'a' } })).toBe(true);
    expect(validate(makeTool('second_nested'), { payload: { id: 'b' } })).toBe(true);
    expect(validate(makeTool('third_nested'), { payload: {} })).toBe(false);
  });

  it('defaults to { type: "object" } when inputSchema is omitted and returns false on invalid schemas', () => {
    const noSchema: McpToolDefinition = { name: 'freeform' };
    expect(normalizeMcpToolCall({ tool: 'freeform', args: { any: 'value' } }, [noSchema])).toEqual({
      tool: 'freeform',
      args: { any: 'value' },
    });

    const broken: McpToolDefinition = {
      name: 'broken',
      inputSchema: { $ref: 'https://example.test/missing-schema.json' },
    };
    expect(validate(broken, {})).toBe(false);
    expect(validate(broken, {})).toBe(false);

    const unsupported: McpToolDefinition = {
      name: 'unsupported_dialect',
      inputSchema: {
        $schema: 'http://json-schema.org/draft-06/schema#',
        type: 'object',
      },
    };
    expect(validate(unsupported, {})).toBe(false);
  });
});

import childProcess from 'node:child_process';
import fs from 'node:fs';

import Ajv from 'ajv';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  McpClientConfigInputJsonSchema,
  McpClientConfigInputSchema,
  McpConfigInputJsonSchema,
  McpConfigInputSchema,
  McpConfigSchema,
  McpServerInputSchema,
} from '../../src/contracts';
import type { z } from 'zod';

import type {
  McpClientConfigInput,
  McpConfig,
  McpConfigInput,
  McpConfigParsed,
  McpServerInput,
} from '../../src/contracts';
import type { MCPConfig } from '../../src/providers/mcp/types';

afterEach(() => vi.restoreAllMocks());

const url = 'https://mcp.example.test';
const oauth = { type: 'oauth', clientId: '{{ CLIENT_ID }}', clientSecret: '{{ CLIENT_SECRET }}' };
const valid: unknown[] = [
  {},
  { enabled: false },
  { enabled: true, servers: [] },
  { server: { command: 'node' } },
  { server: { path: './server.py', name: 'local', env: { MODE: 'test' } } },
  { server: { command: 'node', alwaysLoad: true } },
  { server: { url, alwaysLoad: false } },
  { server: { url, auth: { type: 'none' } } },
  { server: { url, auth: oauth } },
  { server: { url, auth: { ...oauth, scopes: '{{ SCOPES }}' } } },
  { server: { url, auth: { type: 'api_key', api_key: 'key' } } },
  {
    server: {
      url,
      auth: { type: 'api_key', value: '', api_key: 'key' },
    },
  },
  { server: { command: 'node', path: './server.js', url } },
  { server: { command: '', path: '', url } },
];

const invalid: unknown[] = [
  null,
  { enabled: 'true' },
  { server: {} },
  { enabled: false, server: {} },
  { server: { command: '', path: '', url: '' } },
  { server: { command: 123, url } },
  { server: { command: 'node', args: 'server.js' } },
  { server: { command: 'node', args: [123] } },
  { server: { command: 'node', env: { TOKEN: 123 } } },
  { server: { command: 'node', alwaysLoad: 'true' } },
  { server: { url, headers: [] } },
  { server: { url, headers: { KEY: false } } },
  { server: { url, auth: { type: 'api_key' } } },
  {
    server: { url, auth: { type: 'api_key', value: '', api_key: '' } },
  },
  { server: { url, auth: { type: 'bearer', token: 123 } } },
  { server: { url, auth: { type: 'unknown', value: 'key' } } },
  { servers: {} },
  { servers: [{ command: 'node' }, {}] },
  {
    server: { command: 'node' },
    servers: [{ url, auth: { type: 'api_key' } }],
  },
  { timeout: -1 },
  { timeout: Number.POSITIVE_INFINITY },
  { timeout: '1000' },
  { maxTotalTimeout: -1 },
  { resetTimeoutOnProgress: 'false' },
  { pingOnConnect: 1 },
  { tools: 'lookup' },
  { exclude_tools: [123] },
  { debug: 'true' },
  { verbose: 1 },
  { transformResponse: {} },
  { responseParser: 123 },
];

const validateJson = new Ajv({ strict: true }).compile(McpConfigInputJsonSchema);

describe('MCP configuration contracts', () => {
  it.each(valid)('accepts the same complete input in Zod and JSON Schema: %j', (input) => {
    expect(McpConfigInputSchema.parse(input)).toEqual(input);
    expect(McpConfigSchema.safeParse(input).success).toBe(true);
    expect(validateJson(input), JSON.stringify(validateJson.errors)).toBe(true);
  });

  it.each(invalid)('rejects malformed known fields in every union branch: %j', (input) => {
    expect(McpConfigInputSchema.safeParse(input).success).toBe(false);
    expect(McpConfigSchema.safeParse(input).success).toBe(false);
    expect(validateJson(input)).toBe(false);
  });

  it('applies defaults only to runtime config and preserves extension fields', () => {
    const input = {
      servers: [
        { url, auth: oauth, extension: { keep: true } },
        { command: 'node', auth: { type: 'none' } },
      ],
      extension: { keep: true },
    };
    expect(McpConfigInputSchema.safeParse(input).success).toBe(false);
    expect(validateJson(input)).toBe(false);
    const parsed = McpConfigSchema.parse(input);
    expect(parsed.enabled).toBe(true);
    expect(parsed.servers?.[0].auth).toEqual({ ...oauth, grantType: 'client_credentials' });
    expect(parsed.servers?.[1].auth).toBeUndefined();
    expect(parsed.servers?.[0].extension).toEqual({ keep: true });
    expect(parsed.extension).toEqual({ keep: true });
    expect(input.servers[0].auth).not.toHaveProperty('grantType');
    expect(input).not.toHaveProperty('enabled');
  });

  it.each([
    { timeuot: 1000 },
    { server: { command: 'node', arguments: ['server.js'] } },
    { server: { path: './server.py', environment: { KEY: 'value' } } },
    { servers: [{ url, header: { KEY: 'value' } }] },
    {
      server: {
        command: 'node',
        path: './server.js',
        url,
        extra: true,
      },
    },
    {
      server: {
        url,
        auth: { type: 'bearer', token: 'key', placement: 'query' },
      },
    },
    {
      servers: [
        {
          url,
          auth: { type: 'api_key', value: 'key', api_key: 'legacy', extra: true },
        },
      ],
    },
  ])(
    'rejects unknown owned fields in authoring without tightening runtime compatibility: %j',
    (input) => {
      expect(McpConfigInputSchema.safeParse(input).success).toBe(false);
      expect(validateJson(input)).toBe(false);
      expect(McpConfigSchema.safeParse(input).success).toBe(true);
    },
  );

  it('preserves function transforms only in the in-process schema without calling them', () => {
    for (const field of ['transformResponse', 'responseParser']) {
      const transform = vi.fn();
      const input = { [field]: transform };
      expect(McpConfigSchema.parse(input)[field]).toBe(transform);
      expect(McpConfigInputSchema.safeParse(input).success).toBe(false);
      expect(transform).not.toHaveBeenCalled();
    }
  });

  it('validates nested auth in the server schema independently', () => {
    expect(McpServerInputSchema.safeParse({ command: 'node' }).success).toBe(true);
    expect(McpServerInputSchema.safeParse({ url, auth: { type: 'api_key' } }).success).toBe(false);
  });

  it('preserves documentation metadata without applying a timeout default', () => {
    const properties = McpConfigInputJsonSchema.properties!;
    expect(properties.server).toMatchObject({
      anyOf: expect.arrayContaining([
        expect.objectContaining({
          properties: expect.objectContaining({
            command: expect.objectContaining({ description: expect.stringContaining('stdio') }),
          }),
        }),
      ]),
    });
    for (const detail of ['milliseconds', '60000 (60 seconds)', 'MCP_REQUEST_TIMEOUT_MS']) {
      expect(properties.timeout).toMatchObject({ description: expect.stringContaining(detail) });
    }
    expect(properties.timeout).not.toHaveProperty('default');
    expect(properties.responseParser).toMatchObject({
      description: 'Deprecated alias for transformResponse',
      deprecated: true,
    });
    expect(McpConfigSchema.shape.responseParser.meta()).toMatchObject({ deprecated: true });
    for (const schema of [McpConfigInputSchema, McpConfigSchema]) {
      expect(schema.parse({})).not.toHaveProperty('timeout');
      expect(schema.parse({ timeout: 1234 }).timeout).toBe(1234);
    }
  });

  it('keeps documented public types equivalent to their inferred schemas', () => {
    expectTypeOf<McpConfigInput>().toEqualTypeOf<z.input<typeof McpConfigInputSchema>>();
    expectTypeOf<McpConfig>().toEqualTypeOf<z.input<typeof McpConfigSchema>>();
    expectTypeOf<McpConfigParsed>().toEqualTypeOf<z.output<typeof McpConfigSchema>>();
    expectTypeOf<MCPConfig>().toEqualTypeOf<McpConfig>();
  });

  it('infers the connection requirement and distinguishes raw input from parsed defaults', () => {
    expectTypeOf<McpConfigInput>().not.toBeAny();
    expectTypeOf<McpConfigParsed['enabled']>().toEqualTypeOf<boolean>();
    expectTypeOf<McpConfigInput['enabled']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<{ server: {} }>().not.toExtend<McpConfigInput>();
    expectTypeOf<{ command: string }>().toExtend<McpServerInput>();
    expectTypeOf<{ path: string }>().toExtend<McpServerInput>();
    expectTypeOf<{ url: string }>().toExtend<McpServerInput>();
    expectTypeOf<{ transformResponse: () => string }>().not.toExtend<McpConfigInput>();
    expectTypeOf<{
      server: { url: string; auth: { type: 'api_key' } };
    }>().not.toExtend<McpConfigInput>();
  });
});

describe('MCP client and standalone authoring boundaries', () => {
  const clientJson = new Ajv({ strict: true }).compile(McpClientConfigInputJsonSchema);

  it('parses client fields, templates, file references and JSON defaults as data', () => {
    const unexpected = () => {
      throw new Error('Unexpected I/O while parsing a schema');
    };
    const io = [
      vi.spyOn(fs, 'readFileSync').mockImplementation(unexpected),
      vi.spyOn(childProcess, 'spawn').mockImplementation(unexpected),
      vi.spyOn(globalThis, 'fetch').mockImplementation(unexpected),
    ];
    const client = {
      server: { command: 'must-not-run', args: ['./single.js'], path: './must-not-read.py' },
      servers: [
        {
          url: 'https://must-not-fetch.example.test',
          headers: { 'X-Header': '{{ HEADER }}' },
          env: { MODE: 'test' },
          auth: {
            type: 'oauth',
            grantType: 'client_credentials',
            clientId: '{{ env.CLIENT_ID }}',
            clientSecret: '{{ env.CLIENT_SECRET }}',
          },
        },
      ],
      timeout: 0,
      tools: ['lookup'],
      exclude_tools: ['delete'],
      resetTimeoutOnProgress: true,
      maxTotalTimeout: 10000,
      pingOnConnect: true,
      debug: false,
      verbose: true,
    };
    expect(McpClientConfigInputSchema.parse({})).toEqual({});
    for (const enabled of [true, false]) {
      const input = { ...client, enabled };
      expect(McpClientConfigInputSchema.parse(input)).toEqual(input);
      expect(clientJson(input)).toBe(true);
      const provider = {
        ...input,
        serverName: 'test',
        transformResponse: 'file://must-not-read.mjs',
        responseParser: 'file://parser.js',
        defaultArgs: {
          key: '{{ env.SECRET }}',
          session: 'id',
          count: 0,
          enabled: false,
          nested: [null, { items: [1, 'x', true] }],
        },
      };
      expect(McpConfigInputSchema.parse(provider)).toEqual(provider);
      expect(validateJson(provider)).toBe(true);
      expect(McpConfigSchema.parse(provider)).toEqual(provider);
    }
    for (const operation of io) {
      expect(operation).not.toHaveBeenCalled();
    }
  });

  it.each([
    { defaultArgs: { session: 'standalone' } },
    { transformResponse: '({ output: content })' },
    { responseParser: 'file://parser.js' },
    { serverName: 'metadata' },
  ])('keeps provider-owned fields out of client config: %j', (input) => {
    expect(McpClientConfigInputSchema.safeParse(input).success).toBe(false);
    expect(clientJson(input)).toBe(false);
    expect(McpConfigInputSchema.parse(input)).toEqual(input);
    expect(validateJson(input)).toBe(true);
  });

  it.each([
    ['bigint', 1n],
    ['function', () => 'unused'],
    ['undefined', undefined],
    ['symbol', Symbol('unused')],
    ['NaN', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
  ])(
    'rejects non-JSON defaults in authoring while preserving runtime compatibility: %s',
    (_name, value) => {
      const input = { defaultArgs: { nested: { value } } };
      expect(McpConfigInputSchema.safeParse(input).success).toBe(false);
      expect(validateJson(input)).toBe(false);
      expect(McpConfigSchema.parse(input).defaultArgs).toEqual(input.defaultArgs);
    },
  );

  it('infers portable client/default types and preserves the runtime alias', () => {
    expectTypeOf<McpClientConfigInput>().toEqualTypeOf<
      z.input<typeof McpClientConfigInputSchema>
    >();
    expectTypeOf<
      Extract<
        keyof McpClientConfigInput,
        'defaultArgs' | 'responseParser' | 'transformResponse' | 'serverName'
      >
    >().toBeNever();
    expectTypeOf<{ defaultArgs: { value: bigint } }>().not.toExtend<McpConfigInput>();
    expectTypeOf<{ defaultArgs: { value: () => void } }>().not.toExtend<McpConfigInput>();
    expectTypeOf<McpConfig['defaultArgs']>().toEqualTypeOf<Record<string, unknown> | undefined>();
  });
});

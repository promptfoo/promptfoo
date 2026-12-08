import Ajv from 'ajv';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { McpAuthInputJsonSchema, McpAuthInputSchema, McpAuthSchema } from '../../src/contracts';
import * as contractsAuth from '../../src/contracts/providerConfig/auth';
import { A2AAuthSchema } from '../../src/providers/a2a/types';
import * as legacyAuth from '../../src/providers/mcp/auth';

import type { McpAuthInput, McpAuthParsed } from '../../src/contracts';

const clientCredentials = { type: 'oauth', clientId: 'client', clientSecret: 'secret' };
const passwordGrant = { type: 'oauth', grantType: 'password', username: 'user', password: '' };

const preservedInputs = [
  { type: 'bearer', token: '{{ secrets.TOKEN }}' },
  { type: 'bearer', token: '' },
  { type: 'basic', username: '', password: '' },
  { type: 'api_key', value: ' ' },
  { type: 'api_key', api_key: ' ' },
  { type: 'api_key', value: '', api_key: 'legacy', placement: 'query', keyName: '' },
  { type: 'api_key', value: '{{ token }}', api_key: '', placement: 'header', keyName: 'X-Key' },
  { type: 'api_key', value: 'preferred', api_key: 'legacy' },
  { ...clientCredentials, grantType: 'client_credentials' },
  passwordGrant,
  { ...passwordGrant, scopes: 'read,write' },
  { ...passwordGrant, scopes: [], clientId: 'client', clientSecret: 'secret' },
];

const invalidInputs: unknown[] = [
  null,
  {},
  { type: 'unknown', token: 'token' },
  { type: 'file', path: 'auth.js' },
  { type: 'bearer' },
  { type: 'bearer', token: 123 },
  { type: 'basic', username: 'user' },
  { type: 'basic', username: 'user', password: false },
  { type: 'api_key' },
  { type: 'api_key', value: '' },
  { type: 'api_key', api_key: '' },
  { type: 'api_key', value: '', api_key: '' },
  { type: 'api_key', value: 123, api_key: 'legacy' },
  { type: 'api_key', value: 'key', api_key: false },
  { type: 'api_key', value: null, api_key: 'legacy' },
  { type: 'api_key', value: 'key', placement: 'body' },
  { type: 'api_key', value: 'key', keyName: 123 },
  { type: 'oauth', clientId: 'client' },
  { ...clientCredentials, grantType: 'authorization_code' },
  { ...clientCredentials, scopes: [123] },
  { ...clientCredentials, scopes: null },
  { ...clientCredentials, tokenUrl: false },
  { type: 'oauth', grantType: 'password', username: 'user' },
  { ...passwordGrant, password: 123 },
];

describe('MCP auth contracts', () => {
  const validateJson = new Ajv({ strict: true }).compile(McpAuthInputJsonSchema);

  it.each(preservedInputs)('preserves credentials in authoring and runtime: %j', (input) => {
    expect(McpAuthInputSchema.parse(input)).toEqual(input);
    expect(McpAuthSchema.parse(input)).toEqual(input);
    expect(validateJson(input)).toBe(true);
  });

  it.each(['', 'none', 'no_auth'])('normalizes "%s" only at runtime', (type) => {
    expect(McpAuthInputSchema.parse({ type })).toEqual({ type });
    expect(validateJson({ type })).toBe(true);
    expect(McpAuthSchema.parse({ type })).toBeUndefined();
  });

  it.each([
    clientCredentials,
    { ...clientCredentials, scopes: 'read write' },
    { ...clientCredentials, scopes: ['read', '{{ scopes }}'], tokenUrl: '{{ tokenUrl }}' },
    { ...clientCredentials, clientId: '', clientSecret: '', tokenUrl: '' },
  ])('defaults the OAuth grant only at runtime: %j', (input) => {
    expect(McpAuthInputSchema.parse(input)).toEqual(input);
    expect(validateJson(input)).toBe(true);
    expect(McpAuthSchema.parse(input)).toEqual({ ...input, grantType: 'client_credentials' });
    expect(input).not.toHaveProperty('grantType');
  });

  it.each(invalidInputs)(
    'rejects the same invalid JSON input in Zod and JSON Schema: %j',
    (input) => {
      expect(McpAuthInputSchema.safeParse(input).success).toBe(false);
      expect(McpAuthSchema.safeParse(input).success).toBe(false);
      expect(validateJson(input)).toBe(false);
    },
  );

  it.each([
    { type: 'bearer', token: 'token' },
    { type: 'basic', username: 'user', password: 'password' },
    { type: 'api_key', value: 'key' },
    { type: 'api_key', api_key: 'legacy' },
    { ...clientCredentials, grantType: 'client_credentials' },
    passwordGrant,
  ])('rejects unknown fields in authoring and strips them at runtime: %j', (auth) => {
    const input = { ...auth, extra: true };
    expect(McpAuthInputSchema.safeParse(input).success).toBe(false);
    expect(validateJson(input)).toBe(false);
    expect(McpAuthSchema.parse(input)).toEqual(auth);
    expect(input.extra).toBe(true);
  });

  it('applies the same authoring strictness to no-auth', () => {
    const input = { type: 'none', extra: true };
    expect(McpAuthInputSchema.safeParse(input).success).toBe(false);
    expect(validateJson(input)).toBe(false);
    expect(McpAuthSchema.parse(input)).toBeUndefined();
  });

  it('composes with request schemas and retains nested Zod error paths', () => {
    const requestSchema = z.object({ auth: McpAuthInputSchema });
    expect(requestSchema.safeParse({}).success).toBe(false);
    const result = requestSchema.safeParse({ auth: { type: 'api_key' } });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0].path).toEqual(['auth']);
    }
  });

  it('preserves legacy schema exports', () => {
    for (const name of [
      'ApiKeyAuthSchema',
      'BearerAuthSchema',
      'BasicAuthSchema',
      'NoAuthSchema',
      'OAuthClientCredentialsAuthSchema',
      'OAuthPasswordAuthSchema',
      'ProviderAuthSchema',
    ] as const) {
      expect(legacyAuth[name]).toBe(contractsAuth[name]);
    }
    expect(legacyAuth.OptionalProviderAuthSchema).toBe(McpAuthSchema);
    expect(A2AAuthSchema).toBe(McpAuthSchema);
  });

  it('infers distinct input and parsed types without any', () => {
    type OAuthInput = Extract<McpAuthInput, { type: 'oauth'; clientId: string }>;
    type OAuthParsed = Extract<McpAuthParsed, { type: 'oauth'; clientId: string }>;
    expectTypeOf<McpAuthInput>().not.toBeAny();
    expectTypeOf<McpAuthParsed>().not.toBeAny();
    expectTypeOf<OAuthInput['grantType']>().toEqualTypeOf<'client_credentials' | undefined>();
    expectTypeOf<OAuthParsed['grantType']>().toEqualTypeOf<'client_credentials'>();
    expectTypeOf<OAuthInput['scopes']>().toEqualTypeOf<string | string[] | undefined>();
    expectTypeOf<{ type: 'api_key' }>().not.toExtend<McpAuthInput>();
    expectTypeOf<{ type: 'bearer'; token: number }>().not.toExtend<McpAuthInput>();
    expectTypeOf<{ type: 'unknown' }>().not.toExtend<McpAuthInput>();
    expectTypeOf<{ type: 'api_key'; value: string }>().toExtend<McpAuthInput>();
    expectTypeOf<{ type: 'api_key'; api_key: string }>().toExtend<McpAuthInput>();
    expectTypeOf<undefined>().toExtend<McpAuthParsed>();
    expectTypeOf<undefined>().not.toExtend<McpAuthInput>();
  });
});

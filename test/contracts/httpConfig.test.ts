import Ajv from 'ajv';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  HttpAuthInputJsonSchema,
  HttpAuthInputSchema,
  HttpProviderConfigInputJsonSchema,
  HttpProviderConfigInputSchema,
} from '../../src/contracts';
import { HttpProviderConfigFieldsSchema } from '../../src/contracts/providerConfig/http';
import { HttpMultipartConfigSchema as PortableMultipartSchema } from '../../src/contracts/providerConfig/httpMultipart';
import { HttpProviderConfigSchema, SessionEndpointConfigSchema } from '../../src/providers/http';
import { HttpMultipartConfigSchema } from '../../src/providers/httpMultipart';
import type { z } from 'zod';

import type { HttpAuthInput, HttpProviderConfigInput } from '../../src/contracts';
import type { HttpProviderConfig } from '../../src/providers/http';

const multipart = { parts: [{ kind: 'file', name: 'document', source: { type: 'generated' } }] };
const validAuth = [
  { type: 'bearer', token: '{{ TOKEN }}' },
  { type: 'basic', username: '', password: '' },
  { type: 'api_key', value: '', placement: 'header', keyName: 'X-Key' },
  { type: 'api_key', value: '{{ KEY }}', placement: 'query', keyName: '{{ NAME }}' },
  {
    type: 'oauth',
    grantType: 'client_credentials',
    clientId: '',
    clientSecret: '',
    tokenUrl: '{{ URL }}',
    scopes: ['{{ SCOPE }}'],
  },
  { type: 'oauth', grantType: 'password', username: 'user', password: '', tokenUrl: '{{ URL }}' },
  { type: 'file', path: 'file:///nonexistent/auth.js:getToken' },
];
const invalidAuth = [
  { type: 'none' },
  { type: 'oauth', clientId: 'id', clientSecret: 'secret', tokenUrl: 'url' },
  { type: 'oauth', grantType: 'client_credentials', clientId: 'id', clientSecret: 'secret' },
  {
    type: 'oauth',
    grantType: 'password',
    username: 'user',
    password: '',
    tokenUrl: 'url',
    scopes: 'read write',
  },
  { type: 'api_key', value: 'key' },
  { type: 'api_key', api_key: 'key', placement: 'header', keyName: 'X-Key' },
  { type: 'file', path: '' },
  { type: 'bearer', token: 123 },
];
const validSignatures = [
  { type: 'pem', privateKey: '{{ KEY }}' },
  {
    type: 'pem',
    privateKeyPath: 'missing.pem',
    signatureAlgorithm: 'SHA512',
    signatureDataTemplate: 'custom\\n{{signatureTimestamp}}',
    signatureValidityMs: 2000,
    signatureRefreshBufferMs: 0,
  },
  { type: 'pem', certificateContent: 'cHJpdmF0ZS1rZXk=' },
  { type: 'jks', keystorePath: 'missing.jks' },
  { type: 'jks', keystoreContent: 'base64' },
  { type: 'jks', certificateContent: 'base64', certificatePassword: '{{ PASSWORD }}' },
  { type: 'pfx', pfxPath: 'missing.pfx' },
  { type: 'pfx', pfxContent: 'base64' },
  { type: 'pfx', certPath: 'cert.pem', keyPath: 'key.pem' },
  { type: 'pfx', certContent: 'base64', keyContent: 'base64' },
  { type: 'pfx', certificateContent: 'base64' },
  { privateKey: 'key', keyPassword: '{{ PASSWORD }}' },
  { privateKeyPath: 'key.pem' },
  { keystorePath: 'keys.jks' },
  { keystoreContent: 'base64' },
  { pfxPath: 'keys.pfx' },
  { pfxContent: 'base64' },
  { certPath: 'cert.pem', keyPath: 'key.pem' },
  { certContent: 'base64', keyContent: 'base64' },
  { certificateContent: 'base64', certificateFilename: 'upload.P12' },
];
const invalidSignatures = [
  {},
  { type: 'pem' },
  { type: 'pem', privateKey: '' },
  { type: 'pem', pfxPath: 'wrong.pfx' },
  { type: 'jks', privateKeyPath: 'wrong.pem' },
  { type: 'pfx', certPath: 'cert.pem', keyContent: 'base64' },
  { type: 'pfx', certContent: 'base64', keyPath: 'key.pem' },
  { type: 'unknown', privateKey: 'key' },
  { certificateContent: 'base64' },
  { certificateContent: 'base64', certificateFilename: 'not-an-extensionpfx' },
  { certificateFilename: 'upload.pfx', privateKey: 'wrong-format' },
  { certificateFilename: 'upload.pem', keystorePath: 'wrong-format.jks' },
  { type: 'pem', privateKey: 'key', signatureValidityMs: '300000' },
];

describe('HTTP authoring contracts', () => {
  const validate = new Ajv({ strict: true, allowUnionTypes: true }).compile(
    HttpProviderConfigInputJsonSchema,
  );
  const validateAuth = new Ajv({ strict: true }).compile(HttpAuthInputJsonSchema);

  it.each(validAuth)('preserves HTTP auth semantics: %j', (auth) => {
    expect(HttpAuthInputSchema.parse(auth)).toEqual(auth);
    expect(validateAuth(auth), JSON.stringify(validateAuth.errors)).toBe(true);
    expect(HttpProviderConfigSchema.parse({ auth }).auth).toEqual(auth);
    expect(validate({ method: 'GET', auth })).toBe(true);
  });

  it.each(invalidAuth)('rejects invalid auth in Zod and exported schemas: %j', (auth) => {
    expect(HttpAuthInputSchema.safeParse(auth).success).toBe(false);
    expect(validateAuth(auth)).toBe(false);
    expect(validate({ method: 'GET', auth })).toBe(false);
    expect(HttpProviderConfigSchema.safeParse({ auth }).success).toBe(false);
  });

  it.each([
    { method: 'GET' },
    { body: {} },
    { body: [] },
    {},
    { request: '' },
    { method: 'POST', queryParams: { q: '{{prompt}}' } },
    { method: 'POST', body: '' },
    { method: '{{ METHOD }}', body: 'file://missing.json' },
    { request: 'file://missing.http', body: { ignored: true } },
    { multipart },
    { request: '', multipart },
    {
      body: { arbitrary: [1, true, null, { nested: '{{ VALUE }}' }] },
      tools: [{ custom: { schema: {} } }],
      tool_choice: { custom: true },
    },
    {
      method: 'GET',
      session: { url: '{{ URL }}', responseParser: 'data.body.id' },
      tokenEstimation: {},
    },
    {
      method: 'GET',
      headers: { 'X-Anything': '{{ HEADER }}' },
      queryParams: { anything: '{{ QUERY }}' },
    },
    ...validSignatures.map((signatureAuth) => ({ method: 'GET', signatureAuth })),
  ])('preserves raw authoring input with matching JSON Schema acceptance: %j', (input) => {
    expect(HttpProviderConfigInputSchema.parse(input)).toEqual(input);
    expect(validate(input), JSON.stringify(validate.errors)).toBe(true);
  });

  it.each([
    { body: null },
    { body: true },
    { body: {}, multipart },
    { body: '', multipart },
    { request: 'POST / HTTP/1.1', multipart },
    { method: 'GET', multipart },
    { multipart: { parts: [] } },
    { multipart: { parts: [{ kind: 'file', name: 'file', source: { type: 'path' } }] } },
    { method: 'GET', session: { url: 'url' } },
    { method: 'GET', session: { url: 'url', method: 'PUT', responseParser: 'data.id' } },
    { method: 'GET', headers: { 'X-Key': 123 } },
    { method: 'GET', maxRetries: -1 },
    { method: 'GET', tokenEstimation: { multiplier: 0 } },
    ...invalidSignatures.map((signatureAuth) => ({ method: 'GET', signatureAuth })),
  ])('rejects malformed complete configs in Zod and JSON Schema: %j', (input) => {
    expect(HttpProviderConfigInputSchema.safeParse(input).success).toBe(false);
    expect(validate(input), JSON.stringify(validate.errors)).toBe(false);
  });

  it.each([
    { method: 'GET', typo: true },
    { method: 'GET', auth: { ...validAuth[0], typo: true } },
    { method: 'GET', tls: { typo: true } },
    { method: 'GET', signatureAuth: { type: 'pem', privateKey: 'key', typo: true } },
    { method: 'GET', tokenEstimation: { typo: true } },
    { method: 'GET', session: { url: 'url', responseParser: 'data.id', typo: true } },
    { multipart: { parts: [{ kind: 'field', name: 'field', value: 'value', typo: true }] } },
    {
      multipart: {
        parts: [{ kind: 'file', name: 'file', source: { type: 'generated', typo: true } }],
      },
    },
  ])('rejects unknown authoring fields without tightening the runtime schema: %j', (input) => {
    expect(HttpProviderConfigInputSchema.safeParse(input).success).toBe(false);
    expect(validate(input)).toBe(false);
    expect(HttpProviderConfigSchema.safeParse(input).success).toBe(true);
  });

  it('preserves legacy defaults and signature normalization only at runtime', () => {
    const input = {
      multipart,
      session: { url: 'url', responseParser: 'data.id' },
      tls: {},
      tokenEstimation: {},
      signatureAuth: { type: 'pem', certificateContent: 'cHJpdmF0ZS1rZXk=' },
    };
    expect(HttpProviderConfigInputSchema.parse(input)).toEqual(input);
    expect(HttpProviderConfigSchema.parse(input)).toMatchObject({
      multipart: { parts: [{ source: { generator: 'basic-document', format: 'pdf' } }] },
      session: { method: 'POST' },
      tls: { rejectUnauthorized: true },
      tokenEstimation: { enabled: false, multiplier: 1.3 },
      signatureAuth: {
        type: 'pem',
        privateKey: 'private-key',
        signatureValidityMs: 300000,
        signatureDataTemplate: '{{signatureTimestamp}}',
        signatureAlgorithm: 'SHA256',
      },
    });
    expect(HttpProviderConfigSchema.safeParse({ signatureAuth: { type: 'pem' } }).success).toBe(
      true,
    );
    expect(HttpProviderConfigSchema.parse({ body: {}, ignored: true })).not.toHaveProperty(
      'ignored',
    );
    expect(HttpMultipartConfigSchema).toBe(PortableMultipartSchema);
  });

  it('keeps functions and Buffers runtime-only and never executes a function during parsing', () => {
    const transform = vi.fn(() => 'output');
    for (const field of [
      'transformRequest',
      'transformResponse',
      'responseParser',
      'sessionParser',
      'validateStatus',
    ]) {
      const input = { method: 'GET', [field]: transform };
      expect(HttpProviderConfigInputSchema.safeParse(input).success).toBe(false);
      expect(HttpProviderConfigSchema.safeParse(input).success).toBe(true);
    }
    expect(
      SessionEndpointConfigSchema.safeParse({ url: 'url', responseParser: transform }).success,
    ).toBe(true);
    const input = { method: 'GET', tls: { pfx: Buffer.from('bundle') } };
    expect(HttpProviderConfigInputSchema.safeParse(input).success).toBe(false);
    expect(HttpProviderConfigSchema.safeParse(input).success).toBe(true);
    expect(HttpProviderConfigInputSchema.safeParse({ body: { callback: transform } }).success).toBe(
      false,
    );
    expect(HttpProviderConfigInputSchema.safeParse({ body: { value: Infinity } }).success).toBe(
      false,
    );
    expect(transform).not.toHaveBeenCalled();
  });

  it('documents the deprecated response parser and open body', () => {
    expect(HttpProviderConfigFieldsSchema.shape.responseParser.meta()).toMatchObject({
      deprecated: true,
    });
    expect(HttpProviderConfigFieldsSchema.shape.body.description).toContain('intentionally open');
  });

  it('keeps public documented types schema-derived', () => {
    expectTypeOf<HttpProviderConfigInput>().toExtend<
      z.input<typeof HttpProviderConfigInputSchema>
    >();
    expectTypeOf<
      z.input<typeof HttpProviderConfigInputSchema>
    >().toExtend<HttpProviderConfigInput>();
    expectTypeOf<HttpProviderConfig>().toEqualTypeOf<z.output<typeof HttpProviderConfigSchema>>();
    expectTypeOf<HttpAuthInput>().toEqualTypeOf<z.input<typeof HttpAuthInputSchema>>();
    expectTypeOf<{ method: 'POST' }>().toExtend<HttpProviderConfigInput>();
    expectTypeOf<{
      body: {};
      signatureAuth: { type: 'pem' };
    }>().not.toExtend<HttpProviderConfigInput>();
    expectTypeOf<{
      method: 'GET';
      transformResponse: () => string;
    }>().not.toExtend<HttpProviderConfigInput>();
  });

  it.each([
    {},
    { cert: '', certPath: '', key: '', keyPath: '', pfx: '' },
    { cert: 'cert', key: 'key' },
    { cert: ['cert'], key: 'key' },
    { cert: 'cert', key: ['key'] },
    { cert: [], key: [] },
    { certPath: 'cert', keyPath: 'key' },
    { cert: 'cert', keyPath: 'key' },
    { certPath: 'cert', key: 'key' },
    { pfx: 'bundle', cert: 'cert' },
    { pfx: 'bundle', key: 'key' },
    { pfxPath: 'bundle', cert: 'cert' },
    { jksPath: 'store.jks', keyAlias: 'client' },
    { jksContent: 'AP8=', passphrase: 'test', certPath: 'retired.pem' },
  ])('accepts TLS config with absent, paired or bundled credentials: %j', (tls) => {
    const input = { method: 'GET', tls };
    expect(HttpProviderConfigInputSchema.parse(input)).toEqual(input);
    expect(validate(input)).toBe(true);
    expect(HttpProviderConfigSchema.safeParse(input).success).toBe(true);
  });

  it.each([
    { cert: 'cert' },
    { key: 'key' },
    { certPath: 'cert' },
    { keyPath: 'key' },
    { cert: 'cert', key: '', pfx: '' },
    { key: 'key', cert: '', pfxPath: '' },
    { cert: [] },
    { key: [] },
  ])('rejects an unpaired TLS certificate or key without a bundle: %j', (tls) => {
    const input = { method: 'GET', tls };
    expect(HttpProviderConfigInputSchema.safeParse(input).success).toBe(false);
    expect(validate(input)).toBe(false);
    expect(HttpProviderConfigSchema.safeParse(input).success).toBe(false);
  });
});

describe('HTTP streaming format contract', () => {
  it.each(['openai-chat', 'openai-responses', 'anthropic-messages'])(
    'preserves %s across portable and runtime validation',
    (streamFormat) => {
      const config = { body: { stream: true }, streamFormat };
      expect(HttpProviderConfigInputSchema.parse(config).streamFormat).toBe(streamFormat);
      expect(HttpProviderConfigSchema.parse(config).streamFormat).toBe(streamFormat);
      const ajv = new Ajv({ strict: false });
      expect(ajv.validate(HttpProviderConfigInputJsonSchema, config)).toBe(true);
    },
  );

  it('rejects unknown stream formats', () => {
    const config = { body: { stream: true }, streamFormat: 'unknown' };
    expect(HttpProviderConfigInputSchema.safeParse(config).success).toBe(false);
    expect(HttpProviderConfigSchema.safeParse(config).success).toBe(false);
  });
});

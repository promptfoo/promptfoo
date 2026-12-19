import { PassThrough } from 'node:stream';
import { gunzipSync } from 'node:zlib';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import winston from 'winston';
import { CONSENT_ENDPOINT, EVENTS_ENDPOINT, R_ENDPOINT } from '../src/constants';

let logging: typeof import('../src/logger');
let stream: PassThrough;
let sink: winston.transport;

beforeEach(async () => {
  vi.resetModules();
  logging = await import('../src/logger');
  stream = new PassThrough();
  sink = new winston.transports.Stream({ stream, level: 'debug', format: winston.format.json() });
  logging.winstonLogger.clear();
  logging.default.add(sink);
  logging.setStructuredLogging(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  logging.winstonLogger.close();
});

function readRecord() {
  const record = stream.read(stream.readableLength).toString();
  expect(record).not.toContain('secret-marker');
  return JSON.parse(record);
}

it('delivers sanitized fields to an added transport with the caller message and location', () => {
  const context = {
    message: 'nested message',
    providerId: 'sample',
    headers: { Authorization: 'secret-marker' },
    location: 'untrusted',
    details: { success: false },
  };
  logging.default.warn('Translation failed', context);
  expect(readRecord()).toMatchObject({
    level: 'warn',
    message: 'Translation failed',
    providerId: 'sample',
    headers: { Authorization: '[REDACTED]' },
    location: expect.stringMatching(/^\[.+:\d+\]$/),
    details: { success: false },
  });
  expect(context.headers.Authorization).toBe('secret-marker');
  expect(context.message).toBe('nested message');
  logging.default.remove(sink);
  logging.default.add(new winston.transports.Console({ silent: true }));
  logging.default.warn('after removal');
  expect(stream.read()).toBeNull();
});

it('retains plain and structured messages with a custom logger, including after invalid replacement', () => {
  const custom = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  logging.setLogger(custom);
  // @ts-expect-error JS callers can omit a level.
  expect(() => logging.setLogger({ ...custom, error: undefined })).toThrow(/missing.*error/);
  // @ts-expect-error JS callers can provide a null logger.
  expect(() => logging.setLogger(null)).toThrow(/valid object/);
  logging.default.debug('details');
  logging.default.info('request', {
    message: 'ignored',
    requestId: 'sample',
    password: 'secret-marker',
  });
  logging.setStructuredLogging(false);
  logging.default.error('retry', { attempt: 0, password: 'secret-marker' });
  expect(custom.debug).toHaveBeenCalledWith('details');
  expect(custom.info).toHaveBeenCalledWith({
    message: 'request',
    requestId: 'sample',
    password: '[REDACTED]',
  });
  const [message] = custom.error.mock.calls[0];
  expect(message).toMatch(/^retry\n/);
  expect(JSON.parse(message.slice('retry\n'.length))).toEqual({
    attempt: 0,
    password: '[REDACTED]',
  });
});

it('removes credentials from OpenTelemetry URL fields in structured log contexts', () => {
  logging.default.info('request', {
    'url.full': 'https://example.org/path?token=secret-marker&region=us',
    'url.query': 'token=secret-marker&region=us',
    'http.target': '/path?token=secret-marker',
  });
  expect(readRecord()).toMatchObject({
    'url.full': 'https://example.org/path?token=%5BREDACTED%5D&region=us',
    'url.query': 'token=%5BREDACTED%5D&region=us',
    'http.target': '/path?token=%5BREDACTED%5D',
  });
});

it('redacts short credentials in gateway URLs and form bodies delivered to the transport', async () => {
  const keys = [
    'API_KEY',
    'apiKey',
    'vendor-api-key',
    'access_token',
    'refresh_token',
    'id_token',
    'databasePassword',
    'tenantClientSecret',
    'tenantSignature',
    'sig',
    'tenantAuthorization',
    'vendorSessionId',
    'vendorPrivateKey',
    'vendorAccessKeyId',
    '%73ubscription-key',
    'subscription_key',
    'SUBSCRIPTION-KEY',
    'subscriptionKey',
    'Ocp%2DApim%2DSubscription%2DKey',
    'api_key_2',
    'apikey1',
    'apikeyv2',
    'apiKeyForTenant',
    'tenantClientSecret2Value',
    'tenant_client_secret_v2_value',
    'tokenvalue',
    'passwordhash',
    'passwordencrypted',
    'sigValue',
    'user[password]',
    'api+key',
    'api%3Dkey',
  ];
  const fields = (value: string) =>
    'user[name]=John+Doe&name=John~Doe&note=hello world&' +
    keys.map((key) => key + '=' + value).join('&');
  const body = fields('%73hort');
  await logging.logRequestResponse({
    requestMethod: 'POST',
    url: 'https://user:pass@gateway.example/v1?' + body,
    requestBody: body + '&',
  });
  const expected = fields('%5BREDACTED%5D');
  expect(readRecord()).toMatchObject({
    url: 'https://***:***@gateway.example/v1?' + new URLSearchParams(expected),
    requestBody: expected + '&',
  });
});

it('keeps malformed public fields and separators while removing nested and token-like form values', () => {
  const body = [
    'na%ZZme=John+Doe&password=&api%ZZkey=AKIAIOSFODNN7EXAMPLE',
    'cursor=sk-1234567890abcdefghijklmnopqrstuv',
    'opaque=' + 'a'.repeat(32) + '+' + 'b'.repeat(32),
    'token=aGVsbG8=;password=' + encodeURIComponent('{"value":"plain-secret","api_key":"short"}'),
  ].join('&');
  logging.default.info('form', { body, url: 'ht!tp://x?token=secret-marker' });
  expect(readRecord()).toMatchObject({
    url: '[REDACTED]',
    body: 'na%ZZme=John+Doe&password=&api%ZZkey=%5BREDACTED%5D&cursor=%5BREDACTED%5D&opaque=%5BREDACTED%5D&token=%5BREDACTED%5D;password=%5BREDACTED%5D',
  });
});

it('masks credential fields in logged provider settings and preserves the caller config', () => {
  const names = [
    'PaSsWoRd',
    'passwd',
    'pwd',
    'secret',
    'secrets',
    'client_secret',
    'webhook_secret',
    'api-key',
    'accessToken',
    'refreshToken',
    'idToken',
    'bearerToken',
    'authToken',
    'AWS_BEARER_TOKEN_BEDROCK',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'AWS_ACCESS_KEY_ID',
    'ANTHROPIC_API_KEY',
    'authorization',
    'auth',
    'bearer',
    'x-api-key',
    'x-auth-token',
    'x-access-token',
    'x-auth',
    'cookie',
    'set-cookie',
    'privateKey',
    'certificatePassword',
    'pfxPassword',
    'keystorePassword',
    'encryptionKey',
    'signingKey',
    'signature',
    'sig',
    'passphrase',
    'certificateContent',
    'pfx',
    'pfxContent',
    'certKey',

    'accessKeyId',
    'secretAccessKey',
    'sessionToken',
  ];
  const settings = (value: string) => ({
    region: 'us-east-1',
    ...Object.fromEntries(names.map((name) => [name, value])),
  });
  const config = { ...settings('short'), passwd: '', accessToken: null, pwd: 0, secret: false };
  const original = { ...config };
  logging.default.info('provider loaded', {
    providers: [{ config }],
    tests: 'az://account/container/tests.yaml?sp=r&sig=azure-secret',
  });
  expect(readRecord()).toMatchObject({
    providers: [{ config: settings('[REDACTED]') }],
    tests: 'az://account/container/tests.yaml?sp=r&sig=%5BREDACTED%5D',
  });
  expect(config).toEqual(original);
});

it('retains the error and public fields from a cyclic client in a diagnostic record (#7351)', () => {
  class Client {
    model = 'echo';
    apiKey = 'secret-marker';
    parent = this;
    refresh = () => this.apiKey;
  }
  const settings = Object.assign(Object.create(null), { attempts: 0, password: 'secret-marker' });
  logging.default.warn('failed', {
    client: new Client(),
    details: [false, [settings, () => {}, 'last']],
    error: new TypeError('retry'),
  });
  const record = readRecord();
  expect(record.client).toMatchObject({ model: 'echo', apiKey: '[REDACTED]' });
  expect(record.client).not.toHaveProperty('refresh');
  expect(record.details).toEqual([false, [{ attempts: 0, password: '[REDACTED]' }, null, 'last']]);
  expect(record.error).toEqual({ name: 'TypeError', message: 'retry' });
});

const request = {
  url: 'https://example.test/api?api_key=secret-marker&page=2',
  requestBody: JSON.stringify({ model: 'sample', password: 'secret-marker' }),
  requestMethod: 'POST',
};

it.each([
  { structured: false, status: 503, statusText: 'Busy', error: false, level: 'debug' },
  { structured: true, status: 200, statusText: 'OK', error: true, level: 'error' },
])(
  'redacts both bodies and preserves the readable response at $level (HTTP $status)',
  async ({ structured, status, statusText, error, level }) => {
    logging.setStructuredLogging(structured);
    const body = {
      success: true,
      access_token: 'secret-marker',
      nested: { password: 'secret-marker', count: 2 },
      credentials: [{ apiKey: 'secret-marker' }],
    };
    const response = Response.json(body, { status, statusText });
    await logging.logRequestResponse({ ...request, response, error });
    const record = readRecord();
    expect(record.level).toBe(level);
    if (!structured) {
      expect(record.message).toMatch(/^Api Request\n/);
    }
    const context = structured ? record : JSON.parse(record.message.slice('Api Request\n'.length));
    expect(context).toMatchObject({
      message: 'API request',
      url: 'https://example.test/api?api_key=%5BREDACTED%5D&page=2',
      method: 'POST',
      status,
      statusText,
    });
    expect(JSON.parse(context.requestBody)).toEqual({ model: 'sample', password: '[REDACTED]' });
    expect(JSON.parse(context.response)).toEqual({
      success: true,
      access_token: '[REDACTED]',
      nested: { password: '[REDACTED]', count: 2 },
      credentials: '[REDACTED]',
    });
    expect(await response.json()).toEqual(body);
  },
);

it('keeps the request envelope when the transport has no request body or response', async () => {
  logging.setStructuredLogging(false);
  await logging.logRequestResponse({
    url: 'https://example.test/test',
    requestBody: undefined,
    requestMethod: 'GET',
    response: null,
  });
  const { level, message } = readRecord();
  expect(level).toBe('debug');
  expect(message).toMatch(/^Api Request\n/);
  const context = JSON.parse(message.slice('Api Request\n'.length));
  expect(context).toMatchObject({
    message: 'API request',
    url: 'https://example.test/test',
    method: 'GET',
  });
  expect(context).not.toHaveProperty('status');
  expect(context).not.toHaveProperty('response');
});

it.each([
  ['text/event-stream; charset=utf-8', false],
  ['application/json', true],
] as const)('does not clone a %s stream for logging', async (contentType, omitResponseBody) => {
  const response = new Response('data: secret-marker', {
    headers: { 'content-type': contentType },
  });
  using clone = vi.spyOn(response, 'clone');
  await logging.logRequestResponse({ ...request, response, omitResponseBody });
  expect(clone).not.toHaveBeenCalled();
  const record = readRecord();
  expect(record.status).toBe(200);
  expect(record).not.toHaveProperty('response');
});

it('omits an oversized body without waiting for the original reader', async () => {
  const body = JSON.stringify({ note: 'secret-marker', data: 'λ'.repeat(32 * 1024) });
  const response = new Response(body);
  await logging.logRequestResponse({ ...request, response });
  expect(readRecord()).not.toHaveProperty('response');
  expect(await response.text()).toBe(body);
});

it('reports a consumed response and its status without failing the request', async () => {
  const response = new Response('already read', { status: 409 });
  await response.text();
  await logging.logRequestResponse({ ...request, response });
  expect(readRecord()).toMatchObject({
    level: 'debug',
    status: 409,
    response: 'Unable to read response',
  });
});

async function observeRequests() {
  const { monkeyPatchFetch } = await import('../src/util/fetch/monkeyPatchFetch');
  const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response('ok'));
  vi.stubGlobal('fetch', transport);
  return { request: monkeyPatchFetch, transport };
}

it('applies the body opt-out to the log but not the transport', async () => {
  const { request, transport } = await observeRequests();
  transport.mockResolvedValueOnce(new Response('secret-marker'));
  const response = await request('https://example.com/api', { omitResponseBodyFromLogs: true });
  expect(transport.mock.lastCall![1]).not.toHaveProperty('omitResponseBodyFromLogs');
  expect(await response.text()).toBe('secret-marker');
  await vi.waitFor(() => expect(stream.readableLength).toBeGreaterThan(0));
  const record = readRecord();
  expect(record).toMatchObject({ status: 200, method: 'GET' });
  expect(record).not.toHaveProperty('response');
});

it('sends compressed bytes while logging the readable request and response', async () => {
  const { request, transport } = await observeRequests();
  const body = '{"message":"question"}';
  const url = 'https://example.com/api';
  const response = await request(url, {
    method: 'POST',
    body,
    compress: true,
    headers: new Headers({ 'X-Custom-Header': 'custom-value' }),
  });
  const sent = new Request(...transport.mock.lastCall!);
  expect(sent.headers.get('content-encoding')).toBe('gzip');
  expect(sent.headers.get('x-custom-header')).toBe('custom-value');
  expect(gunzipSync(await sent.arrayBuffer()).toString()).toBe(body);
  expect(await response.text()).toBe('ok');
  await vi.waitFor(() => expect(stream.readableLength).toBeGreaterThan(0));
  expect(readRecord()).toMatchObject({
    url,
    method: 'POST',
    requestBody: body,
    response: 'ok',
    status: 200,
  });
});

function readBatch() {
  const raw = stream.read(stream.readableLength).toString();
  expect(raw).not.toContain('secret-marker');
  return raw
    .trim()
    .split('\n')
    .map((line: string) => JSON.parse(line));
}

it('excludes reporting endpoints while logging host and path lookalikes', async () => {
  const { request, transport } = await observeRequests();
  const visible = [EVENTS_ENDPOINT + '.evil.example/collect', CONSENT_ENDPOINT + '-status'];
  for (const url of [
    R_ENDPOINT + '/test',
    CONSENT_ENDPOINT + '/test',
    EVENTS_ENDPOINT + '/test',
    ...visible,
  ]) {
    await request(new Request(url));
  }
  transport.mockRejectedValueOnce(new Error('offline'));
  await expect(request(R_ENDPOINT + '/test')).rejects.toThrow('offline');
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(readBatch()).toMatchObject(visible.map((url) => ({ url, method: 'GET' })));
});

it.each(['ordinary', 'connection'])(
  'logs a failed %s request with its context and redacted credentials',
  async (kind) => {
    const { request, transport } = await observeRequests();
    const url = 'https://secret-marker:secret-marker@target.example/hook?token=secret-marker';
    vi.stubEnv(
      'HTTP_PROXY',
      'https://secret-marker:secret-marker@proxy.example?token=secret-marker',
    );
    const cause =
      kind === 'connection'
        ? new TypeError('fetch failed', {
            cause: { stack: 'Error: connect ECONNREFUSED\n    at internalConnectMultiple' },
          })
        : new Error('Network error on ' + url);
    transport.mockRejectedValueOnce(cause);
    await expect(request(url, { method: 'POST', body: 'question' })).rejects.toBe(cause);
    const [input, error] = readBatch();
    expect(input).toMatchObject({
      url: expect.stringContaining('target.example/hook'),
      method: 'POST',
      requestBody: 'question',
    });
    expect(input).not.toHaveProperty('status');
    expect(error.message).toMatch(
      kind === 'connection'
        ? /check your network connectivity.*target\.example.*proxy\.example/
        : /Error in fetch:.*Network error/s,
    );
  },
);

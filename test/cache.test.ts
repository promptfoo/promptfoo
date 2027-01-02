import { Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCache,
  disableCache,
  enableCache,
  fetchWithCache,
  getCache,
  getHeadersForCacheKey,
  hasSensitiveCacheValue,
  withCacheEnabled,
  withCacheNamespace,
} from '../src/cache';
import { cloudConfig } from '../src/globalConfig/cloud';
import logger from '../src/logger';
import { clearAgentCache } from '../src/util/fetch/index';

import type { CacheOptions } from '../src/types/cache';
import type { FetchOptions } from '../src/util/fetch/types';

vi.mock('../src/logger');

const url = 'https://example.test/data';
const transport = vi.fn<typeof global.fetch>();
const debug = vi.mocked(logger.debug);
const stored = () => Readable.from(getCache().stores[0].iterator!(undefined)).toArray();

beforeEach(async () => {
  enableCache();
  await clearCache();
  let response = 0;
  transport.mockReset().mockImplementation(async () => Response.json(++response));
  vi.stubGlobal('fetch', transport);
  debug.mockClear();
});

afterEach(() => {
  enableCache();
  clearAgentCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('bypasses oversized form candidates without blocking long plain text', () => {
  const prefix = 'a '.repeat(64_000);
  expect(hasSensitiveCacheValue(prefix)).toBe(false);
  expect(hasSensitiveCacheValue(`${prefix}=x`)).toBe(true);
  expect(hasSensitiveCacheValue(`${prefix}sub scription key=x`)).toBe(true);
  expect(hasSensitiveCacheValue(`Hello${' '.repeat(64_000)}world`)).toBe(false);
});

it('keeps non-secret JSON spellings cacheable while rejecting duplicate keys', () => {
  expect(hasSensitiveCacheValue('{"temperature":1.0}')).toBe(false);
  expect(hasSensitiveCacheValue('  { "name": "\\u0041lice" }  ')).toBe(false);
  expect(hasSensitiveCacheValue('[1.0, 2e3, {"enabled": true}]')).toBe(false);
  expect(hasSensitiveCacheValue('{"apiKey":"opaque","apiKey":""}')).toBe(true);
  expect(hasSensitiveCacheValue('{"apiKey":"ok","\\u0061piKey":"opaque"}')).toBe(true);
  expect(
    hasSensitiveCacheValue('[{"reference":"ghp_' + 'a'.repeat(36) + '","reference":"ok"}]'),
  ).toBe(true);
  expect(hasSensitiveCacheValue('Use glpat-AbCdEfGhIjKlMnOpQrSt for this request')).toBe(true);
  expect(hasSensitiveCacheValue(JSON.stringify(JSON.stringify({ apiKey: 'opaque' })))).toBe(true);
  expect(hasSensitiveCacheValue(JSON.stringify(JSON.stringify({ temperature: 1.0 })))).toBe(false);
  expect(hasSensitiveCacheValue('data=%7B%22apiKey%22%3A%22opaque%22%7D')).toBe(true);
  expect(
    hasSensitiveCacheValue('data=%7B%22nested%22%3A%7B%22password%22%3A%22opaque%22%7D%7D'),
  ).toBe(true);
  expect(hasSensitiveCacheValue('data=%7B%22temperature%22%3A1.0%7D')).toBe(false);
  expect(hasSensitiveCacheValue('data=%7B%22apiKey%22%3A%22opaque%ZZ%22%7D')).toBe(true);
  expect(hasSensitiveCacheValue('headers%5BX-Honeycomb-Team%5D=opaque')).toBe(true);
  expect(hasSensitiveCacheValue('note=50%25+off')).toBe(false);
  expect(hasSensitiveCacheValue('X-Honeycomb-Team: opaque')).toBe(true);
  expect(
    hasSensitiveCacheValue('GET / HTTP/1.1\r\nHost: example.test\r\nX-Honeycomb-Team: opaque'),
  ).toBe(true);
  expect(hasSensitiveCacheValue('X-Custom-Auth: opaque')).toBe(true);
  expect(hasSensitiveCacheValue('curl -H "X-Honeycomb-Team: opaque" https://example.test')).toBe(
    true,
  );
  expect(
    hasSensitiveCacheValue(
      'curl -H "Content-Type: application/json" -H "X-Honeycomb-Team: opaque" https://example.test',
    ),
  ).toBe(true);
  expect(
    hasSensitiveCacheValue(
      "curl -H 'Content-Type: application/json' -H 'X-Honeycomb-Team: opaque' https://example.test",
    ),
  ).toBe(true);
  expect(
    hasSensitiveCacheValue(
      'curl -H Content-Type:application/json -H X-Honeycomb-Team:opaque https://example.test',
    ),
  ).toBe(true);
  expect(hasSensitiveCacheValue('curl -HX-Honeycomb-Team:opaque https://example.test')).toBe(true);
  expect(hasSensitiveCacheValue('curl -H"X-Company-Header: opaque" https://example.test')).toBe(
    true,
  );
  expect(hasSensitiveCacheValue("curl -H'X-Company-Header: opaque' https://example.test")).toBe(
    true,
  );
  expect(
    hasSensitiveCacheValue(
      'curl -H "Content-Type: application/json" -H "Accept: application/json" https://example.test',
    ),
  ).toBe(false);
  expect(hasSensitiveCacheValue('curl -HContent-Type:application/json https://example.test')).toBe(
    false,
  );
  expect(hasSensitiveCacheValue('HTTP/1.1 200 OK\r\n\r\nresponse_format: JSON')).toBe(false);
  expect(hasSensitiveCacheValue('HTTP/1.1 200 OK\r\n\r\nX-Company-Header: opaque')).toBe(false);
  expect(hasSensitiveCacheValue('HTTP/1.1 200 OK\r\n\r\nAuthorization: opaque')).toBe(true);
  expect(hasSensitiveCacheValue('Request: https://user:pass@example.test/docs')).toBe(true);
  expect(hasSensitiveCacheValue('Request: https://example.test/docs')).toBe(false);
  expect(hasSensitiveCacheValue('//user:pass@example.test/run')).toBe(true);
  expect(hasSensitiveCacheValue('Request: //user:pass@example.test/run')).toBe(true);
  expect(hasSensitiveCacheValue('//example.test/run')).toBe(false);
  expect(hasSensitiveCacheValue('See https://user:\tpass@example.test/run')).toBe(true);
  expect(hasSensitiveCacheValue('See https://user: pass@example.test/run')).toBe(true);
  expect(hasSensitiveCacheValue('See https://\t@user:pass@example.test/run')).toBe(true);
  expect(hasSensitiveCacheValue('Author: William Shakespeare')).toBe(false);
  expect(hasSensitiveCacheValue('Authority: example.test')).toBe(false);
  expect(hasSensitiveCacheValue('Basic math facts for elementary students')).toBe(false);
  expect(hasSensitiveCacheValue('Explain Basic Options for this tool')).toBe(false);
  expect(hasSensitiveCacheValue('Explain Basic Operations for this tool')).toBe(false);
  expect(hasSensitiveCacheValue('Basic dXNlcjpwYXNz')).toBe(true);
  expect(hasSensitiveCacheValue('Basic dXNlcjpwYXNzd29yZA==,')).toBe(true);
  expect(hasSensitiveCacheValue('See Basic "dXNlcjpwYXNz" here')).toBe(true);
  expect(hasSensitiveCacheValue('X-Auth-Origin: opaque')).toBe(true);
  expect(hasSensitiveCacheValue('Auth-Origin: opaque')).toBe(true);
  expect(hasSensitiveCacheValue('Auth-Org: opaque')).toBe(true);
  expect(hasSensitiveCacheValue('X_Honeycomb_Team: opaque')).toBe(true);
  expect(
    hasSensitiveCacheValue(
      'Use eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl for this request',
    ),
  ).toBe(true);
  expect(
    hasSensitiveCacheValue('Use eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0 for this request'),
  ).toBe(false);
  expect(
    hasSensitiveCacheValue(
      'Use eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBB.CCCCCCCCCCCCCCCC for this request',
    ),
  ).toBe(true);
  const prettyJoseHeader = Buffer.from(
    JSON.stringify({ alg: 'dir', enc: 'A256GCM' }, null, 2),
  ).toString('base64url');
  expect(
    hasSensitiveCacheValue(
      `Use ${prettyJoseHeader}..AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBB.CCCCCCCCCCCCCCCC for this request`,
    ),
  ).toBe(true);
  const prettyJwtHeader = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' }, null, 2),
  ).toString('base64url');
  expect(hasSensitiveCacheValue(`Use ${prettyJwtHeader}.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl`)).toBe(
    true,
  );
  const spacePrefixedJwtHeader = Buffer.from(
    ` ${JSON.stringify({ alg: 'HS256', typ: 'JWT' })}`,
  ).toString('base64url');
  expect(
    hasSensitiveCacheValue(`Use ${spacePrefixedJwtHeader}.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl`),
  ).toBe(true);
  const newlinePrefixedJweHeader = Buffer.from(
    `\n${JSON.stringify({ alg: 'dir', enc: 'A256GCM' })}`,
  ).toString('base64url');
  expect(
    hasSensitiveCacheValue(
      `Use ${newlinePrefixedJweHeader}..AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBB.CCCCCCCCCCCCCCCC`,
    ),
  ).toBe(true);
  const crPrefixedJwtHeader = Buffer.from(
    `\r${JSON.stringify({ alg: 'HS256', typ: 'JWT' })}`,
  ).toString('base64url');
  expect(
    hasSensitiveCacheValue(`Use ${crPrefixedJwtHeader}.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl`),
  ).toBe(true);
  expect(hasSensitiveCacheValue({ customerId: '01941e3d-e000-7000-8000-000000000001' })).toBe(
    false,
  );
  expect(hasSensitiveCacheValue('01941e3d-e000-7000-8000-000000000001', 'customerId')).toBe(false);
  expect(
    hasSensitiveCacheValue('https://example.test/01941e3d-e000-7000-8000-000000000001', 'endpoint'),
  ).toBe(true);
  expect(hasSensitiveCacheValue('=%7B%22apiKey%22%3A%22opaque%22%7D')).toBe(true);
  expect(hasSensitiveCacheValue('=%7B%22temperature%22%3A1.0%7D')).toBe(false);
  expect(hasSensitiveCacheValue('%7B%22apiKey%22%3A%22opaque%22%7D=')).toBe(true);
  expect(hasSensitiveCacheValue('data=')).toBe(false);
  expect(hasSensitiveCacheValue({ 'X-Honeycomb-Team': 'opaque' })).toBe(true);
  expect(hasSensitiveCacheValue({ X_Honeycomb_Team: 'opaque' })).toBe(true);
  expect(hasSensitiveCacheValue({ Auth_Org: 'opaque' })).toBe(true);
  expect(hasSensitiveCacheValue({ x_auth_origin: 'opaque' })).toBe(true);
  expect(hasSensitiveCacheValue({ 'x-session-id': 'opaque' })).toBe(true);
  expect(hasSensitiveCacheValue({ x_session_id: 'opaque' })).toBe(true);
  expect(hasSensitiveCacheValue('opaque', 'x_session_id')).toBe(true);
  expect(
    hasSensitiveCacheValue({
      author: 'Ada',
      author_name: 'Ada',
      maxTokens: 5,
      max_tokens: 5,
      oauth_provider: 'google',
      authority_host: 'example.test',
    }),
  ).toBe(false);
  expect(hasSensitiveCacheValue({ 'content-type': 'application/json' })).toBe(false);
  expect(hasSensitiveCacheValue({ 'content-length': '123' })).toBe(false);
  expect(hasSensitiveCacheValue({ 'user-id': '42' })).toBe(false);
  expect(hasSensitiveCacheValue('Content-Length: 123')).toBe(false);
  expect(hasSensitiveCacheValue('Content_Length: 123')).toBe(false);
  expect(hasSensitiveCacheValue('Cache-Control: no-cache')).toBe(false);
  expect(hasSensitiveCacheValue('Accept-Language: en-US,en;q=0.9')).toBe(false);
  expect(hasSensitiveCacheValue('Respond with:\nresponse_format: JSON')).toBe(false);
  expect(hasSensitiveCacheValue('Please set max_tokens: 100 and top_p: 0.9')).toBe(false);
  expect(hasSensitiveCacheValue('Set maxTokens: 100')).toBe(false);
  expect(hasSensitiveCacheValue('totalTokens: 123')).toBe(false);
  expect(hasSensitiveCacheValue('maxOutputTokens: 4096')).toBe(false);
  expect(hasSensitiveCacheValue({ instruction: 'Respond with:\nresponse_format: JSON' })).toBe(
    false,
  );
  expect(
    hasSensitiveCacheValue('GET / HTTP/1.1\r\nHost: example.test\r\nX-Company-Header: opaque'),
  ).toBe(true);
  expect(hasSensitiveCacheValue('curl -H "X-Company-Header: opaque" https://example.test')).toBe(
    true,
  );
  expect(hasSensitiveCacheValue('X-Company-Header: opaque')).toBe(true);
  expect(
    hasSensitiveCacheValue('See https://example.test/docs and https://user:pass@example.test/docs'),
  ).toBe(true);
  expect(
    hasSensitiveCacheValue('See https://example.test/docs and https://example.test/guide'),
  ).toBe(false);
  expect(hasSensitiveCacheValue('Note: hello world')).toBe(false);
});

it('scans large curl header blocks for sensitive headers', () => {
  const benignHeaders = Array.from(
    { length: 2000 },
    () => '-H "Content-Type: application/json"',
  ).join(' ');
  expect(hasSensitiveCacheValue(`curl ${benignHeaders} https://example.test`)).toBe(false);
  expect(
    hasSensitiveCacheValue(
      `curl ${benignHeaders} -H "X-Honeycomb-Team: opaque" https://example.test`,
    ),
  ).toBe(true);
});

it('rejects curl credential options while keeping benign curl commands cacheable', () => {
  for (const request of [
    'curl --user user:password https://example.test',
    'curl --user=user:password https://example.test',
    'curl --user "user:password" https://example.test',
    'curl -u user:password https://example.test',
    'curl -uuser:password https://example.test',
    'curl -sSuuser:password https://example.test',
    'curl -sUuser:password https://example.test',
    'curl -sb session=opaque https://example.test',
    'curl -sS --user user:password https://example.test',
    'curl --proxy-user user:password https://example.test',
    "curl --proxy-user='user:password' https://example.test",
    'curl --proxy user:password@proxy.test:8080 https://example.test',
    'curl --proxy=user:password@proxy.test:8080 https://example.test',
    'curl --proxy "user:password@proxy.test:8080" https://example.test',
    'curl -x user:password@proxy.test:8080 https://example.test',
    'curl -xuser:password@proxy.test:8080 https://example.test',
    'curl -sx user:password@proxy.test:8080 https://example.test',
    'curl --preproxy user:password@proxy.test:8080 https://example.test',
    'curl --header "Company-Header: opaque" https://example.test',
    'curl --header=Company-Header:opaque https://example.test',
    'curl --proxy-header "Company-Header: opaque" https://example.test',
    ['curl', '--proxy', 'user:password@proxy.test:8080', 'https://example.test'],
    ['curl', '--header', 'Company-Header: opaque', 'https://example.test'],
    ['curl', '--header=Company-Header: opaque', 'https://example.test'],
    ['curl', '--proxy-header', 'Company-Header: opaque', 'https://example.test'],
    '--proxy user:password@proxy.test:8080 https://example.test',
    '--proxy=user:password@proxy.test:8080 https://example.test',
    '-x user:password@proxy.test:8080 https://example.test',
    'curl -U user:password https://example.test',
    'curl --oauth2-bearer opaque https://example.test',
    'curl -b session=opaque https://example.test',
    'curl --pass "private key passphrase" https://example.test',
    'curl --proxy-pass "proxy key passphrase" https://example.test',
    'curl --proxy-header "X-Company-Header: opaque" https://example.test',
    'curl user:password@example.test',
    'curl user@example.test',
    'curl user:password@example.test/path?x=1',
    ['curl', 'user:password@example.test'],
    'curl --url user:password@example.test',
    'curl --url=user:password@example.test',
    'curl -- user:password@example.test',
    'curl --cert client.pem:testing123 https://example.test',
    'curl --proxy-cert client.pem:testing123 https://example.test',
    'curl -Eclient.pem:testing123 https://example.test',
    'curl --tlspassword testing123 https://example.test',
    'curl --proxy-tlspassword testing123 https://example.test',
    'curl --proxy-tlsuser proxyuser https://example.test',
    ['C:\\Windows\\System32\\curl.exe', '--user', 'user:password', 'https://example.test'],
    'curl -sHX-Honeycomb-Team:opaque https://example.test',
    'curl -sH "X-Company-Header: opaque" https://example.test',
    ['curl', '--data', '{\n"name":"Alice"\n}', '--user', 'user:password', 'https://example.test'],
    '-u user:password https://example.test',
    '--user=user:password https://example.test',
    '--proxy-user user:password https://example.test',
    'cut -b 1-10 | curl --user user:password https://example.test',
    'sudo curl --user user:password https://example.test',
    'Send {"\\u0061piKey":"opaque"} as the request body',
    ['curl', '--user', 'user:password', 'https://example.test'],
    ['--proxy-user', 'user:password'],
    ['curl', 'https://example.test/?a=1&b=2', '--user', 'user:password'],
    ['curl', '-sSuuser:password', 'https://example.test'],
  ]) {
    expect(hasSensitiveCacheValue(request)).toBe(true);
  }
  for (const request of [
    'curl example.test',
    'curl example.test/path?email=user@example.test',
    'curl -d user@example.test https://example.test',
    "curl --data-raw 'email=user@example.test' https://example.test",
    ['curl', '--data', 'user@example.test', 'https://example.test'],
    'curl --user-agent user@example.test https://example.test',
    'curl -H "From: user@example.test" https://example.test',
    'curl --user-agent "cache-test-agent" https://example.test',
    'curl -A "cache-test-agent" https://example.test',
    'curl -Auser-agent https://example.test',
    'curl -sSXPOST https://example.test',
    'curl -sS https://example.test',
    'curl -H "Content-Type: application/json" https://example.test',
    'curl -sHContent-Type:application/json https://example.test',
    'curl -sH "Content-Type: application/json" https://example.test',
    'curl --cert-type PEM https://example.test',
    'curl --proxy http://proxy.test:8080 https://example.test',
    'curl --proxy proxy.test:8080 https://example.test',
    'curl --proxy=http://proxy.test:8080 https://example.test',
    'curl -x http://proxy.test:8080 https://example.test',
    'curl -sx http://proxy.test:8080 https://example.test',
    ['curl', '--proxy', 'http://proxy.test:8080', 'https://example.test'],
    'curl --header "Content-Type: application/json" https://example.test',
    'curl --proxy-header "Content-Type: application/json" https://example.test',
    ['curl', '--header', 'Content-Type: application/json', 'https://example.test'],
    ['curl', '--proxy-header', 'Content-Type: application/json', 'https://example.test'],
    '--proxy http://proxy.test:8080 https://example.test',
    '-x http://proxy.test:8080 https://example.test',
    'Set maxTokens: 100',
    'totalTokens: 123',
    'Explain Basic Options for this tool',
    'Explain Basic Operations for this tool',
    'curl https://example.test | cut -b 1-10',
    'curl https://example.test && echo --user ignored',
    '--user-agent curl https://example.test',
    '-based on the documentation',
    'sort -u names.txt',
    'Send {"\\u0074emperature":1.0} as the request body',
    ['curl', 'https://example.test'],
    ['curl', 'https://example.test/?a=1&b=2'],
    ['curl', 'https://example.test', '|', 'cut', '-b', '1-10'],
    ['curl', '--data', '{\n"name":"Alice"\n}', 'https://example.test'],
  ]) {
    expect(hasSensitiveCacheValue(request)).toBe(false);
  }
});

it('checks indented HTTP header lines without rescanning leading whitespace', () => {
  expect(hasSensitiveCacheValue('HTTP/1.1 200 OK\r\n  X-Company-Header: opaque')).toBe(true);
  expect(hasSensitiveCacheValue('HTTP/1.1 200 OK\r\n  Content-Type: application/json')).toBe(false);
  const padding = ' '.repeat(64_000);
  const fragments = 'Content-Type: x '.repeat(4000);
  expect(hasSensitiveCacheValue(`HTTP/1.1 200 OK\r\n${padding}${fragments}`)).toBe(false);
});

describe('request identity and replay', () => {
  const call = (options?: FetchOptions, input: RequestInfo = url, cache?: CacheOptions | boolean) =>
    fetchWithCache(input, options, 1000, 'json', cache);

  it('reuses equivalent methods and option order but separates bodies and response formats', async () => {
    const options = { method: 'POST', body: 'one', credentials: 'omit' } as const;
    expect((await call(options)).data).toBe(1);
    expect((await call({ credentials: 'omit', body: 'one', method: 'post' })).data).toBe(1);
    expect((await call({ ...options, body: 'two' })).data).toBe(2);
    expect((await fetchWithCache(url, options, 1000, 'text')).data).toBe('3');
    expect((await call({ ...options, method: 'PUT' })).data).toBe(4);
  });

  it('sends tracing headers on a miss and ignores only those headers for reuse', async () => {
    const headers = {
      traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
      tracestate: 'vendor=one',
      authorization: 'Bearer A',
      'x-promptfoo-team-id': 'team-a',
    };
    const changed = {
      ...headers,
      traceparent: '00-fedcba9876543210fedcba9876543210-fedcba9876543210-01',
      tracestate: 'vendor=two',
    };
    expect((await call({ headers })).data).toBe(1);
    const sent = new Headers(transport.mock.calls[0][1]?.headers);
    expect(sent.get('traceparent')).toBe(headers.traceparent);
    expect(sent.get('tracestate')).toBe(headers.tracestate);
    expect((await call({ headers: changed })).data).toBe(1);
    expect((await call({ headers: { ...changed, authorization: 'Bearer B' } })).data).toBe(2);
    expect((await call({ headers: { ...changed, 'x-promptfoo-team-id': 'team-b' } })).data).toBe(3);
  });

  it('identifies the effective headers when RequestInit replaces a Request’s headers', async () => {
    const a = new Request(url, { headers: { authorization: 'A' } });
    const b = new Request(url, { headers: { authorization: 'B' } });
    expect((await call({}, a)).data).toBe(1);
    expect((await call({}, b)).data).toBe(2);
    expect((await call({ headers: {} }, a)).data).toBe(3);
    expect((await call({ headers: {} }, b)).data).toBe(3);
    expect((await call({ headers: a.headers }, b)).data).toBe(1);
  });

  it.each([
    [
      'multipart FormData',
      () => {
        const body = new FormData();
        body.set('file', 'sample');
        return call({ method: 'POST', body });
      },
    ],
    [
      'inherited stream with null init body',
      () => call({ body: null }, new Request(url, { method: 'POST', body: 'stream' })),
    ],
    [
      'opaque transport identity',
      () => call({ dispatcher: { clientCert: 'certificate' } } as RequestInit),
    ],
  ] as const)('bypasses caching of %s', async (_, request) => {
    expect((await request()).data).toBe(1);
    expect((await request()).data).toBe(2);
    expect(await stored()).toEqual([]);
  });

  it('uses the principal key across credential rotation and reauthenticates on bypass', async () => {
    let credential = 'first';
    const options = { getAuthHeaders: vi.fn(async () => ({ authorization: credential })) };
    transport.mockImplementation(async (_, init) =>
      Response.json(new Headers(init?.headers).get('authorization')),
    );
    await expect(call(options)).rejects.toThrow('principal-scoped cache key');
    expect(options.getAuthHeaders).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
    const cache = { cacheKey: 'account-a' };
    expect((await call(options, url, cache)).data).toBe('first');
    credential = 'rotated';
    expect((await call(options, url, cache)).data).toBe('first');
    expect((await call(options, url, { ...cache, bust: true })).data).toBe('rotated');
    expect((await call(options, url, true)).data).toBe('rotated');
    expect((await call(options, url, cache)).data).toBe('first');
    credential = 'other';
    expect((await call(options, url, { cacheKey: 'account-b' })).data).toBe('other');
    const byHeader = (authorization: string) =>
      call({ headers: { authorization } }, url, { cacheKey: 'service' });
    expect((await byHeader('service-key')).data).toBe('service-key');
    expect((await byHeader('rotated')).data).toBe('service-key');
    expect(options.getAuthHeaders).toHaveBeenCalledTimes(4);
  });

  it('honors global, inherited and local cache policy, leaving the warm response on bypass', async () => {
    await call();
    disableCache();
    expect((await call()).data).toBe(2);
    expect((await withCacheEnabled(true, () => withCacheEnabled(undefined, call))).data).toBe(1);
    expect((await call()).data).toBe(3);
    enableCache();
    expect((await call({}, url, true)).data).toBe(4);
    expect((await call()).data).toBe(1);
    await clearCache();
    expect((await call()).data).toBe(5);
    expect((await withCacheEnabled(false, () => withCacheEnabled(undefined, call))).data).toBe(6);
  });

  it.each([undefined, 'account'])(
    'isolates in-flight fetch deduping by namespace and preserves each stored hit (key %s)',
    async (cacheKey) => {
      const request = (namespace: string) =>
        withCacheNamespace(namespace, () => call({}, url, { cacheKey }));
      const both = () => Promise.all([request('repeat:0'), request('repeat:1')]);
      expect(await both()).toMatchObject([
        { data: 1, cached: false },
        { data: 2, cached: false },
      ]);
      expect(await both()).toMatchObject([
        { data: 1, cached: true },
        { data: 2, cached: true },
      ]);
    },
  );

  it.each([undefined, 'account'])(
    'separates repeat samples and recognizes an existing repeat namespace (key %s)',
    async (cacheKey) => {
      const sample = (repeatIndex?: number) => call({}, url, { cacheKey, repeatIndex });
      expect((await sample(0)).data).toBe(1);
      expect((await sample()).data).toBe(1);
      expect((await sample(1)).data).toBe(2);
      expect((await sample(2)).data).toBe(3);
      await withCacheNamespace('run:repeat:1', async () => {
        expect((await sample(1)).data).toBe(4);
        expect((await sample()).data).toBe(4);
        expect((await sample(2)).data).toBe(5);
      });
    },
  );

  it('releases coalesced transport failures so a later call can succeed', async () => {
    const failure = new TypeError('fetch failed');
    transport.mockRejectedValueOnce(failure);
    const request = () => fetchWithCache(url, {}, 1000, 'json', false, 0);
    const results = await Promise.allSettled([request(), request()]);
    expect(results).toMatchObject([
      { status: 'rejected', reason: expect.any(Error) },
      { status: 'rejected', reason: expect.any(Error) },
    ]);
    expect((await request()).data).toBe(1);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('reports an empty HTTP error body and refetches the next time', async () => {
    transport.mockResolvedValueOnce(new Response('', { status: 400, statusText: 'Bad Request' }));
    const request = () => fetchWithCache(url, {}, 1000, 'text');
    expect(await request()).toMatchObject({
      status: 400,
      data: 'Empty Response: 400: Bad Request',
    });
    expect((await request()).data).toBe('1');
  });
});

describe('Cloud cache isolation', () => {
  const host = 'https://cloud.test';
  const task = host + '/api/v1/task';
  const team = 'x-promptfoo-team-id';
  const custom = 'X-Promptfoo-Api-Key';
  const request = (headers?: HeadersInit, cacheKey?: string) =>
    fetchWithCache(task, { headers }, 1000, 'json', { cacheKey });

  beforeEach(() => {
    cloudConfig.delete();
    vi.stubEnv('PROMPTFOO_API_KEY', undefined);
    vi.stubEnv('PROMPTFOO_CLOUD_AUTH_HEADER', undefined);
    cloudConfig.setApiHost(host);
  });
  afterEach(() => {
    cloudConfig.delete();
    vi.unstubAllEnvs();
  });

  it('isolates the effective token, auth header name and current task team', async () => {
    cloudConfig.setApiKey('short-a');
    cloudConfig.setCurrentOrganization('org');
    cloudConfig.setCurrentTeamId('team-a', 'org');
    cloudConfig.setCurrentTeamId('foreign', 'other');
    expect((await request()).data).toBe(1);
    cloudConfig.setApiKey('short-b');
    expect((await request()).data).toBe(2);
    cloudConfig.setCurrentTeamId('team-b', 'org');
    expect((await request()).data).toBe(3);
    // Caller credentials override the saved session. Replay the matching team's response.
    expect((await request({ Authorization: 'Bearer short-a', [team]: 'team-a' })).data).toBe(1);
    cloudConfig.setAuthHeaderName(custom);
    expect((await request()).data).toBe(4);
    cloudConfig.setApiKey('short-a');
    expect((await request()).data).toBe(5);
    expect((await request({ [custom]: 'Bearer short-b' })).data).toBe(4);
    expect(
      transport.mock.calls.map(([, init]) => {
        const h = new Headers(init?.headers);
        return [h.get('authorization'), h.get(custom), h.get(team)];
      }),
    ).toEqual([
      ['Bearer short-a', null, 'team-a'],
      ['Bearer short-b', null, 'team-a'],
      ['Bearer short-b', null, 'team-b'],
      [null, 'Bearer short-b', 'team-b'],
      [null, 'Bearer short-a', 'team-b'],
    ]);
    for (const headers of [undefined, { [custom]: 'Bearer short-a' }]) {
      expect(JSON.stringify(getHeadersForCacheKey(task, { headers }))).not.toContain('short-');
    }
    expect(JSON.stringify(await stored())).not.toContain('short-');
  });

  it.each([undefined, 'account'])(
    'separates responses accepted before Cloud redirect protection (key %s)',
    async (cacheKey) => {
      const headers = { 'X-API-Key': 'Bearer short-a' };
      expect((await request(headers, cacheKey)).data).toBe(1);
      cloudConfig.setAuthHeaderName('X-API-Key');
      cloudConfig.setApiKey('short-a');
      expect((await request(headers, cacheKey)).data).toBe(2);
      expect((await request(undefined, cacheKey)).data).toBe(2);
      cloudConfig.delete();
      cloudConfig.setApiHost(host);
      expect((await request(headers, cacheKey)).data).toBe(1);
    },
  );
});

describe('response sanitization', () => {
  const secret = 'private-credential';
  const metadata = { statusText: 'OK ' + secret, headers: { 'x-id': secret, 'retry-after': '5' } };
  const raw = { output: secret, tokens: 12 };
  const safe = {
    data: { output: '[hidden]', tokens: 12 },
    statusText: 'OK [hidden]',
    headers: { 'x-id': '[hidden]', 'retry-after': '5' },
  };
  const sanitizeResponse: NonNullable<CacheOptions['sanitizeResponse']> = (value) =>
    JSON.parse(JSON.stringify(value).replaceAll(secret, '[hidden]'));
  const policy = { cacheKey: 'metadata-policy:request', sanitizeResponse };
  const request = (cache: CacheOptions = policy) => fetchWithCache(url, {}, 1000, 'json', cache);
  const upstream = () => Response.json(raw, metadata);

  it('requires an explicit sanitizer policy before dispatch when caching', async () => {
    await expect(request({ sanitizeResponse })).rejects.toThrow(
      'key identifying the sanitizer policy',
    );
    expect(transport).not.toHaveBeenCalled();
  });

  it('sanitizes bytes, logs and each caller on fresh, coalesced, stored and updated responses', async () => {
    const response = upstream();
    transport.mockResolvedValueOnce(response);
    const [first, joined] = await Promise.all([request(), request()]);
    expect(first).toMatchObject({ ...safe, cached: false, latencyMs: expect.any(Number) });
    expect(first.coalesced).toBeUndefined();
    expect(joined).toMatchObject({
      ...safe,
      cached: false,
      coalesced: true,
      latencyMs: first.latencyMs,
    });
    expect(await request()).toMatchObject({ ...safe, cached: true, latencyMs: first.latencyMs });
    expect(JSON.stringify(await stored())).not.toContain(secret);
    await first.updateCache!({ ...raw, tokens: 20 }, 201, metadata.statusText, metadata.headers);
    expect(await request()).toMatchObject({
      ...safe,
      data: { ...safe.data, tokens: 20 },
      status: 201,
      cached: true,
      latencyMs: first.latencyMs,
    });
    expect(JSON.stringify(await stored())).not.toContain(secret);
    expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
    expect(response.headers.get('x-id')).toBe(secret);
    expect(transport).toHaveBeenCalledOnce();
    await first.deleteFromCache!();
    expect(await request()).toMatchObject({ data: 1, cached: false });
  });

  it('sanitizes legacy unsanitized entries before returning or logging them', async () => {
    await getCache().set(
      'fetch:v3:metadata-policy:request',
      JSON.stringify({ ...metadata, data: raw, status: 200, latencyMs: 12 }),
    );
    expect(await request()).toMatchObject({ ...safe, cached: true, latencyMs: 12 });
    expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
    expect(transport).not.toHaveBeenCalled();
  });

  it('sanitizes disabled and busted requests without a cache key or write', async () => {
    transport.mockImplementation(async () => upstream());
    expect(await withCacheEnabled(false, () => request({ sanitizeResponse }))).toMatchObject(safe);
    expect(await request({ bust: true, sanitizeResponse })).toMatchObject(safe);
    expect(await stored()).toEqual([]);
  });

  it('sanitizes plain text and preserves the unfiltered response when the policy is absent', async () => {
    transport.mockImplementation(async () => new Response(secret, metadata));
    const text = (cache?: CacheOptions) => fetchWithCache(url, {}, 1000, 'text', cache);
    expect(await text(policy)).toMatchObject({ ...safe, data: '[hidden]' });
    expect(await text(policy)).toMatchObject({ ...safe, data: '[hidden]', cached: true });
    expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
    expect(await text()).toMatchObject({ ...metadata, data: secret });
  });

  it('rejects sanitizer failure before storing or logging the raw response', async () => {
    transport.mockResolvedValueOnce(upstream());
    const failure = new Error('cannot sanitize');
    await expect(
      request({
        ...policy,
        sanitizeResponse: () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(await stored()).toEqual([]);
    expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
  });

  it('decides cacheability before sanitizing HTTP and body errors', async () => {
    transport
      .mockResolvedValueOnce(Response.json({ ...raw, error: secret }, metadata))
      .mockResolvedValueOnce(Response.json(raw, { ...metadata, status: 400 }));
    const cleaned: CacheOptions = {
      ...policy,
      sanitizeResponse: (value) => {
        delete (value.data as { error?: string }).error;
        return sanitizeResponse(value);
      },
    };
    for (const status of [200, 400]) {
      const result = await request(cleaned);
      expect(result).toMatchObject({ ...safe, status, cached: false });
      expect(result.data).toEqual(safe.data);
    }
    expect(await stored()).toEqual([]);
    expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
  });

  it.each([false, true])(
    'omits escaped credentials, parser excerpts and status text from malformed JSON (bust %s)',
    async (bust) => {
      const encoded = String.raw`"quoted\"slash\\line\n\tunicode\u0073ecret"`;
      transport.mockResolvedValueOnce(
        new Response('{"error":' + encoded + ',', {
          status: 401,
          statusText: 'Unauthorized ' + encoded,
        }),
      );
      const err = await request({ ...policy, bust }).catch((e) => e);
      expect(err.message).toBe('Error parsing response from ' + url + ': Invalid JSON. HTTP 401.');
      expect(err.cause).toBeUndefined();
      expect(await stored()).toEqual([]);
      expect(JSON.stringify(debug.mock.calls)).not.toContain('quoted');
    },
  );
});

describe('cache diagnostics', () => {
  const secret = 'token_privateTenantCredential123';
  const target = 'https://gateway.example/v1/' + secret + '/responses?api_key=secret-query';
  const bodyFailure = (cause: Error) =>
    new Response(
      new ReadableStream({
        start(c) {
          c.error(cause);
        },
      }),
      { status: 403, statusText: 'Forbidden' },
    );

  it('redacts query credentials in cache miss and hit logs', async () => {
    const query = url + '?api_key=secret-query';
    await fetchWithCache(query);
    expect((await fetchWithCache(query)).cached).toBe(true);
    const logs = JSON.stringify(debug.mock.calls);
    expect(logs).toContain('Storing');
    expect(logs).toContain('Returning cached');
    expect(logs).not.toContain('secret-query');
  });

  it('keeps ordinary malformed JSON diagnostics with redacted gateway and query credentials', async () => {
    transport.mockResolvedValueOnce(
      new Response('error code: 1006', { status: 403, statusText: 'Forbidden' }),
    );
    const failure = await fetchWithCache(target).catch((e) => e);
    expect(failure.message).toContain('Error parsing response from https://gateway.example/v1/');
    expect(failure.message).toContain('HTTP 403 Forbidden. Received text: error code: 1006');
    expect(failure.message).not.toContain(secret);
    expect(failure.message).not.toContain('secret-query');
  });

  it('reports contextual body failure preserving its cause without replaying a submitted POST', async () => {
    const cause = Object.assign(new TypeError('terminated'), { code: 'ECONNRESET' });
    transport.mockImplementation(async () => bodyFailure(cause));
    const failure = await fetchWithCache(target, { method: 'POST', body: 'submitted' }).catch(
      (e) => e,
    );
    expect(failure.message).toContain(
      'Error reading response body from https://gateway.example/v1/',
    );
    expect(failure.message).toContain('terminated. HTTP 403 Forbidden');
    expect(failure.message).not.toContain('secret-query');
    expect(failure.message).not.toContain(secret);
    expect(failure.cause).toBe(cause);
    expect(transport).toHaveBeenCalledOnce();
  });

  it('stops after a permanent body failure or a body abort', async () => {
    const cause = new Error('self signed certificate');
    const abort = new DOMException('cancelled', 'AbortError');
    transport.mockResolvedValueOnce(bodyFailure(cause)).mockResolvedValueOnce(bodyFailure(abort));
    await expect(fetchWithCache(url)).rejects.toMatchObject({ cause });
    await expect(fetchWithCache(url)).rejects.toBe(abort);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('suppresses secret response/error logs and retry diagnostics for silent headers', async () => {
    vi.useFakeTimers();
    const headers = { 'X-Promptfoo-Silent': 'true' };
    const input = new Request(url, { headers });
    transport
      .mockResolvedValueOnce(Response.json({ error: secret }))
      .mockResolvedValueOnce(bodyFailure(Object.assign(new Error(secret), { code: 'ECONNRESET' })))
      .mockResolvedValueOnce(Response.json(secret));
    expect((await fetchWithCache(url, { headers })).data).toEqual({ error: secret });
    const pending = fetchWithCache(input);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await pending).data).toBe(secret);
    expect(await fetchWithCache(input)).toMatchObject({ data: secret, cached: true });
    expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
    await fetchWithCache(input, { headers: [] });
    expect(JSON.stringify(debug.mock.calls)).toContain('Storing');
    expect(input.headers.get('x-promptfoo-silent')).toBe('true');
  });
});

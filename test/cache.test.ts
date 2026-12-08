import { Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCache,
  disableCache,
  enableCache,
  FetchResponseParseError,
  fetchWithCache,
  getCache,
  getHeadersForCacheKey,
  withCacheEnabled,
  withCacheNamespace,
} from '../src/cache';
import { cloudConfig } from '../src/globalConfig/cloud';
import logger from '../src/logger';
import { clearAgentCache } from '../src/util/fetch/index';
import { withFetchRetryContext } from '../src/util/fetch/retryContext';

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

describe('caller response validation', () => {
  const headers = { 'x-promptfoo-silent': 'true' };
  const call = (policy?: CacheOptions['isResponseCacheable']) =>
    fetchWithCache(url, { headers }, 1000, 'json', { isResponseCacheable: policy });

  it('shares the transport but never publishes responses rejected by the same policy', async () => {
    const reject = () => false;
    const [first, second] = await Promise.all([call(reject), call(reject)]);
    expect(first).toMatchObject({ cached: false, data: 1 });
    expect(second).toMatchObject({ cached: false, coalesced: true, data: 1 });
    expect(await stored()).toEqual([]);
    expect(await call(reject)).toMatchObject({ cached: false, data: 2 });
  });

  it('isolates in-flight responses for different validation policies', async () => {
    const accept = vi.fn(() => true);
    const reject = vi.fn(() => false);
    await Promise.all([call(accept), call(reject)]);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(accept).toHaveBeenCalledOnce();
    expect(reject).toHaveBeenCalledOnce();
    expect(await call(reject)).toMatchObject({ cached: false, data: 3 });
    expect(await stored()).toEqual([]);
  });

  it('evicts invalid hits before refetching, including when validation throws', async () => {
    await call();
    const validate = (data: unknown) => {
      if (data === 1) {
        throw new Error('malformed response');
      }
      return data === 2;
    };
    const result = await call(validate);
    expect(result).toMatchObject({ cached: false, data: 2 });
    await result.updateCache!(3, 200, 'OK');
    expect(await call(validate)).toMatchObject({ cached: true, data: 2 });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('shares transport only when deadlines and effective retry counts agree', async () => {
    const responses = await Promise.all([
      withFetchRetryContext(0, () => call()),
      withFetchRetryContext(1, () => call()),
      fetchWithCache(url, { headers }, 1000, 'json', false, 1),
      fetchWithCache(url, { headers }, 500, 'json', false, 1),
    ]);
    expect(responses[1].data).toBe(responses[2].data);
    expect(transport).toHaveBeenCalledTimes(3);
  });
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

  it.each([false, true])('redacts malformed JSON for a silent Request (bust %s)', async (bust) => {
    const request = new Request(url, { headers: { 'x-promptfoo-silent': 'true' } });
    transport.mockResolvedValueOnce(new Response(secret, { status: 403, statusText: secret }));
    const error = await fetchWithCache(request, {}, 1000, 'json', bust).catch((e) => e);
    expect(error).toBeInstanceOf(FetchResponseParseError);
    expect(error).toMatchObject({ status: 403, responseLength: secret.length });
    expect(error.message).not.toContain(secret);
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
  });

  it.each([true, false])(
    'isolates concurrent parse errors (silent first %s)',
    async (silentFirst) => {
      transport.mockImplementation(async () => new Response(secret));
      const request = (silent: boolean) =>
        fetchWithCache(
          url,
          silent ? { headers: { 'x-promptfoo-silent': 'true' } } : {},
          1000,
          'json',
          { cacheKey: 'shared-key' },
        );
      const first = request(silentFirst);
      const second = request(!silentFirst);
      await Promise.all([
        expect(silentFirst ? first : second).rejects.toBeInstanceOf(FetchResponseParseError),
        expect(silentFirst ? second : first).rejects.toThrow(secret),
      ]);
      expect(transport).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps silent responses out of ordinary logs when callers supply the same key', async () => {
    transport.mockResolvedValueOnce(Response.json(secret));
    const headers = { 'x-promptfoo-silent': 'true' };
    const policy = { cacheKey: 'shared-key' };
    await fetchWithCache(url, { headers }, 1000, 'json', policy);
    expect(await fetchWithCache(url, { headers }, 1000, 'json', policy)).toMatchObject({
      cached: true,
      data: secret,
    });
    expect(await fetchWithCache(url, {}, 1000, 'json', policy)).toMatchObject({ cached: false });
    expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
  });

  it.each(['Error', 'AbortError'])('redacts silent body failures, preserving %s', async (name) => {
    transport.mockResolvedValueOnce(bodyFailure(Object.assign(new Error(secret), { name })));
    const error = await fetchWithCache(url, { headers: { 'x-promptfoo-silent': 'true' } }).catch(
      (e) => e,
    );
    expect(error.name).toBe(name);
    expect(error.message).not.toContain(secret);
    expect(error.cause).toBeUndefined();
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

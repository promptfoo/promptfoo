import { createServer, type RequestListener, type Server } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import cliState from '../src/cliState';
import logger from '../src/logger';
import { HttpProvider } from '../src/providers/http';
import { clearAgentCache, fetchWithProxy } from '../src/util/fetch/index';
import identity from './fixtures/package-artifact/jks-test-identity.json';
import { configDirectory, listen } from './providers/http/receiver';
import { mockProcessEnv, PROXY_ENV_KEYS } from './util/utils';

const payload = { message: 'compressed response '.repeat(24) };
const json = Buffer.from(JSON.stringify(payload));
const gzip = gzipSync(json);

beforeEach(() => mockProcessEnv({}, { clearPrefixes: PROXY_ENV_KEYS }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearAgentCache();
});

function reply(body: Buffer, encoding?: string, status = 200, chunked = false): RequestListener {
  return (_req, res) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('X-Request-Id', 'receipt');
    if (encoding) {
      res.setHeader('Content-Encoding', encoding);
    }
    if (chunked) {
      res.write(body.subarray(0, 1));
      res.end(body.subarray(1));
    } else {
      res.setHeader('Content-Length', body.length);
      res.end(body);
    }
  };
}

it.each([
  ['gzip', 200, false, gzip],
  ['gzip, br', 200, false, brotliCompressSync(gzip)],
  ['deflate', 200, true, deflateSync(json)],
  ['br', 500, false, brotliCompressSync(json)],
] as const)(
  'decodes %s at HTTP %i (chunked=%s) exactly once',
  async (encoding, status, chunked, body) => {
    const url = await listen(createServer(reply(body, encoding, status, chunked)));
    const response = await fetchWithProxy(url);
    expect(response.status).toBe(status);
    expect(response.headers.get('x-request-id')).toBe('receipt');
    expect(await response.json()).toEqual(payload);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.has('content-encoding')).toBe(false);
    expect(response.headers.has('content-length')).toBe(false);
  },
);

it('rejects responses that expand past 64 MiB', async () => {
  const oversized = gzipSync(Buffer.alloc(64 * 1024 * 1024 + 1));
  const url = await listen(createServer(reply(oversized, 'gzip')));
  await expect(
    fetchWithProxy(url).then((response) => response.arrayBuffer()),
  ).rejects.toMatchObject({
    cause: { code: 'UND_ERR_RES_EXCEEDED_MAX_SIZE' },
  });
});

it.each(['GET', 'HEAD'])('preserves the uncompressed length on %s', async (method) => {
  const url = await listen(createServer(reply(json)));
  const response = await fetchWithProxy(url, { method });
  expect(response.headers.get('content-length')).toBe(String(json.length));
  expect(await response.text()).toBe(method === 'HEAD' ? '' : json.toString());
});

it('returns original bytes, encoding and length when decoding is unsupported', async () => {
  const url = await listen(createServer(reply(gzip, 'x-snappy')));
  const response = await fetchWithProxy(url);
  expect(response.headers.get('content-encoding')).toBe('x-snappy');
  expect(response.headers.get('content-length')).toBe(String(gzip.length));
  expect(Buffer.from(await response.arrayBuffer())).toEqual(gzip);
});

it('sends the native POST Request body when signal: null clears an inherited abort', async () => {
  const url = await listen(
    createServer(async (req, res) => {
      res.setHeader('Content-Encoding', 'gzip');
      res.end(gzipSync(await buffer(req)));
    }),
  );
  const request = new Request(url, {
    method: 'POST',
    body: 'hello-streamed',
    signal: AbortSignal.abort(),
  });
  const response = await fetchWithProxy(request, { signal: null });
  expect(await response.text()).toBe('hello-streamed');
});

const { cert, key } = identity;
const secure = (name: string) => createSecureServer({ cert, key }, reply(Buffer.from(name)));

it('decodes gzip and strips compressed headers through the HTTP provider TLS dispatcher', async () => {
  const url = await listen(createSecureServer({ cert, key }, reply(gzip, 'gzip')), 'https');
  const provider = new HttpProvider(url, {
    config: { method: 'GET', tls: { ca: cert }, maxRetries: 0 },
  });
  const result = await provider.callApi('unused');

  expect(result.output).toEqual(payload);
  expect(result.metadata).toHaveProperty('http.headers.x-request-id', 'receipt');
  expect(result.metadata).not.toHaveProperty('http.headers.content-encoding');
  expect(result.metadata).not.toHaveProperty('http.headers.content-length');
});

async function tunnel(target: Server, encrypted = false) {
  const authorizations: (string | undefined)[] = [];
  const proxy = encrypted ? createSecureServer({ cert, key }) : createServer();
  proxy.on('connect', (req, socket) => {
    authorizations.push(req.headers['proxy-authorization']);
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    target.emit('connection', socket);
  });
  const url = await listen(proxy, encrypted ? 'https' : 'http');
  return { url: encrypted ? url.replace('127.0.0.1', 'localhost') : url, authorizations };
}

it('rejects an untrusted hosted login even with insecure provider TLS enabled', async () => {
  const { url, authorizations } = await tunnel(secure('untrusted'));
  vi.stubEnv('HTTPS_PROXY', url);
  vi.stubEnv('PROMPTFOO_INSECURE_SSL', 'true');
  await expect(fetchWithProxy('https://promptfoo.openai.com/api/v1/users/me')).rejects.toThrow(
    'fetch failed',
  );
  expect(authorizations).toHaveLength(1);
});

it('selects the proxy per request using its scheme and NO_PROXY', async () => {
  const direct = new URL(await listen(secure('direct'), 'https'));
  direct.username = 'user';
  direct.password = 'pass';
  const http = await tunnel(createServer(reply(gzip, 'gzip')));
  const https = await tunnel(secure('https proxy'));
  const fallback = await tunnel(secure('fallback'));
  const auth = new URL(http.url);
  auth.username = 'proxy-user';
  auth.password = 'proxy-secret';
  vi.stubEnv('NO_PROXY', 'dev.invalid,*.0.0.1');
  vi.stubEnv('http_proxy', auth.href);
  vi.stubEnv('HTTPS_PROXY', https.url);
  vi.stubEnv('ALL_PROXY', fallback.url);
  vi.stubEnv('PROMPTFOO_INSECURE_SSL', 'true');
  const debug = vi.spyOn(logger, 'debug');

  expect(await (await fetchWithProxy(direct.href)).text()).toBe('direct');
  const url = 'http://127.0.0.2/compressed';
  const response = await fetchWithProxy(new Request(url));
  expect(await response.json()).toEqual(payload);
  expect(response.headers.has('content-encoding')).toBe(false);
  expect(http.authorizations).toEqual([
    'Basic ' + Buffer.from('proxy-user:proxy-secret').toString('base64'),
  ]);
  const logs = JSON.stringify(debug.mock.calls);
  expect(logs).toContain(auth.host);
  expect(logs).not.toContain('proxy-user');
  expect(logs).not.toContain('proxy-secret');
  const provider = new HttpProvider(url, { config: { method: 'GET', maxRetries: 0 } });
  await expect(provider.callApi('unused')).resolves.toMatchObject({ output: payload });

  const upstream = 'https://localhost/';
  expect(await (await fetchWithProxy(upstream)).text()).toBe('https proxy');
  vi.stubEnv('HTTPS_PROXY', undefined);
  const response2 = await fetchWithProxy(new URL(upstream) as unknown as RequestInfo);
  expect(await response2.text()).toBe('fallback');
});

it.each(['relative CA', 'absolute CA', 'verification disabled'])(
  'reaches a TLS origin through a TLS proxy with %s',
  async (mode) => {
    const { url } = await tunnel(secure('origin'), true);
    const dir = configDirectory({ 'root.pem': cert });
    vi.stubEnv('HTTPS_PROXY', url);
    vi.stubEnv('PROMPTFOO_INSECURE_SSL', mode === 'verification disabled' ? 'true' : 'false');
    vi.stubEnv(
      'PROMPTFOO_CA_CERT_PATH',
      mode === 'verification disabled'
        ? undefined
        : mode === 'relative CA'
          ? 'root.pem'
          : path.join(dir, 'root.pem'),
    );
    const response = await cliState.withBasePath(mode === 'relative CA' ? dir : undefined, () =>
      fetchWithProxy('https://localhost/'),
    );
    expect(await response.text()).toBe('origin');
  },
);

it.each([true, false])(
  'rejects an untrusted certificate with a missing CA (TLS proxy=%s)',
  async (encrypted) => {
    const { url, authorizations } = await tunnel(secure('origin'), encrypted);
    const dir = configDirectory({});
    const missing = path.join(dir, 'missing.pem');
    vi.stubEnv('HTTPS_PROXY', url);
    vi.stubEnv('PROMPTFOO_INSECURE_SSL', 'false');
    vi.stubEnv('PROMPTFOO_CA_CERT_PATH', missing);
    const warn = vi.spyOn(logger, 'warn');
    await expect(
      cliState.withBasePath(dir, () => fetchWithProxy('https://localhost/')),
    ).rejects.toThrow('fetch failed');
    expect(authorizations).toHaveLength(encrypted ? 0 : 1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(missing));
  },
);

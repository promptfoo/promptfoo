import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

import { Agent, ProxyAgent } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../src/cliState';
import { DEFAULT_MAX_CONCURRENCY, VERSION } from '../src/constants';
import { cloudConfig } from '../src/globalConfig/cloud';
import logger from '../src/logger';
import { HttpRateLimitError } from '../src/util/fetch/errors';
import {
  clearAgentCache,
  fetchWithProxy,
  fetchWithRetries,
  fetchWithTimeout,
  isRateLimited,
  readBoundedText,
} from '../src/util/fetch/index';
import { withFetchRetryContext } from '../src/util/fetch/retryContext';
import {
  createDeferred,
  createTempDir,
  mockProcessEnv,
  PROXY_ENV_KEYS,
  removeTempDir,
} from './util/utils';

vi.mock('../src/logger', () => ({
  default: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
  logRequestResponse: vi.fn(),
}));
vi.mock('../src/globalConfig/cloud', () => ({
  cloudConfig: {
    getApiHost: vi.fn(),
    getApiKey: vi.fn(),
    getAuthHeaderName: vi.fn(),
    getCurrentOrganizationId: vi.fn(),
    getCurrentTeamId: vi.fn(),
  },
}));

vi.mock('undici', async (importOriginal) => {
  const undici = await importOriginal<typeof import('undici')>();
  return { ...undici, Agent: vi.fn(undici.Agent), ProxyAgent: vi.fn(undici.ProxyAgent) };
});

const endpoint = 'https://example.com/api';
const transport = vi.fn<typeof global.fetch>();
const start = Date.UTC(2024, 0, 1);
const dispatchTimes: number[] = [];
const originalConcurrency = cliState.maxConcurrency;
let restoreEnv: () => void;

beforeEach(() => {
  vi.resetAllMocks();
  restoreEnv = mockProcessEnv({
    ...Object.fromEntries(PROXY_ENV_KEYS.map((key) => [key, undefined])),
    REQUEST_TIMEOUT_MS: undefined,
  });
  vi.mocked(cloudConfig.getApiHost).mockReturnValue('https://api.promptfoo.dev');
  vi.mocked(cloudConfig.getAuthHeaderName).mockReturnValue('Authorization');
  vi.useFakeTimers({ now: start, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setTimerTickMode('nextTimerAsync');
  transport.mockResolvedValue(new Response());
  dispatchTimes.length = 0;
  vi.stubGlobal('fetch', (...args: Parameters<typeof global.fetch>) => {
    dispatchTimes.push(Date.now() - start);
    return transport(...args);
  });
  clearAgentCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  restoreEnv();
  cliState.maxConcurrency = originalConcurrency;
});

function sentHeaders() {
  const [input, init] = transport.mock.lastCall!;
  return new Request(input, init).headers;
}

describe('fetchWithProxy', () => {
  describe('request-time authentication', () => {
    it.each(['rate limit', 'network', 'direct transient'])(
      'refreshes credentials after a %s failure',
      async (failure) => {
        const getAuthHeaders = vi
          .fn()
          .mockResolvedValueOnce({ Authorization: 'Bearer first' })
          .mockResolvedValueOnce({ Authorization: 'Bearer second' });
        if (failure === 'rate limit') {
          transport.mockResolvedValueOnce(new Response('', { status: 429 }));
        } else if (failure === 'network') {
          transport.mockRejectedValueOnce(new Error('connection reset'));
        } else {
          transport.mockResolvedValueOnce(
            new Response(null, { status: 503, statusText: 'Service Unavailable' }),
          );
        }
        transport.mockResolvedValueOnce(new Response('ok'));
        const headers = { 'Content-Type': 'application/json' };
        const options = { headers, getAuthHeaders };
        const response =
          failure === 'direct transient'
            ? await fetchWithProxy(endpoint, options)
            : await fetchWithRetries(endpoint, options, 1000, 1);
        expect(await response.text()).toBe('ok');
        expect(getAuthHeaders).toHaveBeenCalledTimes(2);
        const tokens = transport.mock.calls.map(([, init]) => {
          expect(init).not.toHaveProperty('getAuthHeaders');
          return new Headers(init?.headers).get('authorization');
        });
        expect(tokens).toEqual(['Bearer first', 'Bearer second']);
        expect(headers).toEqual({ 'Content-Type': 'application/json' });
      },
    );

    it('preserves explicit authentication headers case-insensitively', async () => {
      await fetchWithProxy(endpoint, {
        headers: { AUTHORIZATION: 'Bearer explicit' },
        getAuthHeaders: async () => ({ Authorization: 'Bearer generated' }),
      });
      expect(sentHeaders().get('authorization')).toBe('Bearer explicit');
    });

    it('does not retry or dispatch when credential resolution fails', async () => {
      const cause = new Error('credential discovery failed');
      const getAuthHeaders = vi.fn().mockRejectedValue(cause);
      await expect(
        fetchWithRetries('https://example.com', { getAuthHeaders }, 1000, 2),
      ).rejects.toMatchObject({ message: cause.message, cause });
      expect(getAuthHeaders).toHaveBeenCalledTimes(1);
      expect(transport).not.toHaveBeenCalled();
    });

    it('does not dispatch if aborted during credential resolution', async () => {
      const controller = new AbortController();
      await expect(
        fetchWithRetries(
          'https://example.com',
          {
            signal: controller.signal,
            getAuthHeaders: async (signal) => {
              expect(signal?.aborted).toBe(false);
              controller.abort();
              return { Authorization: 'Bearer stale' };
            },
          },
          1000,
          2,
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(transport).not.toHaveBeenCalled();
    });

    it('includes credential resolution in the HTTP timeout', async () => {
      vi.useFakeTimers();
      let finishAuth!: (headers: HeadersInit) => void;
      let authSignal: AbortSignal | undefined;
      const result = fetchWithTimeout(
        'https://example.com',
        {
          getAuthHeaders: (signal) => {
            authSignal = signal;
            return new Promise((resolve) => {
              finishAuth = resolve;
            });
          },
        },
        100,
      );
      const assertion = expect(result).rejects.toThrow('Request timed out after 100 ms');
      try {
        await vi.advanceTimersByTimeAsync(100);
        await assertion;
        expect(authSignal?.aborted).toBe(true);
        finishAuth({ Authorization: 'Bearer late' });
        await vi.runAllTimersAsync();
        expect(transport).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('sends the version with inherited Request headers and lets init replace those headers', async () => {
    const request = new Request(endpoint, { headers: { Authorization: 'Bearer request-token' } });
    await fetchWithProxy(request);
    expect(sentHeaders().get('authorization')).toBe('Bearer request-token');
    expect(sentHeaders().get('x-promptfoo-version')).toBe(VERSION);

    await fetchWithProxy(request, { headers: { Accept: 'application/json' } });
    expect(sentHeaders().get('authorization')).toBeNull();
    expect(sentHeaders().get('accept')).toBe('application/json');
    expect(sentHeaders().get('x-promptfoo-version')).toBe(VERSION);
  });

  it.each([
    ['us%40er:p%40ss%3Aword', 'us@er:p@ss:word'],
    ['user:bad%zzsecret', 'user:bad%zzsecret'],
    [':password', ':password'],
    ['username', 'username:'],
  ])('moves URL credentials %s into Basic auth', async (userinfo, expected) => {
    await fetchWithProxy(`https://${userinfo}@example.com/api`, {
      headers: { 'Content-Type': 'application/json' },
    });
    expect(transport.mock.lastCall?.[0]).toBe(endpoint);
    expect(sentHeaders().get('authorization')).toBe(
      `Basic ${Buffer.from(expected).toString('base64')}`,
    );
    expect(sentHeaders().get('content-type')).toBe('application/json');
    expect(sentHeaders().get('x-promptfoo-version')).toBe(VERSION);
  });

  it.each<{ headers: HeadersInit; expected: string }>([
    { headers: { aUtHoRiZaTiOn: '' }, expected: '' },
    { headers: [['authorization', 'Bearer explicit']], expected: 'Bearer explicit' },
    { headers: new Headers({ authorization: 'Bearer explicit' }), expected: 'Bearer explicit' },
  ])('prefers explicit headers $headers to URL credentials', async ({ headers, expected }) => {
    const original = Array.from(new Headers(headers));
    await fetchWithProxy('https://user:password@example.com/api?variant=one#fragment', { headers });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Authorization'));
    expect(transport.mock.lastCall?.[0]).toBe('https://example.com/api?variant=one#fragment');
    expect(sentHeaders().get('authorization')).toBe(expected);
    expect(Array.from(new Headers(headers))).toEqual(original);
  });

  it.each([
    { host: 'api.promptfoo.dev', skip: undefined, expected: 'Bearer old-saved-key' },
    { host: 'api.promptfoo.dev', skip: true, expected: null },
    { host: 'api.promptfoo.dev.evil.example', skip: undefined, expected: null },
  ])('applies saved Cloud auth at $host with skip=$skip', async ({ host, skip, expected }) => {
    vi.mocked(cloudConfig.getApiKey).mockReturnValue('old-saved-key');
    await fetchWithProxy(`https://${host}/api/v1/task`, {
      headers: { 'X-Custom-Auth': 'Bearer candidate' },
      skipCloudAuthInjection: skip,
    });
    expect(sentHeaders().get('x-custom-auth')).toBe('Bearer candidate');
    expect(sentHeaders().get('authorization')).toBe(expected);
  });

  it.each(['option', 'argument', 'standalone argument'])(
    'propagates cancellation by the %s signal to the transport',
    async (source) => {
      const option = new AbortController();
      const argument = new AbortController();
      const reason = new Error('cancelled');
      transport.mockImplementationOnce(async (_, init) => {
        (source === 'option' ? option : argument).abort(reason);
        init?.signal?.throwIfAborted();
        return new Response();
      });
      const options = source === 'standalone argument' ? {} : { signal: option.signal };
      await expect(fetchWithProxy(endpoint, options, argument.signal)).rejects.toBe(reason);
    },
  );
});

describe('fetchWithProxy dispatchers', () => {
  const proxy = 'http://proxy.example.com';
  function sentDispatcher(index = -1) {
    const init = transport.mock.calls.at(index)?.[1] as RequestInit & { dispatcher: Agent };
    return init.dispatcher;
  }

  it.each([
    ['http', 'HTTP_PROXY'],
    ['http', 'http_proxy'],
    ['http', 'ALL_PROXY'],
    ['http', 'all_proxy'],
    ['https', 'HTTPS_PROXY'],
    ['https', 'https_proxy'],
    ['https', 'ALL_PROXY'],
    ['https', 'all_proxy'],
  ])('uses the %s proxy configured by %s', async (protocol, variable) => {
    vi.stubEnv(variable, proxy);
    vi.stubEnv('PROMPTFOO_INSECURE_SSL', 'false');
    await fetchWithProxy(protocol + '://example.com');
    expect(vi.mocked(ProxyAgent).mock.lastCall?.[0]).toMatchObject({
      uri: proxy,
      proxyTls: { rejectUnauthorized: true },
      requestTls: { rejectUnauthorized: true },
    });
    expect(sentDispatcher()).toBeDefined();
  });

  it('drains the original dispatcher after authentication finishes across a cache clear', async () => {
    await fetchWithProxy(endpoint);
    const original = sentDispatcher();
    const close = vi.spyOn(original, 'close');
    const credentials = createDeferred<HeadersInit>();
    const pending = fetchWithProxy(endpoint, { getAuthHeaders: () => credentials.promise });
    clearAgentCache();
    await fetchWithProxy(endpoint);
    expect(sentDispatcher()).not.toBe(original);
    expect(close).not.toHaveBeenCalled();
    credentials.resolve({});
    await pending;
    expect(sentDispatcher()).toBe(original);
    expect(close).toHaveBeenCalled();
  });

  it('uses a caller-owned dispatcher without reading the CA bundle or closing its pool', async () => {
    vi.stubEnv('HTTPS_PROXY', proxy);
    vi.stubEnv('PROMPTFOO_CA_CERT_PATH', 'ca.pem');
    const read = vi.spyOn(fs.promises, 'readFile');
    syncBuiltinESMExports();
    const dispatcher = { close: vi.fn() };
    try {
      const options = { dispatcher, method: 'GET' };
      await fetchWithProxy(endpoint, options);
      clearAgentCache();
      expect(sentDispatcher()).toBe(dispatcher);
      expect(dispatcher.close).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(Agent).not.toHaveBeenCalled();
      expect(ProxyAgent).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each([
    ['0', 3],
    ['-2', 3],
    ['2foo', 3],
    ['1.5', 3],
    ['9007199254740992', 3],
    [' 12 ', 12],
  ] as const)('selects the pool size for override %j', async (value, connections) => {
    mockProcessEnv({ PROMPTFOO_FETCH_CONNECTIONS: value });
    cliState.maxConcurrency = 3;
    await fetchWithProxy(endpoint);
    expect(vi.mocked(Agent).mock.lastCall?.[0]).toMatchObject({ connections });
  });

  describe.each([
    { kind: 'direct', agent: Agent, proxyUrl: undefined },
    { kind: 'proxy', agent: ProxyAgent, proxyUrl: proxy },
  ])('$kind pool', ({ agent, proxyUrl }) => {
    beforeEach(() => {
      mockProcessEnv({ HTTPS_PROXY: proxyUrl });
    });

    const options = () => vi.mocked(agent).mock.lastCall?.[0];
    it('uses the configured timeout and default pool size', async () => {
      mockProcessEnv({ REQUEST_TIMEOUT_MS: '1234' });
      await fetchWithProxy(endpoint);
      expect(options()).toMatchObject({ headersTimeout: 1234 });
      mockProcessEnv({ REQUEST_TIMEOUT_MS: '4321' });
      await fetchWithProxy(endpoint);
      expect(options()).toMatchObject({
        headersTimeout: 4321,
        connections: DEFAULT_MAX_CONCURRENCY,
        keepAliveTimeout: 30_000,
        keepAliveMaxTimeout: 60_000,
      });
    });

    it('separates TLS verification and rotated certificate bundles, reusing prior settings', async () => {
      const dir = createTempDir();
      const filename = path.join(dir, 'ca.pem');
      vi.stubEnv('PROMPTFOO_CA_CERT_PATH', filename);
      async function send(insecure: boolean, bundle: string) {
        vi.stubEnv('PROMPTFOO_INSECURE_SSL', String(insecure));
        fs.writeFileSync(filename, bundle);
        await fetchWithProxy(endpoint);
        return sentDispatcher();
      }
      try {
        const permissive = await send(true, 'bundle-a');
        const strict = await send(false, 'bundle-a');
        const rotated = await send(false, 'bundle-b');
        expect(strict).not.toBe(permissive);
        expect(rotated).not.toBe(strict);
        expect(await send(false, 'bundle-a')).toBe(strict);
        expect(await send(true, 'bundle-a')).toBe(permissive);
        expect(agent).toHaveBeenCalledTimes(3);
      } finally {
        removeTempDir(dir);
      }
    });

    it('closes an idle pool while retaining the active dispatcher through a 503 retry', async () => {
      cliState.maxConcurrency = 1;
      vi.setTimerTickMode('manual');
      transport.mockResolvedValueOnce(
        new Response(null, { status: 503, statusText: 'Service Unavailable' }),
      );
      const pending = fetchWithProxy(endpoint);
      await vi.advanceTimersByTimeAsync(0);
      const active = sentDispatcher();
      const activeClose = vi.spyOn(active, 'close');
      await fetchWithProxy(endpoint);
      expect(sentDispatcher()).toBe(active);
      cliState.maxConcurrency = 2;
      await fetchWithProxy(endpoint);
      const idleClose = vi.spyOn(sentDispatcher(), 'close');
      for (let n = 3; n <= 35; n++) {
        cliState.maxConcurrency = n;
        await fetchWithProxy(endpoint);
      }
      expect(idleClose).toHaveBeenCalled();
      idleClose.mockClear();
      expect(activeClose).not.toHaveBeenCalled();
      await vi.runAllTimersAsync();
      await pending;
      expect(sentDispatcher()).toBe(active);
      clearAgentCache();
      expect(activeClose).toHaveBeenCalled();
      expect(idleClose).not.toHaveBeenCalled();
    });

    it('reuses a pool across overlapping requests with the same concurrency', async () => {
      cliState.maxConcurrency = 2;
      await Promise.all([fetchWithProxy(endpoint), fetchWithProxy(`${endpoint}/other`)]);
      expect(options()).toMatchObject({ connections: 2, headersTimeout: 300_000 });
      expect(sentDispatcher(0)).toBeDefined();
      expect(sentDispatcher(1)).toBe(sentDispatcher(0));
      cliState.maxConcurrency = 5;
      await fetchWithProxy(endpoint);
      expect(options()).toMatchObject({ connections: 5 });
      expect(sentDispatcher()).not.toBe(sentDispatcher(0));
      cliState.maxConcurrency = 2;
      await fetchWithProxy(endpoint);
      expect(sentDispatcher()).toBe(sentDispatcher(0));
      expect(agent).toHaveBeenCalledTimes(2);
    });
  });
});

it('aborts a stalled transport when its request times out', async () => {
  vi.useFakeTimers();
  transport.mockImplementationOnce(() => new Promise(() => {}));
  const pending = fetchWithTimeout(endpoint, { signal: new AbortController().signal }, 5000);
  const assertion = expect(pending).rejects.toThrow('Request timed out after 5000 ms');
  const signal = transport.mock.lastCall?.[1]?.signal;
  vi.advanceTimersByTime(4999);
  expect(signal?.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  await assertion;
  expect(signal?.aborted).toBe(true);
});

describe('fetchWithRetries', () => {
  it.each(['x-ratelimit-remaining-requests', 'x-ratelimit-remaining-tokens'])(
    'returns a live response when %s reaches zero',
    async (header) => {
      const response = new Response('completed', { headers: { [header]: '0' } });
      transport.mockResolvedValueOnce(response);
      const live = await fetchWithRetries(endpoint, { readBody: (res) => res.text() }, 1000, 1);
      expect(live).toBe(response);
      expect(transport).toHaveBeenCalledOnce();
      expect(await live.text()).toBe('completed');
    },
  );

  it.each([0, 1])('releases a header-only rate-limit response with %i retries', async (retries) => {
    vi.stubEnv('PROMPTFOO_RETRY_5XX', 'false');
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), {
      status: 503,
      headers: { 'x-ratelimit-remaining-requests': '0', 'retry-after': '0.001' },
    });
    const success = new Response('ok');
    transport.mockResolvedValueOnce(response).mockImplementationOnce(async () => {
      expect(cancel).toHaveBeenCalledOnce();
      return success;
    });
    const pending = fetchWithRetries(endpoint, {}, 1000, retries);
    if (retries) {
      await expect(pending).resolves.toBe(success);
    } else {
      await expect(pending).rejects.toThrow('Rate limited');
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(transport).toHaveBeenCalledTimes(retries + 1);
  });

  it('releases a live 403 without parsing its body or replaying the success', async () => {
    const cancel = vi.fn();
    const blocked = new Response(new ReadableStream({ cancel }), {
      status: 403,
      headers: { 'x-ratelimit-remaining-requests': '0', 'retry-after': '0' },
    });
    const accepted = new Response('ok', { headers: { 'x-ratelimit-remaining-requests': '0' } });
    const readBody = vi.fn();
    transport.mockResolvedValueOnce(blocked).mockImplementationOnce(async () => {
      expect(cancel).toHaveBeenCalledOnce();
      return accepted;
    });
    const response = await fetchWithRetries(endpoint, { readBody }, 1000, 1);
    expect(response).toBe(accepted);
    expect(await response.text()).toBe('ok');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(readBody).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('releases the previous response before retrying a 502', async () => {
    vi.stubEnv('PROMPTFOO_RETRY_5XX', 'true');
    const cancel = vi.fn();
    transport.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 502 }));
    transport.mockImplementationOnce(async () => {
      expect(cancel).toHaveBeenCalledOnce();
      return new Response('ok');
    });
    const response = await fetchWithRetries(endpoint, {}, 1000, 1);
    expect(await response.text()).toBe('ok');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledOnce();
  });

  describe.each([
    'X-RateLimit-Remaining',
    'x-ratelimit-remaining-requests',
    'x-ratelimit-remaining-tokens',
  ])('exhausted %s', (header) => {
    const headers = { [header]: '0', 'Retry-After': '5' };

    it('distinguishes successful responses from header-based throttling', () => {
      expect(isRateLimited(new Response(null, { status: 200, headers }))).toBe(false);
      expect(isRateLimited(new Response(null, { status: 204, headers }))).toBe(false);
      expect(isRateLimited(new Response(null, { status: 403, headers }))).toBe(true);
    });

    it.each([0, 1, 3])(
      'returns a successful POST once with %i retries available',
      async (retries) => {
        const response = Response.json({ output: 'accepted' }, { headers });
        transport.mockResolvedValueOnce(response);
        const observe = vi.fn();
        const actual = await fetchWithRetries(
          endpoint,
          { method: 'POST', body: 'hello' },
          1000,
          retries,
          observe,
        );
        expect(actual).toBe(response);
        expect(actual.headers.get(header)).toBe('0');
        expect(await actual.json()).toEqual({ output: 'accepted' });
        expect(dispatchTimes).toEqual([0]);
        expect(observe).not.toHaveBeenCalled();
      },
    );

    it('recovers from a 403 without reading the error body or replaying the success', async () => {
      const blocked = new Response('limited', { status: 403, headers });
      const clone = vi.spyOn(blocked, 'clone');
      const accepted = new Response('accepted', { headers });
      vi.spyOn(Math, 'random').mockReturnValue(0.25);
      transport.mockResolvedValueOnce(blocked).mockResolvedValueOnce(accepted);
      const result = await fetchWithRetries(endpoint, {}, 1000, 1);
      expect(result).toBe(accepted);
      expect(await result.text()).toBe('accepted');
      expect(dispatchTimes).toEqual([0, 5250]);
      expect(clone).not.toHaveBeenCalled();
      expect(blocked.bodyUsed).toBe(false);
    });

    it.each([0, 2])('reports exhaustion after %i retries', async (retries) => {
      transport.mockImplementation(
        async () => new Response('limited', { status: 403, statusText: 'Forbidden', headers }),
      );
      await expect(fetchWithRetries(endpoint, {}, 1000, retries)).rejects.toThrow(
        `Rate limited: 403 Forbidden after ${retries + 1} attempts`,
      );
      expect(transport).toHaveBeenCalledTimes(retries + 1);
    });
  });

  it('does not send a pre-cancelled request', async () => {
    const reason = new DOMException('cancelled', 'AbortError');
    await expect(
      fetchWithRetries(endpoint, { signal: AbortSignal.abort(reason) }, 1000, 1),
    ).rejects.toBe(reason);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each<[number, Record<string, string>, number]>([
    [403, { 'X-RateLimit-Remaining': '0' }, 60_000],
    [403, { 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '5' }, 5000],
    [403, { 'x-ratelimit-remaining-tokens': '0', 'x-ratelimit-reset-tokens': '500ms' }, 500],
    [429, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '1704067247' }, 48_000],
    [429, { 'Retry-After': '15' }, 15_000],
    [429, {}, 60_000],
  ])(
    'retries HTTP %i with %j after the expected delay and jitter',
    async (status, headers, wait) => {
      vi.spyOn(Math, 'random').mockReturnValue(0.25);
      transport.mockResolvedValueOnce(new Response(null, { status, headers }));
      transport.mockResolvedValueOnce(
        Response.json({ answer: 'recovered' }, { headers: { 'X-RateLimit-Remaining': '10' } }),
      );
      expect(await (await fetchWithRetries(endpoint, {}, 1000, 1)).json()).toEqual({
        answer: 'recovered',
      });
      expect(dispatchTimes).toEqual([0, wait + 250]);
    },
  );

  it.each([
    [undefined, undefined, 5],
    [undefined, -1, 1],
    [0, undefined, 1],
    [0, 2, 3],
    [2, 0, 1],
    [2, undefined, 3],
  ] as const)(
    'budgets attempts in retry context %s and with explicit maxRetries %s',
    async (context, explicit, attempts) => {
      transport.mockRejectedValue(new Error('Network error'));
      const run = () => fetchWithRetries(endpoint, {}, 1000, explicit);
      const pending =
        context === undefined
          ? run()
          : withFetchRetryContext(0, () => withFetchRetryContext(context, run));
      await expect(pending).rejects.toThrow(
        `Request failed after ${attempts - 1} retries: Error: Network error`,
      );
      expect(transport).toHaveBeenCalledTimes(attempts);
    },
  );

  it('redacts userinfo, opaque path and sensitive query values in retry errors and logs', async () => {
    const id = '123e4567-e89b-12d3-a456-426614174000';
    const url = `https://webhook-user:webhook-password@n8n.example.com/webhook/${id}?token=webhook-secret`;
    transport.mockRejectedValue(new Error(`Network error for ${url}`));
    const failure = await fetchWithRetries(url, {}, 1000, 0).catch((error) => error);
    for (const output of [failure.message, JSON.stringify(vi.mocked(logger.debug).mock.lastCall)]) {
      expect(output).toContain('n8n.example.com');
      expect(output).not.toContain('webhook-user');
      expect(output).not.toContain('webhook-password');
      expect(output).not.toContain('webhook-secret');
      expect(output).not.toContain(id);
    }
  });

  it('varies each rate-limit wait and reports attempts without revealing query credentials', async () => {
    vi.spyOn(Math, 'random').mockReturnValueOnce(0.1).mockReturnValueOnce(0.9);
    transport.mockResolvedValue(
      new Response(null, { status: 429, headers: { 'Retry-After': '5' } }),
    );
    await expect(
      fetchWithRetries('https://n8n.example.com/webhook/agent?token=webhook-secret', {}, 1000, 2),
    ).rejects.toThrow(/Rate limit exceeded/);
    expect(dispatchTimes).toEqual([0, 5100, 11_000]);
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('attempt 1/3'));
    const debugLogs = JSON.stringify(vi.mocked(logger.debug).mock.calls);
    expect(debugLogs).toContain('n8n.example.com');
    expect(debugLogs).not.toContain('webhook-secret');
  });

  it('preserves system error details on exhaustion', async () => {
    const error = Object.assign(new Error('Network error'), {
      code: 'ECONNREFUSED',
      cause: 'Connection refused',
    });
    transport.mockRejectedValue(error);
    await expect(fetchWithRetries(endpoint, {}, 1000, 1)).rejects.toThrow(
      'Request failed after 1 retries: Error: Network error (Cause: Connection refused) (Code: ECONNREFUSED)',
    );
  });

  it('includes non-Error rejection details on exhaustion', async () => {
    transport.mockRejectedValue('String error');
    await expect(fetchWithRetries(endpoint, {}, 1000, 1)).rejects.toThrow(
      'Request failed after 1 retries: String error',
    );
  });

  it('propagates a transport AbortError without retrying', async () => {
    const error = new DOMException('The operation was aborted', 'AbortError');
    transport.mockRejectedValue(error);
    await expect(fetchWithRetries(endpoint, {}, 1000, 3)).rejects.toBe(error);
    expect(transport).toHaveBeenCalledOnce();
    expect(Date.now()).toBe(start);
  });

  it('cancels the transport and preserves AbortError semantics for a custom reason', async () => {
    const controller = new AbortController();
    transport.mockImplementationOnce(async (_, init) => {
      controller.abort(new Error('caller cancelled'));
      init?.signal?.throwIfAborted();
      return new Response();
    });
    await expect(
      fetchWithRetries(endpoint, { signal: controller.signal }, 1000, 3),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'caller cancelled' });
    expect(transport).toHaveBeenCalledOnce();
    expect(Date.now()).toBe(start);
  });

  it.each(['option', 'Request'])(
    'cancels exponential backoff using the %s signal',
    async (source) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const input =
        source === 'Request' ? new Request(endpoint, { signal: controller.signal }) : endpoint;
      const options = source === 'option' ? { signal: controller.signal } : {};
      transport.mockRejectedValueOnce(new Error('temporary network failure'));
      const pending = fetchWithRetries(input, options, 1000, 2).catch((error) => error);
      await vi.advanceTimersByTimeAsync(1);
      expect(transport).toHaveBeenCalledOnce();
      controller.abort(new Error('cancelled during backoff'));
      expect(vi.getTimerCount()).toBe(0);
      expect(await pending).toMatchObject({
        name: 'AbortError',
        message: 'cancelled during backoff',
      });
      expect(transport).toHaveBeenCalledOnce();
    },
  );

  it('does not retry transient 503s internally when the outer layer owns retries', async () => {
    const response = new Response(null, { status: 503, statusText: 'Service Unavailable' });
    transport.mockResolvedValue(response);
    expect(await fetchWithRetries(endpoint, {}, 1000, 0)).toBe(response);
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each(['network', '5xx'])('reports no quota while retrying a %s failure', async (kind) => {
    vi.stubEnv('PROMPTFOO_RETRY_5XX', 'true');
    vi.stubEnv('PROMPTFOO_REQUEST_BACKOFF_MS', '1000');
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    if (kind === 'network') {
      transport.mockRejectedValueOnce(new Error('temporary failure'));
    } else {
      transport.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    }
    transport.mockResolvedValueOnce(new Response('ok'));
    const observe = vi.fn();
    expect(await (await fetchWithRetries(endpoint, {}, 1000, 1, observe)).text()).toBe('ok');
    expect(dispatchTimes).toEqual([0, 1500]);
    expect(observe).not.toHaveBeenCalled();
  });
});

describe('429 classification in fetchWithRetries', () => {
  it.each([undefined, '1', '1000000'])(
    'avoids buffering a streamless 429 with declared length %s',
    async (length) => {
      const response = new Response(null, {
        status: 429,
        headers: length ? { 'content-length': length } : {},
      });
      const copy = response.clone();
      const text = vi
        .spyOn(copy, 'text')
        .mockResolvedValue('{"error":{"code":"insufficient_quota"}}');
      vi.spyOn(response, 'clone').mockReturnValue(copy);
      transport.mockResolvedValue(response);
      await expect(fetchWithRetries(endpoint, {}, 1000, 0)).rejects.toMatchObject({
        kind: 'rate_limit',
        body: undefined,
        code: undefined,
      });
      expect(text).not.toHaveBeenCalled();
    },
  );

  it.each(['plain text', null, { code: '', error: { type: '' } }])(
    'preserves the diagnostic %j and timing without waiting when retries are disabled',
    async (body) => {
      transport.mockResolvedValue(
        new Response(typeof body === 'string' ? body : JSON.stringify(body), {
          status: 429,
          headers: { 'Retry-After': '60', 'x-ratelimit-reset-requests': '12s' },
        }),
      );
      const error = await fetchWithRetries(endpoint, {}, 1000, 0).catch((error) => error);
      expect(error).toBeInstanceOf(HttpRateLimitError);
      expect(error).toMatchObject({
        status: 429,
        message: 'Rate limit exceeded: HTTP 429 Too Many Requests',
        kind: 'rate_limit',
        body,
        code: undefined,
        type: undefined,
        headers: { 'retry-after': '60' },
        retryAfterMs: 60_000,
        resetAt: start + 12_000,
      });
      expect(transport).toHaveBeenCalledOnce();
      expect(Date.now()).toBe(start);
    },
  );

  const credit = 'credit_balance_exhausted';
  const quota = 'insufficient_quota';
  const throttle = 'rate_limit_exceeded';
  const short = { 'retry-after': '1' };
  const late = { 'retry-after-ms': '3600001' };
  const unknown = 'new_billing_code';
  const unknownQuota = { code: unknown, type: quota };

  // A zero prepaid balance consumed all retries despite a definitive code (#10855).
  it.each([
    [{ error: { code: credit, type: quota } }, credit, quota, short],
    [{ error: { code: throttle, type: credit } }, throttle, credit, short],
    [{ error: { metadata: { provider_code: credit } } }, credit, undefined, short],
    [
      { error: { code: 'billing_hard_limit_reached' } },
      'billing_hard_limit_reached',
      undefined,
      short,
    ],
    [
      { error: { code: throttle, metadata: { provider_code: 'CREDIT_BALANCE_EXHAUSTED' } } },
      credit,
      undefined,
      short,
    ],
    [
      { code: 'access_terminated', error: { code: '', type: quota } },
      'access_terminated',
      quota,
      short,
    ],
    [
      { code: 'ETIMEDOUT', error: { ...unknownQuota, metadata: { provider_code: throttle } } },
      unknown,
      quota,
      { 'x-ratelimit-reset-requests': '2h' },
    ],
    [{ type: 'api_error', error: { type: quota } }, quota, quota],
    [{ type: quota, error: { code: unknown } }, unknown, quota],
    [{ type: quota }, quota, quota],
    [{ error: { code: quota } }, quota, undefined, late],
    [{ error: { code: 'quota_exceeded' } }, 'quota_exceeded', undefined, late],
  ] as const)(
    'fails fast on %j even with retries remaining',
    async (body, code, type, headers?: HeadersInit) => {
      const observe = vi.fn();
      transport.mockResolvedValue(Response.json(body, { status: 429, headers }));
      const failure = await fetchWithRetries(endpoint, {}, 1000, 4, observe).catch((err) => err);
      expect(failure).toBeInstanceOf(HttpRateLimitError);
      expect(failure).toMatchObject({ kind: 'quota', code, type, body });
      expect(observe).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledOnce();
      expect(Date.now()).toBe(start);
    },
  );

  const ambiguous = { code: quota };
  const hour = { 'retry-after-ms': '3600000' };
  // These transient codes win over a quota type even without a near-term recovery hint.
  const windowLimit = (code: string) => ({ code, type: quota });
  it.each([
    [windowLimit(throttle), { 'Retry-After': 'invalid' }, 60_000],
    [
      windowLimit('rate_limit_error'),
      { 'Retry-After': '7200', 'retry-after-ms': 'invalid' },
      7_200_000,
    ],
    [windowLimit('tokens_per_min'), { 'Retry-After': '7200', 'retry-after-ms': '-1' }, 7_200_000],
    [ambiguous, { 'Retry-After': 'Mon, 01 Jan 2024 00:00:05 GMT' }, 5000],
    [ambiguous, { 'Retry-After': '7200', 'retry-after-ms': '25' }, 25],
    [ambiguous, { 'Retry-After': '7200', 'retry-after-ms': '0' }, 0],
    [ambiguous, { 'Retry-After': '1', 'X-RateLimit-Reset': 'Infinity' }, 1000],
    [ambiguous, { 'Retry-After': '7', 'X-RateLimit-Reset': '1704067205' }, 6000],
    [ambiguous, { 'x-ratelimit-reset-requests': '1m30s', 'Retry-After': '60' }, 90_000],
    [unknownQuota, { 'x-ratelimit-reset-requests': '6s' }, 6000],
    [ambiguous, hour, 3_600_000],
    [{ code: 'quota_exceeded' }, hour, 3_600_000],
  ] as const)('recovers from %j with %j', async (error, headers, wait) => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    transport.mockResolvedValueOnce(Response.json({ error }, { status: 429, headers }));
    transport.mockResolvedValueOnce(new Response('ok'));
    expect(await (await fetchWithRetries(endpoint, {}, 1000, 1)).text()).toBe('ok');
    expect(dispatchTimes).toEqual([0, wait]);
  });

  it('releases a live 429 after the bounded peek without waiting for the stream to end', async () => {
    const cancel = vi.fn();
    const payload = 'x'.repeat(65_537);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload));
      },
      cancel,
    });
    transport.mockResolvedValueOnce(new Response(stream, { status: 429 }));
    const readBody = vi.fn();
    const error = await fetchWithRetries(endpoint, { readBody }, 1000, 0).catch((error) => error);
    expect(error).toBeInstanceOf(HttpRateLimitError);
    expect(error.body).toEqual(payload.slice(0, 65_536));
    expect(readBody).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('peeks at most 64 KiB of a single oversized chunk and preserves the original body', async () => {
    const payload = 'x'.repeat(65_537);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload));
        controller.close();
      },
    });
    const response = new Response(stream, { status: 429 });
    transport.mockResolvedValue(response);
    const error = await fetchWithRetries(endpoint, {}, 1000, 0).catch((error) => error);
    expect(error).toBeInstanceOf(HttpRateLimitError);
    expect(error.body).toEqual(payload.slice(0, 65_536));
    expect(await response.text()).toBe(payload);
  });
});

describe('rate-limit backoff observations', () => {
  beforeEach(() => {
    vi.setTimerTickMode('manual');
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  const rateLimit = (status = 429, headers: Record<string, string> = { 'retry-after': '5' }) =>
    new Response('{}', { status, headers });

  const stopped = new DOMException('caller stopped', 'AbortError');

  it.each<{ status: number; headers: Record<string, string> }>([
    { status: 429, headers: { 'retry-after': '5' } },
    {
      status: 403,
      headers: { 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '5s' },
    },
  ])(
    'captures the original $status deadline and headers before the Request owner cancels',
    async ({ status, headers }) => {
      const response = rateLimit(status, headers);
      transport.mockResolvedValueOnce(response);
      const owner = new AbortController();
      const request = new Request(endpoint, { signal: owner.signal });
      const observe = vi.fn();
      const outcome = fetchWithRetries(request, {}, 10_000, 1, observe).catch((e) => e);
      await vi.advanceTimersByTimeAsync(0);
      expect(observe).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(2000);
      response.headers.set('retry-after', '99');
      response.headers.set('x-ratelimit-reset-requests', '99s');
      const reason = status === 429 ? new Error('cancelled during backoff') : stopped;
      owner.abort(reason);
      expect(vi.getTimerCount()).toBe(0);
      expect(await outcome).toMatchObject({ name: 'AbortError', message: reason.message });
      expect(observe).toHaveBeenCalledExactlyOnceWith({
        headers: expect.objectContaining(headers),
        status,
        resetAt: start + 5000,
      });
      expect(transport).toHaveBeenCalledOnce();
    },
  );

  it.each([403, 429])(
    'suppresses the selected wait if the caller stops as a %i response arrives',
    async (status) => {
      const owner = new AbortController();
      const observe = vi.fn();
      transport.mockImplementationOnce(async () => {
        owner.abort(stopped);
        return rateLimit(status, { 'x-ratelimit-remaining-requests': '0' });
      });
      await expect(
        fetchWithRetries(endpoint, { signal: owner.signal }, 10000, 1, observe),
      ).rejects.toBe(stopped);
      expect(observe).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([0, 1])(
    'cancels the response stream while reading a 429 with %i retries left',
    async (retries) => {
      const owner = new AbortController();
      const started = createDeferred<void>();
      transport.mockImplementationOnce(async (_url, options) => {
        const signal = options?.signal;
        const body = new ReadableStream(
          {
            start(controller) {
              signal?.addEventListener('abort', () => controller.error(signal.reason), {
                once: true,
              });
            },
            pull() {
              started.resolve();
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body, { status: 429, headers: { 'retry-after': '5' } });
      });
      const observe = vi.fn();
      const result = fetchWithRetries(
        endpoint,
        { signal: owner.signal },
        10_000,
        retries,
        observe,
      ).catch((e) => e);
      await started.promise;
      owner.abort(stopped);
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(await result).toBe(stopped);
      expect(observe).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { code: 'rate_limit_exceeded', retries: 0, kind: 'rate_limit' },
    { code: 'billing_hard_limit_reached', retries: 2, kind: 'quota' },
  ])(
    'keeps the complete $code diagnostic when cancelled at EOF',
    async ({ code, retries, kind }) => {
      const owner = new AbortController();
      const headers = {
        'content-type': 'application/json',
        'x-request-id': 'completed429',
        'x-ratelimit-remaining-requests': '0',
        'x-ratelimit-reset-requests': '5s',
        'retry-after': '5',
      };
      const payload = { error: { code, message: 'fixture quota diagnostic' } };
      // Cancel when the peer closes a complete response.
      const body = new ReadableStream(
        {
          start(controller) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
          },
          pull(controller) {
            controller.close();
            owner.abort(stopped);
          },
        },
        { highWaterMark: 0 },
      );
      transport.mockResolvedValueOnce(
        new Response(body, { status: 429, statusText: 'Too Many Requests', headers }),
      );
      const observe = vi.fn();
      const error = await fetchWithRetries(
        endpoint,
        { signal: owner.signal },
        10_000,
        retries,
        observe,
      ).catch((e) => e);
      expect(owner.signal.aborted).toBe(true);
      expect(error).toBeInstanceOf(HttpRateLimitError);
      expect(error).toMatchObject({
        name: 'HttpRateLimitError',
        status: 429,
        statusText: 'Too Many Requests',
        code,
        kind,
        body: payload,
        headers,
        resetAt: start + 5000,
      });
      expect(transport).toHaveBeenCalledOnce();
      expect(observe).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([0, 1])(
    'keeps the cancellation when a consumed 429 body cannot be cloned with %i retries left',
    async (retries) => {
      const owner = new AbortController();
      const observe = vi.fn();
      const response = rateLimit();
      await response.text();
      const reason = new Error('custom clone cancellation');
      vi.spyOn(response, 'clone').mockImplementation(() => {
        owner.abort(reason);
        return Response.prototype.clone.call(response);
      });
      transport.mockResolvedValueOnce(response);
      await expect(
        fetchWithRetries(endpoint, { signal: owner.signal }, 10_000, retries, observe),
      ).rejects.toMatchObject({ name: 'AbortError', message: reason.message });
      expect(transport).toHaveBeenCalledOnce();
      expect(observe).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(['active', 'cancelled', 'null'])(
    'applies the %s signal instead of the inherited Request signal during backoff',
    async (mode) => {
      const owner = new AbortController();
      const request = new Request(endpoint, { signal: owner.signal });
      const override = new AbortController();
      const signal = mode === 'null' ? null : override.signal;
      const observe = vi.fn();
      transport
        .mockResolvedValueOnce(rateLimit())
        .mockImplementationOnce(async (input, options) => {
          new Request(input, options).signal.throwIfAborted();
          return new Response('ok');
        });
      const outcome = fetchWithRetries(request, { signal }, 10_000, 1, observe).catch((e) => e);
      await vi.advanceTimersByTimeAsync(0);
      expect(observe).toHaveBeenCalledOnce();
      owner.abort(new DOMException('request aborted', 'AbortError'));
      if (mode === 'cancelled') {
        override.abort(stopped);
      }
      await vi.advanceTimersByTimeAsync(5500);
      if (mode === 'cancelled') {
        expect(await outcome).toBe(stopped);
        expect(transport).toHaveBeenCalledOnce();
      } else {
        expect(await outcome).toMatchObject({ status: 200 });
        expect(transport).toHaveBeenCalledTimes(2);
      }
      expect(observe).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ resetAt: start + 5000 }),
      );
    },
  );

  it('reports only the observed request when two callers enter backoff together', async () => {
    const owner = new AbortController();
    const options = { signal: owner.signal };
    const observe = vi.fn();
    transport.mockImplementation(async (target) =>
      rateLimit(403, {
        'x-ratelimit-remaining-requests': '0',
        'x-ratelimit-reset-requests': target === endpoint ? '5s' : '90s',
      }),
    );
    const pending = Promise.allSettled([
      fetchWithRetries(endpoint, options, 10_000, 1, observe),
      fetchWithRetries(`${endpoint}/auxiliary`, options, 10_000, 1),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(2);
    owner.abort();
    await pending;
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: 403, resetAt: start + 5000 }),
    );
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

describe('fetchWithProxy transient retries', () => {
  it.each(['options', 'request'])('cancels backoff via the %s signal', async (source) => {
    const caller = new AbortController();
    transport.mockResolvedValueOnce(
      new Response(null, { status: 503, statusText: 'Service Unavailable' }),
    );
    setTimeout(() => caller.abort(), 50);
    const pending =
      source === 'options'
        ? fetchWithProxy(endpoint, { signal: caller.signal })
        : fetchWithProxy(new Request(endpoint, { signal: caller.signal }));

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - start).toBe(50);
    expect(dispatchTimes).toEqual([0]);
  });

  it.each([
    [502, 'BAD Gateway', 524, 'Unknown Error'],
    [503, 'service UNAVAILABLE', 500, 'Internal Server Error'],
    [504, 'GATEWAY timeout', 200, 'OK'],
    [524, 'A TiMeOuT Occurred', 502, 'Invalid API Key'],
  ] as const)('retries %s %s and returns %s %s', async (status, statusText, terminal, text) => {
    transport
      .mockResolvedValueOnce(new Response(null, { status, statusText }))
      .mockResolvedValueOnce(new Response('last response', { status: terminal, statusText: text }));
    const response = await fetchWithProxy(endpoint);
    expect(response.status).toBe(terminal);
    expect(await response.text()).toBe('last response');
    expect(dispatchTimes).toEqual([0, 1000]);
  });

  it.each([
    { maxRetries: 1, disableTransientRetries: true, attempts: 1 },
    { maxRetries: 0, disableTransientRetries: undefined, attempts: 1 },
    { maxRetries: 0, disableTransientRetries: false, attempts: 2 },
  ])(
    'respects disableTransientRetries=$disableTransientRetries with maxRetries=$maxRetries',
    async ({ maxRetries, disableTransientRetries, attempts }) => {
      const transient = new Response(null, { status: 503, statusText: 'Service Unavailable' });
      const success = new Response();
      transport.mockResolvedValueOnce(transient).mockResolvedValueOnce(success);
      const result = await withFetchRetryContext(maxRetries, () =>
        fetchWithProxy(endpoint, { disableTransientRetries }),
      );
      expect(result).toBe(attempts === 1 ? transient : success);
      expect(transport).toHaveBeenCalledTimes(attempts);
    },
  );
});

describe('silent fetch diagnostics', () => {
  const credential = 'gateway-credential-do-not-log';
  const url = `https://example.com/${credential}`;
  const silentHeaders = { 'x-promptfoo-silent': 'true' };
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });
  it.each(['object', 'Headers', 'tuples', 'Request'] as const)(
    'honors case-insensitive silent headers from %s without mutating them',
    async (kind) => {
      const headerName = 'X-Promptfoo-Silent';
      const headers: HeadersInit =
        kind === 'Headers'
          ? new Headers({ [headerName]: 'true' })
          : kind === 'tuples'
            ? [[headerName, 'true']]
            : { [headerName]: 'true' };
      Object.freeze(headers);
      const originalHeaders = Array.from(new Headers(headers));
      const request = new Request(url, { headers });
      transport.mockResolvedValue(
        new Response(credential, { status: 429, statusText: credential }),
      );

      const error = await fetchWithRetries(
        kind === 'Request' ? request : url,
        kind === 'Request' ? {} : { headers },
        1000,
        0,
      ).catch((error) => error);

      expect(error).toBeInstanceOf(HttpRateLimitError);
      expect(error).toMatchObject({ status: 429, body: credential });
      expect(transport).toHaveBeenCalledTimes(1);
      expect(logger.debug).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
      expect(Array.from(new Headers(headers))).toEqual(originalHeaders);
      expect(Array.from(request.headers)).toEqual(originalHeaders);
    },
  );

  it('uses replacement option headers instead of inherited Request headers', async () => {
    const request = new Request(url, { headers: silentHeaders });
    transport.mockResolvedValue(new Response('', { status: 429 }));

    await expect(fetchWithRetries(request, { headers: {} }, 1000, 0)).rejects.toBeInstanceOf(
      HttpRateLimitError,
    );

    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('Rate limited on URL'));
    expect(request.headers.get('x-promptfoo-silent')).toBe('true');
  });

  it.each(['success', 'exhaustion'] as const)(
    'keeps rate-limit retry behavior and numeric wait diagnostics on %s',
    async (outcome) => {
      const limited = (seconds: string) =>
        new Response(JSON.stringify({ error: { message: credential } }), {
          status: 429,
          statusText: credential,
          headers: { 'Retry-After': seconds },
        });
      const success = new Response('ok');
      transport
        .mockResolvedValueOnce(limited('1'))
        .mockResolvedValueOnce(outcome === 'success' ? success : limited('20'));

      const observe = vi.fn();
      const result = await fetchWithRetries(
        url,
        { headers: silentHeaders },
        1000,
        1,
        observe,
      ).catch((error) => error);

      if (outcome === 'success') {
        expect(result).toBe(success);
      } else {
        expect(result).toBeInstanceOf(HttpRateLimitError);
        expect(result).toMatchObject({ body: { error: { message: credential } } });
        expect(result.message).toContain(credential);
      }
      expect(observe).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ resetAt: start + 1000 }),
      );
      expect(dispatchTimes).toEqual([0, 1000]);
      const diagnostics = JSON.stringify(vi.mocked(logger.debug).mock.calls);
      expect(diagnostics).toContain('1000ms');
      expect(diagnostics).not.toContain(credential);
    },
  );

  it('keeps quota fail-fast classification without logging the response code', async () => {
    transport.mockResolvedValue(
      new Response(JSON.stringify({ error: { code: credential, type: 'billing_not_active' } }), {
        status: 429,
        headers: { 'retry-after': '1' },
      }),
    );

    const error = await fetchWithRetries(url, { headers: silentHeaders }, 1000, 2).catch(
      (error) => error,
    );

    expect(error).toBeInstanceOf(HttpRateLimitError);
    expect(error).toMatchObject({ kind: 'quota', code: credential });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(Date.now()).toBe(start);
    expect(logger.debug).not.toHaveBeenCalled();
  });

  it.each(['5xx', 'transport'] as const)(
    'keeps %s retries and final errors without logging server-controlled details',
    async (failure) => {
      mockProcessEnv({ PROMPTFOO_RETRY_5XX: 'true' });
      if (failure === '5xx') {
        transport.mockResolvedValue(new Response('', { status: 500, statusText: credential }));
      } else {
        transport.mockRejectedValue(new Error(credential));
      }

      await expect(fetchWithRetries(url, { headers: silentHeaders }, 1000, 1)).rejects.toThrow(
        `Request failed after 1 retries: Error: ${failure === '5xx' ? 'Internal Server Error: 500 ' : ''}${credential}`,
      );

      expect(dispatchTimes).toEqual([0, 5000]);
      expect(logger.debug).not.toHaveBeenCalled();
    },
  );

  it('keeps transient transport retries without logging status text', async () => {
    const response = new Response('', {
      status: 503,
      statusText: `Service Unavailable ${credential}`,
    });
    transport.mockResolvedValue(response);

    expect(await fetchWithProxy(url, { headers: silentHeaders })).toBe(response);

    expect(dispatchTimes).toEqual([0, 1000, 3000, 7000]);
    expect(logger.debug).not.toHaveBeenCalled();
  });

  it.each(['clone', 'body read'] as const)(
    'does not log credentials in rate-limit %s failures',
    async (failure) => {
      const response = new Response('', { status: 429 });
      vi.spyOn(response, 'clone').mockImplementation(() => {
        if (failure === 'clone') {
          throw new Error(credential);
        }
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error(credential));
            },
          }),
        );
      });
      transport.mockResolvedValue(response);

      const observe = vi.fn();
      const error = await fetchWithRetries(url, { headers: silentHeaders }, 1000, 0, observe).catch(
        (e) => e,
      );
      expect(error).toBeInstanceOf(HttpRateLimitError);
      expect(error).toMatchObject({
        status: 429,
        kind: 'rate_limit',
        body: undefined,
        code: undefined,
      });
      expect(observe).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledOnce();
      expect(logger.debug).not.toHaveBeenCalled();
    },
  );
});

it('still reads up to the limit for an ordinary streamless response', async () => {
  const response = new Response(null);
  vi.spyOn(response, 'text').mockResolvedValue('hello');
  expect(await readBoundedText(response, 4)).toBe('hell');
});

it('cancels a bounded read while the upstream stream is still open', async () => {
  const cancel = vi.fn();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('response'));
    },
    cancel,
  });
  expect(await readBoundedText(new Response(stream), 4)).toBe('resp');
  expect(cancel).toHaveBeenCalledOnce();
});

it('requires verified TLS through HTTPS proxies and refuses redirects for sensitive requests', async () => {
  mockProcessEnv({ HTTPS_PROXY: 'https://proxy.example.com' });
  mockProcessEnv({ PROMPTFOO_INSECURE_SSL: 'true' });
  // A dispatcher warmed without verification must not be reused.
  await fetchWithProxy('https://example.com');
  await fetchWithProxy('https://example.com', { requireSecureTransport: true });
  expect(ProxyAgent).toHaveBeenCalledTimes(2);
  expect(ProxyAgent).toHaveBeenLastCalledWith(
    expect.objectContaining({
      proxyTls: { rejectUnauthorized: true },
      requestTls: { rejectUnauthorized: true },
    }),
  );
  expect(transport).toHaveBeenLastCalledWith(
    'https://example.com',
    expect.objectContaining({ redirect: 'error' }),
  );
});

it('allows plaintext sensitive requests only on unproxied loopback', async () => {
  const options = { requireSecureTransport: true } as const;
  for (const host of ['127.0.0.1', 'localhost', '[::1]', '[::ffff:7f00:2]']) {
    await fetchWithProxy('http://' + host, options);
  }
  await expect(fetchWithProxy('http://127.0.0.1.example.com', options)).rejects.toThrow(
    'Verified transport',
  );
  mockProcessEnv({ HTTP_PROXY: 'http://proxy.example.com' });
  await expect(fetchWithProxy('http://127.0.0.1', options)).rejects.toThrow('Verified transport');
  expect(transport).toHaveBeenCalledTimes(4);
});

describe('verified transport custom CA', () => {
  beforeEach(() => {
    vi.spyOn(fs.promises, 'readFile');
    syncBuiltinESMExports();
  });
  const options = { requireSecureTransport: true } as const;

  it.each([
    'certs/authority.pem',
    '../authority.pem',
    'C:authority.pem',
    '\\certs\\authority.pem',
    ...(path.sep === '\\' ? ['/certs/authority.pem'] : []),
  ])('rejects relative CA %s before reading any suite files or dispatching', async (cert) => {
    mockProcessEnv({ PROMPTFOO_CA_CERT_PATH: cert });
    cliState.basePath = path.resolve('untrusted-suite');
    await expect(fetchWithProxy('https://example.com', options)).rejects.toThrow('absolute');
    expect(fs.promises.readFile).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it('uses a trusted absolute CA directly on both TLS legs', async () => {
    const cert = path.resolve('trusted', 'authority.pem');
    mockProcessEnv({ HTTPS_PROXY: 'https://proxy.example.com', PROMPTFOO_CA_CERT_PATH: cert });
    cliState.basePath = path.resolve('untrusted-suite');
    vi.mocked(fs.promises.readFile).mockResolvedValue('trusted CA');
    await fetchWithProxy('https://example.com', options);
    expect(fs.promises.readFile).toHaveBeenCalledExactlyOnceWith(cert, 'utf8');
    expect(ProxyAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        proxyTls: { ca: 'trusted CA', rejectUnauthorized: true },
        requestTls: { ca: 'trusted CA', rejectUnauthorized: true },
      }),
    );
  });

  it('fails closed if the configured CA cannot be read', async () => {
    mockProcessEnv({ PROMPTFOO_CA_CERT_PATH: path.resolve('missing.pem') });
    vi.mocked(fs.promises.readFile).mockRejectedValue(new Error('ENOENT'));
    await expect(fetchWithProxy('https://example.com', options)).rejects.toThrow('CA certificate');
    expect(transport).not.toHaveBeenCalled();
  });

  it('fails closed on an empty CA file', async () => {
    mockProcessEnv({ PROMPTFOO_CA_CERT_PATH: path.resolve('empty.pem') });
    vi.mocked(fs.promises.readFile).mockResolvedValue(' ');
    await expect(fetchWithProxy('https://example.com', options)).rejects.toThrow('CA certificate');
    expect(transport).not.toHaveBeenCalled();
  });

  it('does not load TLS trust roots for a direct HTTP loopback worker request', async () => {
    mockProcessEnv({ PROMPTFOO_CA_CERT_PATH: 'relative.pem' });
    await fetchWithProxy('http://127.0.0.1/api/v1/task', options);
    expect(fs.promises.readFile).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

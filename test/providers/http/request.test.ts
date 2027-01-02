import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getCache, withCacheEnabled, withCacheNamespace } from '../../../src/cache';
import cliState from '../../../src/cliState';
import { loadApiProvider } from '../../../src/providers';
import { wrapProviderWithRateLimiting } from '../../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../../src/scheduler/rateLimitRegistry';
import { withFetchRetryContext } from '../../../src/util/fetch/retryContext';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import { configDirectory, receiveHttp } from './receiver';
import { call, debug, post, provider, rawGet, reply, sent } from './setup';

const get = { method: 'GET' };
const modes = [
  { mode: 'structured', config: get },
  { mode: 'raw', config: rawGet },
];

it('leaves an omitted JSON body absent even when the request transform produces a value', async () => {
  await call(
    provider({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      transformRequest: () => ({ unexpected: true }),
    }),
  );
  expect(sent().method).toBe('POST');
  expect(sent()).not.toHaveProperty('body');
});

it('requires string values for headers', () => {
  expect(() => provider({ ...get, headers: { 'Content-Type': 123 } })).toThrow(/expected string/i);
});

describe('response handling', () => {
  const error = 'json.error ? { error: json.error } : json.answer';
  it.each([
    ['returned by the transform', '{"error":"busy"}', { transformResponse: error }],
    ['thrown by the transform', '{"error":"busy"}', { transformResponse: 'json.data.answer' }],
    ['from the session parser', '{"error":"busy"}', { sessionParser: 'data.body.data.id' }],
    ['from validateStatus', '{}', { ...rawGet, validateStatus: 'status === 201' }],
  ])('requests a new response after an error %s', async (_, body, config) => {
    const answer = '{"answer":"Paris","data":{"answer":"Paris","id":"s1"}}';
    reply(body);
    reply(answer, { status: 201 });
    const client = provider({ ...get, transformResponse: 'json.answer', ...config });
    await withCacheNamespace(crypto.randomUUID(), () =>
      withCacheEnabled(true, async () => {
        const failure = await client.callApi('q').catch((error) => ({ error }));
        expect(failure.error).toBeDefined();
        expect(await client.callApi('q')).toMatchObject({ output: 'Paris', cached: false });
        expect(await client.callApi('q')).toMatchObject({ output: 'Paris', cached: true });
      }),
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, null, false, 0, ''])(
    'evicts only missing output and caches valid scalars (%j)',
    async (answer) => {
      reply(JSON.stringify({ answer }));
      reply('{"answer":"Paris"}');
      const client = provider({ ...get, transformResponse: 'json.answer' });
      await withCacheNamespace(crypto.randomUUID(), () =>
        withCacheEnabled(true, async () => {
          expect(await client.callApi('q')).toMatchObject({ output: answer, cached: false });
          expect(await client.callApi('q')).toMatchObject({
            output: answer ?? 'Paris',
            cached: answer != null,
          });
          expect(await client.callApi('q')).toMatchObject({
            output: answer ?? 'Paris',
            cached: true,
          });
        }),
      );
      expect(fetch).toHaveBeenCalledTimes(answer == null ? 2 : 1);
    },
  );

  it.each([
    ['{"answer":"Paris"}', { transformResponse: 'json.data.answer' }, /HTTP 200.*answer/],
    ['{}', { transformResponse: '(json) => json.data.timeout' }, /HTTP 200.*timeout/],
    ['network', { transformResponse: 'JSON.parse(text)' }, /HTTP 200.*SyntaxError/],
    [
      '{"encoding":"ECONNRESET"}',
      { transformResponse: 'Buffer.from("x", json.encoding)' },
      /HTTP 200.*TypeError/,
    ],
    ['{"cp":-503}', { transformResponse: 'String.fromCodePoint(json.cp)' }, /HTTP 200.*RangeError/],
    ['{"timeout":0}', { validateStatus: 'status === 201' }, /status 200/],
  ] as const)(
    'does not retry a POST after rejecting a 200 reply %s',
    async (body, config, error) => {
      const headers = { 'Keep-Alive': 'timeout=5' };
      vi.mocked(fetch).mockImplementation(async () => new Response(body, { headers }));
      const registry = new RateLimitRegistry({ maxConcurrency: 1 });
      onTestFinished(() => registry.dispose());
      const client = post({ q: '{{prompt}}' }, config);
      await expect(
        withCacheNamespace(crypto.randomUUID(), () =>
          withCacheEnabled(true, () => wrapProviderWithRateLimiting(client, registry).callApi('q')),
        ),
      ).rejects.toThrow(error);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    new Error('503 from upstream', { cause: { retry: true } }),
    Object.assign(new TypeError('bad socket'), { code: 'ECONNRESET' }),
  ])('retries a POST after $message and caches its success', async (failure) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    reply('{"retry":true}');
    reply('{"answer":"Paris"}');
    const registry = new RateLimitRegistry({ maxConcurrency: 1 });
    onTestFinished(() => registry.dispose());
    const client = post(
      { q: '{{prompt}}' },
      {
        maxRetries: 1,
        transformResponse: (json: { retry?: boolean; answer?: string }) => {
          if (json.retry) {
            throw failure;
          }
          return json.answer;
        },
      },
    );
    const wrapped = wrapProviderWithRateLimiting(client, registry);
    await withCacheNamespace(crypto.randomUUID(), () =>
      withCacheEnabled(true, async () => {
        const response = wrapped.callApi('q');
        await vi.runAllTimersAsync();
        expect(await response).toMatchObject({ output: 'Paris', cached: false });
        expect(await wrapped.callApi('q')).toMatchObject({ output: 'Paris', cached: true });
      }),
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([Object.freeze(new TypeError('timeout')), { message: 'network' }])(
    'preserves a parser exception without retrying its message ($message)',
    async (failure) => {
      const registry = new RateLimitRegistry({ maxConcurrency: 1 });
      onTestFinished(() => registry.dispose());
      const sessionParser = () => {
        throw failure;
      };
      const client = post({ q: '{{prompt}}' }, { sessionParser });
      await expect(
        withCacheNamespace(crypto.randomUUID(), () =>
          withCacheEnabled(true, () => wrapProviderWithRateLimiting(client, registry).callApi('q')),
        ),
      ).rejects.toBe(failure);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it('keeps the original error when the call is cancelled during eviction', async () => {
    const controller = new AbortController();
    const evict = vi.spyOn(getCache(), 'del').mockImplementation(() => {
      setImmediate(() => controller.abort(new Error('cancelled')));
      return new Promise(() => {});
    });
    onTestFinished(() => evict.mockRestore());
    const registry = new RateLimitRegistry({ maxConcurrency: 1 });
    onTestFinished(() => registry.dispose());
    const sessionParser = () => {
      throw new Error('bad session');
    };
    await expect(
      withCacheNamespace(crypto.randomUUID(), () =>
        withCacheEnabled(true, () =>
          wrapProviderWithRateLimiting(provider({ ...get, sessionParser }), registry).callApi(
            'q',
            undefined,
            { abortSignal: controller.signal },
          ),
        ),
      ),
    ).rejects.toThrow('bad session');
    expect(evict).toHaveBeenCalledOnce();
  });

  it('leaves the cache alone after a status that is never cached', async () => {
    const evict = vi.spyOn(getCache(), 'del');
    onTestFinished(() => evict.mockRestore());
    reply('busy', { status: 400 });
    const client = provider({ ...get, validateStatus: 'status === 200' });
    await expect(
      withCacheNamespace(crypto.randomUUID(), () =>
        withCacheEnabled(true, () => client.callApi('q')),
      ),
    ).rejects.toThrow('HTTP call failed with status 400');
    expect(evict).not.toHaveBeenCalled();
  });

  it.each(modes)(
    'keeps the $mode response envelope outside debug mode',
    async ({ mode, config }) => {
      reply('plain', { headers: { 'x-id': 'initial' } });
      const result = await call(provider(config));
      expect(Object.hasOwn(result, 'raw')).toBe(mode === 'structured');
      expect(result.metadata?.http?.headers?.['x-id']).toBe(
        mode === 'structured' ? 'initial' : undefined,
      );
    },
  );

  it.each(modes)(
    'preserves the $mode debug snapshot across session parsing',
    async ({ mode, config }) => {
      reply('plain', { headers: { 'x-id': 'initial' } });
      const result = await call(
        provider({
          ...config,
          sessionParser: async ({ headers }: { headers: Record<string, string> }) => {
            headers['x-id'] = 'changed';
            return 'session';
          },
        }),
        'input',
        debug,
      );
      expect(result.raw).toBe('plain');
      expect(result.sessionId).toBe('session');
      expect(result.metadata?.http?.headers?.['x-id']).toBe('initial');
      expect(result.metadata?.headers?.['x-id']).toBe(mode === 'raw' ? 'initial' : undefined);
    },
  );

  it.each([
    { status: 400, statusText: 'Bad Request' },
    { status: 500, statusText: 'Server Error' },
  ])('returns the parsed body for $status by default', async ({ status, statusText }) => {
    reply('{"reason":"rejected"}', { status, statusText });
    const result = await call(provider(get));
    expect(result).toMatchObject({
      output: { reason: 'rejected' },
      metadata: { http: { status, statusText } },
    });
  });

  it('passes raw text and response context to a transform and preserves the debug envelope', async () => {
    reply('not JSON', { status: 201, statusText: 'Created', headers: { 'x-id': 'abc' } });
    const client = provider({
      ...get,
      transformResponse: '(json, text, ctx) => ({ json, text, id: ctx.response.headers["x-id"] })',
    });
    const result = await call(client, 'input', debug);
    expect(result).toMatchObject({
      output: { json: null, text: 'not JSON', id: 'abc' },
      raw: 'not JSON',
      metadata: {
        http: {
          status: 201,
          statusText: 'Created',
          headers: { 'x-id': 'abc' },
          requestHeaders: {},
        },
      },
    });
  });

  it('selects legacy function and expression parsers and gives an explicit transform precedence', async () => {
    const responseParser = (data: { old: string }) => data.old;
    for (const [config, expected] of [
      [{ responseParser }, 'legacy'],
      [{ responseParser: 'json.old' }, 'legacy'],
      [{ responseParser, transformResponse: 'json.current' }, 'current'],
    ] as const) {
      reply('{"old":"legacy","current":"current"}');
      expect((await call(provider({ ...get, ...config }))).output).toBe(expected);
    }
  });

  it.each([
    { output: '' },
    { output: false },
    { output: 0 },
    { error: 'Provider guardrail blocked the response' },
  ])('preserves a bare response envelope %j', async (envelope) => {
    reply(JSON.stringify('error' in envelope ? { blocked: true } : envelope));
    const result = await call(provider({ ...get, transformResponse: () => envelope }));
    expect(result).toMatchObject(envelope);
    if ('error' in envelope) {
      expect(result).not.toHaveProperty('output');
    }
  });

  it('awaits a request transform with the prompt, variables and call context', async () => {
    const client = post('prefix={{prompt}}', {
      transformRequest: async (q: string, vars: { lang: string }, ctx: { evaluationId: string }) =>
        [q, vars.lang, ctx.evaluationId].join('-'),
    });
    await call(client, 'hello', { ...debug, vars: { lang: 'fr' }, evaluationId: '42' });
    expect(sent().body).toBe('prefix=hello-fr-42');
  });

  it('surfaces invalid request transforms before network dispatch', async () => {
    await expect(call(provider({ ...get, transformRequest: 'invalid.syntax[' }))).rejects.toThrow(
      'Failed to transform request',
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { transformResponse: 'invalid.syntax[', message: 'Failed to transform response' },
    {
      transformResponse: () => {
        throw new Error('broken parser');
      },
      message: 'broken parser',
    },
  ])('surfaces $message after dispatch', async ({ transformResponse, message }) => {
    await expect(call(provider({ ...get, transformResponse }))).rejects.toThrow(message);
  });
});

describe('status validation', () => {
  it.each(['status === 404', '(code) => code === 404', 'function(code) { return code === 404 }'])(
    'evaluates %s against the actual response status',
    async (validateStatus) => {
      const client = provider({ ...get, validateStatus });
      reply('accepted', { status: 404 });
      expect(await call(client)).toMatchObject({
        output: 'accepted',
        tokenUsage: { numRequests: 1, total: 0 },
      });
      reply('rejected', { status: 200, statusText: 'OK' });
      await expect(call(client)).rejects.toThrow('HTTP call failed with status 200 OK: rejected');
    },
  );

  it('supports a zero-argument status validator', async () => {
    await expect(call(provider({ ...get, validateStatus: '() => false' }))).rejects.toThrow(
      'HTTP call failed with status 200',
    );
  });

  it('applies a function validator to a raw response', async () => {
    reply('error', { status: 500, statusText: 'Server Error' });
    await expect(
      call(provider({ ...rawGet, validateStatus: (code: number) => code < 500 })),
    ).rejects.toThrow('HTTP call failed with status 500 Server Error: error');
  });

  it('identifies malformed expressions', async () => {
    await expect(call(provider({ ...get, validateStatus: 'invalid[' }))).rejects.toThrow(
      'Invalid status validator expression',
    );
  });
});

it.each([
  ['transformRequest', 'Transform module malformed'],
  ['transformResponse', 'Transform module malformed'],
  ['validateStatus', 'Status validator malformed'],
  ['sessionParser', 'Response transform malformed'],
])('rejects a non-function export for %s', async (option, message) => {
  const dir = configDirectory({ 'bad.mjs': 'export default 123' });
  await cliState.withBasePath(dir, () =>
    expect(call(provider({ ...get, [option]: 'file://bad.mjs' }))).rejects.toThrow(message),
  );
});

describe('HTTP receiver', () => {
  beforeEach(() => {
    vi.mocked(fetch).mockRestore();
  });

  it.each([
    { suffix: '', accepted: 201, session: 'x.body.id', sessionId: 'first' },
    { suffix: ':named', accepted: 404, session: 'x.headers.id', sessionId: 'second' },
  ])(
    'runs file hooks on the outgoing prompt, status $accepted, reply and session',
    async ({ suffix, accepted, session, sessionId }) => {
      const prefix = suffix ? 'export const named = ' : 'export default ';
      const dir = configDirectory({
        'send.mjs': prefix + 'x => "sent:" + x',
        'reply.mjs': prefix + 'x => "received:" + x.msg',
        'validate.mjs': prefix + 'x => x === ' + accepted,
        'session.mjs': prefix + 'x => ' + session,
      });
      let status: number = accepted;
      const { origin } = await receiveHttp(({ body }, res) => {
        res.writeHead(status, { id: 'second' });
        res.end(JSON.stringify({ id: 'first', msg: JSON.parse(body.toString()).q }));
      });
      await cliState.withBasePath(dir, async () => {
        const client = post(
          { q: '{{prompt}}' },
          {
            url: origin,
            transformRequest: 'file://send.mjs' + suffix,
            transformResponse: 'file://reply.mjs' + suffix,
            validateStatus: 'file://validate.mjs' + suffix,
            sessionParser: 'file://session.mjs' + suffix,
          },
        );
        expect(await call(client)).toMatchObject({ output: 'received:sent:input', sessionId });
        status = 200;
        await expect(call(client)).rejects.toThrow('HTTP call failed with status 200');
      });
    },
  );

  it('authenticates new sessions, replaces a foreign ID and resumes an issued ID', async () => {
    const dir = configDirectory({
      'auth.mjs':
        'export const key = ({vars}) => ({ token: "key-" + vars.client, expiration: 123456789 });',
    });
    let next = 0;
    const { origin, requests } = await receiveHttp(({ url, body }, res) =>
      res.end(url === '/session/tenant' ? JSON.stringify({ id: 's' + ++next }) : body),
    );
    const headers = { Authorization: 'Bearer {{token}}', 'X-Expiry': '{{expiration}}' };
    const config = {
      method: 'POST',
      auth: { type: 'file', path: 'file://auth.mjs:key' },
      session: {
        url: origin + '/session/{{client}}',
        responseParser: 'data.body.id',
        headers,
        body: { client: '{{client}}', token: '{{token}}' },
      },
      headers,
      body: { session: '{{sessionId}}', q: '{{prompt}}' },
    };
    await cliState.withBasePath(dir, async () => {
      const client = await loadApiProvider(origin + '/chat', { options: { config } });
      await withCacheNamespace(crypto.randomUUID(), () =>
        withCacheEnabled(true, async () => {
          for (const [q, supplied, session] of [
            ['turn 1', undefined, 's1'],
            ['turn 2', 'foreign', 's2'],
            ['turn 3', 's1', 's1'],
          ] as const) {
            const vars: Record<string, string> = { client: 'tenant' };
            if (supplied) {
              vars.sessionId = supplied;
            }
            expect(await client.callApi(q, { prompt: debug.prompt, vars })).toMatchObject({
              sessionId: session,
              output: { session, q },
            });
          }
        }),
      );
    });
    expect(requests.map((r) => r.url)).toEqual([
      '/session/tenant',
      '/chat',
      '/session/tenant',
      '/chat',
      '/chat',
    ]);
    for (const request of requests) {
      expect(request).toMatchObject({
        method: 'POST',
        headers: {
          authorization: 'Bearer key-tenant',
          'x-expiry': '123456789',
          'content-type': 'application/json',
        },
      });
      if (request.url === '/session/tenant') {
        expect(JSON.parse(request.body.toString())).toEqual({
          client: 'tenant',
          token: 'key-tenant',
        });
      }
    }
  });

  it.each(['raw', 'structured'])(
    'reads a token from an empty GET response and lets the %s reply update the session',
    async (mode) => {
      const { origin, host, requests } = await receiveHttp(({ url }, res) => {
        res.setHeader('X-Session-Token', url === '/session' ? 'sid' : 'user');
        res.end(url === '/session' ? '' : '{"nested":{"id":"42"}}');
      });
      const session = {
        url: origin + '/session',
        method: 'GET',
        body: 'ignored',
        responseParser: 'data.headers["x-session-token"]',
      };
      const target =
        mode === 'raw'
          ? { request: 'GET /chat/{{sessionId}} HTTP/1.1\nHost: ' + host }
          : { method: 'GET', url: origin + '/chat/{{sessionId}}' };
      const client = provider({
        ...target,
        session,
        sessionParser: (data: {
          headers: Record<string, string>;
          body: { nested: { id: string } };
        }) => data.headers['x-session-token'] + data.body.nested.id,
      });
      expect((await call(client)).sessionId).toBe('user42');
      expect(requests.map((r) => [r.method, r.url, r.body.length])).toEqual([
        ['GET', '/session', 0],
        ['GET', '/chat/sid', 0],
      ]);
    },
  );

  it.each([
    [401, '{"id":"denied"}', 'Session endpoint request failed with status 401'],
    [200, '{}', 'Session endpoint did not return a session ID'],
  ] as const)('stops after an unusable session response (%i)', async (status, data, error) => {
    const { origin, requests } = await receiveHttp((_, res) => res.writeHead(status).end(data));
    const session = { url: origin + '/session', responseParser: 'data.body.id' };
    await expect(
      call(post({ session: '{{sessionId}}' }, { url: origin, session })),
    ).rejects.toThrow(error);
    expect(requests.map((r) => r.url)).toEqual(['/session']);
  });

  it.each(['structured', 'raw'])(
    'disconnects an in-flight %s request on cancellation',
    async (mode) => {
      const controller = new AbortController();
      const disconnected = createDeferred<boolean>();
      const { origin, host, requests } = await receiveHttp((_, res) => {
        res.once('close', () => disconnected.resolve(!res.writableFinished));
        controller.abort();
      });
      const config = mode === 'raw' ? { request: 'GET /api HTTP/1.1\nHost: ' + host } : get;
      const registry = new RateLimitRegistry({ maxConcurrency: 1 });
      onTestFinished(() => registry.dispose());
      const client = wrapProviderWithRateLimiting(provider(config, origin + '/api'), registry);
      await expect(
        client.callApi('input', debug, { abortSignal: controller.signal }),
      ).rejects.toThrow(/abort/i);
      expect(await disconnected.promise).toBe(true);
      expect(requests.map((r) => r.url)).toEqual(['/api']);
    },
  );
});

it('surfaces session parsing errors', async () => {
  const client = provider({
    ...get,
    sessionParser: () => {
      throw new Error('bad session');
    },
  });
  await expect(call(client)).rejects.toThrow('bad session');
});

describe('usage accounting', () => {
  const tokenEstimation = { enabled: true };
  const reported = { prompt: 12, completion: 7, total: 19, completionDetails: { reasoning: 3 } };

  it.each(modes)(
    'prefers original usage to estimation when a $mode transform returns text',
    async ({ config }) => {
      reply(JSON.stringify({ message: 'ok', tokenUsage: reported }));
      const client = provider({ ...config, transformResponse: 'json.message', tokenEstimation });
      const result = await call(client);
      expect(result.output).toBe('ok');
      expect(result.tokenUsage).toEqual(reported);
    },
  );

  it('keeps a total-only override when both reported and estimated usage are available', async () => {
    reply(JSON.stringify({ tokenUsage: reported }));
    const tokenUsage = { total: 100 };
    const client = provider({
      ...get,
      tokenEstimation,
      transformResponse: () => ({ output: 'ok', tokenUsage }),
    });
    expect((await call(client)).tokenUsage).toEqual(tokenUsage);
  });

  it('estimates words in red team mode unless explicitly disabled', async () => {
    await cliState.withConfig({ redteam: {} }, async () => {
      reply('three word response');
      expect((await call(provider(get), 'two words')).tokenUsage).toMatchObject({
        prompt: 3,
        completion: 4,
        total: 7,
      });
      expect(
        (await call(provider({ ...get, tokenEstimation: { enabled: false } }))).tokenUsage?.total,
      ).toBe(0);
    });
  });

  it('counts words in transformed text, ignoring extra whitespace', async () => {
    reply('{"msg":"one","other":"extra response words"}');
    const client = provider({
      ...rawGet,
      tokenEstimation,
      transformRequest: () => '  two \n\t words ',
      transformResponse: 'json.msg',
    });
    expect((await call(client)).tokenUsage).toMatchObject({ prompt: 3, completion: 2, total: 5 });
  });

  it('estimates original prompt and raw completion for object transforms with a custom multiplier', async () => {
    reply('one two three');
    const client = post(
      {},
      {
        tokenEstimation: { enabled: true, multiplier: 2 },
        transformRequest: () => ({ q: 'other' }),
        transformResponse: () => ({ data: 'object' }),
      },
    );
    const result = await call(client, 'two words');
    expect(result.output).toEqual({ data: 'object' });
    expect(result.tokenUsage).toMatchObject({ prompt: 4, completion: 6, total: 10 });
  });

  it('counts empty text as zero when estimating', async () => {
    reply('');
    expect((await call(provider({ ...get, tokenEstimation }), '  ')).tokenUsage).toMatchObject({
      prompt: 0,
      completion: 0,
    });
  });
});

it('applies REQUEST_TIMEOUT_MS to a stalled call', async () => {
  const client = provider({ ...get, maxRetries: 0 });
  onTestFinished(mockProcessEnv({ REQUEST_TIMEOUT_MS: '123' }));
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.mocked(fetch).mockImplementationOnce(() => new Promise(() => {}));
  const assertion = expect(call(client)).rejects.toThrow('Request timed out after 123 ms');
  await vi.runAllTimersAsync();
  await assertion;
  expect(sent().signal?.aborted).toBe(true);
});

it('uses the configured retry budget and surfaces a transport failure at exhaustion', async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.mocked(fetch).mockRejectedValue(new Error('network failure'));
  const client = post({}, { maxRetries: 2 });
  const result = withFetchRetryContext(0, () => call(client));
  const assertion = expect(result).rejects.toThrow('network failure');
  await vi.runAllTimersAsync();
  await assertion;
  expect(fetch).toHaveBeenCalledTimes(3);
});

it.each([
  { mode: 'structured', config: get, response: { error: 'Completed transform diagnostic' } },
  { mode: 'raw', config: rawGet, response: { output: 0 } },
])('accounts for completed $mode requests through the scheduler', async ({ config, response }) => {
  const tokenUsage = { prompt: 2, completion: 3, total: 5, numRequests: 1 };
  const headers = { 'x-request-id': 'completed-transform' };
  reply('{"message":"wire response"}', { headers });
  const client = provider({ ...config, transformResponse: () => ({ ...response, tokenUsage }) });
  const registry = new RateLimitRegistry({ maxConcurrency: 1 });
  onTestFinished(() => registry.dispose());
  const result = await wrapProviderWithRateLimiting(client, registry).callApi('input', debug, {
    abortSignal: new AbortController().signal,
  });
  expect(result).toMatchObject(response);
  if ('error' in response) {
    expect(result).not.toHaveProperty('output');
  }
  expect(result.tokenUsage).toEqual(tokenUsage);
  expect(result.metadata?.http).toMatchObject({ status: 200, headers });
  expect(fetch).toHaveBeenCalledOnce();
  expect(Object.values(registry.getMetrics())).toMatchObject([
    {
      totalRequests: 1,
      completedRequests: 1,
      failedRequests: 0,
      retriedRequests: 0,
      rateLimitHits: 0,
      activeRequests: 0,
      queueDepth: 0,
    },
  ]);
});

it.each(['', { output: '' }, { output: 'Hello world' }])(
  'estimates completion tokens from transformed %j',
  async (value) => {
    reply(JSON.stringify({ message: 'Raw text must not be counted' }));
    const output = typeof value === 'string' ? value : value.output;
    const completion = output ? 3 : 0;
    const client = provider({
      ...post,
      tokenEstimation: { enabled: true },
      transformResponse: () => value,
    });
    expect(await call(client, 'Test prompt')).toMatchObject({
      output,
      tokenUsage: { prompt: 3, completion, total: 3 + completion, numRequests: 1 },
    });
  },
);

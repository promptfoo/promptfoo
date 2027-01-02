import { getEventListeners } from 'node:events';

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import logger from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import { createStreamResponse, WebSocketProvider } from '../../src/providers/websocket';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { DEFAULT_RETRY_POLICY, shouldRetry } from '../../src/scheduler/retryPolicy';
import { isProviderResponseRateLimited } from '../../src/scheduler/types';
import { websocketPeer } from './websocketPeer';

vi.mock('ws', async () => (await import('./websocketPeer')).mockWebSocketModule());

const endpoint = 'ws://example.com';
const provider = (config: object = {}) =>
  new WebSocketProvider(endpoint, {
    config: { messageTemplate: '{{ prompt }}', timeoutMs: 100, ...config },
  });
const context = (vars: Record<string, string>) => ({
  prompt: { raw: 'template', label: 'template' },
  vars,
});
const retryOptions = { isRateLimited: isProviderResponseRateLimited, getRetryAfter: () => 0 };

afterEach(() => {
  vi.mocked(WebSocket).mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([{ protocols: ' json, , events ' }, { protocols: [' json, ', ' events'] }])(
  'negotiates $protocols and renders each request on the wire',
  async ({ protocols }) => {
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const { server, url } = await websocketPeer({
      handleProtocols: (offered) => (offered.has('events') ? 'events' : false),
    });
    const requests: unknown[] = [];
    server.on('connection', (socket, req) => {
      socket.on('message', (data) => {
        requests.push({
          url: decodeURI(req.url!),
          authorization: req.headers.authorization,
          protocols: req.headers['sec-websocket-protocol']?.split(/,\s*/),
          protocol: socket.protocol,
          message: data.toString(),
        });
        socket.send(JSON.stringify({ result: requests.length }));
      });
    });
    const target = await loadApiProvider(endpoint, {
      options: {
        config: {
          url: url + '/{{ session | slug }}?token={{ token }}',
          protocols,
          headers: { Authorization: 'Bearer test', 'Sec-WebSocket-Protocol': 'stale' },
          messageTemplate: '{{ prompt | slug }}',
          timeoutMs: 1000,
        },
      },
    });
    const filters = { slug: (s: string) => s.toLowerCase().replaceAll(' ', '-') };
    for (const [i, session] of ['Session A', '{{untrusted}}'].entries()) {
      expect(
        await target.callApi('Message ' + i, {
          ...context({ session, token: 'secret-value', prompt: 'shadowed' }),
          filters,
        }),
      ).toEqual({ output: { result: i + 1 } });
    }
    const negotiated = {
      authorization: 'Bearer test',
      protocols: ['json', 'events'],
      protocol: 'events',
    };
    expect(requests).toEqual([
      { ...negotiated, url: '/session-a?token=secret-value', message: 'message-0' },
      { ...negotiated, url: '/{{untrusted}}?token=secret-value', message: 'message-1' },
    ]);
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(/secret-value|untrusted/);
  },
);

it('redacts literal credentials from template identities and configuration errors', () => {
  const url = endpoint + '/{{ session }}?token=secret-value';
  const target = provider({ url });
  expect(target.id()).toBe(endpoint + '/{{ session }}?token=%5BREDACTED%5D');
  expect(String(target)).not.toContain('secret-value');
  expect(() => new WebSocketProvider(url, { config: {} })).toThrow(/messageTemplate/);
  expect(() => new WebSocketProvider(url, { config: {} })).not.toThrow(/secret-value/);
});

it('conceals an invalid rendered URL but reports invalid protocols', async () => {
  const target = provider({ url: 'ws://{{host}}?token={{token}}' });
  await expect(
    target.callApi('prompt', context({ host: '[bad', token: 'secret-value' })),
  ).rejects.toThrow(/^Failed to create WebSocket connection$/);
  expect(WebSocket).not.toHaveBeenCalled();
  await expect(provider({ protocols: 'invalid protocol' }).callApi('p')).rejects.toThrow(
    /subprotocol/i,
  );
});

// Drive callbacks explicitly to test races that a real peer cannot schedule deterministically.
class Socket {
  send = vi.fn();
  close = vi.fn();
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onerror?: (event: { error: Error; message: string }) => void;
  onclose?: (event: { code: number; wasClean: boolean }) => void;
  message(data: string) {
    this.onmessage?.({ data });
  }
  fail(error = new Error('peer error')) {
    this.onerror?.({ error, message: error.message });
  }
}

function connections(onConnect?: (socket: Socket, index: number) => void) {
  const sockets: Socket[] = [];
  vi.mocked(WebSocket).mockImplementation(function () {
    const socket = new Socket();
    const index = sockets.push(socket) - 1;
    queueMicrotask(() => onConnect?.(socket, index));
    return socket as unknown as WebSocket;
  });
  return sockets;
}

it('sends a raw protocol header and reports the peer’s handshake refusal', async () => {
  const { server, url } = await websocketPeer();
  const headers = { 'Sec-WebSocket-Protocol': 'Bearer token-with-space' };
  let protocol: string | undefined;
  server.once('wsClientError', (_err, socket, request) => {
    protocol = request.headers['sec-websocket-protocol'];
    socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  const target = await loadApiProvider(url, {
    options: { config: { messageTemplate: '{{prompt}}', headers, timeoutMs: 2000 } },
  });
  await expect(target.callApi('hi')).rejects.toMatchObject({
    message: 'WebSocket connection failed (HTTP 429)',
    status: 429,
  });
  expect(protocol).toBe('Bearer token-with-space');
});

async function fromPeer(config: object, frame: string) {
  const { server, url } = await websocketPeer();
  server.once('connection', (socket) => socket.once('message', () => socket.send(frame)));
  try {
    return await provider({ ...config, url, timeoutMs: 2000 }).callApi('p');
  } finally {
    await vi.waitFor(() => expect(server.clients.size).toBe(0), { interval: 5 });
  }
}

it.each([
  ['a plain frame', {}, 'answer'],
  [
    'a function',
    { transformResponse: (data: { name: string }) => ({ output: data.name }) },
    '{"name":"answer"}',
  ],
  ['an expression', { transformResponse: 'data.name' }, '{"name":"answer"}'],
  ['the legacy parser', { responseParser: '({output:data.name})' }, '{"name":"answer"}'],
] as const)('returns the answer using %s', async (_kind, config, frame) => {
  expect(await fromPeer(config, frame)).toEqual({ output: 'answer' });
});

it.each([
  '[{ output: data.data }, true]',
  'const output = data.data; return [{ output }, true];',
  '(_acc, event) => [{ output: event.data }, true]',
  'function (acc, event) { return [{ output: event.data }, true]; }',
  '(accumulator,\n event) => [{ output: event.data }, true]',
  'function handler(acc, data) { return [{ output: data.data }, true]; }',
  'function payload(e) { return e.data; } return [{ output: payload(data) }, true];',
  '(() => (a, d) => [{ output: d.data }, true])()',
  '(() => (a, d) => [{ output: d.data }, true])?.()',
  '(() => null)() ?? ((a, d) => [{ output: d.data }, true])',
  '((o) => o)({ prefix: "ans", read() { return [{ output: this.prefix + "wer" }, true]; } })?.read',
  '((o) => o)({ prefix: "ans", read() { return [{ output: this.prefix + "wer" }, true]; } })?.["read"]',
  '((rows) => rows)([[{ output: data.data }, true]])?.[0]',
  '(() => { return (a, d) => [{ output: d.data }, true]; })()',
  '(() => function (a, d) { return [{ output: d.data }, true]; })()',
  'function named(a, d) { return [{ output: d.data }, true]; }.bind(null)',
  '((o) => o)({ prefix: "ans", read() { return [{ output: this.prefix + "wer" }, true]; } }).read',
  '((o) => o)({ prefix: "ans", read() { return [{ output: this.prefix + "wer" }, true]; } })["read"]',
  '(() => [{ output: data.data }, true])()',
  '((rows) => rows)([[{ output: data.data }, true]])[0]',
  '(a, d) => [{ output: new.target ? "other" : d.data }, true]',
  'const context = data.data; return [{ output: context }, true];',
  '"use strict"; return [{ output: this === undefined ? data.data : "wrong" }, true];',
  '"custom"; /* keep strict */ "use strict"; const context = data.data; return [{ output: this === undefined ? context : "wrong" }, true];',
])('runs the stream transform %s', async (streamResponse) => {
  expect(await fromPeer({ streamResponse }, 'answer')).toEqual({ output: 'answer' });
});

it('only skips a computed key when the chain short-circuits', async () => {
  const direct = await createStreamResponse('((o) => o)(data.source)?.[data.key()]');
  const nested = await createStreamResponse('((o) => o)(data.source)?.child[data.key()]');
  const key = vi.fn();
  expect(direct({}, { source: null, key }, undefined)).toBeUndefined();
  expect(nested({}, { source: null, key }, undefined)).toBeUndefined();
  expect(key).not.toHaveBeenCalled();
  expect(() => nested({}, { source: { child: null }, key }, undefined)).toThrow(TypeError);
  expect(key).toHaveBeenCalledOnce();
});

it.each([{ transformResponse: 'data' }, { streamResponse: '[JSON.parse(data.data), true]' }])(
  'rejects a failure returned by a frame parser',
  async (config) => {
    await expect(fromPeer(config, '{"error":"session expired"}')).rejects.toThrow(
      'session expired',
    );
  },
);

function scheduler(queueTimeoutMs: number) {
  const registry = new RateLimitRegistry({ maxConcurrency: 1, queueTimeoutMs });
  onTestFinished(() => registry.dispose());
  return registry;
}

const coded = (message: string, code: string) => Object.assign(new Error(message), { code });
const handshake = 'ws://certificate-service.invalid/private-session?token=secret-value';
async function checkFailure(source: Error, retries: number, expected: object, rateLimitHits = 0) {
  vi.useFakeTimers();
  const logs = vi.spyOn(logger, 'error').mockImplementation(() => {});
  const sockets = connections((socket) => socket.fail(source));
  const target = provider({
    url: 'ws://{{tenant}}.invalid/{{session}}?token={{token}}',
    maxRetries: 2,
  });
  const row = context({
    tenant: 'certificate-service',
    session: 'private-session',
    token: 'secret-value',
  });
  const registry = scheduler(100);
  const call = registry
    .execute(target, () => target.callApi('p', row), retryOptions)
    .catch((e: Error) => e);
  await vi.runAllTimersAsync();
  const error = await call;
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject(expected);
  expect(sockets).toHaveLength(1 + retries);
  for (const socket of sockets) {
    expect(socket.close).toHaveBeenCalledOnce();
  }
  const metrics = registry.getMetrics();
  expect(Object.values(metrics)[0]).toMatchObject({
    retriedRequests: retries,
    failedRequests: 1,
    rateLimitHits,
  });
  expect(JSON.stringify([String(error), error, logs.mock.calls, metrics])).not.toMatch(
    /certificate-service|private-session|secret-value|tenant-|runtime-secret/,
  );
}

describe('scheduler retries and safe transport diagnostics', () => {
  it.each([
    ['Unexpected server response: 429', undefined, 'HTTP 429', { status: 429 }],
    ['Unexpected server response: 503', undefined, 'HTTP 503', { status: 503 }],
    ['read ECONNRESET', 'ECONNRESET', 'ECONNRESET', { code: 'ECONNRESET' }],
    ['connect ECONNREFUSED', 'ECONNREFUSED', 'ECONNREFUSED', { code: 'ECONNREFUSED' }],
    ['write EPIPE', 'EPIPE', 'EPIPE', { code: 'EPIPE' }],
    ['request timeout after 1000ms', undefined, 'TIMEOUT', {}],
    ['connect ETIMEDOUT', 'ETIMEDOUT', 'TIMEOUT', { code: 'ETIMEDOUT' }],
    ['socket hang up', undefined, 'SOCKET HANG UP', {}],
    ['SSL routines: bad record mac', undefined, 'BAD RECORD MAC', {}],
    ['write EPROTO transient TLS failure', 'EPROTO', 'EPROTO', {}],
  ] as const)(
    'retries %s and exposes its safe classification',
    async (message, code, reason, fields) => {
      const text = message + ' ' + handshake;
      await checkFailure(
        code ? coded(text, code) : new Error(text),
        2,
        {
          ...fields,
          message: 'WebSocket connection failed (' + reason + ')',
        },
        reason === 'HTTP 429' ? 3 : 0,
      );
    },
  );

  it.each([
    new Error('getaddrinfo ENOTFOUND tenant-ECONNRESET.invalid'),
    coded('getaddrinfo ENOTFOUND tenant-network-429-503-ECONNRESET.invalid', 'ENOTFOUND'),
    new Error('Unexpected server response: 401 ws://tenant-ECONNRESET-429.invalid?token=503'),
    coded('self signed certificate for tenant-network.invalid', 'DEPTH_ZERO_SELF_SIGNED_CERT'),
    coded('Host: timeout.invalid. is not in the certificate', 'ERR_TLS_CERT_ALTNAME_INVALID'),
    coded('write EPROTO wrong version number runtime-secret.invalid', 'EPROTO'),
    coded('write EPROTO tlsv1 alert protocol version', 'EPROTO'),
    coded('write EPROTO unsupported protocol', 'EPROTO'),
    Object.assign(coded('The operation was aborted after timeout', 'ABORT_ERR'), {
      name: 'AbortException',
    }),
    Object.assign(
      coded('The operation was aborted after ECONNRESET tenant-network.invalid', 'ABORT_ERR'),
      { name: 'AbortError' },
    ),
  ])('stops on $message', async (error) => {
    await checkFailure(error, 0, { name: error.name, message: 'WebSocket connection failed' });
  });
});

const collect = (
  previous: { output?: string },
  event: { data: string },
  row?: ReturnType<typeof context>,
) => [{ output: (previous.output || row?.vars.prefix || '') + event.data }, event.data === 'done'];

it('starts the first-message deadline at open and accepts each chunk before the renewed deadline', async () => {
  vi.useFakeTimers();
  const sockets = connections();
  const pending = provider({ streamResponse: collect }).callApi(
    'p',
    context({ prefix: 'result: ' }),
  );
  const outcome = expect(pending).resolves.toEqual({ output: 'result: one two done' });
  await vi.advanceTimersByTimeAsync(99);
  sockets[0].onopen?.();
  for (const part of ['one ', 'two ', 'done']) {
    await vi.advanceTimersByTimeAsync(99);
    expect(sockets[0].close).not.toHaveBeenCalled();
    sockets[0].message(part);
  }
  await outcome;
  expect(sockets[0].close).toHaveBeenCalledOnce();
});

it('retries exactly one idle interval after the last frame with a fresh accumulator', async () => {
  vi.useFakeTimers();
  const sockets = connections((socket, index) => {
    socket.onopen?.();
    if (index > 0) {
      sockets[0].message('late');
      socket.message('done');
    }
  });
  const target = provider({ streamResponse: collect, maxRetries: 1 });
  const registry = scheduler(1000);
  const call = vi.fn(() => target.callApi('retry'));
  const outcome = registry.execute(target, call, retryOptions);
  await vi.advanceTimersByTimeAsync(70);
  sockets[0].message('partial');
  await vi.advanceTimersByTimeAsync(99);
  expect(sockets).toHaveLength(1);
  expect(sockets[0].close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(sockets[0].close).toHaveBeenCalledOnce();
  await expect(call.mock.results[0].value).rejects.toThrow(/timed out after 100ms/);
  await vi.runAllTimersAsync();
  expect(await outcome).toEqual({ output: 'done' });
  expect(sockets).toHaveLength(2);
  for (const socket of sockets) {
    expect(socket.send).toHaveBeenCalledWith('retry');
    expect(socket.close).toHaveBeenCalledOnce();
  }
  expect(Object.values(registry.getMetrics())[0]).toMatchObject({
    retriedRequests: 1,
    completedRequests: 1,
    failedRequests: 0,
  });
});

it.each(['before the call', 'during stream preparation'])(
  'avoids connecting when aborted %s',
  async (when) => {
    connections();
    const controller = new AbortController();
    const preparing = when === 'during stream preparation';
    const render = vi.fn((value: string) => value);
    const target = provider({
      messageTemplate: '{{ prompt | render }}',
      streamResponse: preparing ? collect : undefined,
    });
    const reason = new Error('fixture cancellation');
    if (!preparing) {
      controller.abort(reason);
    }
    const pending = target.callApi(
      'p',
      { ...context({}), filters: { render } },
      { abortSignal: controller.signal },
    );
    controller.abort(reason);
    await expect(pending).rejects.toMatchObject({
      name: 'AbortError',
      message: reason.message,
      cause: reason,
    });
    expect(render).toHaveBeenCalledTimes(preparing ? 1 : 0);
    expect(WebSocket).not.toHaveBeenCalled();
  },
);

const cause = 'fixture cancellation';
const aborted = { name: 'AbortError', message: cause, cause };
const timedOut = { message: expect.stringMatching(/timed out after 100ms/) };
it.each([
  ['completion', true, { output: 'done' }],
  ['completion', false, { output: 'done' }],
  ['peer error', true, { message: 'WebSocket connection failed' }],
  [
    'peer close',
    true,
    { message: 'WebSocket connection closed before the response completed (code 1000)' },
  ],
  ['timeout', true, timedOut],
  ['timeout', false, timedOut],
  ['cancel before open', false, aborted],
  ['cancel before open', true, aborted],
  ['cancel after open', false, aborted],
  ['cancel after open', true, aborted],
] as const)(
  'settles once on %s, releases resources and ignores late events (stream: %s)',
  async (reason, stream, expected) => {
    vi.useFakeTimers();
    vi.spyOn(logger, 'error').mockImplementation(() => {});
    const sockets = connections();
    const controller = new AbortController();
    const transform = vi.fn(collect);
    const target = provider({ streamResponse: stream ? transform : undefined });
    const pending = target.callApi('p', undefined, { abortSignal: controller.signal });
    const outcome =
      reason === 'completion'
        ? expect(pending).resolves.toEqual(expected)
        : expect(pending).rejects.toMatchObject(expected);
    await vi.advanceTimersByTimeAsync(0);
    const [socket] = sockets;
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    expect(getEventListeners(controller.signal, 'abort')).not.toHaveLength(0);
    const opened = reason !== 'cancel before open' && reason !== 'timeout';
    if (opened) {
      socket.onopen?.();
    }
    const trigger = {
      completion: () => socket.message('done'),
      'peer close': () => socket.onclose?.({ code: 1000, wasClean: true }),
      'peer error': () => socket.fail(),
      timeout: () => vi.advanceTimersByTimeAsync(100),
      'cancel before open': () => controller.abort(cause),
      'cancel after open': () => controller.abort(cause),
    };
    await trigger[reason]();
    expect(socket.close).toHaveBeenCalledOnce();
    await outcome;
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    controller.abort();
    socket.onopen?.();
    socket.message('late');
    socket.fail();
    socket.onclose?.({ code: 1000, wasClean: true });
    expect(socket.send).toHaveBeenCalledTimes(opened ? 1 : 0);
    expect(transform).toHaveBeenCalledTimes(stream && reason === 'completion' ? 1 : 0);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);

const throwing = (reason: Error | string) => () => {
  throw reason;
};
it.each([
  ['throwing function', throwing(new Error('broken stream')), /broken stream/],
  ['thrown string', throwing('broken stream'), /broken stream/],
  ['throwing expression', '(a, b) => { throw new Error("broken stream") }', /broken stream/],
  ['thrown null', '(a, b) => { throw null }', /streamResponse/],
  ['thrown undefined', '(a, b) => { throw undefined }', /streamResponse/],
  ['bad syntax', 'invalid !!!', /streamResponse/],
  ['rejected promise', '(a,\nb) => Promise.reject("broken")', /synchronously/],
  ['async callback', 'async (a, b) => { throw new Error("broken") }', /synchronously/],
  ['resolved promise', 'async (a, b) => [a, true]', /synchronously/],
  [
    'named call result',
    'function get() { return () => [{ output: "bad" }, true]; }.call(null)',
    /streamResponse/,
  ],
  [
    'multiline method',
    '((o\n) => o)({ read() { return [{ output: "bad" }, true]; } }).read',
    /streamResponse/,
  ],
  ['computed callback', '[() => [{ output: "bad" }, true]][0]', /streamResponse/],
  ['returned callback', 'return () => [{ output: "bad" }, true]', /streamResponse/],
  ['bound callback value', '[() => [{ output: "bad" }, true]][0].bind(null)', /streamResponse/],
  ['malformed result', () => ({}), /streamResponse/],
] as const)(
  'reports a stream transform failure (%s) and closes its socket',
  async (_, streamResponse, message) => {
    await expect(fromPeer({ streamResponse }, 'part')).rejects.toThrow(message);
  },
);

it.each(['.bind', '["b" + "ind"]'])('keeps the receiver of an inline %s handler', async (bind) => {
  const streamResponse = `function (a, d) {
    return [{ output: this.prefix + d.data }, true];
  }${bind}({ prefix: 'result: ' })`;
  expect(await fromPeer({ streamResponse }, 'part')).toEqual({ output: 'result: part' });
});

it('keeps multiline statements with a nested callback as a function body', async () => {
  const streamResponse = `(accumulator.output ??= []).push(
    ...JSON.parse(data.data).map((part) => part.text));
    return [{ output: accumulator.output.join('') }, true];`;
  expect(await fromPeer({ streamResponse }, '[{"text":"a"},{"text":"b"}]')).toEqual({
    output: 'ab',
  });
});

it('keeps the tuple returned by a multiline expression with a nested callback', async () => {
  const streamResponse = `(
    [{ output: JSON.parse(data.data).map((part) => part.text).join('') }, true]
  )`;
  expect(await fromPeer({ streamResponse }, '[{"text":"a"},{"text":"b"}]')).toEqual({
    output: 'ab',
  });
});

it.each([
  [1001, true, false],
  [1003, true, false],
  [1005, true, false],
  [1005, false, true],
  [1006, false, true],
  [1012, false, true],
  [1013, true, true],
  [4502, true, false],
  [4503, true, false],
  [4504, true, false],
] as const)(
  'settles a partial stream on close %i (clean=%s) with retry=%s',
  async (code, wasClean, retry) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const sockets = connections();
    const stream = provider({ streamResponse: collect, timeoutMs: 60_000 })
      .callApi('p')
      .catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(0);
    const [socket] = sockets;
    socket.onopen?.();
    socket.message('partial');
    socket.onclose?.({ code, wasClean });
    expect(vi.getTimerCount()).toBe(0);
    const error = await stream;
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty('message', expect.stringContaining(String(code)));
    expect((error as NodeJS.ErrnoException).code).toBe(retry ? 'ECONNRESET' : undefined);
    expect(shouldRetry(0, error as Error, false, DEFAULT_RETRY_POLICY)).toBe(retry);
    if (code === 1012) {
      expect(error).toHaveProperty('retryAfterMs', 15_000);
    }
    if (code === 1013) {
      expect(error).toHaveProperty('message', expect.stringContaining('try again later'));
    }
  },
);

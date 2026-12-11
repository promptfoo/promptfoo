import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import logger, * as logging from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import { createN8nProvider, type N8nProviderConfig } from '../../src/providers/n8n';
import { createProviderRateLimitOptions } from '../../src/scheduler/providerWrapper';

const url = 'https://workflow.example/private-token?key=secret-value';
const route = 'n8n:' + url;
const provider = (config: object = {}) => createN8nProvider(route, { config });
const context = (sessionId: string) => ({
  prompt: { raw: 'prompt', label: 'prompt' },
  vars: { sessionId, user: 'alice', prompt: 'shadowed' },
});
const fetch = vi.fn<typeof globalThis.fetch>();
const request = (index = 0) => new Request(...fetch.mock.calls[index]);
beforeEach(() => {
  vi.stubGlobal('fetch', fetch);
  fetch.mockImplementation(async () => Response.json({ output: 'reply' }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  fetch.mockReset();
});

it('loads the routed endpoint and issues each identical prompt without reusing a response', async () => {
  // Isolate the provider diagnostics from the shared transport's request/response dump.
  vi.spyOn(logging, 'logRequestResponse').mockResolvedValue(undefined);
  const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
  const target = await loadApiProvider(route);
  expect(target.id()).toMatch(/^n8n:webhook:[a-f0-9]{12}$/);
  const prompt = 'private prompt';
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1000);
  const raw = { output: 'private answer' };
  fetch.mockImplementationOnce(async () => {
    vi.setSystemTime(1100);
    return Response.json(raw);
  });
  expect(await target.callApi(prompt)).toMatchObject({
    output: 'private answer',
    raw,
    cached: false,
    latencyMs: 100,
  });
  expect(await target.callApi(prompt)).toMatchObject({ output: 'reply', cached: false });
  expect(fetch).toHaveBeenCalledTimes(2);
  const sent = request();
  expect(sent.url).toBe(url);
  expect(sent.method).toBe('POST');
  expect(sent.headers.get('content-type')).toBe('application/json');
  expect(await sent.json()).toEqual({ prompt });
  const logs = JSON.stringify(debug.mock.calls);
  expect(logs).toContain(target.id());
  expect(logs + target.toString()).not.toMatch(/workflow\.example|private|secret-value/);
});

it('loads a config URL with a custom ID and rejects a missing endpoint', async () => {
  const target = await loadApiProvider('n8n', { options: { id: 'custom', config: { url } } });
  expect(target.id()).toBe('custom');
  await target.callApi('prompt');
  expect(request().url).toBe(url);
  await expect(loadApiProvider('n8n')).rejects.toThrow('requires a webhook URL');
});

it('distinguishes workflow configuration while ignoring key order and credential rotation', () => {
  const id = (config: object) => provider(config).id();
  const variants = [
    {},
    { body: { message: '{{prompt}}' } },
    { headers: { 'X-Workflow': 'one' } },
    { headers: { 'X-Workflow': 'two' } },
    { method: 'PUT' },
    { transformResponse: 'json.message' },
    { sessionField: 'id' },
    { sessionHeader: 'id' },
    { sessionParser: 'data.id' },
  ];
  expect(new Set(variants.map(id)).size).toBe(variants.length);
  expect(id({ headers: { a: '1', b: '2' }, body: { x: 1, y: 2 } })).toBe(
    id({ body: { y: 2, x: 1 }, headers: { b: '2', a: '1' } }),
  );
  for (const name of ['Authorization', 'X-Api-Key']) {
    const first = id({ headers: { [name]: 'token-a' } });
    expect(first).toBe(id({ headers: { [name]: 'token-b' } }));
    expect(first).not.toBe(id({}));
  }
});

it.each(['get', 'HeAd'])('sends rendered %s fields in the query without a body', async (method) => {
  const prompt = 'hello & +?';
  await provider({
    method,
    body: { query: '{{prompt}}', details: { user: '{{user}}' } },
  }).callApi(prompt, context('turn'));
  expect(fetch).toHaveBeenCalledOnce();
  const sent = request();
  expect(sent.method).toBe(method.toUpperCase());
  expect(sent.body).toBeNull();
  const params = new URL(sent.url).searchParams;
  expect(params.get('query')).toBe(prompt);
  expect(params.get('key')).toBe('secret-value');
  expect(params.get('sessionId')).toBe('turn');
  expect(JSON.parse(params.get('details')!)).toEqual({ user: 'alice' });
});

it.each([{ method: 'HEAD' } satisfies N8nProviderConfig, { method: 'head' }])(
  'includes the default prompt in the $method query',
  async (config) => {
    expect((await provider(config).callApi('Hello')).error).toBeUndefined();
    const sent = request();
    expect(sent.method).toBe('HEAD');
    expect(sent.body).toBeNull();
    expect(sent.url).toBe(url + '&prompt=Hello');
  },
);

it.each(['GET', 'HEAD'])('returns an error for a malformed %s URL', async (method) => {
  const target = provider({ method, url: 'relative/webhook' });
  await expect(target.callApi('Hello')).resolves.toMatchObject({
    error: 'n8n webhook call error: Invalid URL',
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('renders quoted prompts, body and header variables and a configured session field', async () => {
  const prompt = 'line one\n"quote"\\end';
  const config = {
    method: 'pUt',
    headers: { 'X-User': '{{user}}' },
    body: '{"message":"{{prompt}}", "by":"{{user}}"}',
    sessionField: 'thread',
  };
  await provider(config).callApi(prompt, context('conversation'));
  const sent = request();
  expect(sent.method).toBe('PUT');
  expect(sent.headers.get('x-user')).toBe('alice');
  expect(await sent.json()).toEqual({ by: 'alice', message: prompt, thread: 'conversation' });
});

it('keeps explicit session fields and array bodies intact', async () => {
  const ctx = context('conversation');
  await provider({
    body: { thread: 'template', message: '{{prompt}}' },
    sessionField: 'thread',
  }).callApi('hello', ctx);
  expect(await request().json()).toEqual({ thread: 'template', message: 'hello' });
  await provider({ body: '[{"message":"{{prompt}}"}]' }).callApi('hello', ctx);
  expect(await request(1).json()).toEqual([{ message: 'hello' }]);
});

it('returns nested session IDs and tools, sending sessions only for explicitly scoped turns', async () => {
  const target = provider({ sessionHeader: 'X-Thread' });
  const json = {
    output: 'first',
    sessionId: 'server',
    actions: [{ tool: 'lookup', input: { id: 5 } }],
  };
  fetch
    .mockResolvedValueOnce(Response.json([{ json }]))
    .mockResolvedValueOnce(Response.json({ sessionId: 'different' }));
  expect(await target.callApi('initial')).toMatchObject({
    output: 'first',
    sessionId: 'server',
    metadata: { toolCalls: [{ name: 'lookup', arguments: { id: 5 } }] },
  });
  await target.callApi('unrelated');
  const unrelated = request(1);
  expect(unrelated.headers.has('X-Thread')).toBe(false);
  expect(await unrelated.json()).toEqual({ prompt: 'unrelated' });
  await target.callApi('resume', context('caller'));
  const next = request(2);
  expect(next.headers.get('x-thread')).toBe('caller');
  expect(await next.json()).toEqual({ prompt: 'resume', sessionId: 'caller' });
});

it('uses custom output and session parsers and awaits an async transform', async () => {
  const data = { output: 'original', other: 'parsed', id: 'thread' };
  fetch.mockImplementation(async () => Response.json(data));
  expect(
    await provider({ transformResponse: 'json.other', sessionParser: 'data.id' }).callApi('p'),
  ).toMatchObject({ output: 'parsed', sessionId: 'thread' });
  const target = provider({
    transformResponse: async (value: typeof data) => 'async:' + value.other,
  });
  expect((await target.callApi('p')).output).toBe('async:parsed');
});

it.each([
  [{ response: 'agent', actions: [] }, 'agent'],
  [{ message: { content: 'chat' }, tool_calls: [] }, 'chat'],
  [null, ''],
  ['plain', 'plain'],
] as const)('extracts %j and omits empty tool metadata', async (data, expected) => {
  fetch.mockResolvedValueOnce(typeof data === 'string' ? new Response(data) : Response.json(data));
  const res = await provider().callApi('p');
  expect(res.output).toBe(expected);
  expect(res.metadata).toBeUndefined();
});

it('forwards direct tool calls from a workflow', async () => {
  const tools = [{ name: 'lookup', arguments: { id: 42 } }];
  fetch.mockResolvedValueOnce(Response.json({ tool_calls: tools }));
  expect((await provider().callApi('p')).metadata?.toolCalls).toEqual(tools);
});

it('reports the status when the response body fails without exposing the endpoint or replaying it', async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.error(new Error('ECONNRESET during body read'));
    },
  });
  fetch.mockResolvedValueOnce(new Response(body, { status: 200, statusText: 'OK' }));
  const result = await provider({ method: 'GET' }).callApi('prompt');
  expect(result.error).toContain('ECONNRESET during body read. HTTP 200 OK');
  expect(result.error).not.toMatch(/private-token|secret-value/);
  expect(fetch).toHaveBeenCalledOnce();
});

it('classifies direct and nested workflow errors without treating falsey flags as errors', async () => {
  const failure = { error: 'Workflow failed' };
  for (const data of [failure, [{ json: failure }]]) {
    fetch.mockResolvedValueOnce(Response.json(data));
    expect(await provider().callApi('p')).toEqual({
      error: 'n8n webhook response error: Workflow failed',
    });
  }
  for (const error of [false, null, '', 0]) {
    fetch.mockResolvedValueOnce(Response.json({ error, output: 'ok' }));
    expect((await provider().callApi('p')).output).toBe('ok');
  }
});

it.each([401, 429])(
  'retains safe HTTP %i metadata without replaying the webhook',
  async (status) => {
    const headers = {
      'retry-after': '30',
      'x-request-id': 'trace',
      'set-cookie': 'sensitive-cookie',
      authorization: 'sensitive-auth',
      'x-api-key': 'sensitive-key',
    };
    fetch.mockResolvedValueOnce(Response.json({ error: 'denied' }, { status, headers }));
    const response = await provider().callApi('p');
    expect(response.error).toContain(String(status));
    expect(response.metadata?.http).toMatchObject({
      status,
      headers: { 'retry-after': '30', 'x-request-id': 'trace' },
    });
    expect(JSON.stringify(response.metadata)).not.toContain('sensitive');
    expect(response.metadata?.rateLimitRetryable).toBe(status === 429);
    expect(fetch).toHaveBeenCalledOnce();
  },
);

it('distinguishes exhausted credit from retryable throttling', async () => {
  fetch.mockResolvedValueOnce(
    Response.json(
      { error: { code: 'credit_balance_exhausted' } },
      { status: 429, headers: { 'retry-after': '60' } },
    ),
  );
  const response = await provider().callApi('p');
  expect(response.metadata).toMatchObject({ rateLimitKind: 'quota', rateLimitRetryable: false });
  expect(createProviderRateLimitOptions().isRateLimited?.(response, undefined)).toBe(false);
  expect(fetch).toHaveBeenCalledOnce();
});

it('propagates request cancellation to the transport', async () => {
  const target = provider();
  const signal = AbortSignal.abort();
  fetch.mockImplementationOnce(async (_url, opts) => {
    opts?.signal?.throwIfAborted();
    return Response.json({ output: 'sent' });
  });
  const res = await target.callApi('p', undefined, { abortSignal: signal });
  expect(res.error).toMatch(/abort/i);
});

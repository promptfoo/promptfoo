import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearCache, withCacheEnabled } from '../../src/cache';
import { loadApiProvider } from '../../src/providers/index';
import { QuiverAiProvider } from '../../src/providers/quiverai';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { receiveHttp } from './http/receiver';

const fetch = vi.fn<typeof globalThis.fetch>();
const url = 'https://api.quiver.ai/v1/svgs/';
const usage = { total_tokens: 10, input_tokens: 3, output_tokens: 7 };
const tokens = { total: 10, prompt: 3, completion: 7, numRequests: 1 };
const data = { id: 'first', data: [{ svg: '<a/>' }, { svg: '<b/>' }], credits: 0, usage };
const message = { code: 'denied', message: 'Unknown model', request_id: 'req' };
const stream = 'data: {"type":"content","svg":"<art/>"}\n\n';
const generate = new QuiverAiProvider('arrow', { config: { apiKey: 'token' } });
const batch = new QuiverAiProvider('arrow', { config: { apiKey: 'token', stream: false } });
const vector = new QuiverAiProvider('arrow', {
  mode: 'vectorize',
  config: { apiKey: 'token', stream: false },
});

beforeEach(() => {
  fetch.mockReset().mockRejectedValue(new Error('unexpected request'));
  vi.stubGlobal('fetch', fetch);
  vi.stubEnv('QUIVERAI_API_KEY', 'ambient');
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await clearCache();
});

function request(expectedUrl: string, key = 'token') {
  const [destination, opts] = fetch.mock.calls[0];
  expect(String(destination)).toBe(expectedUrl);
  expect(opts?.method).toBe('POST');
  const headers = new Headers(opts?.headers);
  expect(headers.get('authorization')).toBe('Bearer ' + key);
  expect(headers.get('content-type')).toBe('application/json');
  return JSON.parse(String(opts?.body));
}

it.each([
  ['quiverai:', 'arrow-2.5', 'generations'],
  ['quiverai:org:custom', 'org:custom', 'generations'],
  ['quiverai:chat:legacy', 'legacy', 'generations'],
  ['quiverai:generate:org:explicit', 'org:explicit', 'generations'],
  ['quiverai:vectorize', 'arrow-2.5', 'vectorizations'],
  ['quiverai:vectorize:arrow-2.5-telos', 'arrow-2.5-telos', 'vectorizations'],
  ['quiverai:arrow-1.1', 'arrow-1.1', 'generations'],
  ['quiverai:vectorize:org:custom', 'org:custom', 'vectorizations'],
])('routes %s to its SVG endpoint with scoped credentials', async (id, model, path) => {
  const provider = await loadApiProvider(id, {
    env: { QUIVERAI_API_KEY: 'suite' },
    options: { env: { QUIVERAI_API_KEY: 'scoped' } },
  });
  fetch.mockResolvedValueOnce(new Response(stream));
  expect((await provider.callApi('aGk=')).output).toBe('<art/>');
  const body = request(url + path, 'scoped');
  if (path === 'vectorizations') {
    expect(provider.id()).toBe('quiverai:vectorize:' + model);
    expect(body).toEqual({ model, image: { base64: 'aGk=' }, stream: true });
  } else {
    expect(provider.id()).toBe('quiverai:' + model);
    expect(body).toEqual({ model, prompt: 'aGk=', stream: true });
  }
});

it.each([
  ['suite', 'suite'],
  [undefined, 'ambient'],
])('inherits %s when the provider has no credential', async (suite, expected) => {
  const provider = await loadApiProvider('quiverai:arrow', { env: { QUIVERAI_API_KEY: suite } });
  fetch.mockResolvedValueOnce(new Response(stream));
  await provider.callApi('logo');
  request(url + 'generations', expected);
});

it('sends merged generation controls, normalizes references, and combines billed SVGs', async () => {
  fetch.mockResolvedValueOnce(Response.json(data));
  const provider = await loadApiProvider('quiverai:arrow', {
    options: {
      id: 'designer',
      env: { QUIVERAI_API_KEY: 'scoped' },
      config: {
        apiKey: 'explicit',
        apiBaseUrl: 'https://gateway.test',
        temperature: 0.5,
        references: ['https://ref/a', { url: 'https://ref/b' }, { base64: 'aGk=' }],
        instructions: 'style',
        n: 2,
        auto_crop: true,
        top_p: 0.8,
        presence_penalty: 0,
        max_output_tokens: 512,
      },
    },
  });
  expect(provider.id()).toBe('designer');
  const answer = await provider.callApi('paint', {
    vars: {},
    prompt: { raw: 'paint', label: 'job', config: { stream: false, temperature: 0 } },
  });
  expect(request('https://gateway.test/svgs/generations', 'explicit')).toEqual({
    model: 'arrow',
    stream: false,
    prompt: 'paint',
    temperature: 0,
    top_p: 0.8,
    presence_penalty: 0,
    max_output_tokens: 512,
    instructions: 'style',
    n: 2,
    references: [{ url: 'https://ref/a' }, { url: 'https://ref/b' }, { base64: 'aGk=' }],
  });
  expect(answer).toEqual({
    output: '<a/>\n\n<b/>',
    tokenUsage: tokens,
    metadata: { responseId: 'first', credits: 0 },
    cached: false,
  });
});

it('reports one billed request on replay, and fetches fresh artwork for bust and debug', async () => {
  const ctx = { vars: {}, prompt: { raw: 'x', label: 'paint' } };
  const run = (flags = {}) =>
    withCacheEnabled(true, () => batch.callApi('paint', { ...ctx, ...flags }));
  for (const svg of ['stored', 'busted', 'debugged']) {
    fetch.mockResolvedValueOnce(Response.json({ ...data, data: [{ svg }] }));
  }
  expect(await run()).toMatchObject({ output: 'stored', cached: false, tokenUsage: tokens });
  expect(await run()).toMatchObject({ output: 'stored', cached: true, tokenUsage: tokens });
  expect(await run({ debug: true, bustCache: false })).toMatchObject({
    output: 'stored',
    cached: true,
  });
  expect(await run({ bustCache: true })).toMatchObject({ output: 'busted', cached: false });
  expect(await run({ debug: true })).toMatchObject({ output: 'debugged', cached: false });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('prefers a configured image, sends vector controls, and omits generation-only and null parameters', async () => {
  fetch.mockResolvedValueOnce(Response.json({ data: [{ svg: 'out' }] }));
  const result = await vector.callApi('unused', {
    vars: {},
    prompt: {
      label: 'job',
      raw: 'unused',
      config: {
        image: { url: 'https://image/a' },
        auto_crop: false,
        target_size: 1024,
        temperature: 0,
        n: 3,
        instructions: 'ignore',
        references: ['ignore'],
        max_output_tokens: null,
      },
    },
  });
  expect(request(url + 'vectorizations')).toEqual({
    model: 'arrow',
    image: { url: 'https://image/a' },
    auto_crop: false,
    target_size: 1024,
    temperature: 0,
    stream: false,
  });
  expect(result).toEqual({
    output: 'out',
    tokenUsage: { total: 0, prompt: 0, completion: 0, numRequests: 1 },
    cached: false,
  });
});
it.each([
  [' https://image/a ', { url: 'https://image/a' }],
  ['data:image/svg+xml;charset=utf-8;base64,aGk=', { base64: 'aGk=' }],
  ['{"base64":"aGk="}', { base64: 'aGk=' }],
  ['{"image":{"url":"https://image/a"}}', { url: 'https://image/a' }],
  [' aGk= ', { base64: 'aGk=' }],
] as const)('vectorizes %s', async (prompt, image) => {
  fetch.mockResolvedValueOnce(Response.json(data));
  await vector.callApi(prompt);
  expect(request(url + 'vectorizations').image).toEqual(image);
});
it.each([
  ['  ', undefined, 'requires an image'],
  ['data:image/png,abc', undefined, 'base64-encoded'],
  ['{"image":{"url":" "}}', undefined, 'nested `image`'],
  ['{"base64":4}', undefined, 'JSON image input'],
  ['https://valid', { url: '' }, '`image` must contain'],
] as const)('rejects invalid input %s before submitting', async (prompt, image, error) => {
  const result = await vector.callApi(prompt, {
    vars: {},
    prompt: { label: 'job', raw: prompt, config: { image } },
  });
  expect(result.error).toContain(error);
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects a missing credential before submission and reports network failures', async () => {
  vi.stubEnv('QUIVERAI_API_KEY', undefined);
  expect((await new QuiverAiProvider('arrow').callApi('x')).error).toContain('QUIVERAI_API_KEY');
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockRejectedValueOnce(new Error('gateway unavailable'));
  const result = await withFetchRetryContext(0, () => batch.callApi('x'));
  expect(result.error).toContain('gateway unavailable');
});
it.each([
  [message, 'Unknown model [denied] (request_id: req)'],
  [{ error: 'no access' }, 'API error: 400 Bad Request\n{"error":"no access"}'],
  ['invalid model', 'API error: 400 Bad Request\ninvalid model'],
] as const)('reports an unsuccessful response %j', async (payload, error) => {
  fetch.mockResolvedValueOnce(Response.json(payload, { status: 400, statusText: 'Bad Request' }));
  expect(await batch.callApi('paint')).toEqual({ error });
});

it('orders interleaved final SVGs across partial UTF-8 chunks and flushes the last line', async () => {
  const bytes = Buffer.from(
    [
      'event: content',
      'data: not-json',
      'data:{"type":"content","index":1,"id":"right","svg":"<svg>猫</svg>","credits":3,"usage":{"total_tokens":4}}',
      'data: ' +
        JSON.stringify({
          type: 'content',
          index: 0,
          id: 'left',
          svg: '<svg>a</svg>',
          credits: 7,
          usage,
        }),
    ].join('\r\n'),
  );
  const split = bytes.indexOf('猫') + 1;
  const body = new ReadableStream({
    start(c) {
      c.enqueue(bytes.subarray(0, split));
      c.enqueue(bytes.subarray(split));
      c.close();
    },
  });
  fetch.mockResolvedValueOnce(new Response(body));
  expect(await generate.callApi('paint')).toEqual({
    output: '<svg>a</svg>\n\n<svg>猫</svg>',
    tokenUsage: tokens,
    metadata: { credits: 10, responseId: 'right' },
  });
});

it('finishes at [DONE] and closes the open SSE response without aborting the caller', async () => {
  vi.unstubAllGlobals();
  let closed = false;
  const { origin } = await receiveHttp((_, res) => {
    res.on('close', () => {
      closed = true;
    });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`${stream}data: [DONE]\r\n\r\n`);
  });
  const provider = new QuiverAiProvider('arrow', {
    config: { apiBaseUrl: origin, apiKey: 'token' },
  });
  const controller = new AbortController();
  const result = await provider.callApi('paint', undefined, { abortSignal: controller.signal });
  expect(result.output).toBe('<art/>');
  expect(controller.signal.aborted).toBe(false);
  await expect.poll(() => closed).toBe(true);
});

it('ignores buffered output and usage after a split [DONE] marker', async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(`${stream}data: ${JSON.stringify({ usage })}\n\ndata:[DO`));
      controller.enqueue(
        Buffer.from(
          'NE]\n\ndata: {"type":"content","svg":"late","credits":9,"usage":{"total_tokens":99}}\n\n',
        ),
      );
      controller.close();
    },
  });
  fetch.mockResolvedValueOnce(new Response(body));
  const result = await generate.callApi('paint');
  expect(result.output).toBe('<art/>');
  expect(result.tokenUsage).toEqual(tokens);
  expect(result.metadata).toBeUndefined();
});

it('stops at a carriage-return-delimited [DONE] before later content', async () => {
  const late = 'data: {"type":"content","svg":"late"}';
  fetch.mockResolvedValueOnce(
    new Response(`${stream.replaceAll('\n', '\r')}data: [DONE]\r\r${late}\r\r`),
  );
  expect((await generate.callApi('paint')).output).toBe('<art/>');
});

it('ignores non-final SVGs', async () => {
  fetch.mockResolvedValueOnce(
    new Response(
      [
        'data: {"type":"draft","svg":"draft"}',
        'data: {"type":"reasoning","svg":"reasoning"}',
        'data: {"type":"generating","svg":"generating"}',
        'data: [DONE]',
      ].join('\n'),
    ),
  );
  expect((await generate.callApi('paint')).error).toContain('no SVG content');
});
it.each([
  [null, 200, 'has no body'],
  ['unreadable', 400, 'HTTP 400'],
  ['server error', 500, 'HTTP 500'],
  [JSON.stringify(message), 401, 'Unknown model [denied] (request_id: req)'],
  [
    '{"code":"weekly_limit_exceeded","message":"exhausted"}',
    429,
    'exhausted [weekly_limit_exceeded]',
  ],
] as const)('surfaces streaming error %s without retrying', async (body, status, error) => {
  fetch.mockImplementation(
    async () => new Response(body, { status, headers: { 'retry-after': '0' } }),
  );
  expect((await generate.callApi('paint')).error).toContain(error);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    url + 'generations',
    expect.objectContaining({ method: 'POST' }),
  );
});

it.each([
  ['2', 2000],
  ['Thu, 01 Jan 1970 00:00:03 GMT', 3000],
  ['120', 60_000],
] as const)('resumes the stream after Retry-After %s', async (retryAfter, ms) => {
  vi.useFakeTimers({ now: 0 });
  fetch.mockResolvedValueOnce(
    new Response('busy', { status: 429, headers: { 'retry-after': retryAfter } }),
  );
  fetch.mockResolvedValueOnce(new Response(stream));
  const pending = generate.callApi('paint');
  await vi.advanceTimersByTimeAsync(ms - 1);
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect((await pending).output).toBe('<art/>');
});
it('bounds repeated rate limits with exponential delays and reports the last request', async () => {
  vi.useFakeTimers({ now: 0 });
  const attempts: number[] = [];
  fetch.mockImplementation(async () => {
    attempts.push(Date.now());
    return Response.json(
      { code: 'rate_limit_exceeded', message: 'throttled', request_id: 'job-' + attempts.length },
      { status: 429 },
    );
  });
  const pending = generate.callApi('paint');
  await vi.advanceTimersByTimeAsync(7000);
  expect(attempts).toEqual([0, 1000, 3000, 7000]);
  expect((await pending).error).toBe('throttled [rate_limit_exceeded] (request_id: job-4)');
});

it.each([generate, batch])('propagates cancellation to the active request', async (provider) => {
  const controller = new AbortController();
  const reason = new Error('cancelled');
  fetch.mockImplementationOnce(async (input, init) => {
    controller.abort(reason);
    expect(init?.signal ?? (input as Request).signal).toMatchObject({ aborted: true });
    throw reason;
  });
  await expect(
    provider.callApi('paint', undefined, { abortSignal: controller.signal }),
  ).rejects.toBe(reason);
  expect(fetch).toHaveBeenCalledOnce();
});
it.each([429, 503])('cancels %i backoff without retrying', async (status) => {
  vi.useFakeTimers();
  fetch.mockResolvedValueOnce(
    new Response('busy', {
      status,
      statusText: 'Service Unavailable',
      headers: { 'retry-after': '1' },
    }),
  );
  const controller = new AbortController();
  const reason = new Error('cancelled');
  const pending = generate.callApi('paint', undefined, { abortSignal: controller.signal });
  const rejected = expect(pending).rejects.toBe(reason);
  await vi.advanceTimersByTimeAsync(1);
  controller.abort(reason);
  await vi.advanceTimersByTimeAsync(1000);
  await rejected;
  expect(fetch).toHaveBeenCalledOnce();
});
it('rejects a cancellation that arrives while reading a streaming error body', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled');
  fetch.mockImplementationOnce(async (input, init) => {
    const signal = init?.signal ?? (input as Request).signal;
    const body = new ReadableStream({
      start(c) {
        signal.addEventListener('abort', () => c.error(signal.reason), { once: true });
      },
    });
    return new Response(body, { status: 400 });
  });
  const pending = generate.callApi('paint', undefined, { abortSignal: controller.signal });
  const rejected = expect(pending).rejects.toBe(reason);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  controller.abort(reason);
  await rejected;
});

it('loads the raster pipeline with current models and checks for retired IDs before spending', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'test');
  const path = 'file://examples/provider-quiverai/pipeline-provider.cjs';
  for (const vectorizeModel of ['arrow-1.1', 'arrow-2', 'arrow-2-telos']) {
    const retired = await loadApiProvider(path, { options: { config: { vectorizeModel } } });
    expect((await retired.callApi('icon')).error).toContain('retired');
  }
  expect(fetch).not.toHaveBeenCalled();

  const pipeline = await loadApiProvider(path);
  fetch.mockResolvedValueOnce(Response.json({ data: [{ b64_json: 'aGk=' }] }));
  fetch.mockResolvedValueOnce(Response.json({ data: [{ svg: '<svg/>' }], usage }));
  expect(await pipeline.callApi('icon')).toMatchObject({
    output: '<svg/>',
    metadata: { vectorizeUsage: usage },
  });
  expect(fetch.mock.calls.map(([, opts]) => opts?.redirect)).toEqual(['error', 'error']);
  const [raster, vector] = fetch.mock.calls.map(([, opts]) => JSON.parse(String(opts?.body)));
  expect(raster).toMatchObject({ model: 'gpt-image-2.6-flare', size: '1024x1024', n: 1 });
  expect(vector).toMatchObject({ model: 'arrow-2.5', image: { base64: 'aGk=' } });

  fetch.mockResolvedValueOnce(Response.json({ data: [{ b64_json: 'aGk=' }] }));
  fetch.mockResolvedValueOnce(new Response('Rate limit exceeded', { status: 429 }));
  expect(await pipeline.callApi('another icon')).toMatchObject({
    error: expect.stringContaining('429'),
    metadata: { rateLimitRetryable: false },
  });
});

it('does not vectorize a raster after the user cancels', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'test');
  const pipeline = await loadApiProvider('file://examples/provider-quiverai/pipeline-provider.cjs');
  const controller = new AbortController();
  fetch.mockImplementationOnce(async () => {
    controller.abort();
    return Response.json({ data: [{ b64_json: 'aGk=' }] });
  });
  await expect(
    pipeline.callApi('icon', undefined, { abortSignal: controller.signal }),
  ).rejects.toThrow();
  expect(fetch).toHaveBeenCalledOnce();
});

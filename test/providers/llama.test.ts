import { aroundEach, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import { loadApiProvider } from '../../src/providers';
import { LlamaProvider } from '../../src/providers/llama';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { mockHttp } from './mockHttp';
import { holdRequest, withCompletedCache } from './openai/shared';

const http = mockHttp('LLAMA_');
aroundEach(withCompletedCache);

it('sends native sampling options to llama.cpp and replays the completion', async () => {
  http.mockResolvedValueOnce(Response.json({ content: 'answer' }));
  const config = {
    temperature: 0.7,
    mirostat: 2,
    logit_bias: [
      [15043, false],
      ['hello', -0.5],
    ],
  };
  const provider = await loadApiProvider('llama:model:quantized', { options: { config } });
  expect(provider.id()).toBe('llama:model:quantized');
  const fresh = await provider.callApi('prompt');
  expect(fresh).toMatchObject({ output: 'answer', cached: false });
  expect(fresh.latencyMs).toBeGreaterThanOrEqual(0);
  expect(await provider.callApi('prompt')).toMatchObject({
    output: 'answer',
    cached: true,
    latencyMs: fresh.latencyMs,
  });
  expect(http).toHaveBeenCalledOnce();
  const [req] = http.mock.calls[0];
  expect(req.url).toBe('http://localhost:8080/completion');
  expect(req.method).toBe('POST');
  expect(req.headers.get('content-type')).toBe('application/json');
  expect(await req.json()).toEqual({ prompt: 'prompt', n_predict: 512, ...config });
});

it.each([0, -1, 128])('preserves n_predict=%i in the native request', async (n_predict) => {
  http.mockResolvedValueOnce(Response.json({ content: '' }));
  const provider = await loadApiProvider('llama', {
    options: { id: 'custom', config: { n_predict } },
  });
  expect(provider.id()).toBe('custom');
  expect((await provider.callApi('prompt')).output).toBe('');
  expect((await http.mock.lastCall![0].json()).n_predict).toBe(n_predict);
});

it('reports transport failures', async () => {
  http.mockRejectedValueOnce(new Error('unreachable'));
  const result = await withFetchRetryContext(0, () => new LlamaProvider('model').callApi('prompt'));
  expect(result.error).toContain('unreachable');
});

it('reports a null completion as an error', async () => {
  http.mockResolvedValueOnce(Response.json(null));
  const result = await new LlamaProvider('model').callApi('prompt');
  expect(result.error).toMatch(/response|content/i);
  expect(result.output).toBeUndefined();
});

it.each([
  ['limit', 'length'],
  ['eos', 'stop'],
  ['word', 'stop'],
])('reports native %s and caches token usage', async (stop_type, finishReason) => {
  http.mockResolvedValueOnce(
    Response.json({ content: 'answer', stop_type, tokens_evaluated: 12, tokens_predicted: 0 }),
  );
  const provider = new LlamaProvider('model');
  expect(await provider.callApi('prompt')).toMatchObject({
    finishReason,
    tokenUsage: { prompt: 12, completion: 0, total: 12 },
  });
  expect(await provider.callApi('prompt')).toMatchObject({
    finishReason,
    tokenUsage: { cached: 12, numRequests: 0 },
  });
  expect(http).toHaveBeenCalledOnce();
});
it('does not invent usage or a final reason', async () => {
  http.mockResolvedValueOnce(Response.json({ content: 'answer', stop_type: 'none' }));
  const result = await new LlamaProvider('model').callApi('prompt');
  expect(result.tokenUsage).toBeUndefined();
  expect(result.finishReason).toBeUndefined();
});

it('strips trailing slashes from LLAMA_BASE_URL', async () => {
  http.mockResolvedValueOnce(Response.json({ content: 'answer' }));
  const provider = new LlamaProvider('model', {
    env: { LLAMA_BASE_URL: 'http://localhost:8080///' },
  });
  await provider.callApi('prompt');
  expect(http.mock.calls[0][0].url).toBe('http://localhost:8080/completion');
});

it.each([
  {
    name: 'a structured llama-server error on HTTP 503',
    response: () =>
      Response.json(
        { error: { code: 503, message: 'Loading model', type: 'unavailable_error' } },
        { status: 503, statusText: 'Service Unavailable' },
      ),
    error: 'API error: 503 Service Unavailable: Loading model',
  },
  {
    name: 'HTTP 404 without an error payload',
    response: () => Response.json('File Not Found', { status: 404, statusText: 'Not Found' }),
    error: 'API error: 404 Not Found: File Not Found',
  },
  {
    name: 'a top-level llama-server message',
    response: () => Response.json({ message: 'Unknown model' }, { status: 400 }),
    error: 'API error: 400: Unknown model',
  },
  {
    name: 'an error field on HTTP 200',
    response: () => Response.json({ error: 'Context size exceeded' }),
    error: 'API error: Context size exceeded',
  },
])('reports $name', async ({ response, error }) => {
  http.mockImplementation(async () => response());
  const result = await withFetchRetryContext(0, () => new LlamaProvider('model').callApi('prompt'));
  expect(result.error).toBe(error);
  expect(result.output).toBeUndefined();
});

it('does not include an unexpected error payload in the result', async () => {
  http.mockResolvedValueOnce(
    Response.json({ content: 'private prompt', message: ['private prompt'] }, { status: 400 }),
  );
  const result = await new LlamaProvider('model').callApi('prompt');
  expect(result.output).toBeUndefined();
  expect(result.error).toContain('400');
  expect(result.error).not.toContain('private prompt');
});

it('honors explicit cache bypass and keeps explicit false ahead of debug', async () => {
  const provider = new LlamaProvider('model');
  const context = { prompt: { raw: 'q', label: 'q' }, vars: {}, debug: true };
  http.mockResolvedValueOnce(Response.json({ content: 'first' }));
  http.mockResolvedValueOnce(Response.json({ content: 'updated' }));
  await provider.callApi('q');
  expect(await provider.callApi('q', { ...context, bustCache: false })).toMatchObject({
    cached: true,
  });
  expect(await provider.callApi('q', { ...context, bustCache: true })).toMatchObject({
    output: 'updated',
    cached: false,
  });
  expect(http).toHaveBeenCalledTimes(2);
});
it.each([null, {}, { content: 0 }, { error: 'invalid' }])(
  'evicts an invalid success %j without losing cache metadata or the original error',
  async (data) => {
    const deleteFromCache = vi.fn().mockRejectedValue(new Error('cache unavailable'));
    using fetch = vi.spyOn(cache, 'fetchWithCache');
    fetch.mockResolvedValueOnce({
      data,
      cached: true,
      latencyMs: 42,
      deleteFromCache,
      status: 200,
      statusText: 'OK',
    });
    const result = await new LlamaProvider('model').callApi('prompt');
    expect(result).toMatchObject({ cached: true, latencyMs: 42, error: expect.any(String) });
    expect(result.error).not.toContain('cache unavailable');
    expect(deleteFromCache).toHaveBeenCalledOnce();
  },
);

it('honors cancellation while an invalid success is evicted', async () => {
  const controller = new AbortController();
  let finishEviction = () => {};
  const deleteFromCache = vi.fn(() => new Promise<void>((resolve) => (finishEviction = resolve)));
  using fetch = vi.spyOn(cache, 'fetchWithCache');
  fetch.mockResolvedValueOnce({
    data: {},
    cached: true,
    latencyMs: 1,
    deleteFromCache,
    status: 200,
    statusText: 'OK',
  });
  const result = new LlamaProvider('model').callApi('q', undefined, {
    abortSignal: controller.signal,
  });
  await vi.waitFor(() => expect(deleteFromCache).toHaveBeenCalledOnce());
  controller.abort(new Error('stopped'));
  await expect(result).rejects.toThrow('stopped');
  finishEviction();
});

it.each([{}, { content: 'partial', error: 'invalid' }])(
  'retains a concurrent completion when a late request returns %j',
  async (data) => {
    const provider = new LlamaProvider('model');
    const pending = holdRequest(http);
    const late = provider.callApi('q', undefined, { abortSignal: new AbortController().signal });
    await pending.started;
    http.mockResolvedValueOnce(Response.json({ content: 'valid' }));
    expect(await provider.callApi('q')).toMatchObject({ output: 'valid', cached: false });
    pending.reply(data);
    expect((await late).error).toBeTruthy();
    expect(await provider.callApi('q')).toMatchObject({ output: 'valid', cached: true });
    expect(http).toHaveBeenCalledTimes(2);
  },
);

it('keeps a completed server rejection when the caller pauses', async () => {
  const controller = new AbortController();
  http.mockImplementationOnce(async () => {
    controller.abort();
    return Response.json({ message: 'Invalid request' }, { status: 400 });
  });
  const result = await new LlamaProvider('model').callApi('prompt', undefined, {
    abortSignal: controller.signal,
  });
  expect(result.error).toBe('API error: 400: Invalid request');
});

it.each(['before', 'during', 'late'])('honors cancellation %s transport', async (stage) => {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('stopped'));
  if (stage === 'before') {
    abort();
  }
  http.mockImplementationOnce(async (request) => {
    abort();
    expect(request.signal.aborted).toBe(true);
    if (stage === 'during') {
      throw controller.signal.reason;
    }
    return Response.json({ content: 'late' });
  });
  await expect(
    new LlamaProvider('model').callApi('q', undefined, { abortSignal: controller.signal }),
  ).rejects.toThrow('stopped');
  expect(http).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
});

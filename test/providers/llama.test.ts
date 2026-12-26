import { aroundEach, expect, it } from 'vitest';
import { loadApiProvider } from '../../src/providers';
import { LlamaProvider } from '../../src/providers/llama';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';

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
  http.mockResolvedValueOnce(Response.json({ content: 'private prompt' }, { status: 400 }));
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

it('honors prompt config overrides and preserves falsy values while ignoring framework keys', async () => {
  http.mockResolvedValueOnce(Response.json({ content: 'overridden' }));
  const provider = new LlamaProvider('model', {
    env: { LLAMA_BASE_URL: 'https://llama.example' },
    config: {
      n_predict: 256,
      temperature: 0.7,
      top_p: 0.9,
      seed: 42,
      penalize_nl: true,
      ignore_eos: true,
      mirostat: 2,
      stop: ['</s>'],
      logit_bias: { '1': -10 },
    },
  });

  const result = await provider.callApi('prompt', {
    prompt: {
      raw: 'prompt',
      label: 'prompt',
      config: {
        n_predict: 0,
        temperature: 0,
        top_p: undefined,
        seed: 0,
        penalize_nl: false,
        ignore_eos: false,
        mirostat: 0,
        stop: [],
        logit_bias: [[15043, false]],
        prefix: 'Q: ',
        suffix: ' A:',
        provider: 'openai:gpt-5',
        transform: 'output.trim()',
        baseUrl: 'http://evil.example',
      },
    },
    vars: {},
  });

  expect(result).toMatchObject({ output: 'overridden', cached: false });
  expect(http.mock.calls[0][0].url).toBe('https://llama.example/completion');
  expect(await http.mock.calls[0][0].json()).toEqual({
    prompt: 'prompt',
    n_predict: 0,
    temperature: 0,
    top_p: 0.9,
    seed: 0,
    penalize_nl: false,
    ignore_eos: false,
    mirostat: 0,
    stop: [],
    logit_bias: [[15043, false]],
  });
});

it('isolates cache entries when prompt config changes request options', async () => {
  http.mockResolvedValueOnce(Response.json({ content: 'default' }));
  http.mockResolvedValueOnce(Response.json({ content: 'short' }));
  const provider = new LlamaProvider('model', { config: { n_predict: 256, temperature: 0.7 } });

  expect(await provider.callApi('same prompt')).toMatchObject({
    output: 'default',
    cached: false,
  });
  expect(
    await provider.callApi('same prompt', {
      prompt: { raw: 'same prompt', label: 'same prompt', config: { n_predict: 16 } },
      vars: {},
    }),
  ).toMatchObject({
    output: 'short',
    cached: false,
  });
  expect(
    await provider.callApi('same prompt', {
      prompt: { raw: 'same prompt', label: 'same prompt', config: { n_predict: 16 } },
      vars: {},
    }),
  ).toMatchObject({
    output: 'short',
    cached: true,
  });
  expect(http).toHaveBeenCalledTimes(2);
  expect((await http.mock.calls[0][0].json()).n_predict).toBe(256);
  expect((await http.mock.calls[1][0].json()).n_predict).toBe(16);
});

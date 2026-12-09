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

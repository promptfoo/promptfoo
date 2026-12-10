import { aroundEach, beforeEach, expect, it, vi } from 'vitest';
import logger from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import { mockHttp } from './mockHttp';
import { withoutCache } from './openai/shared';
import { installTracerSpy } from './openai/tracing';

const send = mockHttp('OPENAI_');
aroundEach(withoutCache);
beforeEach(() => {
  const warnings = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  return () => warnings.mockRestore();
});
const base = 'https://gateway.invalid/v1';
const options = {
  id: 'custom:customer-label',
  env: { DASHSCOPE_API_KEY: 'scoped' },
  config: { apiBaseUrl: base },
};

it('sends Alibaba chat to the configured gateway and traces the vendor despite a custom ID', async () => {
  const spans = installTracerSpy();
  const provider = await loadApiProvider('alibaba:qwen-max', { options });
  send.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'answer' } }] }));
  expect((await provider.callApi('hello')).output).toBe('answer');
  const [request] = send.mock.calls[0];
  expect(request.url).toBe(base + '/chat/completions');
  expect(request.headers.get('authorization')).toBe('Bearer scoped');
  expect((await request.json()).model).toBe('qwen-max');
  expect(spans[0].attributes['gen_ai.provider.name']).toBe('alibaba_cloud');
});

it('sends the hosted Qwen4 35B A3B ID and leaves room for reasoning', async () => {
  const apiBaseUrl = 'https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1';
  const provider = await loadApiProvider('alibaba:qwen4-35b-a3b', {
    options: {
      env: { DASHSCOPE_API_KEY: 'scoped' },
      config: { apiBaseUrl, omitDefaults: true, passthrough: { enable_thinking: true } },
    },
  });
  send.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'answer' } }] }));
  expect((await provider.callApi('hello')).output).toBe('answer');
  const [request] = send.mock.calls[0];
  expect(request.url).toBe(apiBaseUrl + '/chat/completions');
  expect(request.headers.get('authorization')).toBe('Bearer scoped');
  const body = await request.json();
  expect(body).toMatchObject({ model: 'qwen4-35b-a3b', enable_thinking: true });
  expect(body).not.toHaveProperty('max_tokens');
  expect(body).not.toHaveProperty('max_completion_tokens');
  expect(logger.warn).not.toHaveBeenCalled();
});

it('embeds with the current Alibaba model at the configured gateway', async () => {
  const model = 'qwen3.7-text-embedding';
  const provider = await loadApiProvider('alibaba:embedding:' + model, { options });
  send.mockResolvedValueOnce(Response.json({ data: [{ embedding: [0.5] }] }));
  expect((await provider.callEmbeddingApi!('hello')).embedding).toEqual([0.5]);
  const [request] = send.mock.calls[0];
  expect(request.url).toBe(base + '/embeddings');
  expect(request.headers.get('authorization')).toBe('Bearer scoped');
  expect(await request.json()).toMatchObject({ input: 'hello', model });
  expect(logger.warn).not.toHaveBeenCalled();
});

it('requires an Alibaba model name and warns on an unrecognized model', async () => {
  await expect(loadApiProvider('alibaba:')).rejects.toThrow('Alibaba modelName is required');
  await loadApiProvider('alibaba:unknown-model');
  expect(logger.warn).toHaveBeenCalledWith(
    expect.stringContaining('Unknown Alibaba Cloud model: unknown-model.'),
  );
});

it.each([
  'qwen3.8-max',
  'qwen3.8-max-0902',
  'qwen3.8-max-2026-09-02',
  'qwen3.8-flash',
  'qwen3.8-omni-flash',
  'qwen3.7-max-2026-06-08',
  'qwen3.7-plus',
  'qwen3.7-plus-2026-05-26',
  'qwen3.7-flash',
  'qwen3.7-flash-2026-07-15',
  'qwen3.6-plus',
  'qwen3.5-flash',
  'qwen3-coder-next',
  'deepseek-v4.1-flash',
  'deepseek-v4-pro-0813',
  'deepseek-v3.2',
  'kimi-k3',
  'glm-5.2',
  'ZHIPU/GLM-5.3',
])('loads the recognized model %s without a warning', async (modelName) => {
  const provider = await loadApiProvider('alibaba:' + modelName);
  expect(provider.id()).toBe(modelName);

  expect(logger.warn).not.toHaveBeenCalled();
});

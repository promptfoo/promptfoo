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
  'qwen4-max',
  'qwen3.8-max',
  'qwen3.8-max-0902',
  'qwen3.8-max-2026-09-02',
  'qwen3.8-flash',
  'qwen3.8-omni-flash',
  'qwen3.8-2.4t-a95b',
  'qwen3.8-27b',
  'qwen3.7-max-2026-06-08',
  'qwen3.7-plus',
  'qwen3.7-plus-2026-05-26',
  'qwen3.7-flash',
  'qwen3.7-flash-2026-07-15',
  'qwen4-35b-a3b',
  'qwen3.6-plus',
  'qwen3.6-27b',
  'qwen3.5-plus-2026-04-20',
  'qwen3.5-flash',
  'qwen3.5-omni-plus',
  'qwen3.5-omni-flash-2026-03-15',
  'qwen-vl-ocr-2025-11-20',
  'qwen3.5-ocr',
  'qwen3-coder-next',
  'qwen-mt-flash',
  'qwen-mt-lite',
  'qwen-plus-character',
  'qwen2-vl-72b-instruct',
  'deepseek-v4.1-flash-1017',
  'deepseek-v4.1-flash',
  'deepseek-v4-flash-0731',
  'deepseek-v4-pro-0813',
  'deepseek-v3.2',
  'kimi-k3.1-pro',
  'kimi-k3',
  'kimi/kimi-k3',
  'kimi-k2.7-code',
  'kimi-k2.5',
  'glm-5.3',
  'glm-5.3-prime',
  'ZHIPU/GLM-5.3',
  'glm-5.2',
  'glm-5.2-fast-preview',
  'ZHIPU/GLM-5.2',
  'glm-5.1',
  'glm-5',
  'MiniMax-M2.5',
  'mindlab/macaron-v1.1-venti-pro',
  'mindlab/macaron-v1-tall',
])('loads the recognized model %s without a warning', async (modelName) => {
  const provider = await loadApiProvider('alibaba:' + modelName);
  expect(provider.id()).toBe(modelName);

  expect(logger.warn).not.toHaveBeenCalled();
});

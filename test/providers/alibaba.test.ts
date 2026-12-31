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

it.each(['qwen4-max', 'qwen4-35b-a3b', 'custom/deployment'])(
  'forwards %s to the configured gateway and traces Alibaba despite a custom ID',
  async (model) => {
    const spans = installTracerSpy();
    const provider = await loadApiProvider('alibaba:' + model, { options });
    send.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'answer' } }] }));
    expect((await provider.callApi('hello')).output).toBe('answer');
    const [request] = send.mock.calls[0];
    expect(request.url).toBe(base + '/chat/completions');
    expect(request.headers.get('authorization')).toBe('Bearer scoped');
    expect((await request.json()).model).toBe(model);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(spans[0].attributes['gen_ai.provider.name']).toBe('alibaba_cloud');
  },
);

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

it('requires an Alibaba model name', async () => {
  await expect(loadApiProvider('alibaba:')).rejects.toThrow('Alibaba modelName is required');
});

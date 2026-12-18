import { afterEach, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { createTogetherAiProvider } from '../../src/providers/togetherai';
import * as providers from '../../src/validators/providers';

afterEach(() => vi.restoreAllMocks().unstubAllEnvs());
const inputs = { question: 'User question', context: { type: 'text', description: 'Context' } };
const callable = {
  id: () => 'local',
  label: 'my model',
  inputs,
  callApi: async () => ({ output: 'result' }),
  callEmbeddingApi: async () => ({ embedding: [1, 0] }),
};

it('preserves a callable provider and its opt-in cancellation capability through the provider union', () => {
  const provider = { ...callable, supportsEmbeddingCancellation: true };
  expect(providers.ProviderSchema.parse(provider)).toEqual(provider);
  const parsed = providers.ApiProviderSchema.parse(callable);
  expect(parsed).not.toHaveProperty('supportsEmbeddingCancellation');
  expect(
    providers.ApiProviderSchema.safeParse({ ...provider, supportsEmbeddingCancellation: 'true' })
      .success,
  ).toBe(false);
});

it('keeps options and drops extra fields when no callable is present', () => {
  const id = 'remote';
  const label = 'endpoint';
  const config = { temperature: 0 };
  const prompts = ['one'];
  const configured = { id, label, inputs, config, prompts, transform: 'output.trim()', delay: 20 };
  expect(providers.ProviderSchema.parse({ ...configured, unused: true })).toEqual(configured);
  expect(providers.ProviderOptionsSchema.parse({})).toEqual({});
  expect(providers.ProviderSchema.parse('openai:fixture')).toBe('openai:fixture');
});

const cases = [{ 'invalid-name': 'question' }, { question: 42 }, { question: { type: 'unknown' } }];
it.each(cases)('rejects malformed inputs for either provider form (%j)', (inputs) => {
  expect(providers.ProviderSchema.safeParse({ id: 'remote', inputs }).success).toBe(false);
  expect(providers.ProviderSchema.safeParse({ ...callable, inputs }).success).toBe(false);
});

it('uses the host key for a custom Together credential name after filtering unknown env keys', async () => {
  vi.stubEnv('CUSTOM_TOGETHER_KEY', 'process-key');
  const config = { apiKeyEnvar: 'CUSTOM_TOGETHER_KEY' };
  const env = { CUSTOM_TOGETHER_KEY: 'provider-key', TOGETHER_API_KEY: 'registered-key' };
  const parsed = providers.ProviderOptionsSchema.parse({ config, env });
  expect(parsed.env).toEqual({ TOGETHER_API_KEY: 'registered-key' });
  const provider = createTogetherAiProvider('togetherai:chat:fixture', { config: parsed });
  const choices = [{ message: { content: 'received' } }];
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ choices }));
  const actual = await withCacheEnabled(false, () => provider.callApi('hello'));
  expect(actual).toMatchObject({ output: 'received' });
  const request = new Request(...fetch.mock.calls[0]);
  expect(request.url).toBe('https://api.together.xyz/v1/chat/completions');
  expect(request.headers.get('authorization')).toBe('Bearer process-key');
});

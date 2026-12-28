import { afterEach, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { createTogetherAiProvider } from '../../src/providers/togetherai';
import {
  ApiProviderSchema,
  ProviderOptionsSchema,
  ProviderSchema,
} from '../../src/validators/providers';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
const inputs = { question: 'User question', context: { type: 'text', description: 'Context' } };
const callable = {
  id: () => 'local',
  label: 'my model',
  inputs,
  callApi: async () => ({ output: 'result' }),
  callEmbeddingApi: async () => ({ embedding: [1, 0] }),
};

it('preserves a callable provider and its opt-in cancellation capability through the provider union', () => {
  const provider = {
    ...callable,
    supportsAgenticGrading: true,
    supportsEmbeddingCancellation: true,
  };
  expect(ProviderSchema.parse(provider)).toEqual(provider);
  expect(ApiProviderSchema.parse(callable)).not.toHaveProperty('supportsEmbeddingCancellation');
  expect(
    ApiProviderSchema.safeParse({ ...provider, supportsEmbeddingCancellation: 'true' }).success,
  ).toBe(false);
});

it('keeps options and drops extra fields when no callable is present', () => {
  const configured = {
    id: 'remote',
    label: 'endpoint',
    inputs,
    config: { temperature: 0 },
    prompts: ['one'],
    transform: 'output.trim()',
    delay: 20,
  };
  expect(ProviderSchema.parse({ ...configured, unused: true })).toEqual(configured);
  expect(ProviderOptionsSchema.parse({})).toEqual({});
  expect(ProviderSchema.parse('openai:fixture')).toBe('openai:fixture');
});

it.each([{ 'invalid-name': 'question' }, { question: 42 }, { question: { type: 'unknown' } }])(
  'rejects malformed inputs for either provider form (%j)',
  (inputs) => {
    expect(ProviderSchema.safeParse({ id: 'remote', inputs }).success).toBe(false);
    expect(ProviderSchema.safeParse({ ...callable, inputs }).success).toBe(false);
  },
);

it('uses the host key for a custom Together credential name after filtering unknown env keys', async () => {
  vi.stubEnv('CUSTOM_TOGETHER_KEY', 'process-key');
  const parsed = ProviderOptionsSchema.parse({
    config: { apiKeyEnvar: 'CUSTOM_TOGETHER_KEY' },
    env: { CUSTOM_TOGETHER_KEY: 'provider-key', TOGETHER_API_KEY: 'registered-key' },
  });
  expect(parsed.env).toEqual({ TOGETHER_API_KEY: 'registered-key' });
  const provider = createTogetherAiProvider('togetherai:chat:fixture', { config: parsed });
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ choices: [{ message: { content: 'received' } }] }));
  expect(await withCacheEnabled(false, () => provider.callApi('hello'))).toMatchObject({
    output: 'received',
  });
  const request = new Request(...fetch.mock.calls[0]);
  expect(request.url).toBe('https://api.together.xyz/v1/chat/completions');
  expect(request.headers.get('authorization')).toBe('Bearer process-key');
});

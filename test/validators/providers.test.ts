import { afterEach, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { OpenAiEmbeddingProvider } from '../../src/providers/openai/embedding';
import { createTogetherAiProvider } from '../../src/providers/togetherai';
import { TestCaseSchema, TestSuiteSchema } from '../../src/types';
import { hasProviderCapability } from '../../src/types/providers';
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
  const provider = { ...callable, supportsEmbeddingCancellation: true };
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

it('preserves explicit provider capabilities', () => {
  const input = {
    id: () => 'embedding',
    callApi: async () => ({}),
    promptfooCapabilities: ['callEmbeddingApi'],
  };

  const result = ProviderSchema.parse(input);

  expect(result).toMatchObject({ promptfooCapabilities: ['callEmbeddingApi'] });
});

it('preserves inherited capability delegation and grader operations', () => {
  class TextEmbeddingProvider extends OpenAiEmbeddingProvider {
    override async callApi() {
      return { output: 'text' };
    }
  }
  const provider = ProviderSchema.parse(new TextEmbeddingProvider('fixture'));
  expect(hasProviderCapability(provider, 'callApi')).toBe(true);

  const custom = ProviderSchema.parse({
    id: () => 'custom',
    callApi: async () => ({ output: 'text' }),
    callSimilarityApi: async () => ({ similarity: 1 }),
    callModerationApi: async () => ({ flags: [] }),
  });
  expect(custom).toHaveProperty('callSimilarityApi');
  expect(custom).toHaveProperty('callModerationApi');
});

it('preserves the receiver for parsed provider operations', async () => {
  class StatefulProvider {
    #value = 7;
    id() {
      return `stateful-${this.#value}`;
    }
    async callApi() {
      return { output: this.#value };
    }
    async callEmbeddingApi() {
      return { embedding: [this.#value] };
    }
    async callClassificationApi() {
      return { classification: { fixture: this.#value } };
    }
    async callSimilarityApi() {
      return { similarity: this.#value };
    }
    async callModerationApi() {
      return { flags: [], value: this.#value };
    }
  }
  const input = new StatefulProvider();
  const provider = ProviderSchema.parse(input);
  expect(TestCaseSchema.parse({ provider: input }).provider).toBe(input);
  const suite = TestSuiteSchema.parse({
    prompts: [],
    providers: [input],
    tests: [{ provider: input }],
  });
  expect(suite.providers[0]).toBe(input);
  expect(suite.tests?.[0].provider).toBe(input);
  expect(typeof provider).toBe('object');
  if (typeof provider === 'string' || !('callApi' in provider)) {
    throw new Error('Expected a parsed API provider');
  }

  expect(provider.id()).toBe('stateful-7');
  expect(await provider.callApi('')).toEqual({ output: 7 });
  expect(await provider.callEmbeddingApi?.('')).toEqual({ embedding: [7] });
  expect(await provider.callClassificationApi?.('')).toEqual({ classification: { fixture: 7 } });
  expect(await provider.callSimilarityApi?.('', '')).toEqual({ similarity: 7 });
  expect(await provider.callModerationApi?.('', '')).toEqual({ flags: [], value: 7 });
});

it.each([
  { capabilities: ['misspelled'] },
  { capabilities: ['callApi', 'third-party'] },
  { capabilities: 'callApi' },
])(
  'rejects invalid capability declarations instead of returning options: %j',
  ({ capabilities }) => {
    const provider = {
      id: () => 'custom',
      callApi: async () => ({ output: 'fixture' }),
      promptfooCapabilities: capabilities,
    };

    expect(ProviderSchema.safeParse(provider).success).toBe(false);
    expect(TestCaseSchema.safeParse({ provider }).success).toBe(false);
  },
);

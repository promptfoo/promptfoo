import { aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import {
  HuggingfaceChatCompletionProvider,
  HuggingfaceFeatureExtractionProvider,
  HuggingfaceSentenceSimilarityProvider,
  HuggingfaceTextClassificationProvider,
  HuggingfaceTokenExtractionProvider,
} from '../../src/providers/huggingface';
import { loadApiProvider } from '../../src/providers/index';
import { getTargetResponseHandler } from '../../src/providers/targetResponse';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import { createChatCompletion } from '../factories/literalFixtures';
import { mockProcessEnv } from '../util/utils';
import { connect } from './mcp/stdio';
import { mockHttp } from './mockHttp';
import { withCompletedCache, withoutCache } from './openai/shared';

const http = mockHttp('HF_');
const request = () => http.mock.lastCall![0];
const auth = () => request().headers.get('authorization');
function reply(data: unknown, status = 200) {
  http.mockResolvedValueOnce(
    typeof data === 'string' ? new Response(data, { status }) : Response.json(data, { status }),
  );
}

aroundEach(withCompletedCache);
beforeEach(() =>
  mockProcessEnv({
    HF_TOKEN: 'host-token',
    HF_API_TOKEN: 'legacy-token',
    OPENAI_API_KEY: 'unrelated-key',
  }),
);

describe('Hugging Face chat', () => {
  it('routes the configured inference provider to the default router with mapped parameters', async () => {
    const provider = await loadApiProvider('huggingface:chat:Qwen/QwQ-32B', {
      options: {
        config: {
          inferenceProvider: 'featherless-ai',
          max_new_tokens: 200,
          temperature: 0.5,
          top_p: 0.9,
        },
      },
    });
    reply(createChatCompletion('Hello!', 15, 5, 10));
    const result = await provider.callApi('Hi there');

    expect(provider.id()).toBe('huggingface:chat:Qwen/QwQ-32B:featherless-ai');
    expect(request().url).toBe('https://router.huggingface.co/v1/chat/completions');
    expect(auth()).toBe('Bearer host-token');
    expect(await request().json()).toMatchObject({
      model: 'Qwen/QwQ-32B:featherless-ai',
      messages: [{ role: 'user', content: 'Hi there' }],
      max_tokens: 200,
      temperature: 0.5,
      top_p: 0.9,
    });
    expect(result).toMatchObject({
      output: 'Hello!',
      tokenUsage: { total: 15, prompt: 5, completion: 10 },
    });
  });

  it('honors an explicit suffix, token limit and credentials at a custom endpoint', async () => {
    const provider = await loadApiProvider('hf:chat:Qwen/QwQ-32B:together', {
      options: {
        config: {
          inferenceProvider: 'featherless-ai',
          apiBaseUrl: 'https://gateway.example/v1/chat/completions/',
          apiKey: 'custom-token',
          max_tokens: 500,
          max_new_tokens: 200,
        },
      },
    });
    const messages = [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Hi' },
    ];
    reply(createChatCompletion());
    await provider.callApi(JSON.stringify(messages));

    expect(provider.id()).toBe('huggingface:chat:Qwen/QwQ-32B:together');
    expect(request().url).toBe('https://gateway.example/v1/chat/completions');
    expect(auth()).toBe('Bearer custom-token');
    expect(await request().json()).toMatchObject({
      model: 'Qwen/QwQ-32B:together',
      max_tokens: 500,
      messages,
    });
  });

  it.each([
    [{}, 'legacy-token', 'Bearer legacy-token'],
    [{ HF_TOKEN: 'scoped-token' }, 'legacy-token', 'Bearer scoped-token'],
    [{ HF_API_TOKEN: 'scoped-token' }, 'legacy-token', 'Bearer scoped-token'],
    [{}, undefined, null],
  ] as const)(
    'sends credentials from %j with ambient HF_API_TOKEN=%s',
    async (env, legacy, expected) => {
      mockProcessEnv({ HF_TOKEN: undefined, HF_API_TOKEN: legacy });
      reply(createChatCompletion('hi'));
      const provider = new HuggingfaceChatCompletionProvider('model', { env });
      expect((await provider.callApi('hi')).output).toBe('hi');
      expect(auth()).toBe(expected);
    },
  );

  it.each([
    [400, { error: { message: 'Model not found' } }, 'Model not found'],
    [200, { choices: [] }, 'choices'],
  ] as const)('retries after a failed router response %i', async (status, data, diagnostic) => {
    const provider = new HuggingfaceChatCompletionProvider('model');
    reply(data, status);
    reply(createChatCompletion('recovered'));
    expect((await provider.callApi('hi')).error).toContain(diagnostic);
    expect(await provider.callApi('hi')).toMatchObject({ output: 'recovered', cached: false });
  });

  it('rejects a path without a model', async () => {
    await expect(loadApiProvider('huggingface:chat')).rejects.toThrow(
      'Invalid Huggingface provider path',
    );
  });
});

it.each(['text-generation', 'text-classification', 'token-classification'])(
  'does not submit a cancelled %s request',
  async (task) => {
    const provider = await loadApiProvider(`huggingface:${task}:fixture/model`);
    const abortSignal = AbortSignal.abort(new Error('Stopped'));
    await expect(provider.callApi('hi', undefined, { abortSignal })).rejects.toThrow('Stopped');
    expect(http).not.toHaveBeenCalled();
  },
);

it.each(['text-classification', 'token-classification'])(
  'honors cache refreshes for %s',
  async (task) => {
    const provider = await loadApiProvider(`huggingface:${task}:fixture/model`);
    const scores = [{ label: 'positive', entity: 'positive', score: 0.8 }];
    reply(scores);
    await provider.callApi('hi');
    expect((await provider.callApi('hi')).cached).toBe(true);
    reply(scores);
    const context = { prompt: { raw: 'hi', label: 'hi' }, vars: {}, bustCache: true };
    expect((await provider.callApi('hi', context)).cached).toBe(false);
    expect(http).toHaveBeenCalledTimes(2);
  },
);

describe('Hugging Face text generation', () => {
  it('reports a successful target exactly once', async () => {
    const provider = await loadApiProvider('huggingface:text-generation:fixture/generator');
    const onTargetResponse = vi.fn();
    reply([{ generated_text: 'answer' }]);
    const result = await withProviderCallExecutionContext({ onTargetResponse }, () =>
      callTargetProvider(provider, 'hi', undefined, { abortSignal: new AbortController().signal }),
    );
    expect(result).toMatchObject({ output: 'answer' });
    expect(onTargetResponse).toHaveBeenCalledOnce();
    expect(onTargetResponse).toHaveBeenCalledWith('hi', result);
  });

  it.each([true, false])(
    'retains delivered inference only for its own target (%s)',
    async (target) => {
      const provider = await loadApiProvider('huggingface:text-generation:fixture/generator');
      const controller = new AbortController();
      const reason = new Error('pause after delivery');
      const onTargetResponse = vi.fn();
      const fetch = cache.fetchWithCache;
      using _transport = vi
        .spyOn(cache, 'fetchWithCache')
        .mockImplementationOnce(async (...args) => {
          const result = await fetch(...args);
          controller.abort(reason);
          return result;
        });
      reply([{ generated_text: 'answer' }]);
      const call = withProviderCallExecutionContext(
        { targetProvider: target ? provider : undefined, onTargetResponse },
        () => provider.callApi('hi', undefined, { abortSignal: controller.signal }),
      );
      await expect(call).rejects.toBe(reason);
      if (target) {
        expect(onTargetResponse).toHaveBeenCalledOnce();
        expect(onTargetResponse).toHaveBeenCalledWith('hi', { output: 'answer', cached: false });
      } else {
        expect(onTargetResponse).not.toHaveBeenCalled();
      }
    },
  );

  it.each([true, false])(
    'forwards only its own target scope to chat (target=%s)',
    async (target) => {
      const provider = await loadApiProvider('hf:text-generation:model', {
        options: { config: { apiKey: 'delegate-token', chatCompletion: true } },
      });
      const onTargetResponse = vi.fn();
      const call = vi
        .spyOn(HuggingfaceChatCompletionProvider.prototype, 'callApi')
        .mockImplementation(async function (this: HuggingfaceChatCompletionProvider) {
          getTargetResponseHandler(this)?.('hi', { output: 'completed' });
          return { output: 'completed' };
        });
      try {
        await withProviderCallExecutionContext(
          { targetProvider: target ? provider : undefined, onTargetResponse },
          () => provider.callApi('hi'),
        );
        expect(call).toHaveBeenCalledTimes(1);
        expect(onTargetResponse).toHaveBeenCalledTimes(target ? 1 : 0);
      } finally {
        call.mockRestore();
      }
    },
  );

  it('detects a chat endpoint and delegates its credentials and parameters', async () => {
    const apiEndpoint = 'https://gateway.example/v1/chat/completions';
    const config = {
      apiEndpoint,
      apiKey: 'delegate-token',
      max_new_tokens: 100,
      temperature: 0.7,
      top_p: 0.9,
    };
    const provider = await loadApiProvider('hf:text-generation:model', { options: { config } });
    reply(createChatCompletion('Chat response'));
    expect((await provider.callApi('hi')).output).toBe('Chat response');
    expect(request().url).toBe(apiEndpoint);
    expect(auth()).toBe('Bearer delegate-token');
    expect(await request().json()).toMatchObject({
      model: 'model',
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.7,
      top_p: 0.9,
      max_tokens: 100,
    });
  });

  it.each([
    [{ apiEndpoint: undefined }, [{ generated_text: 'Native response' }]],
    [
      { apiEndpoint: 'https://gateway.example/v1/completions' },
      { generated_text: 'Native response' },
    ],
    [
      { apiEndpoint: 'https://gateway.example/v1/chat/completions', chatCompletion: false },
      [{ generated_text: 'Native response' }],
    ],
  ] as const)('uses the native inference format for %j', async (config, response) => {
    const provider = await loadApiProvider('huggingface:text-generation:gpt2', {
      options: { config: { ...config, max_new_tokens: 20 } },
    });
    reply(response);
    expect(await provider.callApi('hi')).toMatchObject({
      output: 'Native response',
      cached: false,
    });
    expect(await provider.callApi('hi')).toMatchObject({ output: 'Native response', cached: true });
    expect(request().headers.get('accept')).toBe('application/json');
    expect(request().url).toBe(
      config.apiEndpoint ?? 'https://router.huggingface.co/hf-inference/models/gpt2',
    );
    expect(await request().json()).toEqual({
      inputs: 'hi',
      parameters: { return_full_text: false, max_new_tokens: 20 },
    });
    await provider.cleanup?.();
  });

  it('discovers tools in forced chat mode and closes the delegated MCP connection', async () => {
    const provider = await loadApiProvider('huggingface:text-generation:org/model', {
      options: {
        config: {
          apiEndpoint: 'https://gateway.example/api',
          chatCompletion: true,
          mcp: { enabled: true, servers: [{ command: 'records' }] },
        },
      },
    });
    reply(createChatCompletion('Chat response'));
    expect((await provider.callApi('hi')).output).toBe('Chat response');
    expect(request().url).toBe('https://gateway.example/api/chat/completions');
    expect(await request().json()).toMatchObject({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ function: { name: 'lookup' } }],
    });
    const server = connect.mock.calls[0][1];
    expect(server.isConnected()).toBe(true);
    await provider.cleanup?.();
    expect(server.isConnected()).toBe(false);
  });
});

describe('Hugging Face single-input inference', () => {
  // Preserve overflowing JSON numbers until the provider validates them.
  aroundEach(withoutCache);
  const scores = [
    { label: 'positive', score: 0.9 },
    { label: 'negative', score: 0.1 },
  ];
  const vector = [0.1, 0.2];
  const inputs = 'A pleasant day';
  const options = { use_cache: false, wait_for_model: true };
  const error = 'Fixture model unavailable';

  async function routed(body: object) {
    expect(auth()).toBe('Bearer scoped');
    expect(request().headers.has('accept')).toBe(false);
    expect(request().url).toBe('https://router.huggingface.co/hf-inference/models/foobar/baz');
    expect(await request().json()).toEqual(body);
  }

  it('keeps sentence pairs and Hugging Face credentials at a custom endpoint', async () => {
    const config = {
      apiEndpoint: 'https://gateway.example/similarity',
      apiKeyEnvar: 'OPENAI_API_KEY',
    };
    const provider = new HuggingfaceSentenceSimilarityProvider('fixture/model', {
      config,
      id: 'custom-id',
    });
    reply([0.75]);
    expect(provider.id()).toBe('custom-id');
    expect(await provider.callSimilarityApi('expected', inputs)).toEqual({
      similarity: 0.75,
      cached: false,
    });
    expect(request().url).toBe(config.apiEndpoint);
    expect(auth()).toBe('Bearer host-token');
    expect(await request().json()).toEqual({
      inputs: { source_sentence: 'expected', sentences: [inputs] },
      options: {},
    });
  });

  it('uses token classification defaults even without explicit inference options', async () => {
    const provider = new HuggingfaceTokenExtractionProvider('foobar/baz', {
      env: { HF_TOKEN: 'scoped' },
    });
    reply([{ entity: 'PER', score: 0.5 }]);
    await provider.callClassificationApi(inputs);
    await routed({
      inputs,
      parameters: { aggregation_strategy: 'simple' },
      options: { use_cache: true, wait_for_model: false },
    });
  });

  it.each([
    ['huggingface', scores, vector],
    ['hf', [scores], [vector]],
  ] as const)(
    'reads the %s classification and embedding for one prompt',
    async (prefix, labels, values) => {
      const classifier = await loadApiProvider(prefix + ':text-classification:foobar/baz', {
        env: { HF_TOKEN: 'scoped' },
      });
      reply(labels);
      const { output } = await classifier.callApi(inputs);
      expect(JSON.parse(output)).toEqual({ positive: 0.9, negative: 0.1 });
      await routed({ inputs, parameters: {} });

      const embedder = await loadApiProvider(prefix + ':feature-extraction:foobar/baz', {
        env: { HF_API_TOKEN: 'scoped' },
        options: { config: options },
      });
      reply(values);
      expect(await embedder.callEmbeddingApi!(inputs)).toEqual({
        embedding: vector,
        cached: false,
      });
      await routed({ inputs, options });
    },
  );

  const anonymousClassifier = new HuggingfaceTextClassificationProvider('fixture/classifier');
  const anonymousEmbedder = new HuggingfaceFeatureExtractionProvider('fixture/embedder');

  it.each([
    ['null', null, null],
    ['no rows', [], []],
    ['an empty row', [[]], [[]]],
    ['multiple results', [scores, scores], [vector, vector]],
    ['a nested batch', [[scores, scores]], [[vector, vector]]],
    ['an invalid object', [scores[0], { score: 0.1 }], [1, {}]],
    ['a string value', [scores[0], { label: 'bad', score: '0.9' }], [1, 'invalid']],
    ['a non-finite value', '[{"label":"large","score":1e309}]', '[1e309]'],
    ['a service error', { error }, { error }, error],
  ] as const)(
    'reports %s to classification and embedding callers',
    async (_, labels, values, diagnostic: string = 'Malformed response') => {
      mockProcessEnv({ HF_TOKEN: undefined, HF_API_TOKEN: undefined });
      reply(labels);
      expect((await anonymousClassifier.callApi(inputs)).error).toContain(diagnostic);
      expect(auth()).toBeNull();
      reply(values);
      expect((await anonymousEmbedder.callEmbeddingApi(inputs)).error).toContain(diagnostic);
      expect(auth()).toBeNull();
    },
  );
});

describe('Hugging Face token classification labels', () => {
  const tokens = new HuggingfaceTokenExtractionProvider('fixture/ner');

  it.each([
    {
      shape: 'aggregated groups',
      data: [
        { entity_group: 'PER', score: 0.6 },
        { entity_group: 'LOC', score: 0 },
        { entity_group: 'PER', score: 0.9 },
      ],
      classification: { PER: 0.9, LOC: 0 },
    },
    {
      shape: 'unaggregated tokens',
      data: [
        { entity: 'B-PER', score: 0.9 },
        { entity: 'I-PER', score: 0 },
        { entity: 'B-PER', score: 0.6 },
      ],
      classification: { 'B-PER': 0.9, 'I-PER': 0 },
    },
    {
      shape: 'unaggregated tokens with a null entity_group',
      data: [{ entity_group: null, entity: 'B-PER', score: 0.9 }],
      classification: { 'B-PER': 0.9 },
    },
  ])('keeps the highest score per label for $shape', async ({ data, classification }) => {
    reply(data);
    expect(await tokens.callClassificationApi('Alice visits Paris')).toEqual({
      classification,
      cached: false,
    });
  });

  it('preserves labels that are also object property names', async () => {
    reply([
      { entity: 'constructor', score: 0.8 },
      { entity: '__proto__', score: 0.4 },
    ]);
    const { classification } = await tokens.callClassificationApi('Alice');
    expect(Object.entries(classification ?? {})).toEqual([
      ['constructor', 0.8],
      ['__proto__', 0.4],
    ]);
  });

  it('rejects a null response body', async () => {
    reply(null);
    expect(await tokens.callClassificationApi('Alice')).toEqual({
      error: 'Malformed response data: null',
    });
  });

  it.each([null, { label: 'PER', score: 0.9 }, { entity: 'PER', score: '0.9' }])(
    'rejects malformed tokens: %j',
    async (item) => {
      reply([item]);
      expect((await tokens.callClassificationApi('Alice')).error).toContain('Malformed response');
    },
  );
});
describe('Native text generation payloads', () => {
  const malformed = { error: expect.stringContaining('Malformed response data') };
  it.each([
    [{ generated_text: '' }, { output: '', cached: false }],
    [[{ generated_text: '' }], { output: '', cached: false }],
    [{ generated_text: 'Output' }, { output: 'Output', cached: false }],
    [[{ generated_text: 'Output' }], { output: 'Output', cached: false }],
    [
      { error: 'Model unavailable', generated_text: '' },
      { error: 'API call error: Model unavailable' },
    ],
    [null, malformed],
    [{}, malformed],
    [{ generated_text: 0 }, malformed],
    [[], malformed],
  ])('handles inference response %j', async (body, expected) => {
    reply(body);
    const provider = await loadApiProvider('huggingface:text-generation:fixture/generator');
    expect(await provider.callApi('Test prompt')).toEqual(expected);
  });
});

it('sends explicit inference flags outside the native generation parameters', async () => {
  reply({ generated_text: 'Output' });
  const provider = await loadApiProvider('huggingface:text-generation:fixture/generator', {
    options: { config: { temperature: 0.5, use_cache: false, wait_for_model: true } },
  });
  await provider.callApi('prompt');
  expect(await request().json()).toEqual({
    inputs: 'prompt',
    parameters: { return_full_text: false, temperature: 0.5 },
    options: { use_cache: false, wait_for_model: true },
  });
});

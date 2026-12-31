import { aroundEach, beforeEach, describe, expect, it } from 'vitest';
import { createCerebrasProvider } from '../../src/providers/cerebras';
import { loadApiProvider } from '../../src/providers/index';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';

import type { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';

const http = mockHttp('CEREBRAS_');
const request = () => http.mock.lastCall![0];
const usage = { prompt_tokens: 1000, completion_tokens: 500 };
function reply(usage: unknown) {
  http.mockResolvedValueOnce(
    Response.json({ choices: [{ message: { content: 'answer' } }], usage }),
  );
}

describe('Cerebras provider', () => {
  aroundEach(withCompletedCache);
  beforeEach(() =>
    mockProcessEnv({ CEREBRAS_API_KEY: 'test-key', OPENAI_ORGANIZATION: 'ambient-org' }),
  );

  it('loads the selected model and uses Cerebras credentials and endpoint', async () => {
    const provider = await loadApiProvider('cerebras:model:with:colons', {
      options: {
        env: {
          CEREBRAS_API_KEY: 'selected',
          OPENAI_API_KEY: 'unrelated',
          OPENAI_ORGANIZATION: 'provider-org',
        },
      },
    });
    reply(usage);
    expect(provider.id()).toBe('model:with:colons');
    expect(await provider.callApi('hello')).toMatchObject({
      output: 'answer',
      tokenUsage: { prompt: 1000, completion: 500 },
    });
    const { url, headers } = request();
    expect(url).toBe('https://api.cerebras.ai/v1/chat/completions');
    expect(headers.get('Authorization')).toBe('Bearer selected');
    expect(headers.has('openai-organization')).toBe(false);
    const body = await request().json();
    expect(body).toMatchObject({ model: 'model:with:colons', max_tokens: 1024 });
    expect(body).not.toHaveProperty('max_completion_tokens');
  });

  it('validates function calls against the configured functions', () => {
    const provider = createCerebrasProvider('cerebras:llama3.1-8b', {
      config: {
        config: {
          functions: [
            {
              name: 'get_weather',
              parameters: {
                type: 'object',
                properties: { city: { type: 'string' } },
                required: ['city'],
              },
            },
          ],
        },
      },
    }) as OpenAiChatCompletionProvider;

    expect(() =>
      provider.validateFunctionToolCall({ name: 'get_weather', arguments: '{"city":"Paris"}' }),
    ).not.toThrow();
    expect(() =>
      provider.validateFunctionToolCall({ name: 'get_weather', arguments: '{}' }),
    ).toThrow();
  });

  it('uses credentials, endpoint and pricing locally while forwarding model parameters', async () => {
    const provider = createCerebrasProvider('cerebras:gpt-oss-120b', {
      id: 'custom-id',
      config: {
        config: {
          cost: 9e-6,
          inputCost: 1e-6,
          outputCost: 2e-6,
          apiKey: 'local-secret',
          apiBaseUrl: 'https://local-endpoint.invalid/v1',
          headers: { 'x-tenant': 'local-tenant', 'OpenAI-Organization': 'explicit-org' },
          basePath: '/local-path',
          linkedTargetId: 'local-target',
          temperature: 0.8,
          customParam: 'extra',
          max_tokens: 32,
          passthrough: {
            top_p: 0.6,
            max_completion_tokens: 64,
            apiKey: 'local-misplaced-key',
            cost: 10,
            audioInputCost: 5,
            inputCost: 20,
            outputCost: 30,
          },
        },
      },
    });
    expect(provider.id()).toBe('custom-id');
    reply(usage);
    expect(await provider.callApi('hello')).toMatchObject({ cost: 0.002, output: 'answer' });
    const { url, headers } = request();
    expect(url).toBe('https://local-endpoint.invalid/v1/chat/completions');
    expect(headers.get('Authorization')).toBe('Bearer local-secret');
    expect(headers.get('x-tenant')).toBe('local-tenant');
    expect(headers.get('OpenAI-Organization')).toBe('explicit-org');
    const body = await request().json();
    expect(JSON.stringify(body)).not.toContain('local-');
    expect(body).toMatchObject({
      model: 'gpt-oss-120b',
      temperature: 0.8,
      customParam: 'extra',
      top_p: 0.6,
      max_completion_tokens: 64,
    });
    for (const field of [
      'max_tokens',
      'cost',
      'inputCost',
      'audioInputCost',
      'outputCost',
      'apiKey',
      'apiBaseUrl',
      'headers',
      'basePath',
      'linkedTargetId',
    ]) {
      expect(body).not.toHaveProperty(field);
    }
  });

  it.each([
    ['qwen-3.8-27b', {}, { model: 'gpt-oss-120b' }, 'qwen-3.8-27b', 0.001735],
    [
      'qwen-3.8-27b',
      { model: 'inkling-2-small' },
      { model: 'gpt-oss-120b' },
      'inkling-2-small',
      0.00094,
    ],
    [
      'qwen-3.8-27b',
      { model: 'inkling-2-small' },
      { model: 'qwen-3.8-27b', passthrough: { model: 'gpt-oss-120b' } },
      'gpt-oss-120b',
      0.000725,
    ],
    [
      'qwen-3.8-27b',
      { model: 'inkling-2-small' },
      { model: 'gpt-oss-120b', passthrough: {} },
      'qwen-3.8-27b',
      0.001735,
    ],
    ['opaque', {}, { model: 'gpt-oss-120b' }, 'opaque', undefined],
    ['gpt-oss-120b', { apiBaseUrl: 'https://dedicated.test/v1' }, {}, 'gpt-oss-120b', undefined],
    [
      'qwen-3.8-27b',
      {},
      { model: 'gpt-oss-120b', passthrough: { model: 'opaque' } },
      'opaque',
      undefined,
    ],
    [
      'qwen-3.8-27b',
      { model: 'dedicated', cost: 9e-6, inputCost: 1e-6, outputCost: 2e-6 },
      { inputCost: 3e-6, outputCost: 4e-6 },
      'dedicated',
      0.005,
    ],
    ['gpt-4o', { inputCost: 1e-6 }, {}, 'gpt-4o', undefined],
  ])(
    'bills %s with provider %j and prompt %j according to the sent model',
    async (model, config, promptConfig, sent, expected) => {
      reply(usage);
      const provider = createCerebrasProvider(`cerebras:${model}`, { config: { config } });
      const result = await provider.callApi('hello', {
        prompt: { raw: 'hello', label: 'hello', config: promptConfig },
        vars: {},
      });
      expect(result.output).toBe('answer');
      const body = await request().json();
      expect(body.model).toBe(sent);
      for (const key of ['cost', 'inputCost', 'outputCost']) {
        expect(body).not.toHaveProperty(key);
      }
      if (expected === undefined) {
        expect(result.cost).toBeUndefined();
      } else {
        expect(result.cost).toBeCloseTo(expected, 10);
      }
    },
  );

  it.each([
    ['dedicated-model', { cost: 2e-6 }, 0.003],
    ['qwen-3.8-27b', {}, 0.001735],
  ] as const)('charges once for a reusable %s response', async (model, config, cost) => {
    reply(usage);
    const provider = await loadApiProvider('cerebras:' + model, { options: { config } });
    expect(await provider.callApi('hello')).toMatchObject({
      cached: false,
      cost: expect.closeTo(cost, 10),
    });
    expect(await provider.callApi('hello')).toMatchObject({ cached: true, cost: 0 });
    expect(http).toHaveBeenCalledOnce();
  });

  const rates = { inputCost: 1e-6, outputCost: 2e-6 };
  const complete = { ...usage, total_tokens: 1500 };
  const audio = { ...complete, prompt_tokens_details: { audio_tokens: 200 } };
  const totalOnly = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 1500 };

  it.each([
    ['dedicated', undefined, rates, undefined],
    ['gemma-4-31b', complete, {}, undefined],
    ['zai-glm-4.7', complete, {}, undefined],
    ['qwen-3.8-27b', null, rates, undefined],
    ['dedicated', 0, rates, undefined],
    ['dedicated', {}, rates, 0],
    ['dedicated', { prompt_tokens: 1000 }, { inputCost: 1e-6 }, 0.001],
    ['dedicated', { completion_tokens: 500 }, { outputCost: 2e-6 }, 0.001],
    ['dedicated', { total_tokens: 1500 }, rates, 0.0015],
    ['dedicated', { total_tokens: -1 }, rates, undefined],
    ['dedicated', { total_tokens: 1.25 }, rates, undefined],
    ['dedicated', { total_tokens: Number.MAX_SAFE_INTEGER + 1 }, rates, undefined],
    ['qwen-3.8-27b', totalOnly, rates, 0.0015],
    ['dedicated', totalOnly, { outputCost: 2e-6 }, undefined],
    ['qwen-3.8-27b', complete, { cost: 0 }, 0],
    ['dedicated', complete, { cost: 2e-6, inputCost: 0 }, 0.001],
    ['dedicated', complete, { outputCost: 2e-6 }, undefined],
    ['qwen-3.8-27b', { prompt_tokens: 1000 }, {}, undefined],
    ['qwen-3.8-27b', { completion_tokens: 500 }, {}, undefined],
    ['qwen-3.8-27b', complete, { inputCost: 1e-6 }, 0.001745],
    ['qwen-3.8-27b', audio, { ...rates, audioInputCost: 3e-6 }, 0.0024],
    ['qwen-3.8-27b', audio, {}, undefined],
    ['qwen-3.8-27b', audio, { audioInputCost: 3e-6 }, 0.002137],
    ['qwen-3.8-27b', totalOnly, {}, undefined],
    ['qwen-3.8-27b', { ...complete, total_tokens: 1 }, {}, undefined],
    ['qwen-3.8-27b', { ...usage, prompt_tokens: Number.MAX_SAFE_INTEGER }, {}, undefined],
    ['qwen-3.8-27b', { ...complete, completion_tokens: -1 }, {}, undefined],
    ['dedicated', audio, rates, undefined],
    ['dedicated', { ...complete, prompt_tokens: 'unknown' }, rates, 0.001],
  ])('bills normalized usage for %s with %j at %j', async (model, usage, config, cost) => {
    reply(usage);
    const provider = createCerebrasProvider(`cerebras:${model}`);
    const result = await provider.callApi('hello', {
      prompt: { raw: 'hello', label: 'hello', config: { ...config, passthrough: undefined } },
      vars: {},
    });
    expect(result.output).toBe('answer');
    if (cost === undefined) {
      expect(result.cost).toBeUndefined();
    } else {
      expect(result.cost).toBeCloseTo(cost, 10);
    }
  });
});

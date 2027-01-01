import { afterEach, aroundEach, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { mockHttp } from '../mockHttp';
import { withCompletedCache } from '../openai/shared';

const send = mockHttp('HYPERBOLIC_');
aroundEach(withCompletedCache);
afterEach(() => vi.unstubAllEnvs());
const deepseek = 'deepseek-v4.1-flash';
const usage = { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 };
const choices = [{ message: { content: 'answer' }, finish_reason: 'stop' }];

function load(model: string, config: Record<string, unknown> = {}) {
  return loadApiProvider(`hyperbolic:${model}`, {
    env: { HYPERBOLIC_API_KEY: 'suite-key' },
    options: { env: { HYPERBOLIC_API_KEY: 'provider-key' }, config },
  });
}

it('rejects a missing chat model', async () => {
  await expect(load('')).rejects.toThrow('Model name is required');
});

it('serializes the selected model and redacts its inline credential', async () => {
  const provider = await load(deepseek, { apiKey: 'private-key', temperature: 0 });
  expect(provider.id()).toBe(`hyperbolic:${deepseek}`);
  const json = JSON.stringify(provider);
  expect(json).not.toContain('private-key');
  expect(JSON.parse(json)).toMatchObject({
    provider: 'hyperbolic',
    model: deepseek,
    config: { temperature: 0, apiBaseUrl: 'https://api.hyperbolic.ai/inference/v1' },
  });
});

const details = { reasoning: 100, acceptedPrediction: 50, rejectedPrediction: 25 };
const zero = { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 };

it.each([
  [deepseek, 42, undefined, 0.0009, details],
  ['glm-5.3-flash', 42, undefined, 0.0004, zero],
  ['kimi-k3', 42, undefined, 0.0105, undefined],
] as const)(
  'sends the supported token limit and charges the model rate for %s',
  async (model, limit, completionLimit, cost, counts) => {
    const completion_tokens_details = counts && {
      reasoning_tokens: counts.reasoning,
      accepted_prediction_tokens: counts.acceptedPrediction,
      rejected_prediction_tokens: counts.rejectedPrediction,
    };
    send.mockResolvedValueOnce(
      Response.json({ choices, usage: { ...usage, completion_tokens_details } }),
    );
    const provider = await load(model, { max_tokens: 20, max_completion_tokens: 10 });
    const result = await provider.callApi('explain', {
      prompt: {
        raw: 'explain',
        label: 'explain',
        config: { max_tokens: 42, max_completion_tokens: 84 },
      },
      vars: {},
    });
    expect(result.output).toBe('answer');
    expect(result.cost).toBeCloseTo(cost, 12);
    expect(result.tokenUsage).toMatchObject({ total: 1500, prompt: 1000, completion: 500 });
    expect(result.tokenUsage?.completionDetails).toEqual(counts);
    expect(result).not.toHaveProperty('raw');
    const [request] = send.mock.calls[0];
    expect(request.url).toBe('https://api.hyperbolic.ai/inference/v1/chat/completions');
    expect(request.headers.get('authorization')).toBe('Bearer provider-key');
    const body = await request.json();
    expect(body.model).toBe(model);
    expect(body.max_tokens).toBe(limit);
    expect(body.max_completion_tokens).toBe(completionLimit);
  },
);

it.each([
  [{}, 0.0009],
  [{ inputCost: -1, outputCost: 3 }, undefined],
  [{ cost: Number.MAX_VALUE }, undefined],
  [{ cost: 0.001 }, 1.5],
  [{ inputCost: 0.001, outputCost: 0.003 }, 2.5],
  [{ cost: 0.02, inputCost: 0, outputCost: 0.003 }, 1.5],
] as const)('prices DeepSeek with overrides %j', async (config, cost) => {
  send.mockResolvedValueOnce(Response.json({ choices, usage }));
  const result = await (await load(deepseek, config)).callApi('explain');
  expect(result.cost).toEqual(cost === undefined ? undefined : expect.closeTo(cost, 12));
});

it.each([
  ['unknown-model', usage],
  [deepseek, { completion_tokens: 500 }],
  [deepseek, { ...usage, prompt_tokens: -1 }],
  [deepseek, { ...usage, prompt_tokens_details: { cached_tokens: 1001 } }],
] as const)('returns the answer without a price for %s with usage %j', async (model, reported) => {
  send.mockResolvedValueOnce(Response.json({ choices, usage: reported }));
  const result = await (await load(model)).callApi('explain');
  expect(result.output).toBe('answer');
  expect(result.cost).toBeUndefined();
});

it('returns the transport error to the caller', async () => {
  send.mockRejectedValueOnce(new Error('backend unavailable'));
  const result = await (await load(deepseek, { maxRetries: 0 })).callApi('explain');
  expect(result.error).toContain('backend unavailable');
});

it('prices cache hits using the requested model and replays locally for free', async () => {
  send.mockResolvedValueOnce(
    Response.json({
      choices,
      usage: { ...usage, prompt_tokens_details: { cached_tokens: 400 } },
    }),
  );
  const provider = await load(deepseek, { passthrough: { model: 'glm-5.3-flash' } });
  expect((await provider.callApi('hello')).cost).toBeCloseTo(0.000352, 12);
  expect(await provider.callApi('hello')).toMatchObject({ cached: true, cost: 0 });
  expect(send).toHaveBeenCalledOnce();
});

it.each([
  [deepseek, undefined],
  ['private:model', 0.01],
] as const)(
  'preserves a custom base URL and uses only configured rates for %s',
  async (model, cost) => {
    send.mockResolvedValueOnce(Response.json({ choices, usage }));
    const provider = await load(model, {
      apiBaseUrl: 'https://custom.example/v1',
      cost,
      apiKey: 'custom-key',
    });
    expect((await provider.callApi('hello')).cost).toBe(cost === undefined ? undefined : 15);
    expect(send.mock.calls[0][0].url).toBe('https://custom.example/v1/chat/completions');
    expect(send.mock.calls[0][0].headers.get('authorization')).toBe('Bearer custom-key');
  },
);

it.each([
  { apiHost: 'custom.example' },
  { apiBaseUrl: 'https://custom.example/v1' },
  { apiBaseUrl: 'https://custom.example/v1', apiKeyEnvar: 'MISSING_KEY' },
  { apiKeyEnvar: 'MISSING_KEY' },
])('does not fall back to ambient credentials for %j', async (config) => {
  vi.stubEnv('OPENAI_API_KEY', 'openai-key');
  vi.stubEnv('HYPERBOLIC_API_KEY', 'hosted-key');
  vi.stubEnv('MISSING_KEY', undefined);
  const provider = await load(deepseek, config);
  await expect(provider.callApi('hello')).rejects.toThrow('API key is not set');
  expect(send).not.toHaveBeenCalled();
});

it('recognizes a canonical hosted URL with an explicit default port', async () => {
  send.mockResolvedValueOnce(Response.json({ choices, usage }));
  const provider = await load(deepseek, {
    apiBaseUrl: 'https://API.HYPERBOLIC.AI:443/inference/v1/',
  });
  expect((await provider.callApi('hello')).cost).toBeCloseTo(0.0009, 12);
  expect(send.mock.calls[0][0].headers.get('authorization')).toBe('Bearer provider-key');
});

it.each(['api.hyperbolic.xyz', 'api.hyperbolic.xyz.'])(
  'rejects retired %s before sending an explicit key',
  async (host) => {
    const provider = await load(deepseek, {
      apiBaseUrl: `https://${host}/v1`,
      apiKey: 'test',
    });
    await expect(provider.callApi('hello')).rejects.toThrow('retired');
    expect(send).not.toHaveBeenCalled();
  },
);
it('honors the default credential opt-out without suppressing explicitly named keys', async () => {
  const provider = await load(deepseek, { useDefaultApiKey: false });
  await expect(provider.callApi('hello')).rejects.toThrow('API key is not set');
  expect(send).not.toHaveBeenCalled();
  vi.stubEnv('CUSTOM_KEY', 'selected-key');
  send.mockResolvedValueOnce(Response.json({ choices, usage }));
  await (await load(deepseek, { useDefaultApiKey: false, apiKeyEnvar: 'CUSTOM_KEY' })).callApi(
    'hello',
  );
  expect(send.mock.calls[0][0].headers.get('authorization')).toBe('Bearer selected-key');
});

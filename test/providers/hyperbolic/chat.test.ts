import { aroundEach, expect, it } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import {
  calculateHyperbolicCost,
  HYPERBOLIC_CHAT_MODELS,
} from '../../../src/providers/hyperbolic/chat';
import { mockHttp } from '../mockHttp';
import { withCompletedCache } from '../openai/shared';

const send = mockHttp('HYPERBOLIC_');
aroundEach(withCompletedCache);
const deepseek = 'deepseek-ai/DeepSeek-R1';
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
    config: { temperature: 0, apiKeyEnvar: 'HYPERBOLIC_API_KEY' },
  });
});

const details = { reasoning: 100, acceptedPrediction: 50, rejectedPrediction: 25 };
const zero = { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 };

it('keeps mutable prices independent across model aliases', () => {
  const costs = HYPERBOLIC_CHAT_MODELS.map(({ cost }) => cost);
  expect(new Set(costs).size).toBe(costs.length);
});

it.each([
  [deepseek, undefined, 84, 0.00159, details],
  ['deepseek-ai/DeepSeek-R1-Zero', undefined, 84, 0.00159, zero],
  ['qwen/QwQ-32B', undefined, 84, 0.00045, undefined],
  ['qwen/QwQ-32B-Preview', undefined, 84, 0.00045, undefined],
  ['meta-llama/Llama-3.1-70B', 42, undefined, 0.00055, undefined],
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
    expect(request.url).toBe('https://api.hyperbolic.xyz/v1/chat/completions');
    expect(request.headers.get('authorization')).toBe('Bearer provider-key');
    const body = await request.json();
    expect(body.model).toBe(model);
    expect(body.max_tokens).toBe(limit);
    expect(body.max_completion_tokens).toBe(completionLimit);
  },
);

it.each([
  [{}, 0.00159],
  [{ cost: 0.001 }, 1.5],
  [{ inputCost: 0.001, outputCost: 0.003 }, 2.5],
  [{ cost: 0.02, inputCost: 0, outputCost: 0.003 }, 1.5],
] as const)('prices the alias DeepSeek-R1 with overrides %j', async (config, cost) => {
  send.mockResolvedValueOnce(Response.json({ choices, usage }));
  const provider = await load('DeepSeek-R1', config);
  expect((await provider.callApi('explain')).cost).toBeCloseTo(cost, 12);
  expect(await provider.callApi('explain')).toMatchObject({ cached: true, cost: 0 });
  expect(send).toHaveBeenCalledOnce();
});

it.each([
  ['unknown-model', usage],
  [deepseek, { completion_tokens: 500 }],
  [deepseek, { prompt_tokens: 1 }],
  [deepseek, { total_tokens: 1 }],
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

it.each([
  { prompt: 1000, completion: 0, cost: 0.0005 },
  { prompt: 0, completion: 500, cost: 0.00109 },
  { prompt: 0, completion: 0, cost: 0 },
])('bills zero-valued token categories (%j)', ({ prompt, completion, cost }) => {
  expect(calculateHyperbolicCost('deepseek-ai/DeepSeek-R1', {}, prompt, completion)).toBeCloseTo(
    cost,
    10,
  );
});

it.each([undefined, -1, 0.5, 1_000_000_001, Number.NaN, Infinity, -Infinity])(
  'rejects missing or invalid token counts (%s)',
  (tokens) => {
    expect(calculateHyperbolicCost('deepseek-ai/DeepSeek-R1', {}, tokens, 500)).toBeUndefined();
    expect(calculateHyperbolicCost('deepseek-ai/DeepSeek-R1', {}, 1000, tokens)).toBeUndefined();
  },
);

const gateway = 'https://gateway.example/v1';
const overrides = { apiKey: 'custom', apiBaseUrl: gateway, temperature: 0, cost: 0.001 };
it.each([
  overrides,
  { config: overrides },
  { apiKey: 'old', apiHost: 'old.example', temperature: 1, config: overrides },
  { ...overrides, config: { apiBaseUrl: '' } },
])('keeps endpoint aliases and credentials together (%#)', async (config) => {
  send.mockResolvedValueOnce(Response.json({ choices, usage }));
  const result = await (await load(deepseek, config)).callApi('explain');
  expect(result.cost).toBeCloseTo(1.5);
  const [request] = send.mock.calls[0];
  expect(request.url).toBe(gateway + '/chat/completions');
  expect(request.headers.get('authorization')).toBe('Bearer custom');
  expect(await request.json()).toMatchObject({ temperature: 0 });
});
it.each([
  { apiBaseUrl: gateway, config: { apiKey: 'private-key' } },
  { apiKey: 'private-key', config: { apiHost: 'gateway.example' } },
  { apiHost: 'gateway.example', config: { headers: { Authorization: 'private-key' } } },
])('rejects credentials split across endpoint layers (%#)', async (config) => {
  await expect(load(deepseek, config)).rejects.toThrow('same config layer');
});
it.each([
  { apiBaseUrl: '' },
  { config: { apiBaseUrl: '' } },
  { apiBaseUrl: '', config: { apiBaseUrl: '' } },
])('uses the vendor endpoint for empty URL overrides (%#)', async (config) => {
  send.mockResolvedValueOnce(Response.json({ choices, usage }));
  await (await load(deepseek, config)).callApi('explain');
  expect(send.mock.calls[0][0].url).toBe('https://api.hyperbolic.xyz/v1/chat/completions');
});

it.each([-1, Infinity, NaN, Number.MAX_VALUE])('omits invalid or overflowing price %s', (cost) => {
  expect(calculateHyperbolicCost('DeepSeek-R1', { cost }, 2, 1)).toBeUndefined();
});

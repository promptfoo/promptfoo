import { aroundEach, expect, it } from 'vitest';
import { loadApiProvider } from '../../src/providers';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';

const send = mockHttp('FIREWORKS_');
aroundEach(withCompletedCache);
const reply = { choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }] };

it.each([
  ['40', 30, 0.0001, 0.074],
  ['20', 40, 0.0001, 0.074],
  ['invalid', 0, 0.0001, 0.11],
  [undefined, 40, 0.0001, 0.074],
  [undefined, 40, undefined, 0.11],
] as const)(
  'bills a Fireworks cache header %s and count %s at read rate %s',
  async (header, cached, rate, expected) => {
    const provider = await loadApiProvider('fireworks:vendor/model:v2', {
      env: { FIREWORKS_API_KEY: 'fixture-key' },
      options: { config: { inputCost: 0.001, outputCost: 0.002, cacheReadInputCost: rate } },
    });
    const usage = {
      prompt_tokens: 100,
      completion_tokens: 5,
      total_tokens: 105,
      prompt_tokens_details: { cached_tokens: cached },
    };
    send.mockResolvedValueOnce(
      Response.json(
        { ...reply, usage },
        {
          headers: header ? { 'Fireworks-Cached-Prompt-Tokens': header } : {},
        },
      ),
    );
    expect((await provider.callApi('Hello')).cost).toBeCloseTo(expected, 10);
  },
);

it('preserves the known price of a routed model and bills zero for its local replay', async () => {
  const provider = await loadApiProvider('fireworks:gpt-4o-mini', {
    env: { FIREWORKS_API_KEY: 'fixture-key' },
  });
  send.mockResolvedValueOnce(
    Response.json({
      ...reply,
      usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
    }),
  );
  const fresh = await provider.callApi('Hello');
  expect(fresh.cost).toBeCloseTo(0.00045, 10);
  expect(await provider.callApi('Hello')).toMatchObject({
    cached: true,
    output: 'answer',
    cost: 0,
    tokenUsage: { cached: 1500 },
  });
  expect(send).toHaveBeenCalledOnce();
});

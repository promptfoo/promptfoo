import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { AnthropicMessagesProvider } from '../../src/providers/anthropic/messages';
import { calculateAnthropicCost } from '../../src/providers/anthropic/util';
import { calculateAzureCost } from '../../src/providers/azure/util';
import { mockProcessEnv } from '../util/utils';

import type { AnthropicMessageOptions } from '../../src/providers/anthropic/types';

const opus = 'claude-opus-5-5';
const tokens = { input_tokens: 1_000_000, output_tokens: 1_000_000 };

async function priceMessage(model: string, response: object, config: AnthropicMessageOptions = {}) {
  onTestFinished(mockProcessEnv({}, { clearPrefixes: ['ANTHROPIC_', 'CLAUDE_', 'AZURE_'] }));
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      id: 'msg_billing',
      type: 'message',
      role: 'assistant',
      model,
      stop_reason: 'end_turn',
      stop_sequence: null,
      content: [{ type: 'text', text: 'OK' }],
      usage: tokens,
      ...response,
    }),
  );
  onTestFinished(() => fetch.mockRestore());
  const provider = new AnthropicMessagesProvider(model, { config: { apiKey: 'test', ...config } });
  const result = await withCacheEnabled(false, () => provider.callApi('Hello'));
  expect(fetch).toHaveBeenCalledTimes(1);
  const body = await new Request(...fetch.mock.calls[0]).json();
  return { body, cost: result.cost };
}

describe('Claude Messages billing', () => {
  it.each([
    ['standard', 24.03],
    ['fast', 48.03],
  ] as const)('prices web searches separately at reported speed %s', async (speed, expected) => {
    const { body, cost } = await priceMessage(
      opus,
      {
        usage: {
          ...tokens,
          speed,
          server_tool_use: { web_search_requests: 3, web_fetch_requests: 2 },
        },
      },
      { extra_body: { speed: 'fast' } },
    );

    expect(body).toMatchObject({ model: opus, speed: 'fast' });
    expect(cost).toBeCloseTo(expected, 10);
  });

  it('prices a Foundry fast deployment at fast mode rates and sends its own ID', async () => {
    const model = 'claude-opus-5-5-fast';
    const { body, cost } = await priceMessage(model, {});
    expect(body.model).toBe(model);
    expect(cost).toBeCloseTo(48, 10);
  });

  it('bills completed web searches on an otherwise unbilled refusal', async () => {
    const { cost } = await priceMessage(opus, {
      content: [],
      stop_reason: 'refusal',
      stop_details: { type: 'refusal', category: 'cyber', explanation: null },
      usage: {
        input_tokens: 1000,
        output_tokens: 0,
        server_tool_use: { web_search_requests: 1 },
      },
    });

    expect(cost).toBeCloseTo(0.01, 10);
  });
});

describe('Claude fast mode rates', () => {
  it.each([
    ['claude-fable-5-2', 48, 96],
    ['claude-mythos-5-2', 48, 96],
    ['claude-opus-5-5', 24, 48],
    ['claude-opus-5', 30, 60],
  ] as const)('bills %s at its reported speed', (model, standard, fast) => {
    const cost = (speed: string) =>
      calculateAnthropicCost(model, {}, 1e6, 1e6, 0, 0, 0, null, speed);
    expect(cost('fast')).toBeCloseTo(fast, 10);
    expect(cost('standard')).toBeCloseTo(standard, 10);
  });

  it('applies cache and US-only multipliers to fast mode rates', () => {
    expect(
      calculateAnthropicCost('claude-opus-5-5', {}, 1e6, 1e6, 1e6, 0, 0, 'us', 'fast'),
    ).toBeCloseTo((8 + 0.4 + 40) * 1.1, 10);
  });

  it.each([
    [{ inputCost: 6e-6 }, 6 + 40, 0.3],
    [{ outputCost: 30e-6 }, 8 + 30, 0.4],
    [{ inputCost: 0, outputCost: 30e-6 }, 30, 0],
    [{ cost: 1e-6 }, 2, 0],
  ] as const)('preserves only the overridden rates in %j', (config, base, cache) => {
    const cost = (reads: number) =>
      calculateAnthropicCost('claude-opus-5-5', config, 1e6, 1e6, reads, 0, 0, null, 'fast');
    expect(cost(0)).toBeCloseTo(base, 10);
    expect(cost(1e6)).toBeCloseTo(base + cache, 10);
  });

  it('keeps the US-only premium on the rate an override leaves to the model', () => {
    const cost = (config: object) =>
      calculateAnthropicCost('claude-opus-5-5', config, 1e6, 1e6, 0, 0, 0, 'us', 'fast');
    expect(cost({ inputCost: 6e-6 })).toBeCloseTo(6 + 40 * 1.1, 10);
    expect(cost({ outputCost: 30e-6 })).toBeCloseTo(8 * 1.1 + 30, 10);
    expect(cost({ cost: 1e-6 })).toBeCloseTo(2, 10);
  });

  it.each([
    ['claude-opus-5-5-fast', 48],
    ['claude-fable-5-2-fast', 96],
    ['claude-mythos-5-2-fast', 96],
  ] as const)('prices the Foundry deployment %s at fast mode rates', (model, fast) => {
    const cost = (speed?: string) =>
      calculateAnthropicCost(model, {}, 1e6, 1e6, 0, 0, 0, null, speed);
    expect(cost()).toBeCloseTo(fast, 10);
    expect(cost('fast')).toBeCloseTo(fast, 10);
    // A reported speed wins over the deployment name.
    expect(cost('standard')).toBeCloseTo(fast / 2, 10);
  });
});

it('prices claude-haiku-5-5 on both Azure rate cards, switching above 100K prompt tokens', () => {
  // 500 uncached * $0.10 + 500 cached * $0.01 + 500 output * $0.50, per 1e6
  expect(calculateAzureCost('claude-haiku-5-5', {}, 1000, 500, 500)).toBeCloseTo(0.000305, 10);
  expect(calculateAzureCost('claude-haiku-5-5', {}, 100_000, 500, 50_000)).toBeCloseTo(0.00575, 10);
  // 100,001 prompt tokens, 50K cached: 50,001 * $0.50 + 50,000 * $0.05 + 500 * $2.50, per 1e6
  expect(calculateAzureCost('claude-haiku-5-5', {}, 100_001, 500, 50_000)).toBeCloseTo(
    0.0287505,
    10,
  );
});

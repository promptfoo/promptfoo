import { describe, expect, it } from 'vitest';
import { AZURE_MODELS } from '../../../src/providers/azure/defaults';
import { calculateAzureCost } from '../../../src/providers/azure/util';

// Catalog rates are in USD per million tokens. Isolate each meter so errors
// in different rates cannot cancel out in a combined bill.
function expectRate(cost: number | undefined, rate: number, tokens = 1000) {
  expect(cost).toBeCloseTo((tokens * rate) / 1e6, 12);
}

const priority = { passthrough: { service_tier: 'priority' } };

describe('calculateAzureCost', () => {
  it('uses the canonical model id for rates and cache discounts regardless of casing', () => {
    expect(calculateAzureCost('deepseek-r1', {}, 1000, 500)).toBeCloseTo(
      (1000 * 0.55 + 500 * 2.19) / 1e6,
      12,
    );
    for (const model of ['gpt-4o', 'GPT-4O']) {
      expect(calculateAzureCost(model, {}, 1000, 500, 1000)).toBeCloseTo(
        (1000 * 1.25 + 500 * 10) / 1e6,
        12,
      );
    }
  });

  it.each([
    ['AI21-Jamba-1.5-Large', 0.2, 0.8],
    ['Cohere-command-a-plus-05-2026', 0.8, 3.2],
    ['Cohere-command-r', 0.15, 0.6],
    ['DeepSeek-R1', 0.55, 2.19],
    ['DeepSeek-V3.2', 0.58, 1.68],
    ['DeepSeek-V4-Pro', 1.74, 3.48],
    ['Kimi-K2-Thinking', 0.6, 2.5],
    ['Kimi-K2.6', 0.95, 4],
    ['Llama-3.3-70B-Instruct', 0.37, 0.37],
    ['MAI-DS-R1', 0.55, 2.19],
    ['MAI-Image-2.5', 5, 33],
    ['Mistral-Large-3', 0.5, 1.5],
    ['Phi-3-medium-4k-instruct', 0.17, 0.68],
    ['Phi-3-mini-4k-instruct', 0.13, 0.52],
    ['Phi-3.5-MoE-instruct', 0.16, 0.64],
    ['Phi-3.5-mini-instruct', 0.13, 0.52],
    ['Phi-3.5-vision-instruct', 0.13, 0.52],
    ['Phi-3-medium-128k-instruct', 0.17, 0.68],
    ['Phi-3-small-128k-instruct', 0.15, 0.6],
    ['Phi-3-mini-128k-instruct', 0.13, 0.52],
    ['Phi-4', 0.07, 0.14],
    ['Phi-4-multimodal-instruct', 0.08, 0.32],
    ['claude-fable-5', 10, 50],
    ['claude-fable-5-1', 10, 50, 0.25],
    ['claude-haiku-4-5', 1, 5],
    ['claude-haiku-4-5-20251001', 1, 5],
    ['claude-mythos-5', 10, 50, 1],
    ['claude-fable-5-2', 8, 40, 0.2],
    ['claude-mythos-5-2', 8, 40, 0.2],
    ['claude-mythos-5-1', 10, 50, 0.25],
    ['claude-mythos-preview', 25, 125, 2.5],
    ['claude-opus-4-6-20260205', 5, 25, 0.5],
    ['claude-opus-4-7', 5, 25],
    ['claude-opus-5-6', 4, 20, 0.2],
    ['claude-sonnet-5-6', 2, 10, 0.1],
    ['claude-opus-5-5', 4, 20, 0.2],
    ['claude-sonnet-5', 2, 10, 0.2],
    ['claude-sonnet-5-5', 2, 10],
    ['gpt-4', 30, 60],
    ['gpt-4.1', 2, 8, 0.5],
    ['gpt-4.1-mini', 0.4, 1.6, 0.1],
    ['gpt-4.1-nano', 0.1, 0.4, 0.025],
    ['gpt-4o', 2.5, 10, 1.25],
    ['gpt-4o-mini-transcribe', 1.25, 5],
    ['gpt-4o-mini-tts', 0.6, 12],
    ['gpt-4o-mini-tts-2025-03-20', 0.6, 12],
    ['gpt-5', 1.25, 10, 0.125],
    ['gpt-5-chat', 1.25, 10],
    ['gpt-5-chat-2025-08-07', 1.25, 10, 0.125],
    ['gpt-5-chat-2025-10-03', 1.25, 10, 0.125],
    ['gpt-5-codex', 1.25, 10],
    ['gpt-5-codex-2025-09-15', 1.25, 10, 0.125],
    ['gpt-5-mini', 0.25, 2],
    ['gpt-5-nano', 0.05, 0.4],
    ['gpt-5-pro', 15, 120],
    ['gpt-5.1', 1.25, 10],
    ['gpt-5.1-chat', 1.25, 10],
    ['gpt-5.1-codex', 1.25, 10],
    ['gpt-5.1-codex-max', 1.25, 10],
    ['gpt-5.1-codex-mini', 0.25, 2],
    ['gpt-5.1-codex-mini-2025-11-13', 0.25, 2, 0.025],
    ['gpt-5.2', 1.75, 14],
    ['gpt-5.2-2025-12-11', 1.75, 14, 0.175],
    ['gpt-5.2-chat-2026-02-10', 1.75, 14, 0.175],
    ['gpt-5.2-codex-2026-01-14', 1.75, 14, 0.175],
    ['gpt-5.3-chat-2026-03-03', 1.75, 14, 0.175],
    ['gpt-5.3-codex-2026-02-24', 1.75, 14, 0.175],
    ['gpt-5.4-mini', 0.75, 4.5],
    ['gpt-5.4-nano', 0.2, 1.25],
    ['gpt-chat-latest', 5, 30, 0.5],
    ['gpt-chat-latest-2026-05-05', 5, 30, 0.5],
    ['gpt-chat-latest-2026-05-28', 5, 30, 0.5],
    ['gpt-chat-latest-2026-06-24', 5, 30, 0.5],
    ['gpt-chat-latest-2026-08-06', 5, 30, 0.5],
    ['gpt-oss-120b', 0.15, 0.6],
    ['grok-3-mini', 0.25, 1.27],
    ['grok-4', 3, 15],
    ['grok-4-1-fast-reasoning', 0.2, 0.5],
    ['grok-4-fast-non-reasoning', 0.2, 0.5],
    ['grok-4-fast-reasoning', 0.2, 0.5],
    ['grok-4.3', 1.25, 2.5],
    ['grok-code-fast-1', 0.2, 1.5],
    ['mistral-medium-3-5', 1.5, 7.5],
    ['o3', 2, 8],
    ['o3-mini', 1.1, 4.4, 0.55],
    ['o4-mini', 1.1, 4.4, 0.275],
  ] as const)('prices text tokens for %s', (id, input, output, cached?: number) => {
    expectRate(calculateAzureCost(id, {}, 1000, 0), input);
    expectRate(calculateAzureCost(id, {}, 0, 1000), output);
    if (cached !== undefined) {
      expectRate(calculateAzureCost(id, {}, 1000, 0, 1000), cached);
    }
  });

  it.each([
    ['gpt-5.4', 'default', [2.5, 0.25, 15], [5, 0.5, 22.5]],
    ['gpt-5.4-pro', 'default', [30, 3, 180], [60, 6, 270]],
    ['gpt-5.5', 'default', [5, 0.5, 30], [10, 1, 45]],
    ['gpt-5.5-2026-04-24', 'default', [5, 0.5, 30], [10, 1, 45]],
    ['gpt-5.6', 'default', [5, 0.5, 30], [10, 1, 45]],
    ['gpt-5.6-sol', 'default', [5, 0.5, 30], [10, 1, 45]],
    ['gpt-5.6-terra', 'default', [2.5, 0.25, 15], [5, 0.5, 22.5]],
    ['gpt-5.6-luna', 'default', [1, 0.1, 6], [2, 0.2, 9]],
    ['gpt-5.5', 'priority', [12.5, 1.25, 75], [20, 2, 90]],
    ['gpt-5.5-2026-04-24', 'priority', [12.5, 1.25, 75], [20, 2, 90]],
  ] as const)(
    'prices %s at the %s tier on either side of the 272k prompt threshold',
    (id, tier, short, long) => {
      const config = { passthrough: { service_tier: tier } };
      for (const [prompt, [input, cached, output]] of [
        [272_000, short],
        [272_001, long],
      ] as const) {
        expectRate(calculateAzureCost(id, config, prompt, 0), input, prompt);
        const cachedInputBill = calculateAzureCost(id, config, prompt, 0, prompt);
        expectRate(cachedInputBill, cached, prompt);
        // Keep the prompt fixed to isolate the output rate at this context length.
        const withOutput = calculateAzureCost(id, config, prompt, 1000, prompt);
        expectRate(withOutput! - cachedInputBill!, output);
      }
    },
  );

  it.each([
    ['gpt-5.1-codex-mini-2025-11-13', 0.0042975],
    ['gpt-5.2-chat-2025-12-11', 0.033425],
    ['gpt-5.2-chat-2026-02-10', 0.033425],
    ['gpt-5.3-chat-2026-03-03', 0.033425],
    ['gpt-5.6-sol', 0.0755],
    ['gpt-5.6-terra', 0.03775],
    ['gpt-5.6-luna', 0.0151],
  ] as const)('prices a short priority request with a partial cache read for %s', (id, bill) => {
    expect(calculateAzureCost(id, priority, 2000, 1000, 500)).toBeCloseTo(bill, 12);
  });

  it.each([
    ['gpt-5.6', 5.51202],
    ['gpt-5.6-sol', 5.51202],
    ['gpt-5.6-terra', 2.75601],
    ['gpt-5.6-luna', 1.102404],
    // These deployments carry no priority surcharge.
    ['gpt-5.4-pro', 16.53606],
    ['gpt-5.4-pro-2026-03-05', 16.53606],
    ['gpt-5.4-mini', 0.20782575],
    ['gpt-5.4-mini-2026-03-17', 0.20782575],
    ['gpt-5.4-nano', 0.0554702],
    ['gpt-5.4-nano-2026-03-17', 0.0554702],
  ] as const)('prices a long priority request with a partial cache read for %s', (id, bill) => {
    expect(calculateAzureCost(id, priority, 272_001, 1000, 1000)).toBeCloseTo(bill, 12);
  });

  it.each([
    ['gpt-realtime', 4, 16, 32, 64],
    ['gpt-realtime-2025-08-28', 4, 16, 32, 64],
    ['gpt-realtime-1.5', 4, 16, 32, 64],
    ['gpt-realtime-1.5-2026-02-23', 4, 16, 32, 64],
    ['gpt-realtime-mini', 0.6, 2.4, 10, 20],
    ['gpt-realtime-mini-2025-10-06', 0.6, 2.4, 10, 20],
    ['gpt-audio', 2.5, 10, 32, 64],
    ['gpt-audio-2025-08-28', 2.5, 10, 32, 64],
    ['gpt-audio-1.5', 2.5, 10, 32, 64],
    ['gpt-audio-1.5-2026-02-23', 2.5, 10, 32, 64],
    ['gpt-audio-mini', 0.6, 2.4, 10, 20],
    ['gpt-audio-mini-2025-10-06', 0.6, 2.4, 10, 20],
    ['gpt-4o-realtime-preview', 5, 20, 40, 80],
    ['gpt-4o-realtime-preview-2024-10-01', 5, 20, 100, 200],
    ['gpt-4o-realtime-preview-2024-12-17', 5, 20, 40, 80],
    ['gpt-4o-realtime-preview-2025-06-03', 5, 20, 40, 80],
    ['gpt-4o-mini-realtime-preview', 0.6, 2.4, 10, 20],
    ['gpt-4o-mini-realtime-preview-2024-12-17', 0.6, 2.4, 10, 20],
    ['gpt-4o-audio-preview', 2.5, 10, 40, 80],
    ['gpt-4o-audio-preview-2024-12-17', 2.5, 10, 40, 80],
    ['gpt-4o-mini-audio-preview', 0.15, 0.6, 10, 20],
    ['gpt-4o-mini-audio-preview-2024-12-17', 0.15, 0.6, 10, 20],
  ] as const)('prices audio and text for %s', (id, input, output, audioInput, audioOutput) => {
    expectRate(calculateAzureCost(id, {}, 1000, 0), input);
    expectRate(calculateAzureCost(id, {}, 0, 1000), output);
    expectRate(calculateAzureCost(id, {}, 1000, 0, 0, 1000), audioInput);
    expectRate(calculateAzureCost(id, {}, 0, 1000, 0, 0, 1000), audioOutput);
  });

  it('prices Phi-4 audio input', () => {
    expectRate(calculateAzureCost('Phi-4-multimodal-instruct', {}, 1000, 0, 0, 1000), 4);
  });

  it.each(['gpt-4o-mini-tts', 'gpt-4o-mini-tts-2025-03-20'])('prices audio output for %s', (id) => {
    expectRate(calculateAzureCost(id, {}, 0, 1000, 0, 0, 1000), 12);
  });

  it.each([
    ['gpt-image-1', 5, 40, 10, 1.25, 40],
    ['gpt-image-1-mini', 2, 8, 2.5, 0.2, 8],
    ['gpt-image-1.5', 5, 32, 8, 1.25, 32],
    ['gpt-image-2', 5, 10, 8, 1.25, 30],
    ['gpt-image-2-2026-04-21', 5, 10, 8, 1.25, 30],
  ] as const)(
    'prices text and image tokens for %s',
    (id, input, output, imageInput, cachedImage, imageOutput) => {
      expectRate(calculateAzureCost(id, {}, 1000, 0), input);
      expectRate(calculateAzureCost(id, {}, 0, 1000), output);
      expectRate(calculateAzureCost(id, {}, 1000, 0, 0, 0, 0, 1000), imageInput);
      expectRate(calculateAzureCost(id, {}, 1000, 0, 1000, 0, 0, 1000, 0, 1000), cachedImage);
      expectRate(calculateAzureCost(id, {}, 0, 1000, 0, 0, 0, 0, 0, 0, 1000), imageOutput);
    },
  );

  it.each([
    ['gpt-realtime-mini', 0.06, 0.3, 0.8, 0.08],
    ['gpt-realtime-mini-2025-10-06', 0.06, 0.3, 0.8, 0.08],
    ['gpt-realtime', 0.4, 0.4, 5, 0.5],
    ['gpt-realtime-1.5', 0.4, 0.4, 5, 0.5],
    ['gpt-realtime-1.5-2026-02-23', 0.4, 0.4, 5, 0.5],
  ] as const)(
    'prices image input and each cached modality for %s',
    (id, cachedText, cachedAudio, imageInput, cachedImage) => {
      expectRate(calculateAzureCost(id, {}, 1000, 0, 1000), cachedText);
      expectRate(calculateAzureCost(id, {}, 1000, 0, 1000, 1000), cachedAudio);
      expectRate(calculateAzureCost(id, {}, 1000, 0, 0, 0, 0, 1000), imageInput);
      expectRate(calculateAzureCost(id, {}, 1000, 0, 1000, 0, 0, 1000), cachedImage);
    },
  );

  it('uses the higher cached-audio rate for the 2024 realtime snapshot', () => {
    expectRate(
      calculateAzureCost('gpt-4o-realtime-preview-2024-10-01', {}, 1000, 0, 1000, 1000),
      20,
    );
  });

  it('assigns cache reads to text first when the modality breakdown is absent', () => {
    const id = 'gpt-realtime-mini-2025-10-06';
    expect(calculateAzureCost(id, {}, 1000, 0, 500, 800)).toBeCloseTo(0.005102, 12);
    expect(calculateAzureCost(id, {}, 1000, 0, 500, 0, 0, 800)).toBeCloseTo(0.000436, 12);
    expect(calculateAzureCost(id, {}, 1000, 0, 500, 800, 0, 0, 500)).toBeCloseTo(0.00327, 12);
  });

  it('clamps invalid cached and audio token counts to the reported totals', () => {
    expect(
      calculateAzureCost('gpt-audio-1.5-2026-02-23', {}, 1_000, 500, -10, 2_000, 1_000),
    ).toBeCloseTo(0.064, 12);
  });

  it('prices embedding input', () => {
    expectRate(calculateAzureCost('text-embedding-3-large', {}, 1000, 0), 0.13);
  });

  it('prices claude-sonnet-5-5 at Anthropic rates with $0.10 cache reads', () => {
    // 500 uncached * $2 + 500 cached * $0.10 + 500 output * $10, per 1e6
    expect(calculateAzureCost('claude-sonnet-5-5', {}, 1000, 500, 500)).toBeCloseTo(0.00605, 8);
  });

  it('prices claude-haiku-5-5 on both rate cards, switching above 100K prompt tokens', () => {
    // 500 uncached * $0.10 + 500 cached * $0.01 + 500 output * $0.50, per 1e6
    expect(calculateAzureCost('claude-haiku-5-5', {}, 1000, 500, 500)).toBeCloseTo(0.000305, 10);
    expect(calculateAzureCost('claude-haiku-5-5', {}, 100_000, 500, 50_000)).toBeCloseTo(
      0.00575,
      10,
    );
    // 100,001 prompt tokens, 50K cached: 50,001 * $0.50 + 50,000 * $0.05 + 500 * $2.50, per 1e6
    expect(calculateAzureCost('claude-haiku-5-5', {}, 100_001, 500, 50_000)).toBeCloseTo(
      0.0287505,
      10,
    );
  });

  it.each([
    'gpt-5.5-2026-04-23',
    'gpt-5.5-pro',
    'gpt-5.5-pro-2026-04-23',
    'gpt-5.2-pro',
    'gpt-5.2-pro-2025-12-11',
    'gpt-5-chat-latest',
  ])('does not price unpublished Azure model id %s', (id) => {
    expect(calculateAzureCost(id, {}, 100, 50)).toBeUndefined();
  });

  it('distinguishes zero usage from missing or invalid usage', () => {
    expect(calculateAzureCost('gpt-4', {}, 0, 0)).toBe(0);
    for (const invalid of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(calculateAzureCost('gpt-4', {}, invalid, 100)).toBeUndefined();
      expect(calculateAzureCost('gpt-4', {}, 100, invalid)).toBeUndefined();
    }
  });

  it('prices every catalog id without shadowing another entry', () => {
    const ids = new Set<string>();
    for (const { id } of AZURE_MODELS) {
      expect(ids.has(id), id).toBe(false);
      ids.add(id);
      const cost = calculateAzureCost(id, {}, 1000, 1000);
      expect(cost, id).toBeGreaterThan(0);
      expect(cost, id).toBeLessThan(Infinity);
    }
  });
});

it.each(['gpt-6.3-astra', 'GPT-6.3-Astra', 'gpt-6.2-astra', 'gpt-6.2-sol-2026-11-17'])(
  'uses only explicitly configured per-token rates for %s',
  (model) => {
    expect(calculateAzureCost(model, {}, 100, 50)).toBeUndefined();
    expect(calculateAzureCost(model, { inputCost: 0.01 }, 100, 50)).toBeUndefined();
    expect(calculateAzureCost(model, { outputCost: 0.02 }, 100, 50)).toBeUndefined();
    expect(calculateAzureCost(model, { inputCost: 0.01 }, 100, 0)).toBe(1);
    expect(calculateAzureCost(model, { cost: 0 }, 100, 50)).toBe(0);
    expect(calculateAzureCost(model, { cost: 1, inputCost: 0.01 }, 100, 50, 25)).toBe(51);
    expect(calculateAzureCost(model, { inputCost: 0.01, outputCost: 0.02 }, 100, 50)).toBe(2);
  },
);

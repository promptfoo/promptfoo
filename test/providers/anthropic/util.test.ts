import { aroundEach, describe, expect, it } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import {
  ANTHROPIC_MODELS,
  calculateAnthropicCost,
  claudeThinkingConsumesTokens,
  getClaudeModelWarningName,
  getRefusalDetails,
  getTokenUsage,
  isAlwaysOnAdaptiveThinkingClaudeModel,
  isClaudeHaiku55Model,
  isClaudeRegionalPremiumModel,
  isForcedToolChoiceUnsupportedClaudeModel,
  isSamplingParamsDeprecatedClaudeModel,
  isThinkingOnByDefaultClaudeModel,
  normalizeClaudeThinkingConfig,
  parseMessages,
  resolveClaudeSamplingParams,
} from '../../../src/providers/anthropic/util';
import { getModelPricing } from '../../../src/providers/pricing';
import { mockHttp } from '../mockHttp';
import { withCompletedCache } from '../openai/shared';
import { textResponse } from './wireMessage';

describe('Anthropic utilities', () => {
  describe('calculateAnthropicCost', () => {
    it('keeps a separate cost object for every model in the catalog', () => {
      const costs = ANTHROPIC_MODELS.map((model) => model.cost);
      expect(new Set(costs).size).toBe(costs.length);
    });

    it.each([
      ['claude-3-5-haiku-20241022', 0.8, 4, 1],
      ['claude-sonnet-4-0', 3, 15, 1],
      ['claude-sonnet-4-5', 3, 15, 1.1],
      ['claude-3-5-sonnet-20241022', 3, 15, 1],
      ['claude-3-7-sonnet-20250219', 3, 15, 1],
      ['claude-opus-4-20250514', 15, 75, 1],
      ['claude-opus-4-1-20250805', 15, 75, 1],
      ['claude-sonnet-4-20250514', 3, 15, 1],
      ['claude-sonnet-4-5-20250929', 3, 15, 1.1],
      ['claude-sonnet-4-5-latest', 3, 15, 1.1], // Routed by Vertex.
      ['claude-haiku-4-5-20251001', 1, 5, 1.1],
      ['claude-haiku-4-5', 1, 5, 1.1],
      ['claude-opus-4-5-20251101', 5, 25, 1.1],
      ['claude-opus-4-5', 5, 25, 1.1],
      ['claude-sonnet-4-6', 3, 15, 1.1],
      ['claude-opus-4-6', 5, 25, 1.1],
      ['claude-opus-4-7', 5, 25, 1.1],
      ['claude-opus-4-8', 5, 25, 1.1],
      ['claude-opus-5', 5, 25, 1.1],
      ['claude-sonnet-5', 2, 10, 1.1],
      ['claude-opus-5-5', 4, 20, 1.1],
      ['claude-opus-5-6', 4, 20, 1.1],
      ['claude-sonnet-5-5', 2, 10, 1.1],
      ['claude-sonnet-5-6', 2, 10, 1.1],
      ['claude-fable-5', 10, 50, 1.1],
      ['claude-mythos-5', 10, 50, 1.1],
      ['claude-fable-5-1', 10, 50, 1.1],
      ['claude-mythos-5-1', 10, 50, 1.1],
      ['claude-fable-5-2', 8, 40, 1.1],
      ['claude-mythos-5-2', 8, 40, 1.1],
      ['claude-mythos-preview', 25, 125, 1],
    ] as const)(
      'estimates long requests to %s at its published and regional rates',
      (model, input, output, premium) => {
        const pricing = getModelPricing('anthropic', model)!;
        expect(pricing.input).toBeCloseTo(input / 1e6, 12);
        expect(pricing.output).toBeCloseTo(output / 1e6, 12);
        pricing.input = 0;
        const total = 0.3 * input + 0.02 * output;
        const bill = (id: string) => calculateAnthropicCost(id, {}, 300_000, 20_000);
        expect(bill(model)).toBeCloseTo(total, 10);
        expect(bill('global.anthropic.' + model)).toBeCloseTo(total, 10);
        expect(bill('us.anthropic.' + model)).toBeCloseTo(total * premium, 10);
      },
    );

    // 150k uncached + 60k reads + 10k short writes crosses 200k effective input tokens.
    it.each([
      ['claude-3-5-sonnet-20241022', 0.6555],
      ['claude-sonnet-4-5-20250929', 0.6555],
      ['claude-opus-4-7', 1.0925],
      ['claude-mythos-preview', 5.4625],
    ] as const)('applies standard cache rates to %s', (model, cost) => {
      expect(calculateAnthropicCost(model, {}, 150_000, 10_000, 60_000, 10_000)).toBeCloseTo(
        cost,
        10,
      );
    });

    it.each([
      ['claude-fable-5', 0.03645], // 0.1x cache reads
      ['claude-mythos-5', 0.03645],
      ['claude-fable-5-1', 0.0363], // 0.025x
      ['claude-mythos-5-1', 0.0363],
      ['claude-opus-5-5', 0.01454], // 0.05x
      ['claude-opus-5-6', 0.01454], // 0.05x
      ['claude-sonnet-5-5', 0.00727], // 0.05x
      ['claude-sonnet-5-6', 0.00727], // 0.05x
      ['claude-fable-5-2', 0.02904], // 0.025x
      ['claude-mythos-5-2', 0.02904],
    ] as const)(
      'prices cache reads and writes at published %s rates, with the regional premium on Bedrock',
      (model, cost) => {
        const price = (id: string) => calculateAnthropicCost(id, {}, 1000, 500, 200, 100);
        expect(price(model)).toBeCloseTo(cost, 10);
        expect(price('global.anthropic.' + model)).toBeCloseTo(cost, 10);
        for (const prefix of ['', 'us.', 'eu.', 'jp.', 'au.']) {
          const id = prefix + 'anthropic.' + model;
          expect(price(id), id).toBeCloseTo(cost * 1.1, 10);
        }
      },
    );

    it.each(['claude-fable-5-2', 'claude-mythos-5-2'])(
      'prices full-context requests, US inference and hour-long writes for %s',
      (model) => {
        expect(calculateAnthropicCost(model, {}, 900_000, 10_000)).toBeCloseTo(7.6, 10);
        expect(calculateAnthropicCost(model, {}, 0, 0, 0, 100, 100)).toBeCloseTo(0.0016, 10);
        const us = { extra_body: { inference_geo: 'us' } };
        expect(calculateAnthropicCost(model, us, 1000, 500)).toBeCloseTo(0.0308, 10);
        expect(calculateAnthropicCost('us.anthropic.' + model, {}, 1000, 500)).toBeCloseTo(
          0.0308,
          10,
        );
        expect(calculateAnthropicCost('global.anthropic.' + model, {}, 1000, 500)).toBeCloseTo(
          0.028,
          10,
        );
        expect(calculateAnthropicCost(model, {}, 1000, 500)).toBeCloseTo(0.028, 10);
        expect(calculateAnthropicCost(model + '-latest', {}, 1000, 500)).toBeUndefined();
      },
    );

    it.each(['claude-fable-5-1', 'claude-mythos-5-1'])(
      'prices full-context requests and applies the 0.025x cache rate to custom prices for %s',
      (model) => {
        expect(calculateAnthropicCost(model, {}, 900_000, 10_000)).toBeCloseTo(9.5, 8);
        const config = { inputCost: 20 / 1e6, outputCost: 100 / 1e6 };
        expect(calculateAnthropicCost(model, config, 1000, 500, 200, 100)).toBeCloseTo(0.0726, 8);
      },
    );

    it.each(['anthropic.claude-fable-5', 'anthropic.claude-mythos-5'])(
      'uses custom rates without a Bedrock premium for %s',
      (model) => {
        const split = { inputCost: 1 / 1e6, outputCost: 2 / 1e6 };
        expect(calculateAnthropicCost(model, { cost: 20 / 1e6 }, 1000, 500)).toBeCloseTo(0.03, 10);
        expect(calculateAnthropicCost(model, split, 1000, 500)).toBeCloseTo(0.002, 10);
      },
    );

    it.each([
      { geo: 'global', config: {}, actual: undefined, cost: 46.75 },
      {
        geo: 'US in request',
        config: { extra_body: { inference_geo: 'us' } },
        actual: undefined,
        cost: 51.425,
      },
      { geo: 'US by workspace default', config: {}, actual: 'us', cost: 51.425 },
    ])('prices mixed 5-minute and 1-hour cache writes ($geo)', ({ config, actual, cost }) => {
      // $5 input + $0.50 read + $6.25 5m write + $10 1h write + $25 output, plus 10% in the US.
      const million = 1_000_000;
      expect(
        calculateAnthropicCost(
          'claude-opus-4-8',
          config,
          million,
          million,
          million,
          2 * million,
          million,
          actual,
        ),
      ).toBeCloseTo(cost, 10);
    });

    // The Models API returned 404 for these names. Azure prices dated deployment IDs separately.
    it.each([
      'claude-fable-5-1-latest',
      'claude-fable-5-1-20260901',
      'claude-mythos-5-1-latest',
      'claude-mythos-5-1-20260901',
      'claude-3-7-sonnet-latest',
      'claude-opus-4-8-latest',
      'claude-opus-4-7-latest',
      'claude-opus-4-7-20260416',
      'claude-opus-4-6-20260205',
    ])('leaves unpublished %s unpriced', (model) => {
      expect(calculateAnthropicCost(model, {}, 100, 200)).toBeUndefined();
    });

    it('applies Sonnet 5 cache rates while preserving explicit pricing overrides', () => {
      expect(calculateAnthropicCost('claude-sonnet-5', {}, 1000, 100, 2000, 400)).toBeCloseTo(
        0.0044,
        10,
      );
      expect(
        calculateAnthropicCost(
          'claude-sonnet-5',
          { inputCost: 3 / 1e6, outputCost: 15 / 1e6 },
          1000,
          100,
          2000,
          400,
        ),
      ).toBeCloseTo(0.0066, 10);
    });

    it.each([
      ['anthropic.claude-sonnet-5', 1.1],
      ['us.anthropic.claude-sonnet-5', 1.1],
      ['global.anthropic.claude-sonnet-5', 1],
    ])('calculates Bedrock Sonnet 5 estimates for %s', (model, premium) => {
      expect(calculateAnthropicCost(model, {}, 1000, 100)).toBeCloseTo(0.003 * premium, 10);
      expect(calculateAnthropicCost(model, {}, 1000, 100, 2000, 400)).toBeCloseTo(
        0.0044 * premium,
        10,
      );
      // Explicit rates are final and suppress the regional premium.
      expect(
        calculateAnthropicCost(model, { inputCost: 2 / 1e6, outputCost: 10 / 1e6 }, 1000, 100),
      ).toBeCloseTo(0.003, 10);
    });

    it('applies explicit per-token prices even on long requests', () => {
      const model = 'claude-sonnet-4-5-20250929';
      expect(calculateAnthropicCost(model, { cost: 0.02 }, 250_000, 10_000)).toBe(5200);
      expect(
        calculateAnthropicCost(model, { inputCost: 0.01, outputCost: 0.03 }, 250_000, 10_000),
      ).toBe(2800);
    });

    it('requires rates for unknown models and requires token counts', () => {
      expect(calculateAnthropicCost('unknown', {}, 100, 200)).toBeUndefined();
      expect(calculateAnthropicCost('unknown', { cost: 0.015 }, 100, 200)).toBe(4.5);
      expect(calculateAnthropicCost('claude-3-5-sonnet-20241022', { cost: 0.015 })).toBeUndefined();
    });

    // 100 input + 2 discounted reads (20 × 0.1) + 10 adjusted writes (8 × 1.25), and 10 output.
    it.each([
      [{ inputCost: 1, outputCost: 3 }, 142],
      [{ cost: 9, inputCost: 1, outputCost: 3 }, 142],
      [{ cost: 2, inputCost: 1 }, 132],
      [{ cost: 2, outputCost: 3 }, 254],
      [{ cost: 1 }, 110], // Flat pricing excludes cache tokens.
    ] as const)('bills cached prompts with price override %j', (config, cost) => {
      expect(calculateAnthropicCost('claude-sonnet-4-5-20250929', config, 100, 10, 20, 8)).toBe(
        cost,
      );
    });
  });

  describe('fast mode', () => {
    it.each([
      ['claude-fable-5-2', 48, 96],
      ['claude-mythos-5-2', 48, 96],
      ['claude-opus-5-5', 24, 48],
      ['claude-opus-5-6', 24, 48],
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

  it('flags a refusal without stop_details', () => {
    expect(getRefusalDetails({ stop_reason: 'refusal' })).toEqual({
      finishReason: 'content_filter',
      isRefusal: true,
      guardrails: { flagged: true, reason: 'Content refused by Anthropic safety filters' },
    });
  });

  it('adds cache writes even when Bedrock returns counts as numeric strings', () => {
    const data = {
      usage: {
        input_tokens: '100',
        output_tokens: '50',
        cache_read_input_tokens: '0',
        cache_creation_input_tokens: '60',
      },
    };
    expect(getTokenUsage(data, false)).toEqual({
      total: 210,
      prompt: 160,
      completion: 50,
      completionDetails: { cacheReadInputTokens: 0, cacheCreationInputTokens: 60 },
    });
  });

  describe('Claude model families', () => {
    it.each([
      ['claude-opus-4-7', '20260416', 'Claude Opus 4.7 and 4.8'],
      ['claude-opus-4-8', '20260528', 'Claude Opus 4.7 and 4.8'],
      ['claude-opus-5', '20260724', 'Claude Opus 5'],
      ['claude-opus-5-5', '20260921', 'Claude Opus 5.5'],
      ['claude-opus-5-6', '20261221', 'Claude Opus 5.6'],
      ['claude-sonnet-5', '20260630', 'Claude Sonnet 5'],
      ['claude-sonnet-5-5', '20260928', 'Claude Sonnet 5.5'],
      ['claude-sonnet-5-6', '20261221', 'Claude Sonnet 5.6'],
      ['claude-haiku-5-5', '20261015', 'Claude Haiku 5.5'],
      ['claude-fable-5-2', undefined, 'Claude Fable 5.2 and Claude Mythos 5.2'],
      ['claude-mythos-5-2', undefined, 'Claude Fable 5.2 and Claude Mythos 5.2'],
      ['claude-fable-5', undefined, 'Claude Fable 5 and Claude Mythos 5'],
      ['claude-mythos-5', undefined, 'Claude Fable 5 and Claude Mythos 5'],
    ] as const)(
      'reports the sampling restriction by name for %s across providers',
      (model, snapshot, warning) => {
        const ids = [model, 'anthropic:messages:' + model, 'vertex:' + model];
        if (snapshot) {
          ids.push(model + '-' + snapshot);
        }
        for (const prefix of ['', 'us.', 'eu.', 'jp.', 'au.', 'global.']) {
          ids.push(prefix + 'anthropic.' + model);
        }
        for (const id of ids) {
          expect(getClaudeModelWarningName(id), id).toBe(warning);
          expect(
            isSamplingParamsDeprecatedClaudeModel(id, { allowGenerationFallback: false }),
            id,
          ).toBe(true);
        }
      },
    );

    it.each(['claude-fable-5-2', 'claude-mythos-5-2'])(
      'requires adaptive thinking for %s across providers and distinguishes its neighbors',
      (model) => {
        for (const prefix of [
          '',
          'anthropic:messages:',
          'anthropic.',
          'us.anthropic.',
          'global.anthropic.',
        ]) {
          const id = prefix + model;
          expect(isAlwaysOnAdaptiveThinkingClaudeModel(id), id).toBe(true);
          expect(isForcedToolChoiceUnsupportedClaudeModel(id), id).toBe(true);
          expect(isClaudeRegionalPremiumModel(id), id).toBe(true);
          expect(claudeThinkingConsumesTokens(id, undefined), id).toBe(true);
        }
        expect(
          normalizeClaudeThinkingConfig(model, { type: 'enabled', budget_tokens: 4096 }, 'high'),
        ).toEqual({ type: 'adaptive' });
        expect(getClaudeModelWarningName(model + '0')).toBe('Claude Fable 5 and Claude Mythos 5');
        expect(getClaudeModelWarningName(model.replace('5-2', '5-1'))).toBe(
          'Claude Fable 5.1 and Claude Mythos 5.1',
        );
      },
    );

    it('recognizes Haiku 5.5 with default thinking and permits forced tool use on each route', () => {
      const model = 'claude-haiku-5-5';
      const ids = [model, model + '-20261015', 'anthropic:messages:' + model];
      for (const prefix of ['', 'us.', 'eu.', 'jp.', 'au.', 'global.']) {
        ids.push(prefix + 'anthropic.' + model);
      }
      for (const id of ids) {
        expect(isClaudeHaiku55Model(id), id).toBe(true);
        expect(isThinkingOnByDefaultClaudeModel(id), id).toBe(true);
        expect(isAlwaysOnAdaptiveThinkingClaudeModel(id), id).toBe(false);
        expect(isForcedToolChoiceUnsupportedClaudeModel(id), id).toBe(false);
        expect(isClaudeRegionalPremiumModel(id), id).toBe(true);
      }
      expect(isClaudeHaiku55Model('claude-haiku-4-5')).toBe(false);
      expect(isClaudeHaiku55Model('claude-haiku-5-50')).toBe(false);
      const { sampling } = resolveClaudeSamplingParams(
        { temperature: 0 },
        {
          thinkingEnabled: false,
          defaultTemperature: 0,
          samplingParamsDeprecated: isSamplingParamsDeprecatedClaudeModel(model),
        },
      );
      expect(sampling).toEqual({});
    });

    it('leaves sampling available for older and unrecognized Claude 4 families', () => {
      for (const id of [
        'claude-opus-4-6',
        'claude-opus-4-6-20260205',
        'claude-sonnet-4-6',
        'claude-opus-4-5-20251101',
        'claude-opus-4-80',
        'claude-3-7-sonnet-20250219',
      ]) {
        expect(getClaudeModelWarningName(id), id).toBeUndefined();
        expect(isSamplingParamsDeprecatedClaudeModel(id), id).toBe(false);
      }
    });

    it('future-proofs sampling deprecation for unlisted Claude 5+ model families', () => {
      for (const id of [
        'claude-haiku-5',
        'anthropic:messages:claude-haiku-5-20260801',
        'claude-a-b-c-d-e-5',
        'us.anthropic.claude-research-preview-5',
        'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-haiku-5',
        'vertex:claude-sonnet-6',
        'global.anthropic.claude-opus-10',
        'claude-haiku-99',
      ]) {
        expect(isSamplingParamsDeprecatedClaudeModel(id)).toBe(true);
      }
    });

    it('does not mistake legacy or lookalike model IDs for Claude 5+', () => {
      for (const id of [
        'claude-3-5-sonnet-20241022',
        'claude-opus-4-50',
        'claude-sonnet-5x',
        'notclaude-opus-5',
        'claude-prod-20260811',
        'claude-release-2026',
        'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/claude-prod-5',
        'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/claude-prod-25',
        'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/claude-team-blue-12',
        'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/claude-prod-20260811',
      ]) {
        expect(isSamplingParamsDeprecatedClaudeModel(id)).toBe(false);
      }
    });

    it('matches the generation fallback in linear time on adversarial model IDs', () => {
      // The family-name segment matcher is bounded so a long run of `claude-` segments cannot
      // force a scan to end of input from every candidate start. The unbounded form took ~28s
      // on this input; the bounded form finishes in single-digit milliseconds.
      const adversarial = '-claude-a'.repeat(50_000);
      const start = performance.now();
      expect(isSamplingParamsDeprecatedClaudeModel(adversarial)).toBe(false);
      expect(performance.now() - start).toBeLessThan(1_000);
    });

    it('keeps sampling on gateway aliases and unlisted neighboring versions', () => {
      for (const id of [
        'claude-prod-5',
        'claude-prod-25',
        'claude-team-blue-12',
        'claude-fable-50',
        'claude-mythos-51',
        'claude-fable-5x',
        'claude-opus-50',
        'claude-sonnet-50',
      ]) {
        expect(
          isSamplingParamsDeprecatedClaudeModel(id, { allowGenerationFallback: false }),
          id,
        ).toBe(false);
      }
    });

    it.each([
      ['us.anthropic.claude-opus-5', { type: 'disabled' }, undefined],
      ['claude-opus-5-5', undefined, undefined],
      ['claude-fable-5', undefined, undefined],
      ['claude-fable-5-2', undefined, undefined],
      ['claude-mythos-5-2', undefined, undefined],
      ['claude-sonnet-5-5', { type: 'between_tools' }, undefined],
      ['claude-sonnet-5', { type: 'disabled' }, { type: 'disabled' }],
      ['claude-opus-4-8', { type: 'disabled' }, { type: 'disabled' }],
    ] as const)(
      'normalizes disabled thinking below and above the high effort limit for %s',
      (model, atHigh, aboveHigh) => {
        for (const effort of [undefined, 'low', 'medium', 'high'] as const) {
          expect(
            normalizeClaudeThinkingConfig(model, { type: 'disabled' }, effort),
            effort,
          ).toEqual(atHigh);
        }
        for (const effort of ['xhigh', 'max'] as const) {
          expect(
            normalizeClaudeThinkingConfig(model, { type: 'disabled' }, effort),
            effort,
          ).toEqual(aboveHigh);
        }
      },
    );

    it('limits explicit between_tools at xhigh effort on Sonnet 5.5', () => {
      const thinking = { type: 'between_tools' } as const;
      expect(normalizeClaudeThinkingConfig('claude-sonnet-5-5', thinking, 'xhigh')).toBeUndefined();
      expect(normalizeClaudeThinkingConfig('claude-opus-5', thinking, 'max')).toEqual(thinking);
    });
  });
});

describe('compatible gateway aliases', () => {
  const send = mockHttp('ANTHROPIC_');
  aroundEach(withCompletedCache);
  it.each([
    ['claude-opus-4-6-latest', 5, 25],
    ['claude-sonnet-4-6-latest', 3, 15],
    ['claude-opus-4-5-latest', 5, 25],
    ['claude-haiku-4-5-latest', 1, 5],
    ['claude-opus-4-latest', 15, 75],
    ['claude-sonnet-4-latest', 3, 15],
  ] as const)(
    'routes %s to the gateway and prices replay only with explicit overrides',
    async (model, input, output) => {
      const provider = await loadApiProvider('anthropic:' + model, {
        options: { config: { apiKey: 'caller-key', apiBaseUrl: 'https://gateway.example' } },
      });
      send.mockResolvedValueOnce(Response.json(textResponse('answer', 300_000, 20_000)));
      const fresh = await provider.callApi('Question');
      expect(fresh.output).toBe('answer');
      expect(fresh.cost).toBeUndefined();
      expect(getModelPricing('anthropic', model)).toBeUndefined();
      const request = send.mock.lastCall![0];
      expect(request.url).toBe('https://gateway.example/v1/messages');
      expect(request.headers.get('x-api-key')).toBe('caller-key');
      expect(await request.json()).toHaveProperty('model', model);

      for (const [config, cost] of [
        [{ cost: 0.02 }, 6400],
        [{ inputCost: 0 }, 0.02 * output],
        [{ outputCost: 0 }, 0.3 * input],
      ] as const) {
        const replay = await provider.callApi('Question', {
          prompt: { raw: 'Question', label: 'prompt', config },
          vars: {},
        });
        expect(replay).toMatchObject({ cached: true, output: 'answer' });
        expect(replay.cost).toBeCloseTo(cost, 10);
      }
      expect(send).toHaveBeenCalledOnce();
    },
  );
});
it.each(['data', 'DATA', 'dAtA'])('extracts image base64 from the %s URL scheme', (scheme) => {
  const { extractedMessages } = parseMessages(
    JSON.stringify([
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', data: `${scheme}:image/png;base64,aBcD+/==` },
          },
        ],
      },
    ]),
  );

  expect(extractedMessages).toEqual([
    {
      role: 'user',
      content: [
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'aBcD+/==' },
        },
      ],
    },
  ]);
});

it('bills cache reads and writes for an unlisted model at the rates in its config', () => {
  const rates = { inputCost: 1e-6, outputCost: 2e-6 };
  // 100 reads at 0.1x, 800,000 five-minute writes at 1.25x, 200,000 one-hour writes at 2x.
  expect(calculateAnthropicCost('future-model', rates, 0, 1, 100, 1_000_000, 200_000)).toBeCloseTo(
    0.00001 + 1 + 0.4 + 0.000002,
    12,
  );
  // A flat rate leaves cache tokens out, as it does for a listed model.
  expect(
    calculateAnthropicCost('future-model', { cost: 1e-6 }, 0, 1, 100, 1_000_000, 200_000),
  ).toBeCloseTo(1e-6, 12);
});

it.each([
  ['only an input rate', { inputCost: 1e-6 }, 10, 100],
  ['only an output rate', { outputCost: 2e-6 }, 10, 100],
  ['a NaN rate', { inputCost: Number.NaN, outputCost: 2e-6 }, 10, 100],
  ['a negative rate', { inputCost: -1e-6, outputCost: 2e-6 }, 10, 100],
  ['an infinite rate', { inputCost: 1e-6, outputCost: Number.POSITIVE_INFINITY }, 10, 100],
  ['rates given as strings', { inputCost: '0.000001', outputCost: '0.000002' }, 10, 100],
  ['a negative prompt count', { inputCost: 1e-6, outputCost: 2e-6 }, -10, 100],
  ['a negative cache count', { inputCost: 1e-6, outputCost: 2e-6 }, 10, -100],
  ['a cache count that is not a number', { inputCost: 1e-6, outputCost: 2e-6 }, 10, Number.NaN],
  ['a flat rate and a negative cache count', { cost: 1e-6 }, 10, -100],
  ['a rate that overflows the total', { inputCost: 1e300, outputCost: 1e-6 }, 10, 1e9],
])('leaves an unlisted model unpriced with %s', (_case, config, prompt, reads) => {
  expect(calculateAnthropicCost('future-model', config as never, prompt, 5, reads)).toBeUndefined();
});

it('keeps the last valid thinking directive out of Claude message text', () => {
  const prompt =
    'system: One\nTwo\nuser: Hello\nthinking: {"type":"disabled"}\nthinking: invalid\nworld';
  expect(parseMessages(prompt)).toMatchObject({
    system: [{ type: 'text', text: 'One\nTwo' }],
    extractedMessages: [{ role: 'user', content: [{ type: 'text', text: 'Hello\nworld' }] }],
    thinking: { type: 'disabled' },
  });
});

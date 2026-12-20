import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getEnvBool, getEnvInt } from '../../src/envars';
import { calculateCost } from '../../src/providers/shared';

vi.mock('../../src/envars');

describe('Shared Provider Functions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetAllMocks();
    vi.mocked(getEnvBool).mockReturnValue(false);
    vi.mocked(getEnvInt).mockImplementation(function (_key, defaultValue) {
      return defaultValue ?? 0;
    });
  });

  describe('calculateCost', () => {
    const models = [
      { id: 'model1', cost: { input: 0.001, output: 0.002 } },
      { id: 'model2', cost: { input: 0.003, output: 0.004 } },
    ];

    it('should honor a manual inputCost/outputCost override for a model not in the known list', () => {
      const cost = calculateCost(
        'brand-new-unreleased-model',
        { inputCost: 0.000002, outputCost: 0.00001 },
        1000,
        500,
        models,
      );
      expect(cost).toBeCloseTo(0.000002 * 1000 + 0.00001 * 500, 12);
    });

    it('should honor a manual flat cost override for a model not in the known list', () => {
      const cost = calculateCost(
        'brand-new-unreleased-model',
        { cost: 0.000005 },
        1000,
        500,
        models,
      );
      expect(cost).toBeCloseTo(0.000005 * 1500, 12);
    });

    it('should price an unknown model when the side without a rate used no tokens', () => {
      expect(
        calculateCost('brand-new-embedding-model', { inputCost: 0.000002 }, 1000, 0, models),
      ).toBeCloseTo(0.000002 * 1000, 12);
    });

    it('should still return undefined for an unknown model with only a partial override', () => {
      // inputCost alone (no outputCost, no flat cost) isn't enough to price the completion side.
      expect(
        calculateCost('brand-new-unreleased-model', { inputCost: 0.000002 }, 1000, 500, models),
      ).toBeUndefined();
      expect(
        calculateCost('brand-new-unreleased-model', { outputCost: 0.00001 }, 1000, 500, models),
      ).toBeUndefined();
    });
  });
});

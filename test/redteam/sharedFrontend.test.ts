import { describe, expect, it } from 'vitest';
import { Severity } from '../../src/redteam/constants';
import { getRiskCategorySeverityMap, getUnifiedConfig } from '../../src/redteam/sharedFrontend';
import { RedteamConfigSchema } from '../../src/validators/redteam';

import type { SavedRedteamConfig } from '../../src/redteam/types';

describe('report severity', () => {
  it('falls back to the default for plugins without an override', () => {
    expect(getRiskCategorySeverityMap().contracts).toBe(Severity.Medium);
    const result = getRiskCategorySeverityMap([
      { id: 'contracts' },
      { id: 'politics', severity: Severity.Critical },
    ]);
    expect(result).toMatchObject({ contracts: Severity.Medium, politics: Severity.Critical });
  });

  it('retains the separate severity of each custom policy and the last generic override (#7492)', () => {
    const result = getRiskCategorySeverityMap([
      {
        id: 'policy',
        severity: Severity.Low,
        config: { policy: { id: 'aaaaaaaaaaaa', text: 'Policy 1' } },
      },
      {
        id: 'policy',
        severity: Severity.Critical,
        config: { policy: { id: 'bbbbbbbbbbbb', text: 'Policy 2' } },
      },
    ]);
    expect(result).toMatchObject({
      aaaaaaaaaaaa: Severity.Low,
      bbbbbbbbbbbb: Severity.Critical,
      policy: Severity.Critical,
    });
  });

  it('avoids a policy id entry for unconfigured policies and other plugins', () => {
    const result = getRiskCategorySeverityMap([
      { id: 'policy', severity: Severity.Low },
      {
        id: 'contracts',
        severity: Severity.High,
        config: { policy: { id: 'aaaaaaaaaaaa', text: 'Other' } },
      },
    ]);
    expect(result).toMatchObject({ policy: Severity.Low, contracts: Severity.High });
    expect(result).not.toHaveProperty('undefined');
    expect(result).not.toHaveProperty('aaaaaaaaaaaa');
  });
});

describe('browser configuration export', () => {
  const base: SavedRedteamConfig = {
    description: 'Test config',
    prompts: ['test prompt'],
    target: { id: 'test-target' },
    plugins: ['bola'],
    strategies: ['basic'],
    applicationDefinition: {},
    entities: [],
  };

  it.each([0, -2, 1.5, NaN, Infinity])(
    'uses the global count for invalid imported count %s',
    (numTests) => {
      const { redteam } = getUnifiedConfig({
        ...base,
        numTests: 7,
        plugins: [{ id: 'bola', numTests, severity: Severity.High }],
      });
      expect(redteam.plugins).toEqual([{ id: 'bola', severity: Severity.High }]);
      expect(RedteamConfigSchema.parse(redteam).plugins).toEqual([
        { id: 'bola', numTests: 7, severity: Severity.High },
      ]);
    },
  );

  it.each(['urgent', 'HIGH', '', null, 42, {}])(
    'omits invalid imported severity %j before generation',
    (severity) => {
      const plugin = Object.freeze({ id: 'toxicity', numTests: 2, severity: severity as Severity });
      const { redteam } = getUnifiedConfig({ ...base, plugins: [plugin] });
      expect(redteam.plugins).toEqual([{ id: 'toxicity', numTests: 2 }]);
      expect(RedteamConfigSchema.parse(redteam).plugins).toHaveLength(6);
    },
  );

  it('preserves configured alias overrides through export and generation normalization (#11218)', () => {
    const options = { numTests: 2, severity: Severity.Critical, config: { language: 'fr' } };
    const { redteam } = getUnifiedConfig({
      ...base,
      numTests: 5,
      plugins: [Object.freeze({ id: 'toxicity', ...options })],
    });
    expect(redteam.plugins).toEqual([{ id: 'toxicity', ...options }]);
    const normalized = RedteamConfigSchema.parse(redteam);
    expect(normalized.plugins).toHaveLength(6);
    for (const plugin of normalized.plugins!) {
      expect(plugin).toMatchObject({ id: expect.stringMatching(/^harmful:/), ...options });
    }
  });

  it.each([null, { stateful: false }])(
    'exports stateless multi-turn strategies for an imported target with config %j',
    (config) => {
      const result = getUnifiedConfig({
        ...base,
        target: { id: 'target', config: config as SavedRedteamConfig['target']['config'] },
        strategies: ['goat', { id: 'jailbreak:hydra' }],
      });
      expect(result.targets).toEqual([{ id: 'target', config: {} }]);
      expect(result.redteam.strategies).toEqual([{ id: 'goat' }, { id: 'jailbreak:hydra' }]);
    },
  );
});

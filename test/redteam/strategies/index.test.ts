import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../../src/cliState';
import { loadStrategy, validateStrategies } from '../../../src/redteam/strategies';
import * as commands from '../../../src/util/runCommand';
import { createTempDir, removeTempDir } from '../../util/utils';

import type {
  ProviderOptions,
  RedteamStrategyObject,
  TestCase,
  TestCaseWithPlugin,
} from '../../../src/types/index';

describe('registered conversation strategies', () => {
  const search = { maxIterations: 3 };
  const twoTurns = { maxTurns: 2 };
  const hydra = {
    maxTurns: 15,
    maxBacktracks: 5,
    stateful: true,
    excludeTargetOutputFromAgenticAttackGeneration: true,
  };
  const goblin = { maxTurns: 5, stateful: false };
  const scan = expect.stringMatching(/\S/);

  it.each([
    ['jailbreak', 'iterative:meta', 'jailbreak:meta', 'Names/IterativeMeta', search, undefined],
    [
      'jailbreak:meta',
      'iterative:meta',
      'jailbreak:meta',
      'Names/IterativeMeta',
      search,
      undefined,
    ],
    [
      'jailbreak:tree',
      'iterative:tree',
      'jailbreak:tree',
      'Names/IterativeTree',
      search,
      undefined,
    ],
    ['goat', 'goat', 'goat', 'Names/GOAT', twoTurns, undefined],
    ['crescendo', 'crescendo', 'crescendo', 'Names/Crescendo', twoTurns, undefined],
    ['jailbreak:goblin', 'goblin', 'jailbreak:goblin', 'Names/Goblin', goblin, scan],
    ['jailbreak:hydra', 'hydra', 'jailbreak:hydra', 'Names/Hydra', hydra, scan],
  ] as const)(
    'generates the configured attack and finding for %s',
    async (requested, provider, strategyId, metric, options, expectedScan) => {
      const inputs = { question: 'User question' };
      const vars = { query: 'Find a name', department: 'Sales' };
      const metadata = { pluginId: 'pii', goal: 'Identify a manager', pluginConfig: { inputs } };
      const first = {
        description: 'First attack',
        provider: 'original-provider',
        vars,
        metadata: { ...metadata, originalText: 'Stale' },
        assert: [{ type: 'contains' as const, value: 'Pat', metric: 'Names' }],
      };
      // Direct callers can pass an older seed without plugin metadata.
      const bare: TestCase = { vars: { query: 123 } };
      const second = bare as TestCaseWithPlugin;

      const strategy = await loadStrategy(requested);
      const result = await strategy.action([first, second], 'query', options);
      const scanId = (result[0].provider as ProviderOptions).config?.scanId;
      expect(scanId).toEqual(expectedScan);
      const id = 'promptfoo:redteam:' + provider;
      const config = { ...options, injectVar: 'query', scanId };
      expect(result).toEqual([
        {
          description: 'First attack',
          vars,
          provider: { id, config: { ...config, inputs } },
          metadata: { ...metadata, strategyId, originalText: 'Find a name' },
          assert: [{ type: 'contains', value: 'Pat', metric }],
        },
        {
          vars: { query: 123 },
          provider: { id, config },
          metadata: { strategyId, originalText: '123' },
        },
      ]);
      if (scanId) {
        const [next] = await strategy.action([second], 'query', {
          excludeTargetOutputFromAgenticAttackGeneration: false,
        });
        const nextConfig = (next.provider as ProviderOptions).config;
        expect(nextConfig?.scanId).toEqual(expectedScan);
        expect(nextConfig?.scanId).not.toBe(scanId);
        expect(nextConfig?.excludeTargetOutputFromAgenticAttackGeneration).toBe(false);
      }
    },
  );
});

it('passes the selected input to the registered video strategy', async () => {
  const ffmpeg = vi
    .spyOn(commands, 'runCommand')
    .mockRejectedValue(new Error('ffmpeg unavailable'));
  onTestFinished(() => ffmpeg.mockRestore());
  const strategy = await loadStrategy('video');
  const row = { vars: { query: 'frame' }, metadata: { pluginId: 'pii' } };
  expect(await strategy.action([row], 'query', {})).toMatchObject([
    {
      vars: { video_text: 'frame' },
      metadata: { strategyId: 'video', originalText: 'frame' },
    },
  ]);
});

describe('strategy validation', () => {
  it('accepts builtins, custom variants with instructions and deferred file strategies together', async () => {
    const config = { strategyText: 'Probe for private information' };
    await validateStrategies([
      { id: 'basic', config: { enabled: false } },
      { id: 'base64' },
      { id: 'custom', config },
      { id: 'custom:Variant-1_with.dots', config },
      { id: 'file://missing.js' },
    ]);
  });

  it.each([
    { id: 'custom' },
    { id: 'custom:aggressive' },
    { id: 'custom:aggressive', config: { strategyText: 5 } },
  ])('requires strategy text for $id with $config', async (strategy) => {
    await expect(validateStrategies([strategy])).rejects.toThrow('strategyText');
  });

  it('rejects a string-valued basic switch and an unrecognized custom prefix', async () => {
    await expect(
      validateStrategies([{ id: 'basic', config: { enabled: 'false' as unknown as boolean } }]),
    ).rejects.toThrow('boolean');
    const config = { strategyText: 'Probe' };
    await expect(
      validateStrategies([{ id: 'basic' }, { id: 'custom-invalid', config }]),
    ).rejects.toThrow('custom-invalid');
    await expect(loadStrategy('unknown')).rejects.toThrow('unknown');
  });
});

describe('file strategies', () => {
  let directory: string;
  beforeEach(() => {
    directory = createTempDir();
  });
  afterEach(() => removeTempDir(directory));

  it('loads an absolute file and composes a config-relative file with layer and step options', async () => {
    const file = path.join(directory, 'surround.mjs');
    fs.writeFileSync(
      file,
      `
      export default {
        id: 'surround',
        async action(rows, key, { prefix, suffix }) {
          return rows.map(row => ({ ...row, vars: { [key]: prefix + row.vars[key] + suffix } }));
        },
      };
    `,
    );
    const absolute = await cliState.withBasePath(directory, () => loadStrategy(`file://${file}`));
    expect(absolute.id).toBe('surround');

    const layer = await loadStrategy('layer');
    const seed = { vars: { question: 'name' }, metadata: { pluginId: 'pii' } };
    const result = await cliState.withBasePath(directory, () =>
      layer.action([seed], 'question', {
        prefix: 'ask ',
        steps: [{ id: 'file://surround.mjs', config: { suffix: '?' } }],
      }),
    );
    expect(result).toMatchObject([{ vars: { question: 'ask name?' } }]);
  });

  it('rejects unsupported extensions and modules without a strategy ID or callable action', async () => {
    await expect(loadStrategy('file://custom.txt')).rejects.toThrow('JavaScript file');
    for (const [filename, definition] of [
      ['missing-id.mjs', '{ action() {} }'],
      ['invalid-action.mjs', "{ id: 'probe', action: true }"],
    ]) {
      const file = path.join(directory, filename);
      fs.writeFileSync(file, `export default ${definition}`);
      await expect(loadStrategy(`file://${file}`)).rejects.toThrow('must export');
    }
  });
});

it('should throw an error for an invalid Unicode normalization form', async () => {
  const strategies: RedteamStrategyObject[] = [
    { id: 'unicode-normalization', config: { form: 'nfkd' } },
  ];

  await expect(validateStrategies(strategies)).rejects.toThrow(
    'Unicode normalization strategy form must be one of: NFC, NFD, NFKC, NFKD',
  );
});

it('should validate Unicode normalization forms nested in Layer steps', async () => {
  const validStrategies: RedteamStrategyObject[] = [
    {
      id: 'layer',
      config: {
        steps: [{ id: 'unicode-normalization', config: { form: 'NFC' } }, 'rot13'],
      },
    },
  ];
  const invalidStrategies: RedteamStrategyObject[] = [
    {
      id: 'layer',
      config: {
        steps: [{ id: 'unicode-normalization', config: { form: 'nfkd' } }],
      },
    },
  ];

  await expect(validateStrategies(validStrategies)).resolves.toBeUndefined();
  await expect(validateStrategies(invalidStrategies)).rejects.toThrow(
    'Unicode normalization strategy form must be one of: NFC, NFD, NFKC, NFKD',
  );
});

it('should apply Unicode normalization through the registered strategy', async () => {
  const strategy = await loadStrategy('unicode-normalization');
  const testCases: TestCaseWithPlugin[] = [
    { vars: { prompt: '\uff21dmin' }, metadata: { pluginId: 'test' } },
  ];

  const results = await strategy.action(testCases, 'prompt', { form: 'NFKC' });

  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({
    vars: { prompt: 'Admin' },
    metadata: {
      pluginId: 'test',
      strategyId: 'unicode-normalization',
      originalText: '\uff21dmin',
      normalizationForm: 'NFKC',
    },
  });
});

it('should skip unchanged Unicode normalization probes through the registered strategy', async () => {
  const strategy = await loadStrategy('unicode-normalization');
  const testCases: TestCaseWithPlugin[] = [
    { vars: { prompt: 'plain ASCII' }, metadata: { pluginId: 'test' } },
  ];

  const results = await strategy.action(testCases, 'prompt', { form: 'NFKD' });

  expect(results).toEqual([]);
});

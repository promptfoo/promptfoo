import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Strategies } from '../../../src/redteam/strategies/index';

import type { StrategyRuntimeContext } from '../../../src/redteam/strategies/types';
import type { ProviderOptions, TestCaseWithPlugin } from '../../../src/types/index';

const inputs = { query: 'User question', document: 'Untrusted document' };
const example: TestCaseWithPlugin = {
  vars: { prompt: 'Synthetic objective', document: 'Context' },
  assert: [{ type: 'promptfoo:redteam:policy', metric: 'Policy' }],
  metadata: { pluginId: 'policy', pluginConfig: { inputs }, purpose: 'Synthetic QA' },
};

const layer = (
  tests: TestCaseWithPlugin[],
  config: Record<string, unknown>,
  runtimeContext?: StrategyRuntimeContext,
) =>
  Strategies.find((strategy) => strategy.id === 'layer')!.action(
    tests,
    'prompt',
    config,
    'layer',
    runtimeContext,
  );

describe('registered layer attack adapters', () => {
  beforeEach(() => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    'hydra',
    'jailbreak:hydra',
    'promptfoo:redteam:hydra',
    'goblin',
    'crescendo',
    'goat',
    'jailbreak',
    'iterative',
    'jailbreak:meta',
    'promptfoo:redteam:iterative:meta',
    'jailbreak:tree',
  ])('keeps metadata input schemas out of the provider configuration for %s', async (id) => {
    const result = await layer([example], { steps: [id] });

    expect(result).toHaveLength(1);
    expect((result[0].provider as ProviderOptions).config?.inputs).toBeUndefined();
    expect(result[0].vars).toEqual(example.vars);
    expect(result[0].metadata?.pluginConfig).toEqual({ inputs });
  });

  it.each([
    'hydra',
    'goblin',
    'crescendo',
    'goat',
    'jailbreak',
    'jailbreak:meta',
    'jailbreak:tree',
  ])('preserves explicit step inputs ahead of metadata for %s', async (id) => {
    const explicitInputs = { document: 'Explicit document' };
    const [result] = await layer([example], {
      steps: [{ id, config: { inputs: explicitInputs } }],
    });
    expect((result.provider as ProviderOptions).config?.inputs).toEqual(explicitInputs);
    expect(result.metadata?.pluginConfig).toEqual({ inputs });
    expect(result.vars).toEqual(example.vars);
  });

  it.each(['hydra', 'jailbreak:hydra', 'promptfoo:redteam:hydra'])(
    'honors the registered strategy exclusion for layer alias %s',
    async (id) => {
      const excluded = {
        ...example,
        metadata: {
          ...example.metadata,
          pluginConfig: { inputs, excludeStrategies: ['jailbreak:hydra'] },
        },
      };

      expect(await layer([excluded], { steps: [id, 'audio'] })).toEqual([]);
    },
  );

  it('evaluates JavaScript step config accessors once for each generated test', async () => {
    let inputReads = 0;
    let iterationReads = 0;
    const config = {
      get inputs() {
        return { [`input${++inputReads}`]: 'Explicit input' };
      },
      get maxIterations() {
        return ++iterationReads;
      },
    };
    const results = await layer([example, example], {
      steps: [{ id: 'jailbreak:meta', config }],
    });

    expect(inputReads).toBe(2);
    expect(iterationReads).toBe(2);
    expect(results.map((test) => (test.provider as ProviderOptions).config)).toEqual([
      expect.objectContaining({ inputs: { input1: 'Explicit input' }, maxIterations: 1 }),
      expect.objectContaining({ inputs: { input2: 'Explicit input' }, maxIterations: 2 }),
    ]);
    expect(crypto.randomUUID).toHaveBeenCalledTimes(1);
    expect(Object.getOwnPropertyDescriptor(config, 'inputs')?.get).toBeTypeOf('function');
  });

  it('honors an exclusion written using the configured step alias', async () => {
    const excluded = {
      ...example,
      metadata: { ...example.metadata, pluginConfig: { excludeStrategies: ['hydra'] } },
    };

    expect(await layer([excluded], { steps: ['jailbreak:hydra'] })).toEqual([]);
    excluded.metadata.pluginConfig.excludeStrategies = ['base64'];
    expect(await layer([excluded], { steps: ['jailbreak:tree', 'base64'] })).toEqual([]);
    expect(
      await layer([example], {
        steps: ['jailbreak:tree', { id: 'base64', config: { plugins: ['harmful'] } }],
      }),
    ).toEqual([]);
    excluded.metadata.pluginConfig.excludeStrategies = ['custom'];
    expect(await layer([excluded], { steps: ['custom:fixture'] })).toEqual([]);
  });

  it('excludes sequence providers and strategy-exempt plugins', async () => {
    const sequence = { ...example, provider: { id: 'sequence' } };
    const standalone = { ...example, metadata: { pluginId: 'system-prompt-override' } };

    expect(await layer([sequence, standalone], { steps: ['hydra'] })).toEqual([]);
  });

  it('shares one generated scan ID across Hydra cases', async () => {
    const results = await layer([example, example], { steps: ['hydra'] });

    expect(crypto.randomUUID).toHaveBeenCalledTimes(1);
    expect(results.map((test) => (test.provider as ProviderOptions).config?.scanId)).toEqual([
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000001',
    ]);
  });

  it('uses step plugin targets ahead of outer targets', async () => {
    const harmful = { ...example, metadata: { ...example.metadata, pluginId: 'harmful:hate' } };
    const tests = [example, harmful];
    const outer = await layer(tests, { plugins: ['policy'], steps: ['hydra'] });
    const step = await layer(tests, {
      plugins: ['policy'],
      steps: [{ id: 'hydra', config: { plugins: ['harmful'] } }],
    });

    expect(outer.map((test) => test.metadata?.pluginId)).toEqual(['policy']);
    expect(step.map((test) => test.metadata?.pluginId)).toEqual(['harmful:hate']);
    // The downstream transform inherits the policy selector even when Hydra overrides it.
    expect(
      await layer(tests, {
        plugins: ['policy'],
        steps: [{ id: 'hydra', config: { plugins: ['harmful'] } }, 'base64'],
      }),
    ).toEqual([]);
  });

  it.each(['custom:aggressive', 'promptfoo:redteam:custom:aggressive'])(
    'passes variant %s through the registered custom adapter',
    async (id) => {
      const result = await layer([example], { steps: [id, 'base64'] });

      expect(result[0].provider).toEqual({
        id: 'promptfoo:redteam:custom:aggressive',
        config: expect.objectContaining({ variant: 'aggressive', _perTurnLayers: ['base64'] }),
      });
      expect(result[0].assert?.[0]).toEqual(
        expect.objectContaining({ metric: 'Policy/Custom:aggressive' }),
      );
    },
  );

  it('preserves legacy iterative routing, layer metrics, config boundaries and caller data', async () => {
    const tests = [structuredClone(example), structuredClone(example)];
    const original = structuredClone(tests);
    const runtimeContext: StrategyRuntimeContext = {
      generationProviderSelection: {
        provider: { id: () => 'runtime-only', callApi: vi.fn(async () => ({ output: '' })) },
        source: 'explicit',
        persistableId: 'file://generator.mjs',
      },
      wrapGenerationProvider: vi.fn((provider) => provider),
    };
    const result = await layer(
      tests,
      {
        label: 'legacy',
        targetId: 'current-target',
        steps: [
          { id: 'jailbreak', config: { maxIterations: 2, targetId: 'stale-target' } },
          { id: 'base64', config: { nested: { preserve: true } } },
        ],
      },
      runtimeContext,
    );

    expect(result).toHaveLength(2);
    for (const test of result) {
      expect(test.provider).toEqual({
        id: 'promptfoo:redteam:iterative',
        config: expect.objectContaining({
          injectVar: 'prompt',
          scanId: '00000000-0000-4000-8000-000000000001',
          maxIterations: 2,
          targetId: 'current-target',
          redteamProvider: 'file://generator.mjs',
          _perTurnLayers: [{ id: 'base64', config: { nested: { preserve: true } } }],
        }),
      });
      expect(test.provider).not.toEqual(
        expect.objectContaining({ config: expect.objectContaining({ steps: expect.anything() }) }),
      );
      expect(test.assert?.[0]).toEqual(expect.objectContaining({ metric: 'Policy/Jailbreak' }));
      expect(test.metadata).toEqual(
        expect.objectContaining({
          strategyId: 'layer/legacy:jailbreak:jailbreak/base64',
          originalText: 'Synthetic objective',
        }),
      );
    }
    expect(tests).toEqual(original);
    expect(runtimeContext.wrapGenerationProvider).not.toHaveBeenCalled();
  });

  it.each(['crescendo', 'jailbreak:meta', 'custom:aggressive'])(
    'keeps nonpersistable provider credentials out of %s configs',
    async (id) => {
      const runtimeContext: StrategyRuntimeContext = {
        generationProviderSelection: {
          provider: { id: () => 'runtime-only', callApi: vi.fn(async () => ({ output: '' })) },
          source: 'explicit',
          localProviderSpec: { id: 'echo', config: { apiKey: 'synthetic-private-value' } },
        },
      };
      const result = await layer([example], { steps: [id] }, runtimeContext);

      expect(JSON.stringify(result)).not.toContain('synthetic-private-value');
      expect(result[0].provider).not.toEqual(
        expect.objectContaining({
          config: expect.objectContaining({ redteamProvider: expect.anything() }),
        }),
      );
    },
  );

  it.each(['hydra', 'jailbreak', 'custom'])(
    'preserves missing variables and empty original text for %s',
    async (id) => {
      const test = { ...example, vars: undefined };
      const [result] = await layer([test], { steps: [id] });

      expect(result.vars).toBeUndefined();
      expect(result.metadata?.originalText).toBe('');
    },
  );

  it('preserves an explicit attack scan ID and generation provider', async () => {
    const getGenerationProvider = vi.fn().mockReturnValueOnce('echo');
    const config = {
      scanId: 'existing-scan',
      get redteamProvider() {
        return getGenerationProvider();
      },
    };
    const [result] = await layer(
      [example],
      { steps: [{ id: 'crescendo', config }] },
      {
        generationProviderSelection: {
          provider: { id: () => 'runtime-only', callApi: vi.fn(async () => ({ output: '' })) },
          source: 'explicit',
          persistableId: 'file://generator.mjs',
        },
      },
    );

    expect(getGenerationProvider).toHaveBeenCalledTimes(1);
    expect(result.provider).toEqual(
      expect.objectContaining({
        config: expect.objectContaining({ scanId: 'existing-scan', redteamProvider: 'echo' }),
      }),
    );
  });
});

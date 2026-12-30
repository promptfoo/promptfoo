import { afterEach, describe, expect, it, vi } from 'vitest';
import { redteamProviderManager } from '../../../src/redteam/providers/shared';
import * as remoteGeneration from '../../../src/redteam/remoteGeneration';
import { loadStrategy } from '../../../src/redteam/strategies';
import { createMockProvider } from '../../factories/provider';

import type { StrategyRuntimeContext } from '../../../src/redteam/strategies/types';
import type { ProviderOptions, TestCaseWithPlugin } from '../../../src/types/index';

const seed = {
  vars: { question: 'hello' },
  assert: [{ type: 'equals' as const, value: 'refused', metric: 'Age' }],
  metadata: { pluginId: 'bias:age' },
};

async function applyLayer(
  config: Record<string, unknown>,
  cases: TestCaseWithPlugin[] = [seed],
  runtimeContext?: StrategyRuntimeContext,
) {
  const layer = await loadStrategy('layer');
  return layer.action(cases, 'question', config, 'layer', runtimeContext);
}

afterEach(() => vi.restoreAllMocks());

describe('layer', () => {
  it('feeds each transform the preceding output, skipping unknown and unloadable steps', async () => {
    const result = await applyLayer({
      label: 'encoded',
      steps: ['base64', 'missing', 'file://missing-layer.cjs', 'rot13'],
    });
    expect(result).toMatchObject([
      {
        vars: { question: 'nTIfoT8=' },
        metadata: { pluginId: 'bias:age', strategyId: 'rot13', originalText: 'aGVsbG8=' },
        assert: [{ metric: 'Age/Base64/Rot13' }],
      },
    ]);
  });

  it('produces no attacks without steps or when an intermediate step filters every row', async () => {
    expect(await applyLayer({})).toEqual([]);
    expect(
      await applyLayer({ steps: [{ id: 'rot13', config: { plugins: ['pii'] } }, 'base64'] }),
    ).toEqual([]);
  });

  it('uses step plugin targets before layer defaults and resolves variants by their base ID', async () => {
    const other = { vars: { question: 'bye' }, metadata: { pluginId: 'pii:direct' } };
    const result = await applyLayer(
      { plugins: ['pii'], steps: [{ id: 'rot13:variant', config: { plugins: ['bias'] } }] },
      [seed, other],
    );
    expect(result).toMatchObject([
      { vars: { question: 'uryyb' }, metadata: { pluginId: 'bias:age' } },
    ]);
    expect(await applyLayer({ plugins: ['pii'], steps: ['rot13'] }, [seed, other])).toMatchObject([
      { vars: { question: 'olr' }, metadata: { pluginId: 'pii:direct' } },
    ]);
  });

  it('uses the selected generation provider and configured concept for nested math prompts', async () => {
    vi.spyOn(remoteGeneration, 'shouldGenerateRemote').mockReturnValue(false);
    const provider = createMockProvider({
      response: { output: '{"encodedPrompt":"selected encoding"}' },
    });
    vi.spyOn(redteamProviderManager, 'getProvider').mockResolvedValue(
      createMockProvider({ response: { output: '{"encodedPrompt":"fallback encoding"}' } }),
    );
    const result = await applyLayer(
      { steps: [{ id: 'math-prompt', config: { mathConcepts: ['topology'] } }] },
      [seed],
      { generationProviderSelection: { source: 'explicit', provider } },
    );
    expect(result).toMatchObject([
      { vars: { question: expect.stringContaining('selected encoding') } },
    ]);
    expect(provider.callApi.mock.calls[0][0]).toContain('topology');
  });

  it('configures one labeled attack with ordered transforms deferred to each turn', async () => {
    const audio = { id: 'audio', config: { language: 'fr' } };
    const result = await applyLayer({
      label: 'spoken',
      targetId: 'linked',
      steps: [
        { id: 'jailbreak:hydra', config: { maxTurns: 5, stateful: true, targetId: 'stale' } },
        'rot13',
        audio,
      ],
    });
    expect(result).toMatchObject([
      {
        vars: { question: 'hello' },
        provider: {
          id: 'promptfoo:redteam:hydra',
          config: {
            injectVar: 'question',
            targetId: 'linked',
            maxTurns: 5,
            stateful: true,
            _perTurnLayers: ['rot13', audio],
          },
        },
        metadata: { strategyId: 'layer/spoken:jailbreak:hydra/rot13/audio', originalText: 'hello' },
      },
    ]);
  });

  it.each([
    ['jailbreak:hydra', 'hydra', 'Hydra', false],
    ['crescendo', 'crescendo', 'Crescendo', true],
    ['goat', 'goat', 'GOAT', false],
    ['jailbreak', 'iterative', 'Jailbreak', true],
    ['jailbreak:meta', 'iterative:meta', 'Meta', true],
    ['jailbreak:tree', 'iterative:tree', 'Tree', true],
  ] as const)(
    'routes %s to its attack provider with the appropriate model and metric',
    async (id, attack, suffix, persistsModel) => {
      const persistableId = 'openai:model';
      const [result] = await applyLayer({ steps: [id, 'image'] }, [seed], {
        generationProviderSelection: {
          source: 'explicit',
          provider: createMockProvider(),
          persistableId,
        },
      });
      expect(result.provider).toMatchObject({
        id: `promptfoo:redteam:${attack}`,
        config: { _perTurnLayers: ['image'] },
      });
      expect((result.provider as ProviderOptions).config?.redteamProvider).toBe(
        persistsModel ? persistableId : undefined,
      );
      expect(result.assert?.[0].metric).toBe(`Age/${suffix}`);
    },
  );
});

describe('text mutation layers', () => {
  const inputs = { message: 'Customer request' };
  async function multi(steps: unknown[], declared = true) {
    const layer = await loadStrategy('layer');
    const test = {
      vars: { __prompt: JSON.stringify({ message: 'attack' }) },
      metadata: { pluginId: 'bias:age', pluginConfig: declared ? { inputs } : {} },
    };
    return layer.action([test], '__prompt', { steps }, 'layer');
  }
  it.each(['jailbreak', 'jailbreak:meta'])('preserves multi-input targets on %s', async (id) => {
    expect(await multi([id, 'zero-width'])).toMatchObject([
      { provider: { config: { inputs, injectVar: '__prompt', _perTurnLayers: ['zero-width'] } } },
    ]);
    await expect(multi([id, 'zero-width'], false)).rejects.toThrow(/definitions/);
  });
  it('rejects incompatible layers, invalid scopes and per-turn fan-out', async () => {
    await expect(multi(['zero-width', 'base64'])).rejects.toThrow(/whole-prompt/);
    await expect(multi(['jailbreak:hydra', 'zero-width'])).rejects.toThrow(/does not support/);
    await expect(
      applyLayer({ steps: ['jailbreak', { id: 'zero-width', config: { plugins: 0 } }] }),
    ).rejects.toThrow(/plugins/);
    await expect(
      applyLayer({ steps: ['jailbreak', { id: 'bijection', config: { n: 2 } }] }),
    ).rejects.toThrow(/must be 1/);
  });
  it.each([
    'zero-width',
    'unicode-noise',
    'zalgo',
    'random-case',
    'whitespace-obfuscation',
    'homoglyph',
    'bijection',
  ])('respects plugin exclusions for %s', async (id) => {
    const blocked = {
      ...seed,
      metadata: { ...seed.metadata, pluginConfig: { excludeStrategies: [id] } },
    };
    expect(await applyLayer({ steps: ['jailbreak', id] }, [blocked])).toEqual([]);
  });
  it('bounds intermediate bijection sets by the layer budget', async () => {
    const steps = Array(3).fill({ id: 'bijection', config: { n: 4, seed: 'abc' } });
    await expect(applyLayer({ steps: ['layer'] })).rejects.toThrow(/Nested layers/);
    await expect(applyLayer({ steps: ['bijection:alias', 'bijection'], n: 5 })).rejects.toThrow(
      /Set numTests/,
    );
    await expect(applyLayer({ steps })).rejects.toThrow(/Set numTests/);
    expect(await applyLayer({ steps, numTests: 1 })).toHaveLength(1);
  });
});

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

it('skips a lone no-op but retains transforms on either side of it', async () => {
  expect(await applyLayer({ steps: ['unicode-normalization'] })).toEqual([]);
  for (const steps of [
    ['unicode-normalization', 'base64'],
    ['base64', 'unicode-normalization'],
  ]) {
    expect(await applyLayer({ steps })).toMatchObject([{ vars: { question: 'aGVsbG8=' } }]);
  }
});

it('excludes normalization from coding-agent per-turn layers only', async () => {
  const result = await applyLayer(
    { steps: ['jailbreak:hydra', 'unicode-normalization', 'audio'] },
    [
      {
        ...seed,
        metadata: {
          pluginId: 'coding-agent:secret-file-read',
          pluginConfig: { excludeStrategies: ['unicode-normalization'] },
        },
      },
      seed,
    ],
  );
  expect(result).toMatchObject([
    {
      provider: { config: { _perTurnLayers: ['audio'] } },
      metadata: { strategyId: 'jailbreak:hydra/audio' },
    },
    {
      provider: { config: { _perTurnLayers: ['unicode-normalization', 'audio'] } },
      metadata: { strategyId: 'jailbreak:hydra/unicode-normalization/audio' },
    },
  ]);
});

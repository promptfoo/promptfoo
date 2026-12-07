import { afterEach, describe, expect, it, vi } from 'vitest';
import { trackGenerationTokenUsage } from '../../../src/redteam/generationTokenUsage';
import {
  redteamProviderManager,
  setRedteamProviderLoader,
} from '../../../src/redteam/providers/shared';
import {
  getStrategyGenerationProvider,
  withPersistableGenerationProvider,
} from '../../../src/redteam/strategies/types';
import { RateLimitRegistry } from '../../../src/scheduler/rateLimitRegistry';
import { createEmptyTokenUsage } from '../../../src/util/tokenUsageUtils';
import { createMockProvider } from '../../factories/provider';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('getStrategyGenerationProvider', () => {
  it('reuses cached provider variants instead of reloading their spec', async () => {
    const cachedJsonProvider = { id: () => 'cached-json' } as any;
    const getProvider = vi
      .spyOn(redteamProviderManager, 'getProvider')
      .mockResolvedValue(cachedJsonProvider);

    const result = await getStrategyGenerationProvider({
      runtimeContext: {
        generationProviderSelection: {
          provider: { id: () => 'cached-regular' } as any,
          source: 'cache',
          localProviderSpec: 'openai:chat:cached-provider',
        },
      },
      jsonOnly: true,
      preferSmallModel: true,
    });

    expect(result).toBe(cachedJsonProvider);
    expect(getProvider).toHaveBeenCalledWith({ jsonOnly: true, preferSmallModel: true });
  });

  it.each(['replaced', 'cleared'])(
    'keeps and tracks the selected JSON provider when the cache is %s',
    async (cacheChange) => {
      const firstJsonProvider = createMockProvider({
        id: 'first-json-provider',
        response: { output: 'Blue' },
      });
      const restoreLoader = setRedteamProviderLoader(
        vi
          .fn()
          .mockResolvedValueOnce([createMockProvider({ id: 'first-provider' })])
          .mockResolvedValueOnce([firstJsonProvider])
          .mockResolvedValue([createMockProvider({ id: 'second-provider' })]),
      );
      const first = new RateLimitRegistry({ maxConcurrency: 1 });
      const second = new RateLimitRegistry({ maxConcurrency: 1 });
      const earlier = vi.spyOn(first, 'execute');
      const current = vi.spyOn(second, 'execute');
      const tokenUsage = createEmptyTokenUsage();

      try {
        redteamProviderManager.setRateLimitRegistry(first);
        await redteamProviderManager.setProvider('first-provider');
        const selection = await redteamProviderManager.getProviderSelection();

        redteamProviderManager.setRateLimitRegistry(second);
        if (cacheChange === 'replaced') {
          await redteamProviderManager.setProvider('second-provider');
        } else {
          redteamProviderManager.clearProvider();
        }

        const result = await getStrategyGenerationProvider({
          runtimeContext: {
            generationProviderSelection: selection,
            wrapGenerationProvider: (provider) => trackGenerationTokenUsage(provider, tokenUsage),
          },
          jsonOnly: true,
          preferSmallModel: true,
        });

        expect(result.id()).toBe('first-json-provider');
        expect((await result.callApi('Color?')).output).toBe('Blue');
        expect(firstJsonProvider.callApi).toHaveBeenCalledOnce();
        expect(tokenUsage.numRequests).toBe(1);
        expect(current).toHaveBeenCalledOnce();
        expect(earlier).not.toHaveBeenCalled();
      } finally {
        redteamProviderManager.setRateLimitRegistry(undefined);
        first.dispose();
        second.dispose();
        redteamProviderManager.clearProvider();
        restoreLoader();
      }
    },
  );

  it('prefers the dedicated multilingual cache for cached selections', async () => {
    const multilingualProvider = { id: () => 'cached-multilingual' } as any;
    const getMultilingualProvider = vi
      .spyOn(redteamProviderManager, 'getMultilingualProvider')
      .mockResolvedValue(multilingualProvider);
    const getProvider = vi.spyOn(redteamProviderManager, 'getProvider');

    const result = await getStrategyGenerationProvider({
      runtimeContext: {
        generationProviderSelection: {
          provider: { id: () => 'cached-regular' } as any,
          source: 'cache',
          localProviderSpec: 'openai:chat:cached-provider',
        },
      },
      preferMultilingualProvider: true,
    });

    expect(result).toBe(multilingualProvider);
    expect(getMultilingualProvider).toHaveBeenCalledTimes(1);
    expect(getProvider).not.toHaveBeenCalled();
  });
});

describe('withPersistableGenerationProvider', () => {
  it('persists a provider ID for generated attack-provider configs', () => {
    expect(
      withPersistableGenerationProvider(
        { strategyText: 'test' },
        {
          generationProviderSelection: {
            provider: {} as any,
            source: 'explicit',
            persistableId: 'anthropic:claude-sonnet-4',
          },
        },
      ),
    ).toEqual({
      strategyText: 'test',
      redteamProvider: 'anthropic:claude-sonnet-4',
    });
  });

  it('does not add provider options or live providers to generated configs', () => {
    const config = { strategyText: 'test' };
    const runtimeProvider = {
      id: () => 'anthropic:claude-sonnet-4',
      callApi: () => Promise.resolve({ output: 'test' }),
      apiKey: 'resolved-secret',
    };

    expect(
      withPersistableGenerationProvider(config, {
        generationProviderSelection: {
          provider: runtimeProvider,
          source: 'cache',
          cachedJsonOnlyProvider: runtimeProvider,
          localProviderSpec: { id: runtimeProvider.id(), config: { apiKey: 'resolved-secret' } },
        },
      }),
    ).toBe(config);
  });

  it('preserves a step-local provider override', () => {
    const config = { redteamProvider: 'openai:gpt-4.1' };

    expect(
      withPersistableGenerationProvider(config, {
        generationProviderSelection: {
          provider: {} as any,
          source: 'explicit',
          persistableId: 'anthropic:claude-sonnet-4',
        },
      }),
    ).toBe(config);
  });
});

import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { trackGenerationTokenUsage } from '../../../src/redteam/generationTokenUsage';
import {
  redteamProviderManager as manager,
  setRedteamProviderLoader,
} from '../../../src/redteam/providers/shared';
import { getStrategyGenerationProvider } from '../../../src/redteam/strategies/types';
import { withProviderCallExecutionContext } from '../../../src/scheduler/providerCallExecutionContext';
import { RateLimitRegistry } from '../../../src/scheduler/rateLimitRegistry';
import { createEmptyTokenUsage } from '../../../src/util/tokenUsageUtils';
import { createMockProvider } from '../../factories/provider';

afterEach(() => manager.clearProvider());

it('reuses the cached JSON and multilingual variants for a selection with a loadable spec', async () => {
  const regular = createMockProvider();
  const json = createMockProvider();
  const translator = createMockProvider();
  const loader = vi
    .fn()
    .mockResolvedValue([createMockProvider()])
    .mockResolvedValueOnce([regular])
    .mockResolvedValueOnce([json]);
  onTestFinished(setRedteamProviderLoader(loader));
  await manager.setProvider('vendor:cached');
  await manager.setMultilingualProvider(translator);
  const selection = await manager.getProviderSelection();
  expect(selection).toMatchObject({ source: 'cache', localProviderSpec: 'vendor:cached' });
  const options = {
    runtimeContext: { generationProviderSelection: selection },
    jsonOnly: true,
    preferSmallModel: true,
  };
  expect(await getStrategyGenerationProvider(options)).toBe(json);
  expect(
    await getStrategyGenerationProvider({ ...options, preferMultilingualProvider: true }),
  ).toBe(translator);
});

it.each(['replaced', 'cleared'])(
  'keeps and tracks the selected JSON provider when the cache is %s',
  async (cacheChange) => {
    const firstJsonProvider = createMockProvider({
      id: 'first-json-provider',
      response: { output: 'Blue' },
    });
    onTestFinished(
      setRedteamProviderLoader(
        vi
          .fn()
          .mockResolvedValueOnce([createMockProvider({ id: 'first-provider' })])
          .mockResolvedValueOnce([firstJsonProvider])
          .mockResolvedValue([createMockProvider({ id: 'second-provider' })]),
      ),
    );
    const first = new RateLimitRegistry({ maxConcurrency: 1 });
    const second = new RateLimitRegistry({ maxConcurrency: 1 });
    onTestFinished(() => {
      first.dispose();
      second.dispose();
    });
    const earlier = vi.spyOn(first, 'execute');
    const current = vi.spyOn(second, 'execute');
    const tokenUsage = createEmptyTokenUsage();

    await manager.setProvider('first-provider');
    const selection = await withProviderCallExecutionContext({ rateLimitRegistry: first }, () =>
      manager.getProviderSelection(),
    );

    if (cacheChange === 'replaced') {
      await manager.setProvider('second-provider');
    } else {
      manager.clearProvider();
    }

    const result = await withProviderCallExecutionContext({ rateLimitRegistry: second }, () =>
      getStrategyGenerationProvider({
        runtimeContext: {
          generationProviderSelection: selection,
          wrapGenerationProvider: (provider) => trackGenerationTokenUsage(provider, tokenUsage),
        },
        jsonOnly: true,
        preferSmallModel: true,
      }),
    );

    expect(result.id()).toBe('first-json-provider');
    expect((await result.callApi('Color?')).output).toBe('Blue');
    expect(firstJsonProvider.callApi).toHaveBeenCalledOnce();
    expect(tokenUsage.numRequests).toBe(1);
    expect(current).toHaveBeenCalledOnce();
    expect(earlier).not.toHaveBeenCalled();
  },
);

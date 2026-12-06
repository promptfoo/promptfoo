import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  redteamProviderManager as manager,
  setRedteamProviderLoader,
} from '../../../src/redteam/providers/shared';
import { getStrategyGenerationProvider } from '../../../src/redteam/strategies/types';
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

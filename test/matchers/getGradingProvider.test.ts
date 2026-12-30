import { expect, it, vi } from 'vitest';
import { getAndCheckProvider, getGradingProvider } from '../../src/matchers/providers';
import { loadApiProvider } from '../../src/providers/index';
import { withProviderCleanup } from '../../src/providers/lifecycle';
import { createMockProvider } from '../factories/provider';

vi.mock('../../src/providers/index', () => ({ loadApiProvider: vi.fn() }));
it.each(['echo', { id: 'echo' }, { text: 'echo' }, { text: { id: 'echo' } }])(
  'cleans graders loaded from %j and preserves borrowed and default instances',
  async (config) => {
    const borrowed = createMockProvider({ cleanup: true });
    const sharedDefault = createMockProvider({ cleanup: true });
    const owned = createMockProvider({ cleanup: true });
    vi.mocked(loadApiProvider).mockResolvedValue(owned);
    await withProviderCleanup(async () => {
      expect(await getGradingProvider('text', borrowed, sharedDefault)).toBe(borrowed);
      expect(await getGradingProvider('text', undefined, sharedDefault)).toBe(sharedDefault);
      expect(await getGradingProvider('text', config, sharedDefault)).toBe(owned);
      expect(owned.cleanup).not.toHaveBeenCalled();
    });
    expect(owned.cleanup).toHaveBeenCalledOnce();
    expect(borrowed.cleanup).not.toHaveBeenCalled();
    expect(sharedDefault.cleanup).not.toHaveBeenCalled();
  },
);

it('cleans a configured grader when capability validation fails', async () => {
  const owned = createMockProvider({ cleanup: true });
  vi.mocked(loadApiProvider).mockResolvedValue(owned);
  await expect(
    withProviderCleanup(() =>
      getAndCheckProvider('embedding', { embedding: 'echo' }, null, 'embedding check'),
    ),
  ).rejects.toThrow('is not a valid embedding provider');
  expect(owned.cleanup).toHaveBeenCalledOnce();
});

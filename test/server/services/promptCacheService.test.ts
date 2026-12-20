import { afterEach, describe, expect, it, vi } from 'vitest';
import { PromptCacheService } from '../../../src/server/services/promptCacheService';
import { getPrompts } from '../../../src/util/database';
import { createDeferred } from '../../util/utils';

vi.mock('../../../src/util/database', () => ({
  getPrompts: vi.fn(),
}));

describe('PromptCacheService', () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it('does not cache a load that resolves after invalidation', async () => {
    const pending = createDeferred<Awaited<ReturnType<typeof getPrompts>>>();
    vi.mocked(getPrompts)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce([{ id: 'fresh' }] as never);
    const service = new PromptCacheService();

    const staleRequest = service.getAll();
    service.invalidate();
    pending.resolve([{ id: 'stale' }] as never);

    await expect(staleRequest).resolves.toEqual([{ id: 'stale' }]);
    await expect(service.getAll()).resolves.toEqual([{ id: 'fresh' }]);
    expect(getPrompts).toHaveBeenCalledTimes(2);
  });

  it('retries after a rejected load', async () => {
    vi.mocked(getPrompts)
      .mockRejectedValueOnce(new Error('database unavailable'))
      .mockResolvedValueOnce([{ id: 'fresh' }] as never);
    const service = new PromptCacheService();

    await expect(service.getAll()).rejects.toThrow('database unavailable');
    await expect(service.getAll()).resolves.toEqual([{ id: 'fresh' }]);
    expect(getPrompts).toHaveBeenCalledTimes(2);
  });
});

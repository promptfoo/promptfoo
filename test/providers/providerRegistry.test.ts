import { expect, it, onTestFinished, vi } from 'vitest';
import logger from '../../src/logger';
import { ProviderRegistry } from '../../src/providers/providerRegistry';
import { createDeferred } from '../util/utils';

it.each(['resolved', 'rejected'])(
  'closes the old transport immediately and preserves reuse when its teardown has %s',
  async (outcome) => {
    const warn = vi.spyOn(logger, 'warn');
    onTestFinished(() => warn.mockRestore());
    const registry = new ProviderRegistry(false);
    const closing = createDeferred<void>();
    let transport: string | undefined = 'old';
    const owner = {
      shutdown() {
        const teardown = transport === 'old' ? closing.promise : Promise.resolve();
        transport = undefined;
        return teardown.finally(() => registry.unregister(owner));
      },
    };
    const added = { shutdown: vi.fn() };
    const failing = {
      shutdown(): never {
        throw new Error('synchronous cleanup failure');
      },
    };
    registry.register(failing);
    registry.register(owner);
    const shutdown = registry.shutdownAll();
    expect(transport).toBeUndefined();
    expect(registry.has(owner)).toBe(false);
    transport = 'new';
    registry.register(owner);
    registry.register(added);
    if (outcome === 'rejected') {
      closing.reject(new Error('old transport failed'));
    } else {
      closing.resolve();
    }
    await shutdown;
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('synchronous cleanup failure'));
    if (outcome === 'rejected') {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('old transport failed'));
    }
    expect(registry.has(failing)).toBe(false);
    expect(transport).toBe('new');
    expect(added.shutdown).not.toHaveBeenCalled();
    await registry.shutdownAll();
    expect(transport).toBeUndefined();
    expect(added.shutdown).toHaveBeenCalledOnce();
    expect(registry.has(owner)).toBe(false);
    expect(registry.has(added)).toBe(false);
  },
);

it('reports nested target replays only to the enclosing provider call', async () => {
  const providerRegistry = new ProviderRegistry(false);
  const provider = { id: () => 'fixture' };
  const replay = vi.fn();
  const live = vi.fn();
  const run = (cached: boolean, observe: (cached: boolean) => void) =>
    providerRegistry.withProvider(
      provider,
      () =>
        providerRegistry.withProvider(provider, async () => {
          await Promise.resolve();
          providerRegistry.reportTargetCacheStatus(cached);
        }),
      undefined,
      observe,
    );
  await Promise.all([run(true, replay), run(false, live)]);
  providerRegistry.reportTargetCacheStatus(true);
  expect(replay.mock.calls).toEqual([[true]]);
  expect(live.mock.calls).toEqual([[false]]);
});

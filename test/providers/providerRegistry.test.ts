import { expect, it, onTestFinished, vi } from 'vitest';
import { getCache } from '../../src/cache';
import logger from '../../src/logger';
import { ProviderRegistry } from '../../src/providers/providerRegistry';
import {
  publishScriptProviderCacheWrite,
  readScriptProviderCache,
} from '../../src/providers/scriptResult';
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

it('waits for pending script-provider cache writes from another module copy at shutdown', async () => {
  vi.resetModules();
  const library = await import('../../src/providers/scriptResult');
  expect(library.publishScriptProviderCacheWrite).not.toBe(publishScriptProviderCacheWrite);
  const registry = new ProviderRegistry();
  const write = createDeferred<void>();
  library.publishScriptProviderCacheWrite(
    { set: () => write.promise },
    'shutdown-flush-key',
    '{"output":"x"}',
    'TestProvider',
  );

  let settled = false;
  const shutdown = registry.shutdownForProcess().then(() => {
    settled = true;
  });
  // Let the empty active-call drain finish; only the detached write should block now.
  await new Promise((resolve) => setImmediate(resolve));
  try {
    expect(settled).toBe(false);
  } finally {
    write.resolve();
    await shutdown;
  }
  expect(settled).toBe(true);
});

it('publishes a later script result after an active file snapshot and reuses it', async () => {
  const cache = getCache();
  await cache.set('next', 'stale');
  const saving = createDeferred<void>();
  const started = createDeferred<void>();
  const set = vi.spyOn(cache, 'set').mockImplementationOnce(async (_key, value) => {
    started.resolve();
    await saving.promise;
    return value;
  });
  try {
    publishScriptProviderCacheWrite(cache, 'first', 'one', 'RubyProvider');
    await started.promise;
    publishScriptProviderCacheWrite(cache, 'next', 'two', 'PythonProvider');
    await expect(readScriptProviderCache(cache, 'next')).resolves.toBe('two');
    const clear = cache.clear();
    const shutdown = new ProviderRegistry(false).shutdownForProcess();
    await expect(readScriptProviderCache(cache, 'unrelated')).resolves.toBeUndefined();
    expect(set).toHaveBeenCalledOnce();
    saving.resolve();
    await Promise.all([shutdown, clear]);
    expect(set).toHaveBeenCalledTimes(2);
    await expect(cache.get('next')).resolves.toBeUndefined();
  } finally {
    saving.resolve();
    set.mockRestore();
  }
});

import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';

import { KeyvFile } from 'keyv-file';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeferred, createTempDir, removeTempDir } from './util/utils';

describe('cache configuration and persistence', () => {
  let directory: string;
  let filename: string;
  const cleanup: Array<() => Promise<void>> = [];
  const open = async () => {
    vi.resetModules();
    const module = await import('../src/cache');
    const cache = module.getCache();
    const { clearAgentCache } = await import('../src/util/fetch/index');
    cleanup.push(async () => {
      clearAgentCache();
      await cache.disconnect();
    });
    return module;
  };

  const store = async () => (await open()).getCache();

  beforeEach(() => {
    directory = createTempDir();
    filename = path.join(directory, 'cache.json');
    vi.stubEnv('PROMPTFOO_CACHE_TTL', '60');
    vi.stubEnv('PROMPTFOO_CONFIG_DIR', directory);
    vi.stubEnv('PROMPTFOO_CACHE_PATH', directory);
    vi.stubEnv('PROMPTFOO_CACHE_TYPE', 'disk');
    vi.stubEnv('PROMPTFOO_CACHE_ENABLED', 'true');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(cleanup.splice(0).map((close) => close()));
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    removeTempDir(directory);
  });

  it('honors a memory backend loaded after import and before the first request', async () => {
    vi.resetModules();
    const module = await import('../src/cache');
    vi.stubEnv('PROMPTFOO_CACHE_TYPE', 'memory');
    // The first suite must not opt the host into writing responses to disk.
    const { default: cliState } = await import('../src/cliState');
    const cache = cliState.withEnv({ PROMPTFOO_CACHE_TYPE: 'disk' }, () => module.getCache());
    cleanup.push(() => cache.disconnect());
    await cache.set('preview', 'response');
    expect(await cache.get('preview')).toBe('response');
    expect(module.claimCacheKeyOnce('preview')).toBe(true);
    expect(fs.readdirSync(directory)).toEqual([]);
  });

  it('honors an explicit cache opt-in when an extension starts disabled', async () => {
    vi.stubEnv('PROMPTFOO_CACHE_ENABLED', 'false');
    vi.resetModules();
    const module = await import('../src/cache');
    const cache = await module.withCacheEnabled(true, async () => module.getCache());
    cleanup.push(() => cache.disconnect());
    await cache.set('preview', 'response');
    expect(module.isCacheEnabled()).toBe(false);
    vi.stubEnv('PROMPTFOO_CACHE_ENABLED', 'true');
    expect(await (await store()).get('preview')).toBe('response');
  });

  it('keeps a memory-only suite separate from later disk writes and cleanup', async () => {
    const seed = await open();
    await seed.getCache().set('old', 'stale');
    expect(seed.claimCacheKeyOnce('billing')).toBe(true);

    vi.resetModules();
    const module = await import('../src/cache');
    const { default: cliState } = await import('../src/cliState');
    vi.resetModules();
    const extension = await import('../src/cache');
    const local = await cliState.withEnv({ PROMPTFOO_CACHE_TYPE: 'memory' }, () =>
      module.withCacheEnabled(true, () =>
        extension.withCacheNamespace('preview', async () => extension.getCache()),
      ),
    );
    cleanup.push(() => local.disconnect());
    await local.set('answer', 'private');
    const shared = await extension.withCacheNamespace('preview', async () => extension.getCache());
    cleanup.push(() => shared.disconnect());
    expect(await shared.get('answer')).toBeUndefined();
    await shared.set('answer', 'public');
    expect(fs.readFileSync(filename, 'utf8')).toContain('public');
    expect(fs.readFileSync(filename, 'utf8')).not.toContain('private');
    await extension.clearCache();
    expect(await local.get('answer')).toBeUndefined();
    expect(fs.existsSync(filename)).toBe(false);
    expect(fs.existsSync(path.join(directory, 'claims'))).toBe(false);
  });

  it('remembers a memory claim on disk and clears it even after switching back', async () => {
    const first = await open();
    const { default: cliState } = await import('../src/cliState');
    const claim = () => first.claimCacheKeyOnce('billing');
    expect(cliState.withEnv({ PROMPTFOO_CACHE_TYPE: 'memory' }, claim)).toBe(true);
    expect(claim()).toBe(false);
    const second = await open();
    expect(second.claimCacheKeyOnce('billing')).toBe(false);

    vi.stubEnv('PROMPTFOO_CACHE_TYPE', 'memory');
    await first.clearCache();
    vi.stubEnv('PROMPTFOO_CACHE_TYPE', 'disk');
    expect(first.claimCacheKeyOnce('billing')).toBe(true);
  });

  it('clears disk entries written by a separate extension before switching to memory', async () => {
    vi.resetModules();
    const host = await import('../src/cache');
    const extension = await open();
    await extension.getCache().set('answer', 'stale');
    expect(extension.claimCacheKeyOnce('billing')).toBe(true);

    vi.stubEnv('PROMPTFOO_CACHE_TYPE', 'memory');
    await host.clearCache();
    vi.stubEnv('PROMPTFOO_CACHE_TYPE', 'disk');
    const fresh = await open();
    expect(await fresh.getCache().get('answer')).toBeUndefined();
    expect(fresh.claimCacheKeyOnce('billing')).toBe(true);
  });

  it('uses memory by default in tests and the config directory in production', async () => {
    vi.stubEnv('PROMPTFOO_CACHE_TYPE', undefined);
    vi.stubEnv('PROMPTFOO_CACHE_PATH', undefined);
    vi.stubEnv('NODE_ENV', 'test');
    const local = await open();
    expect(local.claimCacheKeyOnce('billing')).toBe(true);
    expect(local.claimCacheKeyOnce('billing')).toBe(false);
    const memory = local.getCache();
    await memory.set('sample', 'memory');
    expect(await memory.get('sample')).toBe('memory');
    expect(fs.existsSync(path.join(directory, 'cache'))).toBe(false);

    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PROMPTFOO_CACHE_TTL', '3600');
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const disk = await store();
    await disk.set('sample', 'disk');
    expect(fs.existsSync(path.join(directory, 'cache', 'cache.json'))).toBe(true);
    const again = await store();
    expect(await again.get('sample')).toBe('disk');
    expect(await again.ttl('sample')).toBe(now + 3_600_000);
    await expect(again.clear()).resolves.toBe(true);
    expect(await (await store()).get('sample')).toBeUndefined();
  });

  it('replays a secret-bearing request from a fresh cache module without persisting its credentials', async () => {
    const transport = vi.fn(async () => Response.json('saved'));
    vi.stubGlobal('fetch', transport);
    const url = 'https://example.test/data?api_key=secret-url-token';
    const options = {
      method: 'POST',
      headers: { authorization: 'Bearer secret-header-token' },
      body: JSON.stringify({ apiKey: 'secret-body-token' }),
    };
    expect(await (await open()).fetchWithCache(url, options)).toMatchObject({
      cached: false,
      data: 'saved',
    });
    expect(fs.readFileSync(filename, 'utf8')).not.toContain('secret-');
    expect(await (await open()).fetchWithCache(url, options)).toMatchObject({
      cached: true,
      data: 'saved',
    });
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each(['false', 'true'])(
    'clears persisted responses with caching enabled=%s',
    async (enabled) => {
      const seed = await store();
      await seed.set('stale', 'stale response');
      expect(fs.existsSync(filename)).toBe(true);
      await seed.disconnect();

      vi.stubEnv('PROMPTFOO_CACHE_ENABLED', enabled);
      const active = await open();
      expect(active.isCacheEnabled()).toBe(enabled === 'true');
      await active.clearCache();

      vi.stubEnv('PROMPTFOO_CACHE_ENABLED', 'true');
      const later = await store();
      expect(await later.get('stale')).toBeUndefined();
    },
  );

  it('claims billing once across module copies until the cache is cleared', async () => {
    const key = 'billing';
    const first = await open();
    expect(first.claimCacheKeyOnce(key)).toBe(true);
    const second = await open();
    expect(second.claimCacheKeyOnce(key)).toBe(false);
    expect(
      await second.withCacheNamespace('repeat:1', async () => second.claimCacheKeyOnce(key)),
    ).toBe(true);
    await first.clearCache();
    // The second copy remembers the earlier claim after its file disappears.
    expect(second.claimCacheKeyOnce(key)).toBe(false);
    expect(first.claimCacheKeyOnce(key)).toBe(true);
    expect(
      await first.withCacheNamespace('repeat:1', async () => first.claimCacheKeyOnce(key)),
    ).toBe(true);
  });

  it('falls back to one claim in memory when the claims directory is unwritable', async () => {
    const { claimCacheKeyOnce } = await open();
    fs.writeFileSync(filename, 'occupied');
    vi.stubEnv('PROMPTFOO_CACHE_PATH', filename);
    expect(claimCacheKeyOnce('billing')).toBe(true);
    expect(claimCacheKeyOnce('billing')).toBe(false);
  });

  it('isolates single, bulk and nested operations when clearing a run', async () => {
    const firstModule = await open();
    const { getCache, withCacheNamespace } = await open();
    const root = getCache();
    const first = await withCacheNamespace('run', async () => getCache());
    const second = await withCacheNamespace('runner', async () => getCache());
    const nested = await firstModule.withCacheNamespace('run', () =>
      withCacheNamespace('repeat:1', async () => getCache()),
    );
    await root.set('a', 'root');
    await second.set('a', 'other');
    await nested.set('a', 'nested');
    const entries = [
      { key: 'a', value: false, ttl: 60_000 },
      { key: 'b', value: 0, ttl: 60_000 },
    ];
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    expect(await first.mset<unknown>(entries)).toEqual(entries);
    expect(await first.mget(['a', 'missing', 'b', 'a'])).toEqual([false, undefined, 0, false]);
    expect(await first.ttl('a')).toBe(now + 60_000);
    expect(await second.ttl('b')).toBeUndefined();
    await first.mdel(['b']);
    expect(await first.get('b')).toBeUndefined();
    expect(await (await store()).get('run:repeat:1:a')).toBe('nested');
    await firstModule.withCacheNamespace('run', async () => {
      const child = await firstModule.withCacheNamespace('repeat:1', async () =>
        getCache().get('a'),
      );
      expect(child).toBe('nested');
      expect(await getCache().get('a')).toBe(false);
    });
    expect(await getCache().get('a')).toBe('root');
    await first.clear();
    expect(await first.get('a')).toBeUndefined();
    expect(await nested.get('a')).toBeUndefined();
    expect(await second.get('a')).toBe('other');
    await second.del('a');
    expect(await second.get('a')).toBeUndefined();
    expect(await root.get('a')).toBe('root');
  });

  it('aborts a namespace clear if disk iteration fails after finding a key', async () => {
    const { getCache, withCacheNamespace } = await open();
    const run = await withCacheNamespace('run', async () => getCache());
    await run.mset([
      { key: 'a', value: 'first' },
      { key: 'b', value: 'second' },
    ]);
    const iterate = KeyvFile.prototype.iterator;
    vi.spyOn(KeyvFile.prototype, 'iterator').mockImplementation(async function* (this: KeyvFile) {
      for await (const entry of iterate.call(this)) {
        yield entry;
        throw new Error('disk iteration failed');
      }
    });
    await expect(run.clear()).rejects.toThrow('disk iteration failed');
    expect(await run.mget(['a', 'b'])).toEqual(['first', 'second']);
  });

  it('reads persisted Keyv 5 response and null expiry, writing a single compatible envelope', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
    fs.writeFileSync(
      filename,
      String.raw`{"cache":[
      ["keyv:old",{"expire":1700000060000,"value":"{\"value\":\"{\\\"status\\\":200}\",\"expires\":1700000060000}"}],
      ["keyv:forever",{"value":"{\"value\":\"legacy\",\"expires\":null}"}]
    ],"lastExpire":1700000000000}`,
    );
    const cache = await store();
    expect(await cache.get('old')).toBe('{"status":200}');
    expect(await cache.ttl('old')).toBe(1700000060000);
    expect(await cache.wrap('forever', () => 'miss', { raw: true })).toEqual({
      value: 'legacy',
      expires: null,
    });
    const payload = { output: ':base64:literal', bytes: Buffer.from('response') };
    await cache.set('new', payload, 1_000);
    const disk = new KeyvFile({ filename });
    expect(JSON.parse(String(await disk.get('keyv:new')))).toEqual({
      value: { output: '::base64:literal', bytes: ':base64:cmVzcG9uc2U=' },
      expires: 1700000001000,
    });
    expect(await (await store()).get('new')).toEqual(payload);

    const load = vi.fn().mockResolvedValue('refreshed');
    const read = () => cache.wrap('old', load, { ttl: 1000, raw: true });
    clock.mockReturnValue(1700000059999);
    expect(await read()).toEqual({ value: '{"status":200}', expires: 1700000060000 });
    expect(load).not.toHaveBeenCalled();
    clock.mockReturnValue(1700000060001);
    expect(await read()).toEqual({ value: 'refreshed', expires: 1700000061001 });
    expect(load).toHaveBeenCalledOnce();
  });

  it('honors the facade namespace and unprefixed iterator without changing literal keys', async () => {
    const cache = await store();
    const facade = cache.stores[0];
    await cache.set('original', 'default');
    facade.namespace = 'custom';
    await cache.set('nested:key', 'custom');
    expect(await Readable.from(facade.iterator!(undefined)).toArray()).toEqual([
      ['nested:key', 'custom'],
    ]);
    facade.useKeyPrefix = false;
    expect(await Readable.from(facade.iterator!(undefined)).toArray()).toEqual([
      ['keyv:original', 'default'],
      ['custom:nested:key', 'custom'],
    ]);
  });

  it('preserves the exposed store default TTL and zero-TTL entries', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const cache = await store();
    await cache.stores[0].set('direct', 'value');
    await expect(cache.ttl('direct')).resolves.toBe(now + 60_000);
    await cache.set('forever', null, 0);
    await expect(cache.get('forever')).resolves.toBeNull();
    await expect(cache.ttl('forever')).resolves.toBeUndefined();
  });

  it('treats a failed file read as a miss and refetches after a failed write', async () => {
    const cache = await store();
    await cache.set('response', 'old');
    vi.spyOn(KeyvFile.prototype, 'get').mockRejectedValueOnce(new Error('file read failed'));
    expect(await cache.wrap('response', () => 'fresh')).toBe('fresh');
    expect(await (await store()).get('response')).toBe('fresh');
    vi.spyOn(KeyvFile.prototype, 'set').mockRejectedValueOnce(new Error('file write failed'));
    expect(await cache.wrap('missing', () => 'computed')).toBe('computed');
    expect(await cache.wrap('missing', () => 'retried')).toBe('retried');
    expect(await (await store()).get('missing')).toBe('retried');
    vi.spyOn(KeyvFile.prototype, 'set').mockResolvedValueOnce(false);
    await expect(cache.stores[0].set('failed', 'value')).resolves.toBe(false);
    await expect(cache.get('failed')).resolves.toBeUndefined();
    await expect(cache.stores[0].deleteMany(['failed'])).resolves.toBe(false);
  });

  it('returns computed values on a disk save failure and persists them after recovery', async () => {
    const cache = await store();
    const failed = vi.fn();
    cache.stores[0].on('error', failed);
    // A directory at the file path forces the real filesystem write to fail.
    fs.mkdirSync(filename);
    await expect(cache.wrap('response', () => 'computed')).resolves.toBe('computed');
    expect(failed).toHaveBeenCalledOnce();
    // KeyvFile retains its in-memory entry when saving fails, as it did before the upgrade.
    await expect(cache.get('response')).resolves.toBe('computed');
    fs.rmdirSync(filename);
    await expect((await store()).get('response')).resolves.toBeUndefined();
    await cache.set('recovery', 'saved');
    await expect((await store()).mget(['response', 'recovery'])).resolves.toEqual([
      'computed',
      'saved',
    ]);
  });

  describe('disk cancellation', () => {
    const url = 'https://cache.test/result';
    const transport = vi.fn<typeof global.fetch>();
    const stopped = new DOMException('caller stopped during storage', 'AbortError');

    let cache: Awaited<ReturnType<typeof open>>;
    beforeEach(async () => {
      cache = await open();
      transport.mockReset().mockImplementation(async () => Response.json('upstream'));
      vi.stubGlobal('fetch', transport);
    });
    // Gate the real file save, leaving expiry, deletion, scheduling and serialization intact.
    function pauseWrite() {
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      const written = createDeferred<void>();
      const boundary = KeyvFile.prototype as unknown as { saveToDisk: () => Promise<void> };
      const original = boundary.saveToDisk;
      vi.spyOn(boundary, 'saveToDisk').mockImplementationOnce(async function (this: KeyvFile) {
        started.resolve();
        await release.promise;
        try {
          await original.call(this);
        } finally {
          written.resolve();
        }
      });
      return {
        started: started.promise,
        finish: () => {
          release.resolve();
          return written.promise;
        },
      };
    }

    it('cancels during expired-entry cleanup before saving the deletion or fetching the miss', async () => {
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      await cache.fetchWithCache(url);
      const originalGet = KeyvFile.prototype.get;
      vi.spyOn(KeyvFile.prototype, 'get').mockImplementationOnce(async function (
        this: KeyvFile,
        key,
      ) {
        const value = await originalGet.call(this, key);
        // Cross expiry between the file lookup and the inner envelope check.
        clock.mockReturnValue(now + 60_001);
        return value;
      });
      const write = pauseWrite();
      const controller = new AbortController();
      const pending = cache.fetchWithCache(url, { signal: controller.signal }).catch((e) => e);
      await write.started;
      try {
        controller.abort(stopped);
        expect(await Promise.race([pending, setImmediate('waiting')])).toBe(stopped);
      } finally {
        await write.finish();
      }
      await setImmediate();
      expect(transport).toHaveBeenCalledOnce();
      expect((await cache.fetchWithCache(url)).cached).toBe(false);
      expect(transport).toHaveBeenCalledTimes(2);
    });

    it('releases a cancelled caller during publication while other callers reuse memory and reopened disk', async () => {
      const write = pauseWrite();
      const controller = new AbortController();
      const pending = cache.fetchWithCache(url, { signal: controller.signal }).catch((e) => e);
      await write.started;
      try {
        controller.abort(stopped);
        expect(await Promise.race([pending, setImmediate('waiting')])).toBe(stopped);
        expect(await cache.fetchWithCache(url)).toMatchObject({ cached: true, data: 'upstream' });
      } finally {
        await write.finish();
      }
      cache = await open();
      expect(await cache.fetchWithCache(url)).toMatchObject({ cached: true, data: 'upstream' });
      expect(transport).toHaveBeenCalledOnce();
    });

    it('isolates user key foo:signal:1 from cancellation of foo under the first signal', async () => {
      const controller = new AbortController();
      const first = createDeferred<Response>();
      const other = createDeferred<Response>();
      transport
        .mockImplementationOnce((_, init) => {
          init!.signal!.addEventListener('abort', () => first.reject(stopped), { once: true });
          return first.promise;
        })
        .mockReturnValueOnce(other.promise);
      const request = new Request(url, { signal: controller.signal });
      const signalCall = () =>
        cache.fetchWithCache(request, {}, 10_000, 'json', { cacheKey: 'foo' }).catch((e) => e);
      const leader = signalCall();
      await setImmediate();
      const joined = signalCall();
      const unsigned = cache
        .fetchWithCache(url, {}, 10_000, 'json', { cacheKey: 'foo:signal:1' })
        .catch((e) => e);
      await setImmediate();
      controller.abort(stopped);
      first.resolve(Response.json('signaled'));
      other.resolve(Response.json('unsigned'));
      expect(await unsigned).toMatchObject({ cached: false, data: 'unsigned' });
      expect(await leader).toBe(stopped);
      expect(await joined).toBe(stopped);
      expect(transport).toHaveBeenCalledTimes(2);
    });
  });
});

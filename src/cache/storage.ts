import { EventEmitter } from 'node:events';

import { createCache } from 'cache-manager';
import { Keyv, KeyvBridgeAdapter } from 'keyv';
import { KeyvFile } from 'keyv-file';
import type { Cache } from 'cache-manager';
import type { KeyvValue } from 'keyv';

// The store getter is typed as any in Keyv 5; opts.store retains its adapter contract.
type CacheManagerStore = Cache['stores'][number]['opts']['store'];

function isEnvelope(value: unknown): value is KeyvValue<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (!('expires' in value) || value.expires === undefined || typeof value.expires === 'number')
  );
}

class DiskStore extends EventEmitter {
  readonly opts = {};
  // Keyv 5 assigns this field and prefixes keys itself. Do not forward it to Keyv 6.
  namespace?: string;

  private readonly writes = new Set<Promise<unknown>>();
  private readonly staged = new Map<string, KeyvValue<unknown>>();
  private ready?: Promise<void>;

  constructor(private readonly backend: Keyv) {
    super();
  }

  async flush() {
    await Promise.allSettled(this.writes);
  }

  // KeyvFile reuses its save promise even after serializing a snapshot. Submit
  // arrivals during a save together after the previous snapshot finishes.
  private async update<T>(write: () => Promise<T>) {
    this.ready ??= this.flush().then(() => {
      this.ready = undefined;
    });
    const done = this.ready.then(write);
    this.writes.add(done);
    try {
      return await done;
    } finally {
      this.writes.delete(done);
    }
  }

  async get<T>(key: string) {
    const staged = this.staged.get(key);
    if (staged) {
      // Read queued entries through the normal codec so callers cannot mutate
      // the pending value or lose serialized types such as Buffer.
      return this.backend.decode<T>(await this.backend.encode(staged));
    }
    const raw = await this.backend.getRaw<T>(key);
    return typeof raw === 'string' ? this.backend.decode<T>(raw) : raw;
  }

  async set(key: string, value: unknown) {
    if (!isEnvelope(value)) {
      throw new TypeError('Cache storage requires a value/expiry envelope');
    }
    this.staged.set(key, value);
    try {
      return await this.update(() => this.backend.setRaw(key, value));
    } finally {
      if (this.staged.get(key) === value) {
        this.staged.delete(key);
      }
    }
  }

  async delete(key: string) {
    await this.flush();
    return this.update(() => this.backend.delete(key));
  }

  async clear() {
    await this.flush();
    await this.update(() => this.backend.clear());
  }

  async disconnect() {
    await this.flush();
    await this.backend.disconnect();
  }
}

/** Preserve cache-manager's Keyv 5 API while storing data through Keyv 6. */
export function createDiskCache(filename: string, ttl: number): Cache {
  const backend = new Keyv(new KeyvBridgeAdapter(new KeyvFile({ filename })));
  const cache = createCache({ ttl, refreshThreshold: 0 });
  const facade = cache.stores[0];
  const store = new DiskStore(backend) satisfies CacheManagerStore;

  // createCache disables facade serialization. Keyv 6 serializes its one raw envelope,
  // preserving existing keyv: keys, absolute expiry and the KeyvFile disk format.
  facade.ttl = ttl;
  facade.store = store;
  facade.iterator = async function* () {
    await store.flush();
    const prefix = facade.useKeyPrefix && facade.namespace ? `${facade.namespace}:` : '';
    for await (const [key, value] of backend.iterator()) {
      if (!prefix || key.startsWith(prefix)) {
        yield [prefix ? key.slice(prefix.length) : key, value];
      }
    }
  };

  // Keep backend errors rejecting into the facade's existing read/write fallbacks.
  // A nonthrowing Keyv 6 error listener would also hide failed namespace iteration.
  return cache;
}

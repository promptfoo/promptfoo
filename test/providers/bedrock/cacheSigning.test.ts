import { BedrockRuntime } from '@aws-sdk/client-bedrock-runtime';
import { createCache } from 'cache-manager';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createCacheableBedrockClient,
  prepareClientForCache,
} from '../../../src/providers/bedrock/cacheIdentity';
import { createBedrockTestCache } from '../../factories/moduleMocks';
import { mockProcessEnv } from '../../util/utils';
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from '@smithy/types';

const credential = { accessKeyId: 'fixture-id', secretAccessKey: 'fixture-secret' };
const response = (statusCode: number) => ({
  response: {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from('{}'),
  },
});

const INDEX_PREFIX = 'bedrock:identity-index:v1:';
let store: ReturnType<typeof createBedrockTestCache>;

function fixture(
  credentials: AwsCredentialIdentity | AwsCredentialIdentityProvider,
  apiKey?: string,
) {
  const handle = vi.fn(async (_req: { path: string; headers: Record<string, string> }) =>
    response(200),
  );
  const source = createCacheableBedrockClient(
    (auth) =>
      new BedrockRuntime({
        region: 'us-east-1',
        maxAttempts: 2,
        credentials,
        requestHandler: { handle },
        ...auth,
      }),
    { clientScope: 'client-scope', authContext: 'cache-scope', apiKey },
  );
  return { source, handle, prepare: () => prepareClientForCache(source, store) };
}

describe('Bedrock cache signing identity', () => {
  let restore: () => void;
  beforeEach(() => {
    store = createBedrockTestCache();
    restore = mockProcessEnv({ AWS_AUTH_SCHEME_PREFERENCE: 'sigv4' }, { clearPrefixes: ['AWS_'] });
  });
  afterEach(() => restore());

  it('keeps concurrent cache lookups and retries bound to their resolved credentials', async () => {
    let active = {
      ...credential,
      accessKeyId: 'first',
      expiration: new Date(Date.now() + 3_600_000),
    };
    const { source, prepare, handle } = fixture(async () => active);
    const first = await prepare();
    await first.cache!.set('prompt', 'first');
    expect((await prepare()).client).toBe(first.client);
    expect(first.client.config.requestHandler).toBe(source.config.requestHandler);

    active = { ...active, accessKeyId: 'second' };
    await source.config.credentials({ forceRefresh: true });
    const second = await prepare();
    expect(await second.cache!.get('prompt')).toBeUndefined();
    await second.cache!.set('prompt', 'second');
    expect(await first.cache!.get('prompt')).toBe('first');

    mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: 'late-token' });
    handle.mockResolvedValueOnce(response(503));
    await Promise.all([
      first.client.invokeModel({ modelId: 'first', body: '{}' }),
      second.client.invokeModel({ modelId: 'second', body: '{}' }),
    ]);
    expect(handle).toHaveBeenCalledTimes(3);
    for (const [request] of handle.mock.calls) {
      const expectedKeyId = request.path.split('/')[2];
      expect(request.headers.authorization).toContain(`Credential=${expectedKeyId}/`);
    }
  });

  it.each([{ secretAccessKey: 'other-secret' }, { sessionToken: 'other-session' }])(
    'partitions a single access key ID when %j changes',
    async (rotation) => {
      const initial = { ...credential, sessionToken: 'fixture-session' };
      const first = await fixture(initial).prepare();
      const second = await fixture({ ...initial, ...rotation }).prepare();
      await first.cache!.set('prompt', 'first');
      expect(await second.cache!.get('prompt')).toBeUndefined();
      await second.cache!.set('prompt', 'second');
      const restored = await fixture(initial).prepare();
      expect(await restored.cache!.get('prompt')).toBe('first');
      expect(store.keysWithPrefix(INDEX_PREFIX)).toHaveLength(1);
    },
  );

  it.each([undefined, 'fixed-token'])(
    'uses independent random namespaces for the same credentials in separate stores (%s)',
    async (apiKey) => {
      const { source, prepare } = fixture(credential, apiKey);
      const secondStore = createBedrockTestCache();
      const first = await prepare();
      const second = await prepareClientForCache(source, secondStore);
      await first.cache!.set('prompt', 'response');
      await second.cache!.set('prompt', 'response');
      const [key] = store.keysWithPrefix('prompt:');
      const [otherKey] = secondStore.keysWithPrefix('prompt:');
      expect(key).toMatch(/^prompt:[0-9a-f]{64}$/);
      expect(otherKey).toMatch(/^prompt:[0-9a-f]{64}$/);
      expect(key).not.toBe(otherKey);
      expect(store.keysWithPrefix(INDEX_PREFIX)).toEqual(secondStore.keysWithPrefix(INDEX_PREFIX));
    },
  );

  it('retains both identities when clients initialize a shared index concurrently', async () => {
    const first = await fixture(credential, 'first').prepare();
    const same = await fixture(credential, 'first').prepare();
    const other = await fixture(credential, 'second').prepare();
    expect(await first.cache!.get('prompt')).toBeUndefined();
    expect(store.set).not.toHaveBeenCalled();
    await Promise.all([
      first.cache!.set('prompt', 'a'),
      same.cache!.set('follow-up', 'b'),
      other.cache!.set('prompt', 'c'),
    ]);
    expect(await same.cache!.get('prompt')).toBe('a');
    expect(await first.cache!.get('follow-up')).toBe('b');
    expect(await other.cache!.get('prompt')).toBe('c');
    expect(store.keysWithPrefix(INDEX_PREFIX)).toHaveLength(1);
  });

  it('rejects a namespace whose proof no longer matches and preserves valid entries', async () => {
    const first = await fixture(credential, 'first').prepare();
    const second = await fixture(credential, 'second').prepare();
    await first.cache!.set('prompt', 'first');
    await second.cache!.set('prompt', 'second');
    const [indexKey] = store.keysWithPrefix(INDEX_PREFIX);
    const [b, a] = JSON.parse(store.entries.get(indexKey)!);
    a.namespace = b.namespace;
    store.entries.set(indexKey, JSON.stringify([a, b]));
    expect(await first.cache!.get('prompt')).toBeUndefined();
    await first.cache!.set('prompt', 'updated');
    expect(await first.cache!.get('prompt')).toBe('updated');
    expect(await second.cache!.get('prompt')).toBe('second');
  });

  it.each(['{', '{}', '[null,{"namespace":"invalid"}]'])(
    'rebuilds an unreadable namespace index (%s)',
    async (value) => {
      const { cache } = await fixture(credential).prepare();
      await cache!.set('prompt', 'response');
      const [indexKey] = store.keysWithPrefix(INDEX_PREFIX);
      store.entries.set(indexKey, value);
      expect(await cache!.get('prompt')).toBeUndefined();
      await cache!.set('prompt', 'recovered');
      expect(await cache!.get('prompt')).toBe('recovered');
    },
  );

  it('treats registry errors as misses and recovers from a failed write', async () => {
    const { cache } = await fixture(credential).prepare();
    await cache!.set('prompt', 'initial');
    store.get.mockRejectedValueOnce(new Error('unavailable'));
    expect(await cache!.get('prompt')).toBeUndefined();
    store.set.mockRejectedValueOnce(new Error('unavailable'));
    const write = cache!.set('prompt', 'failed');
    const retry = cache!.set('prompt', 'retried');
    await expect(write).rejects.toThrow('unavailable');
    await retry;
    expect(await cache!.get('prompt')).toBe('retried');
  });

  it('keeps each response reachable for its full TTL while earlier responses expire', async () => {
    const { source } = fixture(credential);
    const { cache } = await prepareClientForCache(source, createCache({ ttl: 1000 }));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = Date.now();
      await cache!.set('initial', 'first');
      vi.setSystemTime(start + 950);
      await cache!.set('follow-up', 'second');
      vi.setSystemTime(start + 1001);
      expect(await cache!.get('initial')).toBeUndefined();
      expect(await cache!.get('follow-up')).toBe('second');
      vi.setSystemTime(start + 1951);
      expect(await cache!.get('follow-up')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves SDK refresh inside its five-minute window without using a cache key', async () => {
    let active = { ...credential, expiration: new Date(Date.now() + 240_000) };
    const { source, prepare, handle } = fixture(async () => active);
    const prepared = await prepare();
    expect(prepared.cache).toBeUndefined();
    expect(prepared.client).toBe(source);
    active = { ...active, accessKeyId: 'refreshed' };
    await prepared.client.invokeModel({ modelId: 'model', body: '{}' });
    expect(handle.mock.calls[0][0].headers.authorization).toContain('Credential=refreshed/');
  });

  it('retains the client for fixed bearer tokens and bypasses caching for SDK-managed tokens', async () => {
    mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: 'ambient-token' });
    const dynamic = await fixture(credential).prepare();
    expect(dynamic.cache).toBeUndefined();
    const { source, prepare } = fixture(credential, 'fixed-token');
    const fixed = await prepare();
    await fixed.cache!.set('prompt', 'response');
    expect(fixed.client).toBe(source);
    const other = await fixture(credential, 'other-token').prepare();
    expect(await other.cache!.get('prompt')).toBeUndefined();
  });
});

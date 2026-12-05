import { BedrockRuntime } from '@aws-sdk/client-bedrock-runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createCacheableBedrockClient,
  prepareClientForCache,
} from '../../../src/providers/bedrock/cacheIdentity';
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
    { clientScope: 'client-scope', cacheScope: 'cache-scope', apiKey },
  );
  return { source, handle, prepare: () => prepareClientForCache(source, true) };
}

describe('Bedrock cache signing identity', () => {
  let restore: () => void;
  beforeEach(() => {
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
    expect(first.cacheIdentity).toBeDefined();
    expect((await prepare()).client).toBe(first.client);
    expect(first.client.config.requestHandler).toBe(source.config.requestHandler);

    active = { ...active, accessKeyId: 'second' };
    await source.config.credentials({ forceRefresh: true });
    const second = await prepare();
    expect(second.cacheIdentity).toBeDefined();
    expect(second.cacheIdentity).not.toBe(first.cacheIdentity);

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
      expect(first.cacheIdentity).toMatch(/^[0-9a-f]{64}$/);
      expect(second.cacheIdentity).toMatch(/^[0-9a-f]{64}$/);
      expect(first.cacheIdentity).not.toBe(second.cacheIdentity);
    },
  );

  it('preserves SDK refresh inside its five-minute window without using a cache key', async () => {
    let active = { ...credential, expiration: new Date(Date.now() + 240_000) };
    const { source, prepare, handle } = fixture(async () => active);
    const prepared = await prepare();
    expect(prepared.cacheIdentity).toBeUndefined();
    expect(prepared.client).toBe(source);
    active = { ...active, accessKeyId: 'refreshed' };
    await prepared.client.invokeModel({ modelId: 'model', body: '{}' });
    expect(handle.mock.calls[0][0].headers.authorization).toContain('Credential=refreshed/');
  });

  it('retains the client for fixed bearer tokens and bypasses caching for SDK-managed tokens', async () => {
    mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: 'ambient-token' });
    const dynamic = await fixture(credential).prepare();
    expect(dynamic.cacheIdentity).toBeUndefined();
    const { source, prepare } = fixture(credential, 'fixed-token');
    const fixed = await prepare();
    expect(fixed.cacheIdentity).toBeDefined();
    expect(fixed.client).toBe(source);
    const other = await fixture(credential, 'other-token').prepare();
    expect(other.cacheIdentity).toBeDefined();
    expect(other.cacheIdentity).not.toBe(fixed.cacheIdentity);
  });
});

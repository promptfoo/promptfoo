import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import type { BedrockAgentRuntimeClient } from '@aws-sdk/client-bedrock-agent-runtime';
import type { BedrockRuntime } from '@aws-sdk/client-bedrock-runtime';
import type { AwsCredentialIdentity } from '@smithy/types';

type BedrockClient = BedrockRuntime | BedrockAgentRuntimeClient;
type ClientFactory<Client> = (auth?: {
  credentials: AwsCredentialIdentity;
  authSchemePreference: string[];
  requestHandler: BedrockClient['config']['requestHandler'];
}) => Client;

type ClientScopes = { clientScope: string; authContext: string };

interface ClientState<Client> extends ClientScopes {
  create: ClientFactory<Client>;
  bearerProofKey?: string;
  pinned?: { client: Client; proofKey: string };
}

interface NamespaceCache {
  get(key: string): Promise<unknown>;
  set(key: string, value: string): Promise<unknown>;
  mset?(entries: { key: string; value: string }[]): Promise<unknown>;
}

type NamespaceRecord = { namespace: string; proof: string };

const clients = new WeakMap<object, ClientState<BedrockClient>>();
const pendingWrites = new Map<string, Promise<void>>();
const MAX_NAMESPACES = 64;
const HEX_32_BYTES = /^[a-f0-9]{64}$/;
const SDK_REFRESH_WINDOW_MS = 5 * 60 * 1000;

/** In-memory fingerprint for comparing client settings and authenticating random namespaces. */
export function fingerprintBedrockIdentity(...values: (string | undefined)[]): string {
  return createHmac('sha256', JSON.stringify(values))
    .update('promptfoo:bedrock:cache-identity:v2')
    .digest('hex');
}

function parseNamespaces(value: unknown): NamespaceRecord[] {
  if (typeof value !== 'string') {
    return [];
  }
  try {
    const records: unknown = JSON.parse(value);
    if (Array.isArray(records)) {
      return records
        .slice(0, MAX_NAMESPACES)
        .filter(
          (record) =>
            typeof record?.namespace === 'string' &&
            HEX_32_BYTES.test(record.namespace) &&
            typeof record.proof === 'string' &&
            HEX_32_BYTES.test(record.proof),
        );
    }
  } catch {
    // Replace a malformed index on the next write.
  }
  return [];
}

async function serializeWrite(indexKey: string, write: () => Promise<void>) {
  const result = (pendingWrites.get(indexKey) ?? Promise.resolve()).then(write, write);
  pendingWrites.set(indexKey, result);
  try {
    await result;
  } finally {
    if (pendingWrites.get(indexKey) === result) {
      pendingWrites.delete(indexKey);
    }
  }
}

/**
 * Index by the auth scheme and public access key ID. Each proof in the value binds
 * a random response-cache namespace to the full credential and configuration snapshot.
 */
function bindCache(store: NamespaceCache, proofKey: string, accessKeyId?: string): NamespaceCache {
  const scope = accessKeyId ? `sigv4:${accessKeyId}` : 'bearer';
  const indexKey = `bedrock:identity-index:v1:${createHash('sha256').update(scope).digest('hex')}`;
  const proofFor = (namespace: string) =>
    createHmac('sha256', proofKey).update(`${indexKey}:${namespace}`).digest();
  const readIndex = async () => parseNamespaces(await store.get(indexKey));
  const matches = ({ namespace, proof }: NamespaceRecord) =>
    timingSafeEqual(Buffer.from(proof, 'hex'), proofFor(namespace));

  return {
    async get(key) {
      const records = await readIndex().catch(() => []);
      const record = records.find(matches);
      return record ? store.get(`${key}:${record.namespace}`) : undefined;
    },
    set(key, value) {
      return serializeWrite(indexKey, async () => {
        const records = await readIndex();
        let record = records.find(matches);
        if (!record) {
          const namespace = randomBytes(32).toString('hex');
          record = { namespace, proof: proofFor(namespace).toString('hex') };
        }
        const ordered = [record, ...records.filter((entry) => entry !== record)];
        const registry = JSON.stringify(ordered.slice(0, MAX_NAMESPACES));
        const responseKey = `${key}:${record.namespace}`;
        // Refresh the index TTL with each write so it covers the latest response.
        if (store.mset) {
          await store.mset([
            { key: responseKey, value },
            { key: indexKey, value: registry },
          ]);
        } else {
          await store.set(responseKey, value);
          await store.set(indexKey, registry);
        }
      });
    },
  };
}

export function createCacheableBedrockClient<Client extends BedrockClient>(
  create: ClientFactory<Client>,
  { clientScope, authContext, apiKey }: ClientScopes & { apiKey?: string },
): Client {
  const client = create();
  const bearerProofKey = apiKey
    ? fingerprintBedrockIdentity(authContext, 'bearer', apiKey)
    : undefined;
  clients.set(client, { create, clientScope, authContext, bearerProofKey });
  return client;
}

export function isCurrentBedrockClient(client: object, clientScope: string): boolean {
  const state = clients.get(client);
  return !state || state.clientScope === clientScope;
}

async function resolveCacheCredentials(
  client: BedrockClient,
): Promise<AwsCredentialIdentity | undefined> {
  const preferences = await client.config.authSchemePreference?.();
  if (
    preferences?.find((name) => name === 'sigv4' || name === 'httpBearerAuth') === 'httpBearerAuth'
  ) {
    // The SDK can select its own token provider from a profile or auth scheme preference.
    return undefined;
  }
  const credentials = { ...(await client.config.credentials()) };
  if (!credentials.accessKeyId || !credentials.secretAccessKey) {
    return undefined;
  }
  if (
    credentials.expiration !== undefined &&
    !(credentials.expiration.getTime() > Date.now() + SDK_REFRESH_WINDOW_MS)
  ) {
    // Let the original client refresh and retry with a new identity outside the cache.
    return undefined;
  }
  return credentials;
}

/** Use the same identity for cache lookup, signing (including retries), and cache writes. */
export async function prepareClientForCache<Client extends BedrockClient>(
  client: Client,
  store?: NamespaceCache,
): Promise<{ client: Client; cache?: NamespaceCache }> {
  const state = clients.get(client) as ClientState<Client> | undefined;
  if (!store || !state) {
    return { client };
  }
  try {
    if (state.bearerProofKey) {
      // The request handler injects this exact token after SDK signing.
      return { client, cache: bindCache(store, state.bearerProofKey) };
    }
    const credentials = await resolveCacheCredentials(client);
    if (!credentials) {
      return { client };
    }
    const proofKey = fingerprintBedrockIdentity(
      state.authContext,
      'sigv4',
      credentials.accessKeyId,
      credentials.secretAccessKey,
      credentials.sessionToken,
      credentials.credentialScope,
      credentials.accountId,
    );
    if (state.pinned?.proofKey !== proofKey) {
      // The SDK can resolve credentials again while signing. Keep the refreshable
      // provider on the original client and give cacheable calls a fixed snapshot.
      const pinned = state.create({
        credentials,
        authSchemePreference: ['sigv4'],
        requestHandler: client.config.requestHandler,
      });
      state.pinned = { client: pinned, proofKey };
    }
    return {
      client: state.pinned.client,
      cache: bindCache(store, proofKey, credentials.accessKeyId),
    };
  } catch {
    // Preserve the original SDK auth and error handling when no identity can be pinned.
    return { client };
  }
}

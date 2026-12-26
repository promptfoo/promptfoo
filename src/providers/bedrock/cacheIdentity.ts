import { createHmac, randomBytes } from 'node:crypto';

import type { BedrockAgentRuntimeClient } from '@aws-sdk/client-bedrock-agent-runtime';
import type { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import type { BedrockRuntime } from '@aws-sdk/client-bedrock-runtime';
import type { AwsCredentialIdentity } from '@smithy/types';

type BedrockClient = BedrockRuntime | BedrockAgentRuntimeClient | BedrockAgentCoreClient;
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
}

const clients = new WeakMap<object, ClientState<BedrockClient>>();
const namespaces = new WeakMap<NamespaceCache, Map<string, string>>();
const MAX_NAMESPACES = 64;
const SDK_REFRESH_WINDOW_MS = 5 * 60 * 1000;

/** In-memory fingerprint for comparing client settings and credential snapshots. */
export function fingerprintBedrockIdentity(...values: (string | undefined)[]): string {
  return createHmac('sha256', JSON.stringify(values))
    .update('promptfoo:bedrock:cache-identity:v2')
    .digest('hex');
}

/**
 * Bind cached responses to a random, process-local namespace. The credential
 * fingerprint only lives in memory; persisting an index or verifier would let a
 * reader of the disk cache test candidate credentials offline. A new process
 * deliberately cannot reuse these entries without an independent public tenant ID.
 */
function bindCache(store: NamespaceCache, identity: string): NamespaceCache {
  let scopes = namespaces.get(store);
  if (!scopes) {
    scopes = new Map();
    namespaces.set(store, scopes);
  }
  let namespace = scopes.get(identity);
  if (!namespace) {
    namespace = randomBytes(32).toString('hex');
    scopes.set(identity, namespace);
    if (scopes.size > MAX_NAMESPACES) {
      scopes.delete(scopes.keys().next().value!);
    }
  }
  const suffix = namespace;
  return {
    get: (key) => store.get(`${key}:${suffix}`),
    set: (key, value) => store.set(`${key}:${suffix}`, value),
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
      // This client's bearer token was fixed at construction.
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
      cache: bindCache(store, proofKey),
    };
  } catch {
    // Preserve the original SDK auth and error handling when no identity can be pinned.
    return { client };
  }
}

import { createHmac } from 'node:crypto';

import type { BedrockAgentRuntimeClient } from '@aws-sdk/client-bedrock-agent-runtime';
import type { BedrockRuntime } from '@aws-sdk/client-bedrock-runtime';
import type { AwsCredentialIdentity } from '@smithy/types';

type BedrockClient = BedrockRuntime | BedrockAgentRuntimeClient;
type ClientFactory<Client> = (auth?: {
  credentials: AwsCredentialIdentity;
  authSchemePreference: string[];
  requestHandler: BedrockClient['config']['requestHandler'];
}) => Client;

type ClientScopes = { clientScope: string; cacheScope: string };

interface ClientState<Client> extends ClientScopes {
  create: ClientFactory<Client>;
  bearerIdentity?: string;
  pinned?: { client: Client; cacheIdentity: string };
}

const clients = new WeakMap<object, ClientState<BedrockClient>>();
const SDK_REFRESH_WINDOW_MS = 5 * 60 * 1000;

/** Use the credential tuple as the HMAC key. Only its domain-specific fingerprint reaches disk. */
export function fingerprintBedrockIdentity(...values: (string | undefined)[]): string {
  return createHmac('sha256', JSON.stringify(values))
    .update('promptfoo:bedrock:cache-identity:v2')
    .digest('hex');
}

export function createCacheableBedrockClient<Client extends BedrockClient>(
  create: ClientFactory<Client>,
  { clientScope, cacheScope, apiKey }: ClientScopes & { apiKey?: string },
): Client {
  const client = create();
  const bearerIdentity = apiKey
    ? fingerprintBedrockIdentity(cacheScope, 'bearer', apiKey)
    : undefined;
  clients.set(client, { create, clientScope, cacheScope, bearerIdentity });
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
  cacheEnabled: boolean,
): Promise<{ client: Client; cacheIdentity?: string }> {
  const state = clients.get(client) as ClientState<Client> | undefined;
  if (!cacheEnabled || !state) {
    return { client };
  }
  if (state.bearerIdentity) {
    // The request handler injects this exact token after SDK signing.
    return { client, cacheIdentity: state.bearerIdentity };
  }
  try {
    const credentials = await resolveCacheCredentials(client);
    if (!credentials) {
      return { client };
    }
    const cacheIdentity = fingerprintBedrockIdentity(
      state.cacheScope,
      'sigv4',
      credentials.accessKeyId,
      credentials.secretAccessKey,
      credentials.sessionToken,
      credentials.credentialScope,
      credentials.accountId,
    );
    if (state.pinned?.cacheIdentity !== cacheIdentity) {
      // The SDK can resolve credentials again while signing. Keep the refreshable
      // provider on the original client and give cacheable calls a fixed snapshot.
      const pinned = state.create({
        credentials,
        authSchemePreference: ['sigv4'],
        requestHandler: client.config.requestHandler,
      });
      state.pinned = { client: pinned, cacheIdentity };
    }
    return state.pinned;
  } catch {
    // Preserve the original SDK auth and error handling when no identity can be pinned.
    return { client };
  }
}

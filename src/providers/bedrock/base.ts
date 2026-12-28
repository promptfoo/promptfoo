/**
 * AWS Bedrock Base Provider
 *
 * Contains the abstract base class for all Bedrock providers.
 * This is extracted to avoid circular dependency issues.
 */

import { createHmac } from 'node:crypto';
import * as fs from 'fs';
import * as path from 'path';

import { getEnvInt, getEnvString } from '../../envars';
import logger from '../../logger';
import telemetry from '../../telemetry';
import { getProviderEnvLayers } from '../env';
import {
  createCacheableBedrockClient,
  fingerprintBedrockIdentity,
  isCurrentBedrockClient,
} from './cacheIdentity';
import { resolveBedrockMantleRegion } from './mantle';
import { createBedrockRequestHandler, hasProxyEnv } from './util';
import type { BedrockAgentRuntimeClient } from '@aws-sdk/client-bedrock-agent-runtime';
import type {
  BedrockRuntime,
  BedrockRuntimeClientConfig,
  GuardrailTrace,
  Trace,
} from '@aws-sdk/client-bedrock-runtime';
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from '@smithy/types';

import type { EnvOverrides } from '../../types/env';

export function missingGuardrailResult(field: string) {
  return {
    error: `Amazon Bedrock did not return a valid ${field} for the configured guardrail.`,
    metadata: { guardrailResultMissing: true },
  };
}

export interface BedrockOptions {
  accessKeyId?: string;
  apiKey?: string;
  profile?: string;
  region?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  guardrailIdentifier?: string | number;
  guardrailVersion?: string | number;
  trace?: Trace | GuardrailTrace;
  showThinking?: boolean;
  endpoint?: string;
}

type ClientKind = 'runtime' | 'agents' | 'knowledgeBase' | 'rerank';
type ClientOptions = Pick<
  BedrockRuntimeClientConfig,
  | 'region'
  | 'maxAttempts'
  | 'retryMode'
  | 'requestHandler'
  | 'credentials'
  | 'endpoint'
  | 'profile'
  | 'authSchemePreference'
  | 'token'
>;

// Rerank must not sign with a different account when the selected source has partial keys.
function rejectPartialRerankKeys(kind: ClientKind, ...keys: (string | undefined)[]) {
  if (kind === 'rerank' && keys.some((key) => key !== undefined)) {
    throw new Error(
      'Bedrock Rerank credentials are incomplete. Supply both the AWS access key ID and secret access key.',
    );
  }
}

// The SDK reads environment credentials lazily and then memoizes them. Capture
// the tuple together with its selector before any asynchronous client setup.
function readEnvironmentCredentials(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AwsCredentialIdentity | undefined {
  const {
    AWS_ACCESS_KEY_ID: accessKeyId,
    AWS_SECRET_ACCESS_KEY: secretAccessKey,
    AWS_SESSION_TOKEN: sessionToken,
    AWS_CREDENTIAL_EXPIRATION: expiration,
    AWS_CREDENTIAL_SCOPE: credentialScope,
    AWS_ACCOUNT_ID: accountId,
  } = env;
  if (!accessKeyId || !secretAccessKey) {
    return undefined;
  }
  return {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken && { sessionToken }),
    ...(expiration && { expiration: new Date(expiration) }),
    ...(credentialScope && { credentialScope }),
    ...(accountId && { accountId }),
  };
}

export function createBedrockCacheKeyHash(request: {
  params: unknown;
  region: string;
  guardrailHeaders?: Pick<BedrockOptions, 'guardrailIdentifier' | 'guardrailVersion' | 'trace'>;
}) {
  return createHmac('sha256', 'promptfoo:bedrock:cache-key:v1')
    .update(JSON.stringify(request))
    .digest('hex');
}

export abstract class AwsBedrockGenericProvider {
  modelName: string;
  env?: EnvOverrides;
  bedrock?: BedrockRuntime;
  config: BedrockOptions;
  // Explicitly credentialed Agent Runtime providers opt out for their entire lifetime.
  protected allowSharedAgentRuntimeCache = true;

  constructor(
    modelName: string,
    options: { config?: BedrockOptions; id?: string; env?: EnvOverrides } = {},
  ) {
    const { config, id, env } = options;
    this.env = env;
    this.modelName = modelName;
    this.config = config || {};
    this.id = id ? () => id : this.id;

    if (this.config.guardrailIdentifier) {
      telemetry.record('feature_used', {
        feature: 'guardrail',
        provider: 'bedrock',
      });
    }
  }

  id(): string {
    return `bedrock:${this.modelName}`;
  }

  toString(): string {
    return `[Amazon Bedrock Provider ${this.modelName}]`;
  }

  requiresApiKey(): boolean {
    return false;
  }

  protected getGuardrailSettings(overrides?: BedrockOptions) {
    // An omitted or empty prompt setting inherits the provider's guardrail.
    const id =
      overrides?.guardrailIdentifier?.toString() || this.config.guardrailIdentifier?.toString();
    const version =
      overrides?.guardrailVersion?.toString() || this.config.guardrailVersion?.toString();
    const trace = overrides?.trace || this.config.trace;
    return {
      ...(id ? { guardrailIdentifier: id } : {}),
      ...(version ? { guardrailVersion: version } : {}),
      ...(trace ? { trace: String(trace).toUpperCase() as Trace } : {}),
    };
  }

  protected checkAgentRuntimeCacheIdentity(): void {
    const { accessKeyId, profile, secretAccessKey, sessionToken } = this.config;
    if (accessKeyId || profile || secretAccessKey || sessionToken || this.getApiKey()) {
      this.allowSharedAgentRuntimeCache = false;
    }
  }

  protected getApiKey(): string | undefined {
    return this.config.apiKey || getEnvString('AWS_BEARER_TOKEN_BEDROCK');
  }

  async getCredentials(
    apiKey = this.getApiKey(),
  ): Promise<AwsCredentialIdentity | AwsCredentialIdentityProvider | undefined> {
    // 1. Explicit credentials have ABSOLUTE highest priority (as documented)
    if (this.config.accessKeyId && this.config.secretAccessKey) {
      logger.debug(`Using credentials from config file`);
      return {
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
        sessionToken: this.config.sessionToken,
      };
    }

    // 2. API key authentication as second priority
    if (apiKey) {
      logger.debug(`Using Bedrock API key authentication`);
      // For Bedrock API keys, we don't need traditional AWS credentials
      // The API key will be handled in the request headers
      return undefined;
    }

    // 3. SSO profile as third priority
    const profile = this.config.profile;
    if (profile) {
      logger.debug(`Using SSO profile: ${profile}`);
      try {
        const { fromSSO } = await import('@aws-sdk/credential-provider-sso');
        return fromSSO({ profile });
      } catch (err) {
        logger.error(`Error loading @aws-sdk/credential-provider-sso: ${err}`);
        throw new Error(
          'The @aws-sdk/credential-provider-sso package is required for SSO profiles. Please install it: npm install @aws-sdk/credential-provider-sso',
        );
      }
    }

    // 4. AWS default credential chain (lowest priority)
    logger.debug(`No explicit credentials in config, falling back to AWS default chain`);
    return undefined;
  }

  // Pick one auth source before client creation. Keep IAM key pairs and
  // their session token together when lower layers select different accounts.
  private getRuntimeAuth(kind: 'runtime' | 'rerank'): {
    apiKey?: string;
    scopedCredentials?: AwsCredentialIdentity;
    profile?: string;
  } {
    const { accessKeyId, secretAccessKey, sessionToken } = this.config;
    if (accessKeyId && secretAccessKey) {
      return {};
    }
    rejectPartialRerankKeys(kind, accessKeyId, secretAccessKey, sessionToken);
    if (this.config.apiKey) {
      return { apiKey: this.config.apiKey };
    }
    let bearer: string | undefined;
    const layers = getProviderEnvLayers(this.env);
    // Check shell credentials too, before Rerank can fall back to the default profile.
    if (kind === 'rerank') {
      layers.push(process.env);
    }
    for (const layer of layers) {
      if (!layer) {
        continue;
      }
      bearer ??= layer.AWS_BEARER_TOKEN_BEDROCK;
      if (bearer) {
        return { apiKey: bearer };
      }
      if (this.config.profile) {
        continue;
      }
      if (layer.AWS_PROFILE) {
        return { profile: layer.AWS_PROFILE, apiKey: '' };
      }
      const credentials = readEnvironmentCredentials(layer);
      if (credentials) {
        return { scopedCredentials: credentials };
      }
      rejectPartialRerankKeys(
        kind,
        layer.AWS_ACCESS_KEY_ID,
        layer.AWS_SECRET_ACCESS_KEY,
        layer.AWS_SESSION_TOKEN,
      );
    }
    return { apiKey: bearer ?? this.getApiKey() };
  }

  // The SDK memoizes the credential provider and the profile on a client. Rebuild
  // it when the caller selects another source, even for calls with caching off.
  private clientSettings(kind: ClientKind) {
    const { accessKeyId, secretAccessKey, sessionToken, endpoint } = this.config;
    const explicit = accessKeyId && secretAccessKey;
    const region = this.getRegion();
    const {
      apiKey,
      scopedCredentials,
      profile = process.env.AWS_PROFILE,
    } = kind === 'runtime' || kind === 'rerank'
      ? this.getRuntimeAuth(kind)
      : { apiKey: this.getApiKey() };
    const authContext = fingerprintBedrockIdentity(
      region,
      endpoint,
      apiKey,
      this.config.profile,
      explicit ? accessKeyId : undefined,
      explicit ? secretAccessKey : undefined,
      explicit ? sessionToken : undefined,
      profile,
      process.env.AWS_ACCESS_KEY_ID,
      process.env.AWS_SECRET_ACCESS_KEY,
      process.env.AWS_SESSION_TOKEN,
      process.env.AWS_CONFIG_FILE,
      process.env.AWS_SHARED_CREDENTIALS_FILE,
      process.env.AWS_ENDPOINT_URL,
      process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME,
      process.env.AWS_ENDPOINT_URL_BEDROCK_AGENT_RUNTIME,
    );
    // Any SDK setting (including role, container and IMDS selectors) can
    // invalidate a memoized client. Only auth settings identify cached responses.
    const awsSettings = Object.keys(process.env)
      .filter((name) => /^AWS_/i.test(name))
      .sort()
      .flatMap((name) => [name, process.env[name]]);
    const clientScope = fingerprintBedrockIdentity(
      authContext,
      JSON.stringify(scopedCredentials),
      ...awsSettings,
    );
    return { authContext, clientScope, region, apiKey, profile, endpoint, scopedCredentials };
  }

  protected isCurrentClient(client: object, kind: ClientKind = 'agents'): boolean {
    return isCurrentBedrockClient(client, this.clientSettings(kind).clientScope);
  }

  private async createClient<Client extends BedrockRuntime | BedrockAgentRuntimeClient>(
    kind: ClientKind,
    makeClient: (options: ClientOptions) => Client,
  ): Promise<Client> {
    const { authContext, clientScope, region, apiKey, profile, endpoint, scopedCredentials } =
      this.clientSettings(kind);
    if (kind === 'rerank' && apiKey) {
      throw new Error('Bedrock Rerank requires AWS credentials. Remove the Bedrock API key.');
    }
    const environmentCredentials = profile || apiKey ? undefined : readEnvironmentCredentials();
    const configuredCredentials = scopedCredentials ?? (await this.getCredentials(apiKey));
    if (kind !== 'runtime' && (configuredCredentials || apiKey)) {
      this.allowSharedAgentRuntimeCache = false;
    }
    const credentials = configuredCredentials ?? environmentCredentials;
    // Bind the default profile too so later environment changes cannot change
    // which profile this client resolves on its first request.
    const selectedProfile = profile || (!credentials && !apiKey ? 'default' : undefined);
    const bearer = kind === 'agents' ? undefined : apiKey;
    // Agent Runtime uses the SDK transport unless it needs a proxy or bearer header.
    const handler =
      kind === 'runtime' || hasProxyEnv() || bearer
        ? await createBedrockRequestHandler({ apiKey: kind === 'runtime' ? undefined : bearer })
        : undefined;
    const options: ClientOptions = {
      region,
      maxAttempts: getEnvInt('AWS_BEDROCK_MAX_RETRIES', 10),
      retryMode: 'adaptive',
      ...(handler ? { requestHandler: handler } : {}),
      ...(credentials ? { credentials } : {}),
      ...(selectedProfile ? { profile: selectedProfile } : {}),
      ...(endpoint && (kind === 'runtime' || kind === 'rerank') ? { endpoint } : {}),
    };
    if (kind === 'runtime') {
      if (bearer) {
        options.token = { token: bearer };
        options.authSchemePreference = ['httpBearerAuth'];
      } else if (configuredCredentials || apiKey === '') {
        options.authSchemePreference = ['sigv4'];
      }
    }
    return createCacheableBedrockClient((auth) => makeClient({ ...options, ...auth }), {
      clientScope,
      authContext,
      apiKey: bearer,
    });
  }

  protected async createAgentRuntimeClient(kind: 'agents' | 'knowledgeBase' | 'rerank') {
    try {
      const { BedrockAgentRuntimeClient } = await import('@aws-sdk/client-bedrock-agent-runtime');
      return this.createClient(kind, (options) => new BedrockAgentRuntimeClient(options));
    } catch (err) {
      logger.error('Error loading @aws-sdk/client-bedrock-agent-runtime', { error: err });
      throw new Error(
        'The @aws-sdk/client-bedrock-agent-runtime package is required. Please install it: npm install @aws-sdk/client-bedrock-agent-runtime',
      );
    }
  }

  async getBedrockInstance() {
    if (!this.bedrock || !this.isCurrentClient(this.bedrock, 'runtime')) {
      const { BedrockRuntime } = await import('@aws-sdk/client-bedrock-runtime').catch((err) => {
        logger.error('Error loading @aws-sdk/client-bedrock-runtime', { error: err });
        throw new Error(
          'The @aws-sdk/client-bedrock-runtime package is required as a peer dependency. Please install it in your project or globally.',
        );
      });
      this.bedrock = await this.createClient('runtime', (options) => new BedrockRuntime(options));
    }
    return this.bedrock;
  }

  getRegion(): string {
    return resolveBedrockMantleRegion(this.config, this.env, 'us-east-1');
  }
}

/** Load image data from a file:// path or return already encoded data. */
export function loadBedrockImageData(imagePath: string): { data?: string; error?: string } {
  if (imagePath.startsWith('file://')) {
    const filePath = imagePath.slice(7);
    // Resolve to absolute path and validate no path traversal
    const resolvedPath = path.resolve(filePath);
    if (filePath.includes('..') && resolvedPath !== path.resolve(path.normalize(filePath))) {
      return { error: `Invalid image path (path traversal detected): ${filePath}` };
    }
    if (!fs.existsSync(resolvedPath)) {
      return { error: `Image file not found: ${resolvedPath}` };
    }
    return { data: fs.readFileSync(resolvedPath).toString('base64') };
  }
  // Assume it's already base64
  return { data: imagePath };
}

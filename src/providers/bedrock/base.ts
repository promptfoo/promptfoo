/**
 * AWS Bedrock Base Provider
 *
 * Contains the abstract base class for all Bedrock providers.
 * This is extracted to avoid circular dependency issues.
 */

import { createHmac } from 'node:crypto';
import * as fs from 'fs';
import * as path from 'path';

import { getEnvInt, getEnvString, getMergedEnvOverrides } from '../../envars';
import logger from '../../logger';
import telemetry from '../../telemetry';
import {
  getAwsCredentialCacheNamespace,
  getAwsCredentialProviderOptions,
  getAwsEndpointCacheNamespace,
  getAwsSdkProfile,
  resolveAwsCredentials,
} from '../awsCredentials';
import { getScopedAwsEndpointOptions } from '../awsEndpointConfig';
import { getProviderEnvLayers } from '../env';
import { getOpaqueCredentialCacheNamespace } from '../opaqueCredentialCache';
import { createEnvironmentScopedState, destroyScopedClient } from '../scopedState';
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

type ClientKind = 'runtime' | 'agents' | 'knowledgeBase';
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
  private readonly getSdkState = createEnvironmentScopedState(
    () => ({
      cacheNamespace: this.selectResponseCacheNamespace(),
      client: undefined as BedrockRuntime | undefined,
      initialization: undefined as Promise<BedrockRuntime> | undefined,
    }),
    (state) =>
      destroyScopedClient(state.client, state.initialization, (error) =>
        logger.warn('Error destroying late SDK client', { error }),
      ),
  );
  protected get responseCacheNamespace(): string | undefined {
    return this.getSdkState().cacheNamespace;
  }

  protected selectResponseCacheNamespace(iamConfig = this.config): string | undefined {
    if (this.config.accessKeyId && this.config.secretAccessKey) {
      // Older clients could overwrite SigV4 with a bearer header but cache the
      // response under these IAM keys. Migrate this family even after the bearer
      // is removed, when the same legacy key could still identify that response.
      return ['bedrock-iam-v1', getAwsEndpointCacheNamespace(this.env)].filter(Boolean).join(':');
    }
    const bearer = this.getApiKey();
    if (bearer) {
      // Auth metadata already partitions config and environment bearers.
      // Include a separate identity when only the provider sees the token.
      const bearerNamespace =
        bearer === (this.config.apiKey || getEnvString('AWS_BEARER_TOKEN_BEDROCK'))
          ? undefined
          : getOpaqueCredentialCacheNamespace(bearer);
      return (
        [bearerNamespace, getAwsEndpointCacheNamespace(this.env)].filter(Boolean).join(':') ||
        undefined
      );
    }
    const namespace = getAwsCredentialCacheNamespace(iamConfig, this.env);
    // A provider-level empty value masks a lower bearer identity. Keep that
    // selection separate even when IAM discovery otherwise uses the legacy key.
    return bearer === '' && getEnvString('AWS_BEARER_TOKEN_BEDROCK')
      ? `bedrock-bearer-cleared:${namespace ?? 'default'}`
      : namespace;
  }
  modelName: string;
  env?: EnvOverrides;
  private injectedBedrock?: BedrockRuntime;
  get bedrock(): BedrockRuntime | undefined {
    return this.injectedBedrock ?? this.getSdkState().client;
  }
  set bedrock(client: BedrockRuntime | undefined) {
    this.injectedBedrock = client || undefined;
    if (!client) {
      this.getSdkState.reset();
    }
  }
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
    return (
      this.config.apiKey ||
      (this.env?.AWS_BEARER_TOKEN_BEDROCK ?? getEnvString('AWS_BEARER_TOKEN_BEDROCK'))
    );
  }

  protected getProfile(): string | undefined {
    const config =
      !(this.config.accessKeyId && this.config.secretAccessKey) && this.getApiKey()
        ? { ...this.config, profile: undefined }
        : this.config;
    return getAwsSdkProfile(config, this.env);
  }

  async getCredentials(
    apiKey = this.getApiKey(),
  ): Promise<AwsCredentialIdentity | AwsCredentialIdentityProvider | undefined> {
    if (!(this.config.accessKeyId && this.config.secretAccessKey) && apiKey) {
      return undefined;
    }
    return resolveAwsCredentials(this.config, this.env);
  }

  protected getIamCredentialConfig() {
    // These SDK paths historically ignored provider-only bearer tokens. A
    // configured/environment bearer bypassed only the explicit SSO profile;
    // these clients still discovered IAM credentials independently.
    return !(this.config.accessKeyId && this.config.secretAccessKey) &&
      (this.config.apiKey || getEnvString('AWS_BEARER_TOKEN_BEDROCK'))
      ? { ...this.config, profile: undefined }
      : this.config;
  }

  protected getScopedEndpointOptions(
    serviceId: string,
    options: Parameters<typeof getScopedAwsEndpointOptions>[1],
  ) {
    return getScopedAwsEndpointOptions(serviceId, options, getMergedEnvOverrides(this.env));
  }

  /** Keep released IAM discovery for agent-runtime and async media/S3 clients. */
  async getIamCredentialOptions(serviceId = 'Bedrock Agent Runtime') {
    const config = this.getIamCredentialConfig();
    const credentials = await resolveAwsCredentials(config, this.env);
    const profile = getAwsSdkProfile(config, this.env);
    const sdkOptions = {
      ...getAwsCredentialProviderOptions(this.env),
      ...(profile === undefined ? {} : { profile }),
    };
    return {
      ...sdkOptions,
      ...(await this.getScopedEndpointOptions(serviceId, sdkOptions)),
      ...(credentials ? { credentials } : {}),
    };
  }

  private getRuntimeAuth(): {
    apiKey?: string;
    scopedCredentials?: AwsCredentialIdentity;
    profile?: string;
  } {
    if (this.config.accessKeyId && this.config.secretAccessKey) {
      return {};
    }
    if (this.config.apiKey) {
      return { apiKey: this.config.apiKey };
    }
    let bearer: string | undefined;
    for (const layer of getProviderEnvLayers(this.env)) {
      if (!layer) {
        continue;
      }
      bearer ??= layer.AWS_BEARER_TOKEN_BEDROCK;
      if (bearer) {
        return { apiKey: bearer };
      }
      if (!this.config.profile && layer.AWS_PROFILE) {
        return { profile: layer.AWS_PROFILE, apiKey: '' };
      }
      const credentials = readEnvironmentCredentials(layer);
      if (credentials && !this.config.profile) {
        return { apiKey: '', scopedCredentials: credentials };
      }
    }
    return { apiKey: bearer ?? this.getApiKey() };
  }

  // The SDK memoizes the credential provider and the profile on a client. Rebuild
  // it when the caller selects another source, even for calls with caching off.
  private clientSettings(runtime: boolean) {
    const { accessKeyId, secretAccessKey, sessionToken, endpoint } = this.config;
    const explicit = accessKeyId && secretAccessKey;
    const region = this.getRegion();
    const {
      apiKey,
      scopedCredentials,
      profile = this.getProfile() ?? process.env.AWS_PROFILE,
    } = runtime ? this.getRuntimeAuth() : { apiKey: this.getApiKey() };
    const authContext = fingerprintBedrockIdentity(
      region,
      endpoint,
      apiKey,
      this.config.profile,
      this.responseCacheNamespace,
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

  protected isCurrentClient(client: object, runtime = false): boolean {
    return isCurrentBedrockClient(client, this.clientSettings(runtime).clientScope);
  }

  private async createClient<Client extends BedrockRuntime | BedrockAgentRuntimeClient>(
    kind: ClientKind,
    makeClient: (options: ClientOptions) => Client,
    settings: ReturnType<AwsBedrockGenericProvider['clientSettings']>,
  ): Promise<Client> {
    const { authContext, clientScope, region, apiKey, profile, endpoint } = settings;
    const environmentCredentials = profile || apiKey ? undefined : readEnvironmentCredentials();
    const auth =
      kind === 'runtime'
        ? await this.getBedrockAuthOptions(apiKey, profile)
        : await this.getIamCredentialOptions();
    const configuredCredentials = auth.credentials;
    if (kind !== 'runtime' && (configuredCredentials || apiKey)) {
      this.allowSharedAgentRuntimeCache = false;
    }
    const credentials = configuredCredentials ?? environmentCredentials;
    // Bind the default profile too so later environment changes cannot change
    // which profile this client resolves on its first request.
    const selectedProfile = profile || (!credentials && !apiKey ? 'default' : undefined);
    const bearer =
      kind === 'agents' || (this.config.accessKeyId && this.config.secretAccessKey)
        ? undefined
        : apiKey;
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
      ...auth,
      ...(kind === 'runtime' && endpoint ? { endpoint } : {}),
    };
    if (kind === 'runtime') {
      if (bearer) {
        options.token = { token: bearer };
        options.authSchemePreference = ['httpBearerAuth'];
      } else if (
        apiKey === '' &&
        !configuredCredentials &&
        !profile &&
        process.env.AWS_BEARER_TOKEN_BEDROCK
      ) {
        options.authSchemePreference = ['httpBearerAuth'];
      } else if (configuredCredentials || apiKey === '' || profile) {
        options.authSchemePreference = ['sigv4'];
      }
    }
    return createCacheableBedrockClient((auth) => makeClient({ ...options, ...auth }), {
      clientScope,
      authContext,
      apiKey: bearer,
    });
  }

  protected async createAgentRuntimeClient(kind: 'agents' | 'knowledgeBase') {
    const settings = this.clientSettings(false);
    try {
      const { BedrockAgentRuntimeClient } = await import('@aws-sdk/client-bedrock-agent-runtime');
      return this.createClient(kind, (options) => new BedrockAgentRuntimeClient(options), settings);
    } catch (err) {
      logger.error('Error loading @aws-sdk/client-bedrock-agent-runtime', { error: err });
      throw new Error(
        'The @aws-sdk/client-bedrock-agent-runtime package is required. Please install it: npm install @aws-sdk/client-bedrock-agent-runtime',
      );
    }
  }

  protected async getBedrockAuthOptions(apiKey = this.getApiKey(), profile = this.getProfile()) {
    const credentials = await this.getCredentials(apiKey);
    const sdkOptions = {
      ...getAwsCredentialProviderOptions(this.env),
      ...(profile === undefined ? {} : { profile }),
    };
    return {
      ...sdkOptions,
      ...(await this.getScopedEndpointOptions('Bedrock Runtime', {
        ...sdkOptions,
        endpoint: this.config.endpoint,
      })),
      ...(credentials ? { credentials } : {}),
      ...(!credentials && apiKey === '' && process.env.AWS_BEARER_TOKEN_BEDROCK
        ? { token: { token: '' } }
        : {}),
    };
  }

  // Coalesce construction in this scope and allow retry after a failed setup.
  protected async loadClient<T extends object>(
    state: { client?: T; initialization?: Promise<T> },
    create: () => Promise<T>,
    runtime = false,
  ): Promise<T> {
    if (state.client && this.isCurrentClient(state.client, runtime)) {
      return state.client;
    }
    return (state.initialization ??= create()
      .then((client) => {
        state.client = client;
        return client;
      })
      .finally(() => {
        state.initialization = undefined;
      }));
  }

  async getBedrockInstance() {
    if (this.injectedBedrock) {
      return this.injectedBedrock;
    }
    return this.loadClient(
      this.getSdkState(),
      async () => {
        const settings = this.clientSettings(true);
        const { BedrockRuntime } = await import('@aws-sdk/client-bedrock-runtime').catch((err) => {
          logger.error('Error loading @aws-sdk/client-bedrock-runtime', { error: err });
          throw new Error(
            'The @aws-sdk/client-bedrock-runtime package is required as a peer dependency. Please install it in your project or globally.',
          );
        });
        return this.createClient('runtime', (options) => new BedrockRuntime(options), settings);
      },
      true,
    );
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

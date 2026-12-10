/**
 * AWS Bedrock Base Provider
 *
 * Contains the abstract base class for all Bedrock providers.
 * This is extracted to avoid circular dependency issues.
 */

import { createHmac } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { getEnvInt, getEnvString } from '../../envars';
import logger from '../../logger';
import telemetry from '../../telemetry';
import { resolveBedrockMantleRegion } from './mantle';
import { createBedrockRequestHandler } from './util';
import type { BedrockRuntime, GuardrailTrace, Trace } from '@aws-sdk/client-bedrock-runtime';
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from '@smithy/types';

import type { EnvOverrides } from '../../types/env';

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

const BEDROCK_CACHE_KEY_HMAC_KEY = 'promptfoo:bedrock:cache-key:v1';

function hashBedrockCacheValue(value: unknown) {
  return createHmac('sha256', BEDROCK_CACHE_KEY_HMAC_KEY)
    .update(JSON.stringify(value) ?? '')
    .digest('hex');
}

function getNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function fingerprintBedrockAuthValue(authSource: string, value: string, index: number) {
  return createHmac('sha256', value)
    .update(`${BEDROCK_CACHE_KEY_HMAC_KEY}:${authSource}:${index}`)
    .digest('hex');
}

function getBedrockAuthCacheNamespace(authSource: string, values: (string | undefined)[]) {
  return hashBedrockCacheValue([
    authSource,
    ...values.map((value, index) =>
      value ? fingerprintBedrockAuthValue(authSource, value, index) : undefined,
    ),
  ]);
}

function createBedrockAuthCacheMetadata({ config }: { config: BedrockOptions }) {
  const bearerConfig = getNonEmptyString(config.apiKey);
  const bearerEnv = getNonEmptyString(getEnvString('AWS_BEARER_TOKEN_BEDROCK'));
  const accessKeyId = getNonEmptyString(config.accessKeyId);
  const secretAccessKey = getNonEmptyString(config.secretAccessKey);
  const sessionToken = getNonEmptyString(config.sessionToken);
  const profile = getNonEmptyString(config.profile);
  const hasExplicitCredentials = Boolean(accessKeyId && secretAccessKey);
  const authSource = hasExplicitCredentials
    ? 'explicit-credentials'
    : bearerConfig
      ? 'bearer-config'
      : bearerEnv
        ? 'bearer-env'
        : profile
          ? 'profile'
          : 'default';
  const credentialNamespace =
    authSource === 'bearer-config'
      ? getBedrockAuthCacheNamespace(authSource, [bearerConfig])
      : authSource === 'bearer-env'
        ? getBedrockAuthCacheNamespace(authSource, [bearerEnv])
        : authSource === 'explicit-credentials'
          ? getBedrockAuthCacheNamespace(authSource, [accessKeyId, secretAccessKey, sessionToken])
          : authSource === 'profile'
            ? getBedrockAuthCacheNamespace(authSource, [profile])
            : undefined;

  return {
    authSource,
    credentialNamespace,
    endpoint: config.endpoint,
    hasExplicitCredentials,
    hasSessionToken: hasExplicitCredentials && Boolean(sessionToken),
  };
}

export function createBedrockCacheKeyHash({
  config,
  params,
  region,
  guardrailHeaders,
}: {
  config: BedrockOptions;
  params: unknown;
  region: string;
  guardrailHeaders?: Pick<BedrockOptions, 'guardrailIdentifier' | 'guardrailVersion' | 'trace'>;
}) {
  const authFingerprint = hashBedrockCacheValue(createBedrockAuthCacheMetadata({ config }));

  return `${authFingerprint}:${hashBedrockCacheValue({
    params,
    region,
    guardrailHeaders,
  })}`;
}

export abstract class AwsBedrockGenericProvider {
  modelName: string;
  env?: EnvOverrides;
  bedrock?: BedrockRuntime;
  config: BedrockOptions;
  // Agent Runtime clients are reused. Once one sees configured credentials, its
  // responses cannot safely enter a shared cache, even if the config is later cleared.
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

  async getCredentials(): Promise<
    AwsCredentialIdentity | AwsCredentialIdentityProvider | undefined
  > {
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
    const apiKey = this.getApiKey();
    if (apiKey) {
      logger.debug(`Using Bedrock API key authentication`);
      // For Bedrock API keys, we don't need traditional AWS credentials
      // The API key will be handled in the request headers
      return undefined;
    }

    // 3. SSO profile as third priority
    if (this.config.profile) {
      logger.debug(`Using SSO profile: ${this.config.profile}`);
      try {
        const { fromSSO } = await import('@aws-sdk/credential-provider-sso');
        return fromSSO({ profile: this.config.profile });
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

  async getBedrockInstance() {
    if (!this.bedrock) {
      const handler = await createBedrockRequestHandler({ apiKey: this.getApiKey() });

      try {
        const { BedrockRuntime } = await import('@aws-sdk/client-bedrock-runtime');
        const credentials = await this.getCredentials();

        const bedrock = new BedrockRuntime({
          region: this.getRegion(),
          maxAttempts: getEnvInt('AWS_BEDROCK_MAX_RETRIES', 10),
          retryMode: 'adaptive',
          requestHandler: handler,
          ...(credentials ? { credentials } : {}),
          ...(this.config.endpoint ? { endpoint: this.config.endpoint } : {}),
        });

        this.bedrock = bedrock;
      } catch (err) {
        logger.error(`Error creating BedrockRuntime: ${err}`);
        throw new Error(
          'The @aws-sdk/client-bedrock-runtime package is required as a peer dependency. Please install it in your project or globally.',
        );
      }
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

import { getEnvString, getProviderEnvString } from '../../envars';
import { resolveProviderEnv } from '../env';

import type { EnvOverrides } from '../../types/env';

// These settings are interpreted only by the native Runtime SDK. In particular,
// apiBaseUrl must never silently override a requested SDK endpoint or policy.
export function assertBedrockHttpConfig(...configs: (Record<string, any> | undefined)[]): void {
  const unsupported = ['endpoint', 'guardrailIdentifier', 'guardrailVersion', 'trace'].filter(
    (key) => configs.some((config) => config?.[key] != null && config[key] !== ''),
  );
  if (unsupported.length > 0) {
    throw new Error(
      `The Amazon Bedrock HTTP adapter does not support ${unsupported.join(', ')}. ` +
        'Use a Bedrock Runtime InvokeModel or Converse model ID for native guardrails and endpoint overrides. ' +
        'For a compatible HTTP proxy, configure apiBaseUrl instead of endpoint.',
    );
  }
}

// Native and Mantle clients share region precedence. Provider values precede ambient
// aliases, and each client supplies its own default region.
export function resolveBedrockMantleRegion(
  config: Record<string, any>,
  env: EnvOverrides | undefined,
  defaultRegion: string,
): string {
  return (
    config.region ||
    resolveProviderEnv(env, ['AWS_BEDROCK_REGION', 'AWS_REGION', 'AWS_DEFAULT_REGION'])?.value ||
    defaultRegion
  );
}

export function resolveBedrockMantleApiKey(
  config: Record<string, any>,
  env?: EnvOverrides,
): string | undefined {
  // Ignore an unresolved `{{ env.* }}` template (the referenced var wasn't set). Otherwise the
  // literal would be sent as the bearer token and the eval would fail with a confusing 401
  // instead of the actionable missing-key error the factories raise; fall through to the env
  // var instead.
  const explicitKey =
    typeof config.apiKey === 'string' && !config.apiKey.includes('{{') ? config.apiKey : undefined;
  // Explicit AWS credentials/profile select the target's principal ahead of environment
  // bearer tokens. Include partial tuples so validation fails instead of using another account.
  // Match the token provider's treatment of empty values and unresolved templates.
  const hasExplicitAwsCredentials = [
    'accessKeyId',
    'secretAccessKey',
    'sessionToken',
    'profile',
  ].some((key) => {
    const value = config[key];
    return typeof value === 'string' && value.trim() && !value.includes('{{');
  });
  // Optional-auth custom endpoints also suppress all ambient authentication.
  // An explicitly configured bearer token retains highest priority in either case.
  if (config.apiKeyRequired === false || hasExplicitAwsCredentials) {
    return explicitKey || undefined;
  }
  return (
    explicitKey ||
    getProviderEnvString(env, 'AWS_BEARER_TOKEN_BEDROCK') ||
    getEnvString('AWS_BEARER_TOKEN_BEDROCK')
  );
}

export function getBedrockMantleOrigin(region: string): string {
  // Reject malformed regions before interpolating a host that receives a bearer token.
  if (!/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region)) {
    throw new Error(
      `Invalid AWS region "${region}" for the Bedrock mantle endpoint. Expected a region like ` +
        `"us-east-2". Set a valid region via config.region, AWS_BEDROCK_REGION, or AWS_REGION ` +
        `(or supply config.apiBaseUrl to target a custom endpoint).`,
    );
  }
  return `https://bedrock-mantle.${region}.api.aws`;
}

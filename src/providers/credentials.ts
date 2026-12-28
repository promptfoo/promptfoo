import { getEnvString, getProviderEnvString } from '../envars';
import { resolveProviderEnv } from './env';

interface CredentialOptions {
  apiKey?: string;
  apiKeyEnvar?: string;
}

/** A named credential selects its own namespace, rather than falling back to another vendor. */
export function resolveProviderApiKey(
  config: CredentialOptions | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
  defaultEnvars: readonly string[],
  ambientEnvars: readonly string[] = defaultEnvars,
): string | undefined {
  if (config?.apiKey) {
    return config.apiKey;
  }
  const envars = config?.apiKeyEnvar ? [config.apiKeyEnvar] : defaultEnvars;
  return resolveProviderEnv(env, envars, config?.apiKeyEnvar ? envars : ambientEnvars)?.value;
}

interface ConfiguredProvider {
  config: CredentialOptions;
  env?: Readonly<Record<string, string | undefined>>;
}

function getKey(provider: ConfiguredProvider, name = provider.config.apiKeyEnvar) {
  return name ? (getProviderEnvString(provider.env, name) ?? getEnvString(name)) : undefined;
}

export function resolveConfiguredApiKey(provider: ConfiguredProvider): string | undefined {
  return provider.config.apiKey ?? getKey(provider);
}

/** These providers also try their vendor key when the named variable is missing. */
export function resolveApiKeyWithFallback(provider: ConfiguredProvider, defaultEnvar: string) {
  return provider.config.apiKey || (getKey(provider) ?? getKey(provider, defaultEnvar));
}

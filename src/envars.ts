import './updates/initialProcessEnvironment';
import {
  getEnvOverridesProvider,
  getExplicitProviderEnv,
  getProviderEnvOverrides,
} from './envOverrides';
import { loadEnvFiles } from './util/envFile';

import type { EnvOverrides } from './types/env';

loadEnvFiles();

// Provider overrides include arbitrary environment names used by configs and templates.
export type EnvVarKey = keyof EnvOverrides;

/** Read explicit, registered, then retained provider values without consulting process.env. */
export function getProviderEnvString(
  env: EnvOverrides | undefined,
  key: EnvVarKey,
): string | undefined {
  for (const layer of [getExplicitProviderEnv(env), getEnvOverrides('provider'), env]) {
    if (layer && Object.prototype.hasOwnProperty.call(layer, key)) {
      const value = layer[key];
      if (value !== undefined) {
        return String(value);
      }
    }
  }
  return undefined;
}

/** Reads one config layer without mixing in process.env; a missing or failed provider is unset. */
export function getEnvOverrides(
  layer: 'suite' | 'file' | 'provider' = 'suite',
): EnvOverrides | undefined {
  try {
    return layer === 'provider' ? getProviderEnvOverrides() : getEnvOverridesProvider()?.(layer);
  } catch {
    // All environment reads must still fall back normally when registration fails.
    return undefined;
  }
}

/** Environment inherited by child processes, including invocation-local file values. */
export function getProcessEnv(): NodeJS.ProcessEnv {
  const fileEnv = getEnvOverrides('file');
  return fileEnv
    ? {
        ...process.env,
        ...Object.fromEntries(Object.entries(fileEnv).filter(([, value]) => value !== undefined)),
      }
    : process.env;
}

/**
 * Get an environment variable.
 * @param key The name of the environment variable.
 * @param defaultValue Optional default value if the environment variable is not set.
 * @returns The value of the environment variable, or the default value if provided.
 */
export function getEnvString(key: EnvVarKey): string | undefined;
export function getEnvString(key: EnvVarKey, defaultValue: string): string;
export function getEnvString(key: EnvVarKey, defaultValue?: string): string | undefined {
  // Keep provider values out of the template and subprocess environment layers.
  for (const layer of ['provider', 'suite'] as const) {
    const envValue = getEnvOverrides(layer)?.[key];
    if (envValue !== undefined) {
      return String(envValue);
    }
  }

  const value = getEnvOverrides('file')?.[key] ?? process.env[key];
  if (value === undefined) {
    return defaultValue;
  }
  return value;
}

/**
 * Get a boolean environment variable.
 * @param key The name of the environment variable.
 * @param defaultValue Optional default value if the environment variable is not set.
 * @returns The boolean value of the environment variable, or the default value if provided.
 */
export function getEnvBool(key: EnvVarKey, defaultValue?: boolean): boolean {
  return parseEnvBool(getEnvString(key), defaultValue);
}

export function parseEnvBool(input: string | undefined, defaultValue?: boolean): boolean {
  const value = input || defaultValue;
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return ['1', 'true', 'yes', 'yup', 'yeppers'].includes(value.toLowerCase());
  }
  return Boolean(defaultValue);
}

/** Suite flags can restrict template access to process.env, but cannot lift operator restrictions. */
export function isTemplateProcessEnvDisabled(): boolean {
  const disabled = (env: Record<string, string | undefined>) =>
    parseEnvBool(env.PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS, parseEnvBool(env.PROMPTFOO_SELF_HOSTED));
  return (
    disabled(process.env) ||
    disabled(getEnvOverrides('file') ?? {}) ||
    disabled(getEnvOverrides() ?? {})
  );
}

/**
 * Get an integer environment variable.
 * @param key The name of the environment variable.
 * @param defaultValue Optional default value if the environment variable is not set.
 * @returns The integer value of the environment variable, or the default value if provided.
 */
export function getEnvInt(key: EnvVarKey): number | undefined;
export function getEnvInt(key: EnvVarKey, defaultValue: number): number;
export function getEnvInt(key: EnvVarKey, defaultValue?: number): number | undefined {
  const str = getEnvString(key);
  if (str === undefined || str === '') {
    return defaultValue;
  }
  const parsedValue = Number.parseInt(str, 10);
  if (!Number.isNaN(parsedValue)) {
    return parsedValue;
  }
  return defaultValue;
}

/**
 * Get a float environment variable.
 * @param key The name of the environment variable.
 * @param defaultValue Optional default value if the environment variable is not set.
 * @returns The float value of the environment variable, or the default value if provided.
 */
export function getEnvFloat(key: EnvVarKey): number | undefined;
export function getEnvFloat(key: EnvVarKey, defaultValue: number): number;
export function getEnvFloat(key: EnvVarKey, defaultValue?: number): number | undefined {
  const str = getEnvString(key);
  if (str === undefined || str === '') {
    return defaultValue;
  }
  const parsedValue = Number.parseFloat(str);
  if (!Number.isNaN(parsedValue)) {
    return parsedValue;
  }
  return defaultValue;
}

/**
 * Get the timeout in milliseconds for each individual test case/provider API call.
 * When this timeout is reached, that specific test is marked as an error.
 * @param defaultValue Optional default value if the environment variable is not set. Defaults to 0 (no timeout).
 * @returns The timeout value in milliseconds, or the default value if not set.
 */
export function getEvalTimeoutMs(defaultValue: number = 0): number {
  return getEnvInt('PROMPTFOO_EVAL_TIMEOUT_MS', defaultValue);
}

/**
 * Get the maximum total runtime in milliseconds for the entire evaluation process.
 * When this timeout is reached, all remaining tests are marked as errors and the evaluation ends.
 * @param defaultValue Optional default value if the environment variable is not set. Defaults to 0 (no limit).
 * @returns The max duration in milliseconds, or the default value if not set.
 */
export function getMaxEvalTimeMs(defaultValue: number = 0): number {
  return getEnvInt('PROMPTFOO_MAX_EVAL_TIME_MS', defaultValue);
}

/**
 * Check if the application is running in a CI environment.
 * @returns True if running in a CI environment, false otherwise.
 */
export function isCI() {
  const hasIdentifier = (key: EnvVarKey) => {
    const value = getEnvString(key);
    // Keep explicit false/0 opt-outs while accepting build IDs, versions and URLs.
    return Boolean(value && !['false', '0'].includes(value.toLowerCase()));
  };
  return (
    getEnvBool('CI') ||
    getEnvBool('GITHUB_ACTIONS') ||
    getEnvBool('TRAVIS') ||
    getEnvBool('CIRCLECI') ||
    getEnvBool('JENKINS') ||
    hasIdentifier('JENKINS_URL') ||
    getEnvBool('GITLAB_CI') ||
    getEnvBool('APPVEYOR') ||
    hasIdentifier('CODEBUILD_BUILD_ID') ||
    getEnvBool('TF_BUILD') ||
    hasIdentifier('BITBUCKET_COMMIT') ||
    getEnvBool('BUDDY') ||
    getEnvBool('BUILDKITE') ||
    hasIdentifier('TEAMCITY_VERSION')
  );
}

/**
 * Check if the application is running in a non-interactive environment.
 * This includes CI environments, cron jobs, SSH scripts without TTY, etc.
 * @returns True if running in a non-interactive environment, false otherwise.
 */
export function isNonInteractive() {
  return isCI() || !process.stdin.isTTY || !process.stdout.isTTY;
}

export function parseEnvFloat(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseFloat(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

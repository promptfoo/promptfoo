import fs from 'fs';
import path from 'path';

import { getProcessEnv } from '../../envars';
import { applyApiKeyToCliEnv, type CodexApiKeyGatingConfig } from './codexApiKeyGating';

const MINIMAL_CLI_ENV_KEYS = [
  'PATH',
  'Path',
  'HOME',
  'USER',
  'USERNAME',
  'USERPROFILE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SHELL',
  'COMSPEC',
  'SystemRoot',
  'PATHEXT',
  'LANG',
  'LC_ALL',
  'TERM',
] as const;

const COMMON_OPTIONAL_PROCESS_ENV_KEYS = [
  'CODEX_HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'NODE_EXTRA_CA_CERTS',
  'SSH_AUTH_SOCK',
  'GIT_SSH_COMMAND',
] as const;

function getMinimalProcessEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  const processEnv = getProcessEnv();
  for (const key of MINIMAL_CLI_ENV_KEYS) {
    const value = processEnv[key];
    if (typeof value === 'string' && value.length > 0) {
      env[key] = value;
    }
  }
  return env;
}

// Resolve and gate credentials on every invocation, including reused providers.
export function buildCodexCliEnv(
  config: CodexApiKeyGatingConfig & { inherit_process_env?: boolean },
  apiKey: string | undefined,
): Record<string, string> {
  const inheritProcessEnv = config.inherit_process_env === true;
  const cliEnv = Object.fromEntries(
    Object.entries(config.cli_env ?? {}).map(([key, value]) => [key, String(value)]),
  );
  const env = {
    ...(inheritProcessEnv ? getProcessEnv() : getMinimalProcessEnv()),
    ...cliEnv,
  };

  // Sort keys for stable cache key generation
  const sortedEnv: Record<string, string> = {};
  for (const key of Object.keys(env).sort()) {
    const value = env[key];
    if (value !== undefined) {
      sortedEnv[key] = value;
    }
  }

  applyApiKeyToCliEnv(sortedEnv, config, apiKey);
  return sortedEnv;
}

export function getIgnoredProviderEnvKeys(
  providerEnv: Record<string, unknown> | undefined,
  cliEnv: Record<string, unknown> = {},
): string[] {
  return Object.keys(providerEnv ?? {})
    .filter((key) => key !== 'OPENAI_API_KEY' && key !== 'CODEX_API_KEY' && !(key in cliEnv))
    .sort();
}

export function getOmittedOptionalProcessEnvKeys(
  env: Record<string, string>,
  shouldWarnForSshEnv: boolean,
): string[] {
  return COMMON_OPTIONAL_PROCESS_ENV_KEYS.filter(
    (key) =>
      typeof process.env[key] === 'string' &&
      !(key in env) &&
      (shouldWarnForSshEnv || (key !== 'SSH_AUTH_SOCK' && key !== 'GIT_SSH_COMMAND')),
  );
}

export function assertCodexWorkingDirectory(workingDir: string): void {
  let stats: fs.Stats;
  try {
    stats = fs.statSync(workingDir);
  } catch (err) {
    throw new Error(
      `Working directory ${workingDir} does not exist or isn't accessible: ${(err as Error).message}`,
    );
  }

  if (!stats.isDirectory()) {
    throw new Error(`Working directory ${workingDir} is not a directory`);
  }
}

export function findGitRepositoryRoot(workingDir: string): string | undefined {
  let currentDir = path.resolve(workingDir);

  while (true) {
    if (fs.existsSync(path.join(currentDir, '.git'))) {
      return currentDir;
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      return undefined;
    }
    currentDir = parentDir;
  }
}

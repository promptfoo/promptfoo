import fs from 'fs';
import path from 'path';

import { getProcessEnv } from '../../envars';
import { type CodexApiKeyGatingConfig, shouldInjectApiKey } from './codexApiKeyGating';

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
  // Tells `promptfoo online capture` hooks in the user's Codex settings to ignore a judge's turns.
  'PROMPTFOO_ONLINE_GRADING',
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

// Resolve and gate credentials on every invocation, including reused providers.
export function buildCodexCliEnv(
  config: CodexApiKeyGatingConfig & { inherit_process_env?: boolean },
  apiKey: string | undefined,
): Record<string, string> {
  const inheritProcessEnv = config.inherit_process_env === true;
  const source = getProcessEnv();
  const env: Record<string, string> = Object.create(null);
  for (const key of inheritProcessEnv ? Object.keys(source) : MINIMAL_CLI_ENV_KEYS) {
    // Never inherit ambient credentials, even under Windows' case-insensitive spellings.
    const value = source[key];
    const credential = /^(OPENAI|CODEX)_API_KEY$/i.test(key);
    if (!credential && value !== undefined && (inheritProcessEnv || value)) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(config.cli_env ?? {})) {
    env[key] = String(value);
  }
  if (apiKey && shouldInjectApiKey(config, apiKey)) {
    env.OPENAI_API_KEY = apiKey;
    env.CODEX_API_KEY = apiKey;
  }
  // Sort the final environment so cache identity is independent of credential origin.
  return Object.fromEntries(
    Object.keys(env)
      .sort()
      .map((key) => [key, env[key]]),
  );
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

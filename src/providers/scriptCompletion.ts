import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';

import { getCache, isCacheEnabled } from '../cache';
import { getProcessEnv } from '../envars';
import logger from '../logger';
import invariant from '../util/invariant';
import { safeJsonStringify } from '../util/json';
import {
  isNonCredentialHeader,
  isSecretEnvVarName,
  looksLikeSecret,
  sanitizeUrl,
} from '../util/sanitizer';
import { sanitizeScriptContext } from './scriptContext';

import type {
  ApiProvider,
  CallApiContextParams,
  ProviderOptions,
  ProviderResponse,
} from '../types/index';

const ANSI_ESCAPE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

export function stripText(text: string) {
  return text.replace(ANSI_ESCAPE, '');
}

export function parseScriptParts(scriptPath: string): string[] {
  const scriptPartsRegex = /[^\s"']+|"([^"]*)"|'([^']*)'/g;
  let match;
  const scriptParts = [];

  while ((match = scriptPartsRegex.exec(scriptPath)) !== null) {
    scriptParts.push(match[1] || match[2] || match[0]);
  }

  return scriptParts;
}

export function getFileHashes(scriptParts: string[]): string[] {
  const fileHashes: string[] = [];

  for (const part of scriptParts) {
    const cleanPart = part.replace(/^['"]|['"]$/g, '');
    if (fs.existsSync(cleanPart) && fs.statSync(cleanPart).isFile()) {
      const fileContent = fs.readFileSync(cleanPart);
      const fileHash = crypto.createHash('sha256').update(fileContent).digest('hex');
      fileHashes.push(fileHash);
      logger.debug(`File hash for ${cleanPart}: ${fileHash}`);
    }
  }

  return fileHashes;
}

const EVAL_RUNTIME_VAR_KEYS = new Set(['__evalId', '__evalStepId', '__repeatIndex']);

function getCacheableVars(vars: unknown): unknown {
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) {
    return vars;
  }
  return Object.fromEntries(
    Object.entries(vars).filter(([key]) => !EVAL_RUNTIME_VAR_KEYS.has(key)),
  );
}

function stableJsonStringify(value: unknown): string {
  const sortKeys = (item: unknown): unknown => {
    if (Array.isArray(item)) {
      return item.map(sortKeys);
    }
    if (item && typeof item === 'object') {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, sortKeys((item as Record<string, unknown>)[key])]),
      );
    }
    return item;
  };
  return safeJsonStringify(sortKeys(value)) ?? '';
}

/**
 * Secrets must never reach a persistent cache key, even hashed. Script vars are
 * arbitrary user data, so skip caching when a field name or value looks like a
 * credential.
 */
function containsSecret(value: unknown, fieldName?: string): boolean {
  if (value === null || value === undefined || value === '') {
    return false;
  }
  if (fieldName && isSecretEnvVarName(fieldName.replace(/-/g, '_'))) {
    return true;
  }
  if (typeof value === 'string') {
    // Include credentials embedded in URLs (userinfo, secret-named query or
    // fragment parameters) that standalone secret patterns do not catch.
    return looksLikeSecret(value) || sanitizeUrl(value) !== value;
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsSecret(item));
  }
  if (typeof value === 'object') {
    const isHeaders = fieldName?.toLowerCase() === 'headers';
    return Object.entries(value).some(
      ([key, nested]) => (isHeaders && !isNonCredentialHeader(key)) || containsSecret(nested, key),
    );
  }
  return false;
}

export class ScriptCompletionProvider implements ApiProvider {
  constructor(
    private scriptPath: string,
    private options?: ProviderOptions,
  ) {}

  id() {
    return `exec:${this.scriptPath}`;
  }

  async callApi(prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    const scriptParts = parseScriptParts(this.scriptPath);
    const fileHashes = getFileHashes(scriptParts);

    if (fileHashes.length === 0) {
      logger.warn(`Could not find any valid files in the command: ${this.scriptPath}`);
    }

    const { value, vars, usesCustomSerialization } = sanitizeScriptContext(
      'ScriptCompletionProvider',
      context,
      '',
    );
    const cacheableVars = getCacheableVars(vars);
    const hasSecretVars = containsSecret(cacheableVars);
    const cacheKey =
      fileHashes.length > 0 && !usesCustomSerialization && !hasSecretVars
        ? `exec:${this.scriptPath}:${fileHashes.join(':')}:${prompt}:${JSON.stringify(
            this.options,
          )}:${crypto
            .createHash('sha256')
            .update(stableJsonStringify(cacheableVars ?? {}))
            .digest('hex')}`
        : undefined;
    if (cacheKey === undefined && hasSecretVars) {
      logger.debug(`Skipping cache for script ${this.scriptPath} because vars contain secrets`);
    }

    let cachedResult;
    if (cacheKey !== undefined && isCacheEnabled()) {
      const cache = await getCache();
      cachedResult = await cache.get(cacheKey);

      if (cachedResult) {
        logger.debug(`Returning cached result for script ${this.scriptPath}: ${cachedResult}`);
        return { ...JSON.parse(cachedResult as string), cached: true };
      }
    } else if (fileHashes.length === 0 && isCacheEnabled()) {
      logger.warn(
        `Could not hash any files for command ${this.scriptPath}, caching will not be used`,
      );
    }

    return new Promise<ProviderResponse>((resolve, reject) => {
      const command = scriptParts.shift();
      invariant(command, 'No command found in script path');
      const scriptArgs = scriptParts.concat([
        prompt,
        safeJsonStringify(this.options || {}) as string,
        safeJsonStringify(value === undefined ? {} : value) as string,
      ]);
      const options = {
        ...(this.options?.config.basePath && { cwd: this.options.config.basePath }),
        env: getProcessEnv(),
      };

      const child = execFile(command, scriptArgs, options, async (error, stdout, stderr) => {
        if (error) {
          logger.debug(`Error running script ${this.scriptPath}: ${error.message}`);
          reject(error);
          return;
        }
        const standardOutput = stripText(Buffer.from(stdout).toString('utf8').trim());
        const errorOutput = stripText(Buffer.from(stderr).toString('utf8').trim());
        if (errorOutput) {
          logger.debug(`Error output from script ${this.scriptPath}: ${errorOutput}`);
          if (!standardOutput) {
            reject(new Error(errorOutput));
            return;
          }
        }
        logger.debug(`Output from script ${this.scriptPath}: ${standardOutput}`);
        const result = { output: standardOutput };
        if (cacheKey !== undefined && isCacheEnabled()) {
          const cache = await getCache();
          await cache.set(cacheKey, JSON.stringify(result));
        }
        resolve(result);
      });
      // Close stdin immediately so child processes that read stdin don't hang.
      // execFile pipes stdin by default but never writes to it, causing tools
      // like opencode to block forever waiting for input.
      child.stdin?.end();
    });
  }
}

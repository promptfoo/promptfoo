import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { getCache, isCacheEnabled } from '../cache';
import { getEnvOverrides, getProcessEnv } from '../envars';
import invariant from '../util/invariant';
import { safeJsonStringify } from '../util/json';
import { isSecretField } from '../util/sanitizer';
import { sanitizeScriptContext } from './scriptContext';
import { shouldBustProviderCache } from './shared';

import type {
  ApiProvider,
  CallApiContextParams,
  ProviderOptions,
  ProviderResponse,
} from '../types/index';

/** Bump when `parseScriptParts` changes the argv it produces, so output cached for the old argv is not reused. */
export const EXEC_CACHE_VERSION = 'argv-v2';

const ANSI_ESCAPE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

export function stripText(text: string) {
  return text.replace(ANSI_ESCAPE, '');
}

// Adjacent quoted and unquoted segments form one argument. Backslashes and
// unmatched quotes are literal, so Windows paths need no extra escaping.
export function parseScriptCommand(scriptPath: string) {
  const parts: string[] = [];
  let end = -1;
  let commandEnd = 0;
  let unsafeToHash = false;
  for (const match of scriptPath.matchAll(/[^\s"']+|"([^"]*)"|'([^']*)'|["']/g)) {
    const [raw, doubleQuoted, singleQuoted] = match;
    const segment = doubleQuoted ?? singleQuoted ?? raw;
    const joined = match.index === end;
    if (joined) {
      parts[parts.length - 1] += segment;
    } else {
      parts.push(segment);
    }
    unsafeToHash ||= joined || raw === '"' || raw === "'";
    end = match.index + raw.length;
    if (parts.length === 1) {
      commandEnd = end;
    }
  }
  return { parts, commandEnd, unsafeToHash };
}

export function parseScriptParts(scriptPath: string): string[] {
  return parseScriptCommand(scriptPath).parts;
}

export function getFileHashes(scriptParts: string[], cwd = process.cwd()): string[] {
  // Never probe attached credentials or newly recognized quote-delimited filenames.
  if (
    Object.keys(getEnvOverrides('file') ?? {}).length ||
    scriptParts.some(
      (part) =>
        /=|^-[^-].|^['"]|['"]$/s.test(part) || (part.startsWith('-') && isSecretField(part)),
    )
  ) {
    return [];
  }
  if (path.resolve(cwd) !== process.cwd() && scriptParts.some((part) => !path.isAbsolute(part))) {
    return [];
  }

  const fileHashes: string[] = [];

  for (const part of scriptParts) {
    if (fs.existsSync(part) && fs.statSync(part).isFile()) {
      const fileContent = fs.readFileSync(part);
      const fileHash = crypto.createHash('sha256').update(fileContent).digest('hex');
      fileHashes.push(fileHash);
    }
  }

  return fileHashes;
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
    const { parts: scriptParts, unsafeToHash } = parseScriptCommand(this.scriptPath);
    const { value, usesCustomSerialization } = sanitizeScriptContext(
      'ScriptCompletionProvider',
      context,
      '',
    );
    const optionsJson = safeJsonStringify(this.options ?? {}) as string;
    const cacheable =
      isCacheEnabled() &&
      !unsafeToHash &&
      !usesCustomSerialization &&
      !shouldBustProviderCache(context) &&
      !Object.keys(this.options?.env ?? {}).length &&
      !Object.keys(this.options?.config ?? {}).some(isSecretField);
    const fileHashes = cacheable ? getFileHashes(scriptParts, this.options?.config?.basePath) : [];
    const cacheKey = fileHashes.length
      ? `exec:${EXEC_CACHE_VERSION}:${this.scriptPath}:${fileHashes.join(':')}:${prompt}:${optionsJson}`
      : undefined;

    if (cacheKey) {
      const cache = await getCache();
      const cachedResult = await cache.get(cacheKey);
      if (cachedResult) {
        return { ...JSON.parse(cachedResult as string), cached: true };
      }
    }

    return new Promise<ProviderResponse>((resolve, reject) => {
      const command = scriptParts.shift();
      invariant(command, 'No command found in script path');
      const scriptArgs = scriptParts.concat([
        prompt,
        optionsJson,
        safeJsonStringify(value === undefined ? {} : value) as string,
      ]);
      const options = {
        ...(this.options?.config?.basePath && { cwd: this.options.config.basePath }),
        env: getProcessEnv(),
      };

      const child = execFile(command, scriptArgs, options, async (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        const standardOutput = stripText(Buffer.from(stdout).toString('utf8').trim());
        const errorOutput = stripText(Buffer.from(stderr).toString('utf8').trim());
        if (errorOutput && !standardOutput) {
          reject(new Error(errorOutput));
          return;
        }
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

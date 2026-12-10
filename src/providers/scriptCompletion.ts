import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { getCache, isCacheEnabled } from '../cache';
import { getProcessEnv } from '../envars';
import invariant from '../util/invariant';
import { safeJsonStringify } from '../util/json';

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
  let unsafeToHash = false;
  const parts: string[] = [];
  let current = '';
  let inToken = false;

  for (let i = 0; i < scriptPath.length; i++) {
    const char = scriptPath[i];
    if (char === '"' || char === "'") {
      const end = scriptPath.indexOf(char, i + 1);
      if (end !== -1) {
        unsafeToHash ||=
          inToken || (end + 1 < scriptPath.length && !/\s/.test(scriptPath[end + 1]));
        current += scriptPath.slice(i + 1, end);
        inToken = true;
        i = end;
        continue;
      }
      unsafeToHash = true;
    } else if (/\s/.test(char)) {
      if (inToken) {
        parts.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += char;
    inToken = true;
  }

  if (inToken) {
    parts.push(current);
  }
  return { parts, unsafeToHash };
}

export function parseScriptParts(scriptPath: string): string[] {
  return parseScriptCommand(scriptPath).parts;
}

export function getFileHashes(scriptParts: string[], cwd = process.cwd()): string[] {
  // Attached values may name credential files. Avoid probing or hashing them.
  if (scriptParts.some((part) => part.includes('=') || /^-[^-]./s.test(part))) {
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
    // Joined segments can reveal a new file path. Provider env can contain secrets.
    const cacheable =
      !unsafeToHash && isCacheEnabled() && Object.keys(this.options?.env ?? {}).length === 0;
    const fileHashes = cacheable ? getFileHashes(scriptParts, this.options?.config?.basePath) : [];

    const cacheKey =
      fileHashes.length > 0
        ? `exec:${EXEC_CACHE_VERSION}:${this.scriptPath}:${fileHashes.join(':')}:${prompt}:${JSON.stringify(this.options)}`
        : undefined;

    let cachedResult;
    if (cacheKey && isCacheEnabled()) {
      const cache = await getCache();
      cachedResult = await cache.get(cacheKey);

      if (cachedResult) {
        return { ...JSON.parse(cachedResult as string), cached: true };
      }
    }

    return new Promise<ProviderResponse>((resolve, reject) => {
      const command = scriptParts.shift();
      invariant(command, 'No command found in script path');
      // Remove properties not useful in shell scripts and non-serializable objects
      // These can contain circular references (e.g., Timeout objects) that break JSON serialization
      delete context?.getCache;
      delete context?.logger;
      delete context?.filters; // NunjucksFilterMap contains functions
      delete context?.originalProvider; // ApiProvider object with methods
      const scriptArgs = scriptParts.concat([
        prompt,
        safeJsonStringify(this.options || {}) as string,
        safeJsonStringify(context || {}) as string,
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
        if (cacheKey && isCacheEnabled()) {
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

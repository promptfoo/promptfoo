import { promisify } from 'node:util';
import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';

import { getCache, isCacheEnabled } from '../cache';
import { getProcessEnv } from '../envars';
import logger from '../logger';
import invariant from '../util/invariant';
import { safeJsonStringify } from '../util/json';
import { sanitizeScriptContext } from './scriptContext';
import { waitForPromiseWithAbort } from './shared';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
} from '../types/index';

const ANSI_ESCAPE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

export function stripText(text: string) {
  return text.replace(ANSI_ESCAPE, '');
}

const exec = promisify(execFile);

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

export class ScriptCompletionProvider implements ApiProvider {
  constructor(
    private scriptPath: string,
    private options?: ProviderOptions,
  ) {}

  id() {
    return `exec:${this.scriptPath}`;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    signal?.throwIfAborted();
    const parts = parseScriptParts(this.scriptPath);
    const [command, ...args] = parts;
    invariant(command, 'No command found in script path');

    const { value, usesCustomSerialization } = sanitizeScriptContext(
      'ScriptCompletionProvider',
      context,
      '',
    );
    const canCache = isCacheEnabled() && !usesCustomSerialization;
    const hashes = canCache ? getFileHashes(parts) : [];
    const cacheKey =
      hashes.length > 0
        ? `exec:${this.scriptPath}:${hashes.join(':')}:${prompt}:${JSON.stringify(this.options)}`
        : undefined;
    if (cacheKey !== undefined) {
      const cache = await getCache();
      const cached = await waitForPromiseWithAbort(cache.get<string>(cacheKey), signal);
      signal?.throwIfAborted();
      if (cached) {
        return { ...JSON.parse(cached), cached: true };
      }
    } else if (canCache) {
      logger.warn('No script files could be hashed. Skipping the exec provider cache.');
    }

    args.push(
      prompt,
      safeJsonStringify(this.options ?? {}) as string,
      safeJsonStringify(value === undefined ? {} : value) as string,
    );
    signal?.throwIfAborted();
    const pending = exec(command, args, {
      cwd: this.options?.config?.basePath,
      env: getProcessEnv(),
      signal,
      killSignal: 'SIGKILL',
    });
    pending.child.stdin?.end();
    const { stdout, stderr } = await pending;
    signal?.throwIfAborted();
    const output = stripText(stdout.trim());
    const errorText = stripText(stderr.trim());
    if (!output && errorText) {
      throw new Error(errorText);
    }
    const result = { output };
    if (cacheKey !== undefined && isCacheEnabled()) {
      const cache = await getCache();
      await waitForPromiseWithAbort(cache.set(cacheKey, JSON.stringify(result)), signal);
    }
    return result;
  }
}

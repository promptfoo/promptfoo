import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import { promisify } from 'util';

import { getCache, isCacheEnabled } from '../cache';
import { getProcessEnv } from '../envars';
import logger from '../logger';
import { safeJsonStringify } from '../util/json';
import { requireLocalCommand } from '../util/scriptExecution';
import { sanitizeScriptContext } from './scriptContext';

import type {
  ApiProvider,
  CallApiContextParams,
  ProviderOptions,
  ProviderResponse,
} from '../types/index';

const execFileAsync = promisify(execFile);
const ANSI_ESCAPE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function stripText(text: string | Buffer) {
  return text.toString().trim().replace(ANSI_ESCAPE, '');
}

export function parseScriptParts(scriptPath: string): string[] {
  requireLocalCommand(scriptPath);
  const scriptPartsRegex = /[^\s"']+|"([^"]*)"|'([^']*)'/g;
  let match;
  const scriptParts = [];

  while ((match = scriptPartsRegex.exec(scriptPath)) !== null) {
    scriptParts.push(match[1] ?? match[2] ?? match[0]);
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

/** Capture the executable, fixed argv and working directory before accepting runtime data. */
export function prepareScript(scriptPath: string, cwd?: string, timeout?: number) {
  const parts = parseScriptParts(scriptPath);
  const [command, ...args] = parts;
  requireLocalCommand(command);
  return Object.freeze({
    scriptPath,
    command,
    getFileHashes() {
      requireLocalCommand(command);
      return getFileHashes(parts);
    },
    async run(inputs: string[]): Promise<string> {
      requireLocalCommand(command);
      const execution = execFileAsync(command, [...args, ...inputs], {
        cwd,
        timeout,
        env: getProcessEnv(),
        shell: false,
      });
      // Scripts receive input through argv and may wait for EOF on stdin.
      execution.child.stdin?.end();
      const { stdout, stderr } = await execution;
      const output = stripText(stdout);
      const error = stripText(stderr);
      if (error && !output) {
        throw new Error(error);
      }
      return output;
    },
  });
}

export class ScriptCompletionProvider implements ApiProvider {
  readonly #script: ReturnType<typeof prepareScript>;

  constructor(
    scriptPath: string,
    private options?: ProviderOptions,
  ) {
    this.#script = prepareScript(scriptPath, options?.config?.basePath);
  }

  id() {
    return `exec:${this.#script.scriptPath}`;
  }

  async callApi(prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    requireLocalCommand(this.#script.command);
    const { value, usesCustomSerialization } = sanitizeScriptContext(
      'ScriptCompletionProvider',
      context,
      '',
    );
    const optionsJson = safeJsonStringify(this.options ?? {}) as string;
    const contextJson = safeJsonStringify(value === undefined ? {} : value) as string;
    // Scripts can treat any option or context field as a credential. Omitting
    // those fields from a shared key could reuse another caller's response.
    const run = async () => ({
      output: await this.#script.run([prompt, optionsJson, contextJson]),
    });
    if (
      optionsJson !== '{}' ||
      contextJson !== '{}' ||
      usesCustomSerialization ||
      !isCacheEnabled()
    ) {
      return run();
    }
    const fileHashes = this.#script.getFileHashes();
    if (!fileHashes.length) {
      logger.warn('Cannot cache an exec provider without a hashable file.');
      return run();
    }
    const cache = await getCache();
    const cacheKey = `exec:${crypto.hash('sha256', JSON.stringify([this.#script.scriptPath, fileHashes, prompt]))}`;
    const cachedResult = await cache.get(cacheKey);
    if (cachedResult) {
      return { ...JSON.parse(cachedResult as string), cached: true };
    }

    const result = await run();
    await cache.set(cacheKey, JSON.stringify(result));
    return result;
  }
}

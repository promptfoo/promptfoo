import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import util from 'util';

import { getCache, isCacheEnabled } from '../cache';
import { getProcessEnv } from '../envars';
import { getWrapperDir } from '../esm';
import logger from '../logger';
import { sha256 } from '../util/createHash';
import { omitEvalRuntimeVars } from '../util/evalRuntimeVars';
import { pathExists } from '../util/file';
import { safeJsonStringify } from '../util/json';
import { isSecretEnvVarName, looksLikeSecret, sanitizeUrl } from '../util/sanitizer';
import { parseProviderScript } from './scriptBasedProvider';
import { sanitizeScriptContext } from './scriptContext';
import { buildScriptArgs } from './scriptResult';
import { shouldBustProviderCache } from './shared';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderClassificationResponse,
  ProviderEmbeddingResponse,
  ProviderOptions,
  ProviderResponse,
} from '../types/providers';

const execFileAsync = util.promisify(execFile);

interface GolangProviderConfig {
  goExecutable?: string;
}

// A Go map has no key order. Keep arrays ordered and bypass the cache entirely
// if the script can see credentials, including those in provider options.
function getScriptCacheKey(fileHash: string, inputs: unknown[]): string | undefined {
  let sensitive = false;
  const json = JSON.stringify(inputs, (key, value: unknown) => {
    if (
      isSecretEnvVarName(key) ||
      key.toLowerCase() === 'headers' ||
      (typeof value === 'string' &&
        (looksLikeSecret(value) ||
          ((value.includes('://') || value.includes('?') || value.includes('#')) &&
            sanitizeUrl(value) !== value)))
    ) {
      sensitive = true;
      return undefined;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    }
    return value;
  });
  return sensitive ? undefined : `golang:${fileHash}:${sha256(json)}`;
}

export class GolangProvider implements ApiProvider {
  readonly supportsEmbeddingCancellation = true;
  config: GolangProviderConfig;

  private scriptPath: string;
  private functionName: string | null;
  public label: string | undefined;

  constructor(
    runPath: string,
    private options?: ProviderOptions,
  ) {
    const { scriptPath, functionName } = parseProviderScript(
      options?.config?.basePath || '',
      runPath,
    );
    this.scriptPath = scriptPath;
    this.functionName = functionName || null;
    this.id = () => options?.id ?? `golang:${this.scriptPath}:${this.functionName || 'default'}`;
    this.label = options?.label;
    this.config = options?.config ?? {};
  }

  id() {
    return `golang:${this.scriptPath}:${this.functionName || 'default'}`;
  }

  private async findModuleRoot(startPath: string): Promise<string> {
    let currentPath = startPath;
    while (currentPath !== path.dirname(currentPath)) {
      if (await pathExists(path.join(currentPath, 'go.mod'))) {
        return currentPath;
      }
      currentPath = path.dirname(currentPath);
    }
    throw new Error('Could not find go.mod file in any parent directory');
  }

  private async executeGolangScript(
    prompt: string,
    context: CallApiContextParams | undefined,
    apiType: 'call_api' | 'call_embedding_api' | 'call_classification_api',
    abortSignal?: AbortSignal,
  ): Promise<any> {
    abortSignal?.throwIfAborted();
    const absPath = path.resolve(this.options?.config?.basePath || '', this.scriptPath);
    const moduleRoot = await this.findModuleRoot(path.dirname(absPath));
    logger.debug(`Found module root at ${moduleRoot}`);
    logger.debug(`Computing file hash for script ${absPath}`);
    const fileHash = sha256(await fs.readFile(absPath, 'utf-8'));
    const {
      value: scriptContext,
      vars,
      usesCustomSerialization,
    } = sanitizeScriptContext('GolangProvider', context);
    // Eval runtime vars change per run (`__evalId`) or with the test's position (`__evalStepId`), so
    // keeping them in the key would prevent cross-run hits. Repeats have their own cache namespace.
    const cacheVars =
      vars && typeof vars === 'object' && !Array.isArray(vars)
        ? omitEvalRuntimeVars(vars as Record<string, unknown>)
        : vars;
    // Tests with identical prompts and vars can differ in options or metadata visible to Go.
    // Keep that context in the key without storing its contents as plaintext.
    const cacheContext =
      scriptContext && typeof scriptContext === 'object'
        ? { ...scriptContext, vars: cacheVars, evaluationId: undefined, testIdx: undefined }
        : scriptContext;
    const cacheKey =
      usesCustomSerialization || shouldBustProviderCache(context) || !isCacheEnabled()
        ? undefined
        : getScriptCacheKey(fileHash, [
            this.scriptPath,
            this.functionName,
            apiType,
            prompt,
            this.options,
            cacheContext,
          ]);
    const cache = await getCache();
    let cachedResult;

    if (cacheKey !== undefined) {
      cachedResult = (await cache.get(cacheKey)) as string;
    }

    abortSignal?.throwIfAborted();
    if (cachedResult) {
      logger.debug(`Returning cached ${apiType} result for script ${absPath}`);
      return { ...JSON.parse(cachedResult), cached: true };
    } else {
      const args = buildScriptArgs(apiType, prompt, this.options, scriptContext);
      const jsonArgs = safeJsonStringify(args) || '[]';
      logger.debug(`Running Golang script ${absPath} with scriptPath ${this.scriptPath}`);
      const functionName = this.functionName || apiType;

      let tempDir: string | undefined;
      try {
        // Create temp directory
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'golang-provider-'));

        // Helper function to copy directory recursively
        const copyDir = async (src: string, dest: string): Promise<void> => {
          await fs.mkdir(dest, { recursive: true });
          const entries = await fs.readdir(src, { withFileTypes: true });
          for (const entry of entries) {
            abortSignal?.throwIfAborted();
            const srcPath = path.join(src, entry.name);
            const destPath = path.join(dest, entry.name);
            if (entry.isDirectory()) {
              await copyDir(srcPath, destPath);
            } else {
              await fs.copyFile(srcPath, destPath);
            }
          }
        };

        // Copy the entire module structure
        await copyDir(moduleRoot, tempDir);

        const relativeScriptPath = path.relative(moduleRoot, absPath);
        const scriptDir = path.dirname(path.join(tempDir, relativeScriptPath));
        await fs.mkdir(scriptDir, { recursive: true });

        const executablePath = path.join(
          tempDir,
          process.platform === 'win32' ? 'golang_wrapper.exe' : 'golang_wrapper',
        );
        const tempScriptPath = path.join(tempDir, relativeScriptPath);
        const goExecutable = this.config.goExecutable || 'go';
        const env = getProcessEnv();
        const runCommand = async (file: string, args: string[], cwd?: string) => {
          abortSignal?.throwIfAborted();
          const execution = execFileAsync(file, args, {
            ...(cwd ? { cwd } : {}),
            env,
            ...(abortSignal ? { signal: abortSignal } : {}),
          });
          const closed =
            abortSignal && execution.child
              ? new Promise<void>((resolve) => execution.child.once('close', () => resolve()))
              : undefined;
          // execFile abort sends SIGTERM, which a provider may ignore.
          return execution.finally(async () => {
            if (abortSignal?.aborted) {
              execution.child?.kill('SIGKILL');
            }
            await closed;
          });
        };
        const { stdout: packageJson } = await runCommand(
          goExecutable,
          ['list', '-json', '.'],
          scriptDir,
        );
        const packageInfo = JSON.parse(packageJson) as { ImportPath?: string; Name?: string };
        let buildDir = scriptDir;
        let buildFiles = ['wrapper.go', path.basename(relativeScriptPath)];

        if (packageInfo.Name && packageInfo.Name !== 'main') {
          if (!packageInfo.ImportPath) {
            throw new Error('Could not determine Go provider import path');
          }

          buildDir = await fs.mkdtemp(path.join(tempDir, '.promptfoo-wrapper-'));
          await fs.writeFile(
            path.join(buildDir, 'provider.go'),
            `package main\n\nimport provider ${JSON.stringify(packageInfo.ImportPath)}\n\nvar CallApi = provider.CallApi\n`,
          );
          buildFiles = ['wrapper.go', 'provider.go'];
        }

        await fs.copyFile(
          path.join(getWrapperDir('golang'), 'wrapper.go'),
          path.join(buildDir, 'wrapper.go'),
        );

        await runCommand(goExecutable, ['build', '-o', executablePath, ...buildFiles], buildDir);

        logger.debug(`Running Go executable: ${executablePath}`);

        // Execute compiled binary with args (no shell escaping needed)
        const { stdout, stderr } = await runCommand(executablePath, [
          tempScriptPath,
          functionName,
          jsonArgs,
        ]);
        if (stderr) {
          logger.error(`Golang script stderr: ${stderr}`);
        }
        logger.debug(`Golang script stdout: ${stdout}`);

        abortSignal?.throwIfAborted();
        const result = JSON.parse(stdout);

        if (cacheKey !== undefined && !('error' in result)) {
          await cache.set(cacheKey, JSON.stringify(result));
        }
        return result;
      } catch (error) {
        abortSignal?.throwIfAborted();
        // execFile embeds provider arguments in both the message and error.cmd.
        const detail = (error as Error).message.split(jsonArgs).join('[REDACTED]');
        const message = `Error running Golang script: ${detail}`;
        logger.error(message);
        throw new Error(message);
      } finally {
        // Clean up temporary directory
        if (tempDir) {
          await fs.rm(tempDir, { recursive: true, force: true });
        }
      }
    }
  }

  async callApi(prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    return this.executeGolangScript(prompt, context, 'call_api');
  }

  async callEmbeddingApi(
    prompt: string,
    _context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderEmbeddingResponse> {
    return this.executeGolangScript(prompt, undefined, 'call_embedding_api', options?.abortSignal);
  }

  async callClassificationApi(prompt: string): Promise<ProviderClassificationResponse> {
    return this.executeGolangScript(prompt, undefined, 'call_classification_api');
  }
}

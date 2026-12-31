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

function hasCredentialName(key: string) {
  // Apply the environment word checks to clientKey, ClientKEY and dotted names too.
  const normalized = key.replace(/\W/g, '_');
  const words = normalized
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .replace(/\d+/g, '_');
  return (
    isSecretEnvVarName(normalized) ||
    (words !== normalized && isSecretEnvVarName(words)) ||
    // Credentials may have fused or plural names (CLIENTKEY, accessTokens).
    // Exclude generation limits such as MAX_TOKENS and maxOutputTokens.
    /(?:key|cookie|secret|password|passwd|passphrase|bearer|token)s?(?:_|$)/i.test(
      words.replace(/(^|_)max_(?:(?:input|output|completion|new)_)?tokens(?=_|$)/gi, '$1'),
    ) ||
    // Custom X- headers can carry opaque credentials under arbitrary names.
    /^x_|jwt|authentication|authorization|signature|signed_?metadata/i.test(normalized)
  );
}

// A compact signature starts with a base64url JSON header. Only look at
// the header because the payload can be detached or unencoded.
function hasSignedToken(value: string) {
  for (const [, header] of value.matchAll(/(?:^|[^\w-])([\w-]+)(?=\.)/g)) {
    // Applications can add a prefix such as "session-" to a signed value.
    if (
      header
        .split(/[-_]/)
        .some((part) => /^\s*\{\s*"/.test(Buffer.from(part, 'base64url').toString()))
    ) {
      return true;
    }
  }
  return false;
}

function hasCredentialValue(value: string, envName?: string) {
  // Serialized objects and lists can hide escaped keys and header tuples.
  if (/(?:\{|\[)\s*["\\]/.test(value)) {
    return true;
  }
  // Search-path separators after dotted version names can look like header colons.
  if (envName?.toUpperCase() !== 'PATH') {
    for (const [, name] of value.matchAll(/(?:^|[^\w-])([\w-]+)["']?\s*(?=[:=])/g)) {
      if (/[-_]/.test(name) || hasCredentialName(name)) {
        return true;
      }
    }
  }
  // A long absolute path can look like a base64 token. Still inspect URL credentials.
  const url = value.startsWith('//') ? 'https:' + value : value;
  return (
    hasSignedToken(value) ||
    /\b(?:Bearer|Basic)\s+\S+/i.test(value) ||
    (!path.isAbsolute(value) && looksLikeSecret(value)) ||
    ((url.includes('://') || url.includes('?') || url.includes('#')) && sanitizeUrl(url) !== url)
  );
}

// Build flags and architecture feature tags (Go's buildcfg.GOGOARCH) can
// change source selection. Flags may also contain private linker arguments.
const goBuildSetting =
  /^(?:GO(?:FLAGS|EXPERIMENT|OS|ARCH|ROOT|TOOLCHAIN|WORK|FIPS140|111MODULE|386|AMD64|ARM(?:64)?|MIPS(?:64)?|PPC64|RISCV64|WASM)|CGO_.*)$/i;

// go env -w can set build flags even when the shell has none. Follow Go's
// os.UserConfigDir without reading or hashing a potentially sensitive file.
async function hasGoEnvFile(env: NodeJS.ProcessEnv): Promise<boolean> {
  let goEnv = env.GOENV;
  let configDir;
  if (process.platform === 'win32') {
    // The environment snapshot loses Windows' case-insensitive lookup.
    const keys = Object.keys(env).filter((key) => /^(GOENV|APPDATA)$/i.test(key));
    const settings = Object.fromEntries(keys.map((key) => [key.toUpperCase(), env[key]]));
    if (Object.keys(settings).length !== keys.length) {
      return true;
    }
    goEnv = settings.GOENV;
    configDir = settings.APPDATA;
  } else if (process.platform === 'darwin') {
    configDir = env.HOME && path.join(env.HOME, 'Library', 'Application Support');
  } else {
    configDir = env.XDG_CONFIG_HOME || (env.HOME && path.join(env.HOME, '.config'));
  }
  if (goEnv) {
    return goEnv !== 'off';
  }
  // Relative paths resolve from the temporary build directory.
  return configDir
    ? !path.isAbsolute(configDir) || pathExists(path.join(configDir, 'go', 'env')).catch(() => true)
    : false;
}

// Go can enable cgo solely because a C compiler is available. An import
// of "C" implies a cgo constraint, including grouped and escaped imports.
// Prefer an occasional extra build over parsing Go or keying on PATH.
function mayUseCgo(source: string) {
  return (
    /^[^\S\r\n]*\/\/\p{White_Space}*(?:go:build|\+build)[^\n]*\bcgo\b/mu.test(source) ||
    (source.includes('import') && /`\r*C\r*`|"(?:C|\\(?:x43|103|u0043|U00000043))"/.test(source))
  );
}

// A Go map has no key order. Keep arrays ordered and bypass the cache entirely
// if the script can see credentials, including those in provider options.
async function getScriptCacheKey(
  moduleRoot: string,
  target: [scriptPath: string, functionName: string | null, apiType: string],
  script: Buffer,
  jsonArgs: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  // Normalize precisely what Go receives, including boxed primitives and raw JSON.
  const args = JSON.parse(jsonArgs);
  const context: CallApiContextParams | undefined = args[2];
  if (context) {
    if (context.vars && typeof context.vars === 'object' && !Array.isArray(context.vars)) {
      context.vars = omitEvalRuntimeVars(context.vars);
    }
    const metadata = context.test?.metadata;
    if (metadata?.tracingEnabled && metadata.evaluationId === context.evaluationId) {
      delete metadata.evaluationId;
    }
    if (context.traceparent) {
      delete context.traceparent;
      delete context.testCaseId;
    }
    delete context.evaluationId;
    delete context.testIdx;
  }
  let cacheable = true;
  const json = JSON.stringify([target, args], (key, value: unknown) => {
    if (
      // Go replaces lone surrogates with U+FFFD, so key order can affect decoding.
      /\p{Surrogate}/u.test(key) ||
      hasCredentialName(key) ||
      hasCredentialValue(key) ||
      /header/i.test(key) ||
      // Header names can be tuple elements or descriptor fields. Exclude
      // the argument list because its first element is the prompt.
      (value !== args &&
        Array.isArray(value) &&
        value.length === 2 &&
        typeof value[0] === 'string' &&
        hasCredentialName(value[0])) ||
      (typeof value === 'string' &&
        (hasCredentialValue(value) ||
          (/^(?:name|field)$/i.test(key) && hasCredentialName(value)))) ||
      // Stringifying a parsed raw -0 would erase the sign Go receives.
      (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0)))
    ) {
      cacheable = false;
      return undefined;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    }
    return value;
  });
  if (!cacheable) {
    return undefined;
  }

  // The wrapper imports the provider package, which can depend on other Go
  // sources in this module. Include relative paths as well as file contents.
  const entries = await fs.readdir(moduleRoot, { recursive: true, withFileTypes: true });
  // Assembly can depend on headers, build constraints and prebuilt objects
  // outside the Go source fingerprint.
  if (entries.some((entry) => !entry.isDirectory() && /\.(?:s|sx|syso)$/i.test(entry.name))) {
    return undefined;
  }
  const files = entries
    .filter(
      (entry) =>
        !entry.isDirectory() &&
        (/\.go$|^go\.(?:mod|sum|work|work\.sum)$/.test(entry.name) ||
          // Vendored packages get their Go language version from this manifest.
          (entry.name === 'modules.txt' && path.basename(entry.parentPath) === 'vendor')),
    )
    .map((entry) => path.relative(moduleRoot, path.join(entry.parentPath, entry.name)));
  const sources: [string, string][] = [];
  for (const file of files.sort()) {
    const filename = path.join(moduleRoot, file);
    const content = filename === target[0] ? script : await fs.readFile(filename, { signal });
    if (file.endsWith('.go') && mayUseCgo(content.toString())) {
      return undefined;
    }
    sources.push([file, sha256(content)]);
  }
  // Earlier entries could have been written under an unrecognized credential.
  return `golang:v4:${sha256(JSON.stringify(sources))}:${sha256(json)}`;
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
    // Require the selected file even when bypassing the cache or building a sibling package.
    const script = await fs.readFile(absPath, { signal: abortSignal });
    const { value: scriptContext, usesCustomSerialization } = sanitizeScriptContext(
      'GolangProvider',
      context,
    );
    const args = buildScriptArgs(apiType, prompt, this.options, scriptContext);
    const jsonArgs = safeJsonStringify(args) || '[]';
    // The Go process inherits invocation-local file overrides as well as shell credentials.
    const env = { ...getProcessEnv() };
    const cacheKey =
      usesCustomSerialization ||
      shouldBustProviderCache(context) ||
      !isCacheEnabled() ||
      Object.entries(env).some(([key, value]) => {
        if (value && goBuildSetting.test(key)) {
          return true;
        }
        // Shell working directories also end in PWD.
        const directory = (key === 'PWD' || key === 'OLDPWD') && value && path.isAbsolute(value);
        return (!directory && hasCredentialName(key)) || (value && hasCredentialValue(value, key));
      }) ||
      (await hasGoEnvFile(env))
        ? undefined
        : await getScriptCacheKey(
            moduleRoot,
            [absPath, this.functionName, apiType],
            script,
            jsonArgs,
            abortSignal,
          );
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
          // Re-encoding would turn a Go response containing -0 into 0.
          await cache.set(cacheKey, stdout);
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

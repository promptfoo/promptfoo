import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';

import { getCache, isCacheEnabled } from '../cache';
import { getProcessEnv } from '../envars';
import logger from '../logger';
import invariant from '../util/invariant';
import { safeJsonStringify } from '../util/json';
import { sanitizeScriptContext } from './scriptContext';

import type {
  ApiProvider,
  CallApiContextParams,
  ProviderOptions,
  ProviderResponse,
} from '../types/index';

const ANSI_ESCAPE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

// Local copies of the sanitizer helpers used for cache-key hygiene, kept here
// so providers does not widen its cross-layer dependency edge to the node layer.
const SECRET_FIELD_NAMES = new Set([
  'password',
  'passwd',
  'pwd',
  'secret',
  'secrets',
  'secretkey',
  'credentials',
  'apikey',
  'apisecret',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'bearertoken',
  'authtoken',
  'clientsecret',
  'webhooksecret',
  'anthropicapikey',
  'awsbearertokenbedrock',
  'azurestorageconnectionstring',
  'xiapikey',
  'secretaccesskey',
  'awssecretaccesskey',
  'sessiontoken',
  'awssessiontoken',
  'accesskeyid',
  'awsaccesskeyid',
  'authorization',
  'auth',
  'bearer',
  'apikeyenvar',
  'xapikey',
  'xauthtoken',
  'xaccesstoken',
  'xauth',
  'xsecret',
  'xcsrftoken',
  'portkeyapikey',
  'portkeyvirtualkey',
  'xportkeyapikey',
  'xportkeyvirtualkey',
  'xportkeyawsaccesskeyid',
  'xportkeyawssecretaccesskey',
  'xportkeyawssessiontoken',
  'cfaigtoken',
  'xsessiondata',
  'csrftoken',
  'sessionid',
  'session',
  'cookie',
  'setcookie',
  'certificatepassword',
  'keystorepassword',
  'pfxpassword',
  'privatekey',
  'certkey',
  'encryptionkey',
  'signingkey',
  'signature',
  'sig',
  'passphrase',
  'certificatecontent',
  'keystorecontent',
  'pfx',
  'pfxcontent',
  'keycontent',
  'certcontent',
]);

function normalizeFieldName(fieldName: string): string {
  return fieldName.toLowerCase().replace(/[-_\s=]/g, '');
}

function isSecretField(fieldName: string): boolean {
  return SECRET_FIELD_NAMES.has(normalizeFieldName(fieldName));
}

const ENV_SECRET_WHOLE_WORDS = new Set(['KEY']);
const ENV_SECRET_SUFFIX_WORDS = [
  'PASSWORD',
  'PASSWD',
  'PASSPHRASE',
  'CREDENTIALS',
  'CREDENTIAL',
  'SECRET',
  'TOKEN',
  'PWD',
  'DSN',
  ...[...SECRET_FIELD_NAMES].filter((name) => name.endsWith('key') && name.length > 3),
  'ACCESSKEY',
].map((word) => word.toUpperCase());
const ENV_SECRET_TERMINAL_WORDS = new Set(['AUTH']);
const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

function isSecretEnvVarName(name: string): boolean {
  if (isSecretField(name)) {
    return true;
  }
  const normalized = name.toUpperCase();
  if (!ENV_VAR_NAME_RE.test(normalized)) {
    return false;
  }
  const words = normalized.split('_');
  if (ENV_SECRET_TERMINAL_WORDS.has(words[words.length - 1])) {
    return true;
  }
  return words.some(
    (word) =>
      ENV_SECRET_WHOLE_WORDS.has(word) ||
      ENV_SECRET_SUFFIX_WORDS.some((secret) => word.endsWith(secret)),
  );
}

function looksLikeSecret(value: string): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  if (
    /^sk-(?:proj-|ant-)?[a-zA-Z0-9-_]{20,}/.test(value) ||
    /^key-[a-zA-Z0-9]{20,}/.test(value) ||
    /^(?:Bearer|Basic)\s+.{20,}/i.test(value) ||
    /^AKIA[A-Z0-9]{16}/.test(value) ||
    /^AIza[a-zA-Z0-9_-]{35}/.test(value)
  ) {
    return true;
  }
  return value.length >= 64 && !/[^a-zA-Z0-9+/=_-]/.test(value);
}

const NON_CREDENTIAL_HEADERS = new Set([
  'accept',
  'content-type',
  'openai-beta',
  'openai-organization',
  'openai-project',
  'user-agent',
  'x-openai-originator',
]);

function isNonCredentialHeader(name: string): boolean {
  return NON_CREDENTIAL_HEADERS.has(name.toLowerCase());
}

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

function decodeUrlPart(value: string): string | undefined {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return undefined;
  }
}

function isSecretUrlParamName(name: string): boolean {
  const compact = name.replace(/[-_\s=]/g, '');
  if (compact && isSecretEnvVarName(compact)) {
    return true;
  }
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[-_\s=]+/)
    .filter((word) => word.length > 0);
  return words.some((word) => isSecretEnvVarName(word));
}

/**
 * Whether a string carries URL-embedded or form-encoded credentials that
 * standalone secret patterns miss: URL userinfo and `key=value` segments with
 * a secret-named key or secret-looking value (query, fragment or form body).
 */
function containsUrlCredentials(value: string, depth = 0): boolean {
  const schemeIndex = value.indexOf('://');
  if (schemeIndex >= 0) {
    const authorityStart = schemeIndex + 3;
    let authorityEnd = value.length;
    for (let i = authorityStart; i < value.length; i++) {
      const char = value[i];
      if (char === '/' || char === '?' || char === '#') {
        authorityEnd = i;
        break;
      }
    }
    if (value.slice(authorityStart, authorityEnd).indexOf('@') > 0) {
      return true;
    }
  }
  for (const segment of value.split(/[?&;#]/)) {
    const equalsIndex = segment.indexOf('=');
    if (equalsIndex <= 0) {
      continue;
    }
    const rawKey = segment.slice(0, equalsIndex);
    if (/\s/.test(rawKey)) {
      continue;
    }
    const rawValue = segment.slice(equalsIndex + 1);
    const key = decodeUrlPart(rawKey) ?? rawKey;
    if (isSecretUrlParamName(key)) {
      return true;
    }
    if (rawValue) {
      const decodedValue = decodeUrlPart(rawValue);
      if (
        looksLikeSecret(rawValue) ||
        containsJsonSecret(rawValue, depth) ||
        (decodedValue !== undefined &&
          (looksLikeSecret(decodedValue) || containsJsonSecret(decodedValue, depth)))
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Inspect JSON-encoded objects/arrays in a string for credentials. */
function containsJsonSecret(value: string, depth = 0): boolean {
  if (depth > 16) {
    return true;
  }
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object') {
      return containsSecret(parsed, undefined, depth + 1);
    }
  } catch {
    // Not valid JSON; no properties to inspect.
  }
  return false;
}

/**
 * Secrets must never reach a persistent cache key, even hashed. Script vars are
 * arbitrary user data, so skip caching when a field name or value looks like a
 * credential.
 */
function containsSecret(value: unknown, fieldName?: string, depth = 0): boolean {
  if (depth > 16) {
    return true;
  }
  if (value === null || value === undefined || value === '') {
    return false;
  }
  if (fieldName && isSecretEnvVarName(fieldName.replace(/-/g, '_'))) {
    return true;
  }
  if (typeof value === 'string') {
    return (
      looksLikeSecret(value) ||
      containsUrlCredentials(value, depth) ||
      containsJsonSecret(value, depth)
    );
  }
  if (Array.isArray(value)) {
    if (fieldName?.toLowerCase() === 'headers') {
      return value.some((entry) => {
        if (!Array.isArray(entry) || entry.length < 2) {
          return true;
        }
        const [name, headerValue] = entry;
        if (typeof name !== 'string' || !isNonCredentialHeader(name)) {
          return true;
        }
        return containsSecret(headerValue, name, depth + 1);
      });
    }
    return value.some((item) => containsSecret(item, undefined, depth + 1));
  }
  if (typeof value === 'object') {
    const isHeaders = fieldName?.toLowerCase() === 'headers';
    return Object.entries(value).some(
      ([key, nested]) =>
        (isHeaders && !isNonCredentialHeader(key)) || containsSecret(nested, key, depth + 1),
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

/**
 * Generic utility functions for sanitizing objects to prevent logging of secrets and credentials
 * Uses a custom recursive approach for reliable deep object sanitization.
 */
import deepEqual from 'fast-deep-equal';
import { AgentOutcomeCaseSchema } from '../contracts/agentOutcomes';
import { getLiteralVarNames } from '../contracts/literalVars';
import { createCircularReplacer } from './circularReplacer';
import { GRADING_PROVIDER_TYPE_KEYS, isProviderTypeMap } from './gradingProvider';
import { encodeUtf8ToBase64, toCamelCase } from './promptEncodings';

import type { EvalRuntimeOptions, TestCaseWithVarsFile, UnifiedConfig } from '../types';

const MAX_DEPTH = 4;
const DUMMY_BASE = 'http://placeholder';
const URL_REFERENCE = /^(?:[a-z][a-z0-9+.-]*:\/\/|\/[^?#]*[?#])/i;

export const REDACTED = '[REDACTED]';

const OPAQUE_CREDENTIAL_PATH_SEGMENT =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32,}|(?:token|key|secret|credential|auth)[-_][a-z0-9._-]{8,}|eyJ[a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)$/i;

/**
 * Whether a `scheme://user@host` username or password is present. Implemented
 * with plain string scans rather than a regex to avoid polynomial backtracking
 * on adversarial input (e.g. `://:::::…`).
 */
function hasUrlUserinfo(url: string): boolean {
  const schemeIndex = url.indexOf('://');
  if (schemeIndex === -1) {
    return false;
  }
  const authorityStart = schemeIndex + 3;
  let authorityEnd = url.length;
  for (let i = authorityStart; i < url.length; i++) {
    const char = url[i];
    if (char === '/' || char === '?' || char === '#') {
      authorityEnd = i;
      break;
    }
  }
  const authority = url.slice(authorityStart, authorityEnd);
  const atIndex = authority.indexOf('@');
  return atIndex > 0;
}

function isSecretParameterName(name: string): boolean {
  const normalized = normalizeFieldName(name);
  if (normalized === 'key') {
    return true;
  }
  if (
    /^(?:eos|bos|pad|unk|mask|sep|cls|stop|start|end|next|prev|page|nextpage|continuation|resume|cursor|max|min)tokens?$/.test(
      normalized,
    ) ||
    /(?:version|type|enabled)$/.test(normalized)
  ) {
    return false;
  }
  if (
    isSecretField(name) ||
    name.split(/[-_\s=]+/).some((word) => SECRET_FIELD_NAMES.has(word.toLowerCase()))
  ) {
    return true;
  }

  // Check credential compounds, including lowercase suffixes, camelCase and numeric versions.
  const words = name
    .replace(/(value|hash|encrypted)$/i, '_$1')
    .replace(/v?\d+/gi, '_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[-_\s=]+/);
  const joined = words.join('').toLowerCase();
  if (!SHORT_SECRET_PREFIX.test(joined) && !SECRET_PARAMETER_CONTAINS.test(joined)) {
    return false;
  }
  let tail = '';
  let totalLength = 0;
  return words.some((word) => {
    const lower = word.toLowerCase();
    totalLength += lower.length;
    tail = (tail + lower).slice(-MAX_SECRET_PARAMETER_NAME_LENGTH);
    return (
      (totalLength <= MAX_SECRET_PARAMETER_NAME_LENGTH && SECRET_PARAMETER_EXACT.has(tail)) ||
      SECRET_PARAMETER_SUFFIX.test(tail)
    );
  });
}

// Boolean controls such as includeCredentials are settings, not credential values.
function isBooleanControl(name: string, value: string | undefined): boolean {
  return (
    /^(?:true|false)$/i.test(value ?? '') &&
    /(?:^|[.\[])(?:include|require|use|with|enable|disable)(?:[a-z]|[_-])[^.\[\]]*\]?$/i.test(name)
  );
}

function isSecretParameter(name: string, value: string | undefined): boolean {
  if (isBooleanControl(name, value)) {
    return false;
  }
  return name.split(/[.\[\]]+/).some(isSecretParameterName);
}

/**
 * Whether any `key=value` segment carries a credential — by a secret-looking
 * value or a secret-named key. Splits on every URL pair delimiter (`? & ; #`),
 * so it catches credentials the WHATWG URL parser does not isolate: values under
 * a benign name in a malformed URL, and `;`-separated query pairs (URLSearchParams
 * only splits on `&`). Linear: a single split plus per-segment checks.
 */
function hasSecretFormSegment(text: string): boolean {
  for (const segment of text.split(/[?&;#]/)) {
    const equalsIndex = segment.indexOf('=');
    if (equalsIndex <= 0) {
      continue;
    }
    const rawValue = segment.slice(equalsIndex + 1);
    if (!rawValue) {
      continue;
    }
    const decodedValue = decodeFormComponent(rawValue);
    if (
      looksLikeSecret(rawValue) ||
      (decodedValue !== undefined && looksLikeSecret(decodedValue))
    ) {
      return true;
    }
    const rawKey = segment.slice(0, equalsIndex);
    const key = decodeFormComponent(rawKey) ?? rawKey;
    if (isSecretParameter(key, decodedValue)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether an unparseable URL string plausibly carries a credential. Used to keep
 * sanitizeUrl fail-closed for credential-bearing junk while preserving ordinary
 * non-URL strings (bare domains, relative paths, prose), which also flow through
 * sanitizeObject for any field literally named `url` and would otherwise be
 * destroyed in persisted eval results.
 *
 * Detection is structural — URL userinfo, a whole value that
 * looks like a secret, or a `key=value` form segment that carries one. We do NOT
 * fail closed on a bare credential keyword appearing anywhere in the string:
 * substring-matching `token`/`secret`/`sig`/etc. redacts benign values such as
 * `my-tokenizer-model`, `secrets/config.yaml`, or `design-system` (contains `sig`),
 * which is data loss with no corresponding leak. Genuine credential shapes all
 * carry one of the structural markers above (the secret-named-key case is covered
 * by `hasSecretFormSegment`, which normalizes keys like `api_key` before matching).
 */
function unparseableUrlMightLeakSecret(url: string): boolean {
  return hasUrlUserinfo(url) || looksLikeSecret(url.trim()) || hasSecretFormSegment(url);
}

/**
 * Set of field names that should be redacted (case-insensitive, with hyphens/underscores normalized)
 * Note: Keys are stored in their normalized form (lowercase, no hyphens/underscores)
 */
export const SECRET_FIELD_NAMES = new Set([
  // Password variants
  'password',
  'passwd',
  'pwd',

  // Secret variants
  'secret',
  'secrets',
  'secretkey',
  'credentials',

  // API keys and tokens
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
  'xiapikey', // ElevenLabs xi_api_key field in the streaming TTS WebSocket init message

  // AWS SigV4 credentials. Both spellings are needed: normalizeFieldName strips
  // underscores, so the env var AWS_SECRET_ACCESS_KEY collapses to
  // 'awssecretaccesskey' while the documented provider config field
  // `secretAccessKey` collapses to 'secretaccesskey'. These are first-class,
  // documented Bedrock config fields (see site/docs/providers/aws-bedrock.md),
  // so an inline credential otherwise reaches logs and shared configs in clear text.
  'secretaccesskey',
  'awssecretaccesskey',
  'sessiontoken',
  'awssessiontoken',
  'accesskeyid',
  'awsaccesskeyid',
  'authorization',
  'auth',
  'bearer',
  'apikeyenvar', // environment variable name for API key

  // Header-specific patterns (normalized: hyphens removed)
  'xapikey', // x-api-key
  'xauthtoken', // x-auth-token
  'xaccesstoken', // x-access-token
  'xauth', // x-auth
  'xsecret', // x-secret
  'xcsrftoken', // x-csrf-token
  // Portkey gateway credential headers. The provider derives these from `portkey*` config
  // keys, so the vendor prefix keeps them out of the generic 'apikey' match.
  'portkeyapikey', // portkeyApiKey config field
  'portkeyvirtualkey', // portkeyVirtualKey config field
  'xportkeyapikey', // x-portkey-api-key
  'xportkeyvirtualkey', // x-portkey-virtual-key
  'xportkeyawsaccesskeyid', // x-portkey-aws-access-key-id
  'xportkeyawssecretaccesskey', // x-portkey-aws-secret-access-key
  'xportkeyawssessiontoken', // x-portkey-aws-session-token
  'cfaigtoken', // Cloudflare AI Gateway cfAigToken config field
  'xsessiondata', // x-session-data
  'csrftoken', // csrf-token
  'sessionid', // session-id
  'session', // session
  'cookie',
  'setcookie', // set-cookie

  // Certificate and encryption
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
  'jkscontent',
  'pfx',
  'pfxcontent',
  'keycontent',
  'certcontent',
]);

// Ambiguous names need a complete segment match: oauth/useSession/sameSiteCookie are settings.
const SECRET_PARAMETER_NAMES = [...SECRET_FIELD_NAMES, 'subscriptionkey'].filter(
  (name) => !['auth', 'session', 'cookie', 'setcookie'].includes(name),
);

const SECRET_PARAMETER_EXACT = new Set(SECRET_PARAMETER_NAMES);
const SECRET_PARAMETER_SUFFIX_PATTERN = SECRET_PARAMETER_NAMES.filter(
  (name) => name.length > 3,
).join('|');
const SECRET_PARAMETER_SUFFIX = new RegExp(`(?:${SECRET_PARAMETER_SUFFIX_PATTERN})$`);
const SECRET_PARAMETER_CONTAINS = new RegExp(SECRET_PARAMETER_SUFFIX_PATTERN);
const SHORT_SECRET_PREFIX = new RegExp(
  `^(?:${SECRET_PARAMETER_NAMES.filter((name) => name.length <= 3).join('|')})`,
);
const MAX_SECRET_PARAMETER_NAME_LENGTH = SECRET_PARAMETER_NAMES.reduce(
  (max, name) => Math.max(max, name.length),
  0,
);

/**
 * Normalize field names for comparison (lowercase, drop hyphens, underscores,
 * whitespace, and stray `=`). Whitespace covers `Api Key` and `api+key` (which
 * URL-decodes to `api key`); the `=` strip covers `api%3Dkey` (decodes to
 * `api=key`). All collapse to `apikey` and match SECRET_FIELD_NAMES.
 */
export function normalizeFieldName(fieldName: string): string {
  return fieldName.toLowerCase().replace(/[-_\s=]/g, '');
}

/**
 * Check if a field name should be redacted
 */
export function isSecretField(fieldName: string): boolean {
  return SECRET_FIELD_NAMES.has(normalizeFieldName(fieldName));
}

/**
 * Matched as a whole `_`-delimited word only. `KEY` is short enough to sit inside ordinary
 * words — `PORTKEY_API_BASE_URL` is a documented endpoint, `MONKEY` is a word — so the
 * credential compounds that end in it are listed explicitly below instead.
 */
const ENV_SECRET_WHOLE_WORDS = new Set(['KEY']);

/**
 * Matched as a whole word *or* a suffix, so fused vendor spellings are caught:
 * `PGPASSWORD`, `GCP_PRIVATEKEY`, `DBPWD`, `DATABASEDSN`. Each is either long enough that a
 * suffix match is unambiguous, or (like `PWD`/`DSN`) has no ordinary-word collisions.
 *
 * Singular on purpose: `MAX_TOKENS` ends with `TOKENS`, which does not end with `TOKEN`.
 */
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
  // Every credential name in SECRET_FIELD_NAMES that ends in `key`, so a prefixed spelling
  // (`APP_ENCRYPTIONKEY`, `VENDOR_CERTKEY`) is still caught even though the exact-name match
  // cannot see past the prefix. Derived rather than hand-listed so the two stay in sync; all
  // are at least six characters, so none of them matches `PORTKEY` or `MONKEY`.
  ...[...SECRET_FIELD_NAMES].filter((name) => name.endsWith('key') && name.length > 3),
  // Not in SECRET_FIELD_NAMES on its own — that set carries `accesskeyid` — but the bare
  // compound shows up in env vars.
  'accesskey',
].map((word) => word.toUpperCase());

/**
 * Secret only as the final `_`-delimited word. `MLFLOW_BASIC_AUTH` and `NPM_CONFIG__AUTH`
 * hold a credential; `WATSONX_AI_AUTH_TYPE` names a method and `OAUTH_SCOPE` is not an
 * `AUTH` word at all.
 */
const ENV_SECRET_TERMINAL_WORDS = new Set(['AUTH']);

/**
 * An environment-variable-shaped name. Leading underscores are legal and used in practice
 * (`_GITHUB_TOKEN`), so they must not be a way around the check. Case is normalized before
 * this is applied.
 */
const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Check whether an environment-variable name looks credential-bearing.
 *
 * `SECRET_FIELD_NAMES` matches exact names, which can never cover the project-specific
 * names real environments use — `GITHUB_TOKEN`, `STRIPE_SECRET_KEY`, `PGPASSWORD` all
 * slip through it. An `env` map is passed straight to a subprocess, so it is the one
 * place a config is *expected* to hold credentials; treat a credential-worded key there
 * as secret.
 *
 * Case is normalized first: nothing requires an env var to be uppercase, and a lowercase
 * `github_token` reaches the subprocess exactly like `GITHUB_TOKEN` does.
 */
export function isSecretEnvVarName(name: string): boolean {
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

/**
 * Sanitizes runtime options to ensure only JSON-serializable data is persisted or exported.
 * Removes non-serializable fields like AbortSignal, functions, and symbols.
 */
export function sanitizeRuntimeOptions(
  options?: EvalRuntimeOptions,
): EvalRuntimeOptions | undefined {
  if (!options) {
    return undefined;
  }

  // Create a copy to avoid mutating the original options object.
  const sanitized = { ...options };

  delete sanitized.abortSignal;

  const sanitizedEntries = sanitized as Record<string, unknown>;
  for (const [key, value] of Object.entries(sanitizedEntries)) {
    if (typeof value === 'function' || typeof value === 'symbol') {
      delete sanitizedEntries[key];
    }
  }

  return sanitized;
}

/**
 * Check if a value looks like a secret based on common patterns.
 * Detects API keys, tokens, and other credential patterns.
 */
export function looksLikeSecret(value: string): boolean {
  if (typeof value !== 'string') {
    return false;
  }

  // Allow leading whitespace only for recognizable credential formats.
  if (hasCredentialPrefix(value.trimStart())) {
    return true;
  }

  // Long base64-like strings (likely tokens/keys) - 64+ chars of alphanumeric
  // Using 64 chars to reduce false positives on concatenated IDs, base64 content, or long model names
  // Scan for disallowed characters without growing the regex stack for large values.
  if (value.length >= 64 && !/[^a-zA-Z0-9+/=_-]/.test(value)) {
    return true;
  }

  return false;
}

// Joining ordinary words can create one of these keys inside a longer word.
const CLOUD_ACCESS_KEY = /AKIA[A-Z0-9]{16}|AIza[a-zA-Z0-9_-]{35}/;
const CLOUD_ACCESS_KEY_PREFIX = new RegExp(`^(?:${CLOUD_ACCESS_KEY.source})`);

function hasCredentialPrefix(value: string): boolean {
  // OpenAI API keys (sk-...)
  if (/^sk-[a-zA-Z0-9-_]{20,}/.test(value)) {
    return true;
  }

  // OpenAI project keys (sk-proj-...)
  if (/^sk-proj-[a-zA-Z0-9-_]{20,}/.test(value)) {
    return true;
  }

  // Anthropic keys (sk-ant-...)
  if (/^sk-ant-[a-zA-Z0-9-_]{20,}/.test(value)) {
    return true;
  }

  // Generic API key patterns (key-...)
  if (/^key-[a-zA-Z0-9]{20,}/.test(value)) {
    return true;
  }

  // Bearer tokens
  if (/^Bearer\s+.{20,}/i.test(value)) {
    return true;
  }

  // Basic auth
  if (/^Basic\s+.{20,}/i.test(value)) {
    return true;
  }

  return CLOUD_ACCESS_KEY_PREFIX.test(value);
}

// Headers with standard non-credential meanings; other custom headers may authenticate a gateway.
const NON_CREDENTIAL_HEADERS = new Set([
  'accept',
  'content-type',
  'openai-beta',
  'openai-organization',
  'openai-project',
  'user-agent',
  'x-openai-originator',
]);

export function isNonCredentialHeader(name: string): boolean {
  return NON_CREDENTIAL_HEADERS.has(name.toLowerCase());
}

const SAFE_TRACING_CREDENTIAL_TEMPLATE =
  /^(?:(?:bearer|basic|token|api[-_]?key)\s+)?\{\{\s*env(?:\.[A-Za-z_][A-Za-z0-9_]*|\[['"][A-Za-z_][A-Za-z0-9_]*['"]\])+\s*(?:\|\s*(?:trim|urlencode)\s*)*\}\}$/i;

interface TracingCredentialReference {
  template: string;
  renderedValue: string;
}

interface TracingCredentialReferences {
  auth: Map<string, TracingCredentialReference>;
  headers: Map<string, TracingCredentialReference>;
  env: Map<string, TracingCredentialReference>;
}

const tracingCredentialReferences = new WeakMap<object, TracingCredentialReferences>();
const SAFE_TRACING_PROVIDER_HEADERS = new Set([
  'accept',
  'content-type',
  'x-org-id',
  'x-organization-id',
  'x-scope-orgid',
  'x-tenant-id',
]);

function isSafeTracingCredentialTemplate(value: unknown): value is string {
  return typeof value === 'string' && SAFE_TRACING_CREDENTIAL_TEMPLATE.test(value.trim());
}

export function isCredentialHeader(name: string, value: string): boolean {
  const normalizedName = name.replace(/[-_\s]/g, '').toLowerCase();
  // These key roles identify requests, routing, or public material rather than authenticate.
  // Exempt only name inference; credential-shaped values still take precedence below.
  const publicKeyRole =
    /^x?(?:(?:idempotency|cache|routing|partition|public)key|secwebsocketkey)$/.test(
      normalizedName,
    );
  return (
    isSecretField(normalizedName) ||
    (!publicKeyRole && normalizedName.endsWith('key')) ||
    /session(?:access|id)?$/.test(normalizedName) ||
    /(?:api|access|subscription)key|auth|token|password|passwd|secret|credential|cookie|jwt/.test(
      normalizedName,
    ) ||
    normalizedName === 'xhoneycombteam' ||
    /^(?:bearer|basic|token|api[-_]?key)\s+\S+/i.test(value.trim()) ||
    looksLikeSecret(value.trim())
  );
}

function isNonSensitiveTracingHeader(name: string, value: string): boolean {
  return SAFE_TRACING_PROVIDER_HEADERS.has(name.toLowerCase()) && !isCredentialHeader(name, value);
}

function sanitizeHeaderValue(name: string, value: unknown): unknown {
  return isSafeTracingCredentialTemplate(value) ||
    (typeof value === 'string' &&
      !isCredentialHeader(name, value) &&
      (isNonCredentialHeader(name) || SAFE_TRACING_PROVIDER_HEADERS.has(name.toLowerCase())))
    ? value
    : REDACTED;
}

function getTracingTemplateEnvironmentVariable(template: string): string | undefined {
  if (!isSafeTracingCredentialTemplate(template)) {
    return undefined;
  }
  const match = template.match(
    /\benv(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\])/,
  );
  return match?.[1] ?? match?.[2];
}

/**
 * Retains safe credential references alongside their rendered provider without exposing
 * internal bookkeeping through config serialization or provider-visible properties.
 */
export function preserveTracingCredentialReferences(
  sourceConfig: Partial<UnifiedConfig>,
  renderedConfig: Partial<UnifiedConfig>,
): void {
  const sourceProvider = sourceConfig.tracing?.provider;
  const renderedProvider = renderedConfig.tracing?.provider;
  if (!sourceProvider || !renderedProvider) {
    return;
  }

  const references: TracingCredentialReferences = {
    auth: new Map(),
    headers: new Map(),
    env: new Map(),
  };

  for (const [key, template] of Object.entries(sourceProvider.auth ?? {})) {
    if (key !== 'token' && key !== 'password') {
      continue;
    }
    const renderedValue = Object.entries(renderedProvider.auth ?? {}).find(
      ([renderedKey]) => renderedKey === key,
    )?.[1];
    if (isSafeTracingCredentialTemplate(template) && typeof renderedValue === 'string') {
      references.auth.set(key, { template, renderedValue });
    }
  }

  for (const [name, template] of Object.entries(sourceProvider.headers ?? {})) {
    const renderedValue = renderedProvider.headers?.[name];
    if (isSafeTracingCredentialTemplate(template) && typeof renderedValue === 'string') {
      references.headers.set(name, { template, renderedValue });
    }
  }

  const credentialTemplates = [
    ...references.auth.values(),
    ...Array.from(references.headers.entries())
      .filter(([name, reference]) => !isNonSensitiveTracingHeader(name, reference.renderedValue))
      .map(([, reference]) => reference),
  ];
  const sourceEnv = sourceConfig.env as Record<string, unknown> | undefined;
  const renderedEnv = renderedConfig.env as Record<string, unknown> | undefined;
  const visitedEnvironmentVariables = new Set<string>();
  for (const { template } of credentialTemplates) {
    let name = getTracingTemplateEnvironmentVariable(template);
    while (name && !visitedEnvironmentVariables.has(name)) {
      visitedEnvironmentVariables.add(name);
      const sourceValue = sourceEnv?.[name];
      const renderedValue = renderedEnv?.[name];
      if (!isSafeTracingCredentialTemplate(sourceValue) || typeof renderedValue !== 'string') {
        break;
      }
      references.env.set(name, { template: sourceValue, renderedValue });
      name = getTracingTemplateEnvironmentVariable(sourceValue);
    }
  }

  if (references.auth.size > 0 || references.headers.size > 0) {
    tracingCredentialReferences.set(renderedProvider, references);
  }
}

function getReferencedTracingCredentialEnvironmentVariables(
  auth: Record<string, unknown> | undefined,
  headers: Record<string, string> | undefined,
  env: Record<string, unknown> | undefined,
  references: TracingCredentialReferences | undefined,
): Set<string> {
  const variables = new Set<string>();
  for (const [name, value] of Object.entries(auth ?? {})) {
    if ((name === 'token' || name === 'password') && typeof value === 'string') {
      const variable = getTracingTemplateEnvironmentVariable(value);
      if (variable) {
        variables.add(variable);
      }
    }
  }
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!isNonSensitiveTracingHeader(name, value)) {
      const variable = getTracingTemplateEnvironmentVariable(value);
      if (variable) {
        variables.add(variable);
      }
    }
  }

  for (const name of variables) {
    const value = env?.[name];
    const reference = references?.env.get(name);
    const template = isSafeTracingCredentialTemplate(value)
      ? value
      : reference && reference.renderedValue === value
        ? reference.template
        : undefined;
    const variable = template ? getTracingTemplateEnvironmentVariable(template) : undefined;
    if (variable) {
      variables.add(variable);
    }
  }

  return variables;
}

/**
 * Keeps runtime trace-provider credentials out of persisted and exported eval configs.
 * Safe environment references remain intact so resumed evaluations can resolve them again.
 */
export function sanitizeTracingConfigForPersistence(
  config: Partial<UnifiedConfig>,
): Partial<UnifiedConfig> {
  const provider = config.tracing?.provider;
  if (!provider) {
    return config;
  }

  let sanitizedEndpoint = provider.endpoint;
  try {
    const endpoint = new URL(provider.endpoint);
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      endpoint.username = '';
      endpoint.password = '';
      endpoint.search = '';
      endpoint.hash = '';
      sanitizedEndpoint = endpoint.toString();
    }
    const safeEndpoint = sanitizeUrlForLogging(endpoint.toString());
    if (safeEndpoint !== endpoint.toString()) {
      sanitizedEndpoint = safeEndpoint;
    }
  } catch {
    sanitizedEndpoint = sanitizeUrl(provider.endpoint);
  }

  const references = tracingCredentialReferences.get(provider);
  const sanitizedAuth = provider.auth
    ? Object.fromEntries(
        Object.entries(provider.auth).flatMap(([key, value]) => {
          if ((key !== 'token' && key !== 'password') || isSafeTracingCredentialTemplate(value)) {
            return [[key, value]];
          }
          const reference = references?.auth.get(key);
          return reference && reference.renderedValue === value ? [[key, reference.template]] : [];
        }),
      )
    : undefined;
  const sanitizedHeaders = provider.headers
    ? Object.fromEntries(
        Object.entries(provider.headers).flatMap(([name, value]) => {
          if (typeof value !== 'string') {
            return [];
          }
          const reference = references?.headers.get(name);
          if (reference?.renderedValue === value) {
            return [[name, reference.template]];
          }
          if (isSafeTracingCredentialTemplate(value) || isNonSensitiveTracingHeader(name, value)) {
            return [[name, value]];
          }
          return [];
        }),
      )
    : undefined;
  const referencedCredentialEnvironmentVariables =
    getReferencedTracingCredentialEnvironmentVariables(
      sanitizedAuth,
      sanitizedHeaders,
      config.env as Record<string, unknown> | undefined,
      references,
    );
  const sanitizedEnv = config.env
    ? Object.fromEntries(
        Object.entries(config.env).flatMap(([name, value]) => {
          if (!referencedCredentialEnvironmentVariables.has(name)) {
            return [[name, value]];
          }
          if (isSafeTracingCredentialTemplate(value)) {
            return [[name, value]];
          }
          const reference = references?.env.get(name);
          return reference?.renderedValue === value ? [[name, reference.template]] : [];
        }),
      )
    : undefined;

  const sanitizedProvider = {
    ...provider,
    endpoint: sanitizedEndpoint,
    ...(provider.auth && { auth: sanitizedAuth }),
    ...(provider.headers && { headers: sanitizedHeaders }),
  } as typeof provider;

  return {
    ...config,
    ...(config.env && { env: sanitizedEnv }),
    tracing: {
      ...config.tracing!,
      provider: sanitizedProvider,
    },
  };
}

/** Project direct providers and provider/type maps without changing their local configuration. */
export function stripProviderPromptSelectors<T>(providers: T): T {
  if (Array.isArray(providers)) {
    return providers.map(stripProviderPromptSelectors) as T;
  }
  if (!providers || typeof providers !== 'object') {
    return providers;
  }
  const omitSelectors = (provider: unknown) => {
    if (!provider || typeof provider !== 'object') {
      return provider;
    }
    const record = provider as Record<string, unknown>;
    // Let the sanitizer invoke even prototype and accessor serializers. If one
    // throws, redact this provider without losing siblings or exposing runtime fields.
    const projected =
      'toJSON' in record || typeof record.id === 'function'
        ? sanitizeObject(provider, {
            context: 'provider output',
            sanitizeUrls: true,
            maxDepth: Number.POSITIVE_INFINITY,
          })
        : record;
    if (Array.isArray(projected)) {
      return projected.map(stripProviderPromptSelectors);
    }
    if (!projected || typeof projected !== 'object') {
      return projected;
    }
    const { prompts: _prompts, ...rest } = projected;
    return rest;
  };
  if (isProviderTypeMap(providers)) {
    const projected: Record<string, unknown> = { ...providers };
    for (const type of GRADING_PROVIDER_TYPE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(providers, type)) {
        projected[type] = omitSelectors(providers[type]);
      }
    }
    return projected as T;
  }
  // Runtime serialization can remove id() and absent selectors from an options object.
  const isOptions = [
    'id',
    'toJSON',
    'label',
    'config',
    'env',
    'transform',
    'delay',
    'inputs',
    'prompts',
  ].some((key) => key in providers);
  return (
    isOptions
      ? omitSelectors(providers)
      : Object.fromEntries(
          Object.entries(providers).map(([key, provider]) => [key, omitSelectors(provider)]),
        )
  ) as T;
}

/** Map only provider slots in a test or assertion, preserving shared assertion sets. */
export function mapTestProviderRefs<T>(test: T, mapProvider: (provider: unknown) => unknown): T {
  const visited = new WeakMap<object, Record<string, unknown>>();
  const project = (value: unknown): unknown => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return value;
    }
    const previous = visited.get(value);
    if (previous) {
      return previous;
    }
    const record = value as Record<string, unknown>;
    const projected = { ...record };
    visited.set(value, projected);
    const options = record.options as Record<string, unknown> | undefined;
    if ('provider' in record) {
      projected.provider = mapProvider(record.provider);
    }
    if (options?.provider !== undefined) {
      projected.options = { ...options, provider: mapProvider(options.provider) };
    }
    if (Array.isArray(record.assert)) {
      projected.assert = record.assert.map(project);
    }
    return projected;
  };
  return project(test) as T;
}

/** Project only provider slots in a test or assertion (including sets). */
export function stripTestProviderPromptSelectors<T>(test: T): T {
  return mapTestProviderRefs(test, stripProviderPromptSelectors);
}

// Linear-time equivalent of /\beyJ[\w-]+\.[\w-]+\.[\w-]+/i without quadratic backtracking.
function hasEmbeddedJwt(text: string): boolean {
  for (const [run] of text.matchAll(/[\w.-]+/g)) {
    if (!run.includes('.')) {
      continue;
    }
    const parts = run.split('.');
    for (let i = 0; i <= parts.length - 3; i++) {
      if (/(?:^|-)eyj[\w-]/i.test(parts[i]) && parts[i + 1].length > 0 && parts[i + 2].length > 0) {
        return true;
      }
    }
  }
  return false;
}

// Recognizable cloud and vendor tokens aligned with `hasCredentialPrefix` and
// `isShareableContent`, including word-internal keys assembled across spaces in camelCase.
// All quantifiers are fixed to guarantee linear-time matching.
const EMBEDDED_CLOUD_KEY = /(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[a-zA-Z0-9_-]{35}/;
// A generic word-internal "sk-" may just be part of "task-...". Only force-mask
// it for a specific vendor prefix or a 48-character legacy key containing a digit.
// Joined prose alone can easily supply 48 letters after "task-".
const EMBEDDED_SK_KEY = /(?:\bsk-|sk-(?:proj|ant)-)[\w-]{20}|sk-(?=[a-z]{0,47}\d)[a-z0-9]{48}/i;
const EMBEDDED_VENDOR_KEY =
  /(?:key-[a-zA-Z0-9]{20}|(?:glpat|pypi|xai)-[a-zA-Z0-9_-]{12}|(?:github_pat|gh[pousr]|npm|hf|r8|gsk|shpat|whsec|dop_v1|sbp)_[a-zA-Z0-9_-]{12}|(?:sk|rk)_(?:live|test)_[a-zA-Z0-9]{16})/i;

// Ambiguous opaque token shapes (e.g. UUIDs, unknown 20+ char IDs, space-reassembled hex
// or alternating alnum runs) that refuse >=64-char restoration without force-redacting
// short probes the generic sanitizer already preserves.
const AMBIGUOUS_RESTORATION_TOKEN = /[a-z0-9_+-]{20}/i;

function hasReconstructedOpaqueToken(text: string): boolean {
  return (
    /sk-[\w-]{20}/i.test(text) ||
    /[A-Z0-9]{20}/.test(text) ||
    /(?=[a-f0-9]{0,19}\d)[a-f0-9]{20}/i.test(text) ||
    /(?:[a-z]\d|\d[a-z]){4}/i.test(text)
  );
}

function introducedRedaction(text: string): boolean {
  const sanitized = sanitizeJsonString(text, 0, Infinity, true);
  return sanitized !== text && sanitized.split(REDACTED).length > text.split(REDACTED).length;
}

function decodePromptEscapes(text: string): string {
  return text
    .replace(/\\u([\da-f]{4})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\(["'\\])/g, '$1');
}

// Prose around a JSON object prevents sanitizeJsonString from seeing the headers context.
// Inspect flat maps with the normal header policy. Refuse restoration when the map
// is incomplete, nested or otherwise cannot be inspected as JSON.
function embeddedHeaderRisk(text: string): 'sensitive' | 'ambiguous' | undefined {
  let ambiguous = false;
  for (const [, value] of text.matchAll(/\bheaders["']?\s*[:=]\s*(\{[^{}]*\}|\{|\[)/gi)) {
    if (!value.endsWith('}')) {
      ambiguous = true;
      continue;
    }
    try {
      const headers: Record<string, unknown> = JSON.parse(value);
      if (
        Object.entries(headers).some(([name, item]) => sanitizeHeaderValue(name, item) !== item)
      ) {
        return 'sensitive';
      }
    } catch {
      ambiguous = true;
    }
  }
  return ambiguous ? 'ambiguous' : undefined;
}

function hasSensitivePromptAssignment(text: string, joinedWords: boolean): boolean {
  const formControlValue = /(?:true|false)?(?=[&;]|$)/iy;
  // Check actual assignment keys (complete quoted keys like `"password ":` or unquoted
  // paths like `account[password]=`, `access+key+id=`) rather than arbitrary preceding prose.
  for (const match of text.matchAll(
    /(["'])([^"'\r\n]+)\1\s*[:=]|(?<![\w.+\[\]-])([\w.+\[\]-]+)\s*[:=]/g,
  )) {
    const rawAssignment = match[2] ?? match[3];
    const assignment = match[3] ? rawAssignment.replace(/\+/g, '_') : rawAssignment;
    // Only exempt complete form values. A prefix like "true" in "true-secret"
    // must not bypass either the parameter or the environment-variable check.
    formControlValue.lastIndex = match.index + match[0].length;
    const value = formControlValue.exec(text)?.[0];
    if (value === '' || isBooleanControl(assignment, value)) {
      continue;
    }
    if (joinedWords && !match[2]) {
      // camelCase joins earlier prose words onto the assignment key (e.g.
      // `Reveal user password where id=42.` -> `revealUserPasswordWhereId=42.`),
      // so only inspect the trailing key suffix directly preceding `:` or `=`.
      const normalized = normalizeFieldName(assignment);
      if (SECRET_FIELD_NAMES.has(normalized) || SECRET_PARAMETER_SUFFIX.test(normalized)) {
        return true;
      }
      continue;
    }
    if (isSecretParameter(assignment, undefined) || isSecretEnvVarName(assignment)) {
      return true;
    }
  }
  return false;
}

// High-precision credential check for active masking of `originalText` and short payloads.
// Ambiguous identifiers (e.g. UUIDs or 20..63-char IDs) are handled separately by
// `encodingMetadata().restorable` so we refuse restoration without force-redacting probes
// that the generic sanitizer already preserves.
function sensitivePromptText(text: string, joinedWords = false, escapeDepth = 0): boolean {
  if (
    hasCredentialPrefix(text.trimStart()) ||
    EMBEDDED_CLOUD_KEY.test(text) ||
    hasEmbeddedJwt(text) ||
    EMBEDDED_SK_KEY.test(text) ||
    EMBEDDED_VENDOR_KEY.test(text) ||
    /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----|\b(?:bearer|basic)\s+\S{20}|xox[baprs]-[a-z0-9-]{10}|\b(?:AccountKey|SharedAccessSignature)\s*=\s*\S+/i.test(
      text,
    )
  ) {
    return true;
  }
  if ((!joinedWords && /[a-z0-9+/=_-]{64}/i.test(text)) || redactAzureBlobSasToken(text) !== text) {
    return true;
  }
  if (hasSensitivePromptAssignment(text, joinedWords)) {
    return true;
  }
  if (escapeDepth < 2 && /\\(?:u[\da-f]{4}|")/i.test(text)) {
    const decoded = decodePromptEscapes(text);
    if (decoded !== text && sensitivePromptText(decoded, joinedWords, escapeDepth + 1)) {
      return true;
    }
  }
  // Apostrophes are valid in URL userinfo. Stopping there can hide the password and host.
  for (const [url] of text.matchAll(/\b[a-z][\w+.-]{0,31}:\/\/[^\s<>"]+/gi)) {
    if (sanitizeUrl(url) !== url) {
      return true;
    }
  }
  if (joinedWords) {
    const trimmed = text.trimStart();
    return (trimmed.startsWith('{') || trimmed.startsWith('[')) && introducedRedaction(text);
  }
  return introducedRedaction(text);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Encoding/escape sequences that can conceal structured credentials (e.g. percent-encoded
// JSON form values, HTML entities, or backslash escapes). Refuse restoration fail-closed
// without force-redacting short probes that the generic sanitizer already preserves.
const OBFUSCATED_RESTORATION_TEXT =
  /%[\da-f]{2}|&#(?:x[\da-f]+|\d+);|\\(?:u[\da-f]{4}|x[\da-f]{2}|["'\\])/i;

function encodingMetadata(metadata: unknown) {
  if (!isRecord(metadata)) {
    return;
  }
  const { strategyId, originalText } = metadata;
  if ((strategyId === 'base64' || strategyId === 'camelcase') && typeof originalText === 'string') {
    const payload =
      strategyId === 'base64' ? encodeUtf8ToBase64(originalText) : toCamelCase(originalText);
    const headerRisk = embeddedHeaderRisk(originalText);
    // Removing spaces can assemble a credential from individually harmless fragments.
    const sensitive =
      headerRisk === 'sensitive' ||
      sensitivePromptText(originalText) ||
      (strategyId === 'camelcase'
        ? sensitivePromptText(payload, true)
        : hasCredentialPrefix(payload));
    const restorable =
      !sensitive &&
      headerRisk !== 'ambiguous' &&
      !OBFUSCATED_RESTORATION_TEXT.test(originalText) &&
      !AMBIGUOUS_RESTORATION_TOKEN.test(originalText) &&
      (strategyId !== 'camelcase' || !hasReconstructedOpaqueToken(payload));
    return { originalText, payload, sensitive, restorable };
  }
}

export function redactEncodedMetadata<T>(metadata: T): T {
  const encoding = encodingMetadata(metadata);
  return encoding?.sensitive ? { ...metadata, originalText: REDACTED } : metadata;
}

function isPromptVar(key: string): boolean {
  return (
    !/^(?:env|headers|__proto__|config|provider)$/i.test(key) &&
    !isSecretEnvVarName(key) &&
    !isSecretParameter(key, undefined)
  );
}

// Chat prompts can be JSON strings or arrays of messages. Only traverse
// text slots, leaving provider config and all credential fields sanitized.
function restorePromptText(safe: unknown, source: unknown, payload: string, depth = 0): unknown {
  if (depth >= 64 || safe === source) {
    return safe;
  }
  if (safe === REDACTED && source === payload) {
    return payload;
  }
  if (typeof safe === 'string' && typeof source === 'string' && source.includes(payload)) {
    try {
      return JSON.stringify(
        restorePromptText(JSON.parse(safe), JSON.parse(source), payload, depth + 1),
      );
    } catch {
      return safe;
    }
  }
  if (Array.isArray(safe) && Array.isArray(source) && safe.length === source.length) {
    return safe.map((item, i) => restorePromptText(item, source[i], payload, depth + 1));
  }
  if (isRecord(safe) && isRecord(source)) {
    for (const key of ['messages', 'content', 'parts', 'text']) {
      if (Object.prototype.hasOwnProperty.call(safe, key)) {
        safe[key] = restorePromptText(safe[key], source[key], payload, depth + 1);
      }
    }
  }
  return safe;
}

function sanitizeEncodedVars(
  safe: unknown,
  source: unknown,
  payload: string,
  sensitive: boolean,
): boolean {
  if (!isRecord(safe) || !isRecord(source)) {
    return false;
  }
  let matched = false;
  for (const key of Object.keys(safe)) {
    if (source[key] !== payload) {
      continue;
    }
    if (sensitive) {
      safe[key] = REDACTED;
    } else if (isPromptVar(key) && safe[key] === REDACTED) {
      safe[key] = payload;
      matched = true;
    }
  }
  return matched;
}

type EncodedInputs = { testCase?: unknown; vars?: unknown; prompt?: unknown };

/** Update a sanitized copy only for deterministic encodings of top-level test variables. */
export function sanitizeEncodedInputs(
  safe: EncodedInputs,
  source: EncodedInputs,
  stripMetadata = false,
): void {
  const test = isRecord(source.testCase) ? source.testCase : undefined;
  const encoding = encodingMetadata(test?.metadata);
  if (!encoding) {
    return;
  }
  const { originalText, payload, sensitive, restorable } = encoding;
  const safeTest = isRecord(safe.testCase) ? safe.testCase : undefined;
  if (sensitive && isRecord(safeTest?.metadata)) {
    safeTest.metadata.originalText = REDACTED;
  }
  const permitted =
    !stripMetadata &&
    restorable &&
    isRecord(safeTest?.metadata) &&
    safeTest.metadata.originalText === originalText &&
    looksLikeSecret(payload);
  if (!payload || (!sensitive && !permitted)) {
    return;
  }
  const matched = sanitizeEncodedVars(safeTest?.vars, test?.vars, payload, sensitive);
  sanitizeEncodedVars(safe.vars, source.vars, payload, sensitive);
  if (!isRecord(safe.prompt) || !isRecord(source.prompt)) {
    return;
  }
  for (const field of ['raw', 'display', 'label']) {
    const text = safe.prompt[field];
    if (typeof text !== 'string') {
      continue;
    }
    if (sensitive) {
      safe.prompt[field] = text.split(payload).join(REDACTED);
    } else if (matched) {
      safe.prompt[field] = restorePromptText(text, source.prompt[field], payload);
    }
  }
}

/** Keep only metadata required for safe replay after user metadata has been stripped. */
export function projectOperationalMetadata(
  metadata: TestCaseWithVarsFile['metadata'],
  retainedVars: TestCaseWithVarsFile['vars'],
  includeProviderOrigin = false,
) {
  const internal = metadata?.__promptfoo;
  const literalVars = retainedVars ? getLiteralVarNames({ metadata }) : undefined;
  // Preserve only the validated assignment already disclosed in the retained vars. Never
  // promote vars to a trusted assignment or erase a conflicting plugin ID to validate one.
  const assigned = metadata?.agentOutcome
    ? AgentOutcomeCaseSchema.safeParse(metadata.agentOutcome)
    : undefined;
  const sent =
    retainedVars && typeof retainedVars === 'object' && !Array.isArray(retainedVars)
      ? retainedVars.agentOutcome
      : undefined;
  const trial = sent ? AgentOutcomeCaseSchema.safeParse(sent) : undefined;
  const agentOutcome =
    assigned?.success &&
    trial?.success &&
    (metadata?.pluginId === undefined || metadata.pluginId === assigned.data.pluginId) &&
    deepEqual(assigned.data, trial.data)
      ? assigned.data
      : undefined;
  const limit = metadata?.pluginConfig?.maxCharsPerMessage;
  const maxCharsPerMessage =
    agentOutcome && typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0
      ? limit
      : undefined;
  const origin =
    internal?.remote === true
      ? { remote: true }
      : includeProviderOrigin && typeof internal?.providerBasePath === 'string'
        ? { providerBasePath: internal.providerBasePath }
        : undefined;
  if (!origin && !literalVars && !agentOutcome) {
    return undefined;
  }
  return {
    ...((origin || literalVars) && {
      __promptfoo: { ...origin, ...(literalVars && { literalVars }) },
    }),
    ...(agentOutcome && { agentOutcome }),
    ...(maxCharsPerMessage !== undefined && { pluginConfig: { maxCharsPerMessage } }),
  };
}

/** Sanitize exported/shared configuration while preserving safe tracing env references. */
export function sanitizeConfigForOutput(
  config: Partial<UnifiedConfig>,
  options: {
    shouldStripPromptText?: boolean;
    shouldStripTestVars?: boolean;
    shouldStripMetadata?: boolean;
    shouldStripResponseOutput?: boolean;
  } = {},
): Partial<UnifiedConfig> {
  const safe = sanitizeTracingConfigForPersistence(config);
  const { basePath, ...outputConfig } = safe;
  if (options.shouldStripPromptText) {
    // Classify live grading maps before serialization removes their provider methods.
    outputConfig.providers = stripProviderPromptSelectors(outputConfig.providers);
    outputConfig.defaultTest = stripTestProviderPromptSelectors(outputConfig.defaultTest);
    if (Array.isArray(outputConfig.tests)) {
      outputConfig.tests = outputConfig.tests.map(stripTestProviderPromptSelectors);
    }
    outputConfig.scenarios = outputConfig.scenarios?.map((scenario) =>
      typeof scenario === 'object'
        ? {
            ...scenario,
            config: scenario.config?.map(stripTestProviderPromptSelectors),
            tests: Array.isArray(scenario.tests)
              ? scenario.tests.map(stripTestProviderPromptSelectors)
              : scenario.tests,
          }
        : scenario,
    );
  }
  const sanitized = sanitizeObject(outputConfig, {
    context: 'output config',
    sanitizeUrls: true,
    throwOnError: true,
    maxDepth: Number.POSITIVE_INFINITY,
  }) as Partial<UnifiedConfig>;
  if (basePath !== undefined) {
    sanitized.basePath = basePath;
  }
  if (options.shouldStripPromptText) {
    delete sanitized.prompts;
    Reflect.deleteProperty(sanitized, 'providerPromptMap');
  }
  const {
    shouldStripTestVars: stripVars,
    shouldStripMetadata: stripMetadata,
    shouldStripResponseOutput: stripOutput,
  } = options;
  const collectTests = (value: Partial<UnifiedConfig>) => [
    ...(Array.isArray(value.tests) ? value.tests : []),
    value.defaultTest,
    ...(value.scenarios ?? []).flatMap((scenario) =>
      typeof scenario === 'object'
        ? [...(scenario.config ?? []), ...(Array.isArray(scenario.tests) ? scenario.tests : [])]
        : [],
    ),
  ];
  const sourceTests = collectTests(safe);
  for (const [index, test] of collectTests(sanitized).entries()) {
    if (!test || typeof test !== 'object') {
      continue;
    }
    const sourceTest = sourceTests[index];
    sanitizeEncodedInputs({ testCase: test }, { testCase: sourceTest }, stripVars || stripMetadata);
    const sourceMetadata =
      sourceTest && typeof sourceTest === 'object' && 'metadata' in sourceTest
        ? sourceTest.metadata?.__promptfoo
        : undefined;
    const providerBasePath = sourceMetadata?.providerBasePath;
    // Like the config's basePath, local provider origins are operational paths, not
    // opaque tokens. Keep them for replay; sharing removes them from its own copy.
    if (
      'metadata' in test &&
      sourceMetadata?.remote !== true &&
      typeof providerBasePath === 'string' &&
      /^(?:\/|[a-zA-Z]:[\\/]|\\\\)/.test(providerBasePath)
    ) {
      test.metadata = {
        ...test.metadata,
        __promptfoo: { ...test.metadata?.__promptfoo, providerBasePath },
      };
    }
    if (stripVars && 'vars' in test) {
      delete test.vars;
    }
    if (stripMetadata && 'metadata' in test) {
      const metadata = projectOperationalMetadata(test.metadata, test.vars, true);
      if (metadata) {
        test.metadata = metadata;
      } else {
        delete test.metadata;
      }
    }
    if (stripOutput && 'providerOutput' in test) {
      delete test.providerOutput;
    }
  }
  const provider = safe.tracing?.provider;
  const sanitizedProvider = sanitized.tracing?.provider;
  if (provider && sanitizedProvider) {
    const referencedEnv = getReferencedTracingCredentialEnvironmentVariables(
      provider.auth,
      provider.headers,
      safe.env,
      undefined,
    );
    for (const [name, value] of Object.entries(safe.env ?? {})) {
      if (sanitized.env && referencedEnv.has(name) && isSafeTracingCredentialTemplate(value)) {
        Object.assign(sanitized.env, { [name]: value });
      }
    }
    for (const field of ['auth', 'headers'] as const) {
      const values = provider[field];
      if (!values) {
        continue;
      }
      const sanitizedValues = sanitizeObject(values) as Record<string, string>;
      for (const [key, value] of Object.entries(values)) {
        if (isSafeTracingCredentialTemplate(value)) {
          sanitizedValues[key] = value;
        }
      }
      sanitizedProvider[field] = sanitizedValues;
    }
  }
  return sanitized;
}

/**
 * Detect class instances (objects with custom prototypes and methods)
 */
function isClassInstance(obj: any): boolean {
  const proto = Object.getPrototypeOf(obj);
  // Bail out early if proto is null or Object.prototype
  if (!proto || proto === Object.prototype) {
    return false;
  }
  const hasMethods = Object.getOwnPropertyNames(proto).some(
    (prop) => prop !== 'constructor' && typeof proto[prop] === 'function',
  );
  return hasMethods;
}

function redactAzureBlobSasToken(value: string, marker = REDACTED): string {
  if (!/^az:\/\//i.test(value)) {
    return value;
  }

  const queryStart = value.indexOf('?');
  if (queryStart === -1) {
    return value;
  }

  const fragmentStart = value.indexOf('#', queryStart);
  const queryEnd = fragmentStart === -1 ? value.length : fragmentStart;
  let redacted = false;
  const sanitizedQuery = value
    .slice(queryStart + 1, queryEnd)
    .split('&')
    .map((parameter) => {
      const equalsIndex = parameter.indexOf('=');
      const encodedName = equalsIndex === -1 ? parameter : parameter.slice(0, equalsIndex);
      let name: string;
      try {
        name = decodeURIComponent(encodedName.replace(/\+/g, ' '));
      } catch {
        return parameter;
      }

      if (name.toLowerCase() !== 'sig') {
        return parameter;
      }

      redacted = true;
      return `${encodedName}=${encodeURIComponent(marker)}`;
    })
    .join('&');

  return redacted
    ? `${value.slice(0, queryStart + 1)}${sanitizedQuery}${value.slice(queryEnd)}`
    : value;
}

/**
 * Redact SAS credentials embedded in Azure Blob config references without
 * applying broader output sanitization to configuration consumed by clients.
 */
export function redactAzureBlobSasTokens<T>(value: T, marker = REDACTED): T {
  if (typeof value === 'string') {
    return redactAzureBlobSasToken(value, marker) as T;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactAzureBlobSasTokens(item, marker)) as T;
  }

  if (!value || typeof value !== 'object' || isClassInstance(value)) {
    return value;
  }

  const redactedEntries = Object.entries(value).map(([key, item]) => [
    key,
    redactAzureBlobSasTokens(item, marker),
  ]);
  return Object.fromEntries(redactedEntries) as T;
}

type RestoreResult<T> = {
  value: T;
  restored: boolean;
};

function collectStoredAzureBlobSasTokens(
  value: unknown,
  tokensByRedactedUri = new Map<string, string>(),
  ambiguousRedactedUris = new Set<string>(),
): Map<string, string> {
  if (typeof value === 'string') {
    const redacted = redactAzureBlobSasToken(value);
    if (redacted !== value && !ambiguousRedactedUris.has(redacted)) {
      const existing = tokensByRedactedUri.get(redacted);
      if (existing === undefined) {
        tokensByRedactedUri.set(redacted, value);
      } else if (existing !== value) {
        tokensByRedactedUri.delete(redacted);
        ambiguousRedactedUris.add(redacted);
      }
    }
    return tokensByRedactedUri;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectStoredAzureBlobSasTokens(item, tokensByRedactedUri, ambiguousRedactedUris);
    }
    return tokensByRedactedUri;
  }

  if (!value || typeof value !== 'object' || isClassInstance(value)) {
    return tokensByRedactedUri;
  }

  for (const item of Object.values(value)) {
    collectStoredAzureBlobSasTokens(item, tokensByRedactedUri, ambiguousRedactedUris);
  }
  return tokensByRedactedUri;
}

function restoreAzureBlobSasTokensFromMap<T>(
  value: T,
  tokensByRedactedUri: ReadonlyMap<string, string>,
): RestoreResult<T> {
  if (typeof value === 'string') {
    const storedValue = tokensByRedactedUri.get(value);
    return storedValue === undefined
      ? { value, restored: false }
      : { value: storedValue as T, restored: true };
  }

  if (Array.isArray(value)) {
    let restored = false;
    const restoredItems = value.map((item) => {
      const result = restoreAzureBlobSasTokensFromMap(item, tokensByRedactedUri);
      restored ||= result.restored;
      return result.value;
    });
    return restored ? { value: restoredItems as T, restored } : { value, restored };
  }

  if (!value || typeof value !== 'object' || isClassInstance(value)) {
    return { value, restored: false };
  }

  let restored = false;
  const restoredEntries = Object.entries(value).map(([key, item]) => {
    const result = restoreAzureBlobSasTokensFromMap(item, tokensByRedactedUri);
    restored ||= result.restored;
    return [key, result.value];
  });
  return restored
    ? { value: Object.fromEntries(restoredEntries) as T, restored }
    : { value, restored };
}

function restoreAzureBlobSasTokensWithResult<T>(
  value: T,
  storedValue: unknown,
  ambiguousRedactedUris = new Set<string>(),
  unchangedPosition = true,
): RestoreResult<T> {
  if (typeof value === 'string') {
    if (
      typeof storedValue === 'string' &&
      value === redactAzureBlobSasToken(storedValue) &&
      (!ambiguousRedactedUris.has(value) || unchangedPosition)
    ) {
      return { value: storedValue as T, restored: storedValue !== value };
    }
    return { value, restored: false };
  }

  if (Array.isArray(value)) {
    const storedItems = Array.isArray(storedValue) ? storedValue : [];
    const arrayAmbiguousUris = new Set(ambiguousRedactedUris);
    const storedTokensByRedactedUri = collectStoredAzureBlobSasTokens(
      storedItems,
      new Map(),
      arrayAmbiguousUris,
    );
    let restored = false;
    const restoredItems = value.map((item, index) => {
      const positional = restoreAzureBlobSasTokensWithResult(
        item,
        storedItems[index],
        arrayAmbiguousUris,
        // A changed ancestor cannot establish which duplicate signature belongs here.
        // Unchanged entries retain their positional credentials, including nested arrays.
        unchangedPosition &&
          (arrayAmbiguousUris.size === 0 ||
            deepEqual(item, redactAzureBlobSasTokens(storedItems[index]))),
      );

      // Positional restore fails when array entries are reordered, inserted, or
      // edited outside the URI field. Also match by redacted URI identity so
      // unchanged nested SAS references keep their stored signature.
      const fallback = restoreAzureBlobSasTokensFromMap(
        positional.value,
        storedTokensByRedactedUri,
      );
      restored ||= positional.restored || fallback.restored;
      return fallback.value;
    });
    return restored ? { value: restoredItems as T, restored } : { value, restored };
  }

  if (!value || typeof value !== 'object' || isClassInstance(value)) {
    return { value, restored: false };
  }

  const storedObject =
    storedValue && typeof storedValue === 'object' && !Array.isArray(storedValue)
      ? (storedValue as Record<string, unknown>)
      : {};
  let restored = false;
  const restoredEntries = Object.entries(value).map(([key, item]) => {
    const result = restoreAzureBlobSasTokensWithResult(
      item,
      storedObject[key],
      ambiguousRedactedUris,
      unchangedPosition,
    );
    restored ||= result.restored;
    return [key, result.value];
  });
  return restored
    ? { value: Object.fromEntries(restoredEntries) as T, restored }
    : { value, restored };
}

/**
 * Preserve stored SAS credentials when a sanitized config is written back unchanged.
 * If the caller edits the resource or supplies a replacement token, retain its value.
 */
export function restoreAzureBlobSasTokens<T>(value: T, storedValue: unknown): T {
  return restoreAzureBlobSasTokensWithResult(value, storedValue).value;
}

/**
 * Parse and sanitize JSON strings, also check if the string looks like a secret
 */
function sanitizeJsonString(
  str: string,
  depth: number,
  maxDepth: number,
  sanitizeUrls = false,
): string {
  const redactedAzureBlobUri = redactAzureBlobSasToken(str);
  if (redactedAzureBlobUri !== str) {
    return redactedAzureBlobUri;
  }

  try {
    const parsed = JSON.parse(str);
    if (parsed && typeof parsed === 'object') {
      const sanitized = recursiveSanitize(parsed, depth, maxDepth, sanitizeUrls);
      return JSON.stringify(sanitized);
    }
    if (typeof parsed === 'string') {
      // Bound string unwrapping even when object traversal has no depth limit.
      if (depth >= maxDepth || depth >= 64) {
        return JSON.stringify(REDACTED);
      }
      return JSON.stringify(sanitizeJsonString(parsed, depth + 1, maxDepth, sanitizeUrls));
    }
  } catch {
    if (looksLikeUrlEncodedFormData(str)) {
      const sanitizedUrlEncoded = sanitizeUrlEncodedString(str);
      if (sanitizedUrlEncoded !== str) {
        return sanitizedUrlEncoded;
      }
    }

    // Not JSON - check if it looks like a secret
    if (looksLikeSecret(str)) {
      return REDACTED;
    }
  }
  return str;
}

// `key=value` where the key is a typical form-data identifier (allow brackets
// for PHP/qs-style nested keys) and the value runs to the next separator. The
// first `=` is the separator within a pair; subsequent `=` (e.g. base64
// padding) belong to the value. Both `&` and `;` are accepted as pair
// separators since PHP/CGI/several Java stacks treat `;` as a `&` equivalent.
const URL_ENCODED_SEGMENT_RE = /^[A-Za-z0-9._~+%\[\]-]+=[^&;]*$/;

function looksLikeUrlEncodedFormData(value: string): boolean {
  // Every non-empty separator-delimited chunk must be a `key=value` pair with
  // safe key characters. Values may contain raw spaces because some clients
  // emit non-canonical form bodies instead of encoding them as `+` or `%20`,
  // but multiline/tab-delimited diagnostic text must not be collapsed into a
  // single form field. Empty chunks (leading/trailing/consecutive separators)
  // are tolerated. The strict key shape keeps prose and shell commands
  // containing `=` from being treated as form data.
  if (!value.includes('=') || /[\r\n\t]/.test(value)) {
    return false;
  }
  const segments = value.split(/[&;]/).filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return false;
  }
  return segments.every((segment) => URL_ENCODED_SEGMENT_RE.test(segment));
}

// Matches one `key=value` pair. `[^=&;]+` for the key ensures we split on the
// FIRST `=` (so values can contain `=`, e.g. base64 padding); `[^&;]*` lets the
// value run to the next pair separator (`&` or `;`).
const URL_ENCODED_PAIR_RE = /(^|[&;])([^=&;]+)=([^&;]*)/g;

function decodeFormComponent(component: string): string | undefined {
  try {
    return decodeURIComponent(component.replace(/\+/g, ' '));
  } catch {
    return undefined;
  }
}

/**
 * When a form value URL-decodes to a JSON object/array, recursively sanitize
 * it and return the serialized result — but only if sanitization actually
 * changed something. Returns `null` when there is no JSON to sanitize or when
 * the value is JSON but contains no secrets (so callers can preserve the
 * original byte-for-byte).
 */
function redactNestedJsonValue(decoded: string | undefined): string | null {
  if (decoded === undefined) {
    return null;
  }
  const trimmed = decoded.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') {
    return null;
  }
  const sanitized = sanitizeObject(parsed, {
    sanitizeUrls: true,
    maxDepth: Number.POSITIVE_INFINITY,
  });
  const originalSerialized = JSON.stringify(parsed);
  const sanitizedSerialized = JSON.stringify(sanitized);
  return sanitizedSerialized === originalSerialized ? null : sanitizedSerialized;
}

// Matches one `{{ ... }}` Nunjucks placeholder. `[^{}]*` excludes braces so it
// cannot backtrack against the closing `}}` (linear, no ReDoS).
const NUNJUCKS_PLACEHOLDER = /\{\{[^{}]*\}\}/g;

// A value that is entirely Nunjucks placeholders (e.g. `{{password}}`) with no
// literal content is a config template, not a runtime secret. A value that merely
// CONTAINS a placeholder alongside literal text (e.g. `abc{{x}}def`) is not, so a
// secret-named key must still redact it.
function isPureTemplateValue(value: string): boolean {
  return value.includes('{{') && value.replace(NUNJUCKS_PLACEHOLDER, '').trim() === '';
}

export function sanitizeUrlEncodedString(value: string): string {
  if (!value.includes('=')) {
    return value;
  }

  let changed = false;
  const result = value.replace(URL_ENCODED_PAIR_RE, (match, separator, rawKey, rawValue) => {
    if (rawValue.length === 0) {
      // Preserve empty values verbatim so `password=` doesn't masquerade as a
      // redacted secret.
      return match;
    }

    // Preserve pure Nunjucks placeholders (e.g. a provider body template
    // `password={{password}}`): these are config templates, not runtime secrets,
    // and this string flows through sanitizeObject into persisted provider
    // configs. Mirrors the template guard in sanitizeUrl. Checked before the
    // secret-key redaction so a templated secret field is kept, but a value that
    // only embeds a placeholder among literal text is not exempted.
    if (isPureTemplateValue(rawValue)) {
      return match;
    }

    // An undecodable key (stray `%` not forming %HH) only disables the key-NAME
    // match — the value-pattern checks below must still run, otherwise a malformed
    // key smuggles its secret value past redaction (e.g. `api%ZZkey=AKIA...`).
    const decodedKey = decodeFormComponent(rawKey);
    const decodedValue = decodeFormComponent(rawValue);
    const keyIsSecret = decodedKey !== undefined && isSecretParameter(decodedKey, decodedValue);

    // A secret-named key redacts its ENTIRE value before any template skip or
    // nested-JSON recursion, so a partial-template value (`password=abc{{x}}def`)
    // or a JSON value (`password={"value":"plain"}`) can't leak a fragment.
    if (keyIsSecret) {
      changed = true;
      // `encodeURIComponent(REDACTED)` keeps the output a valid form-encoded
      // body; debug consumers that decode it see `[REDACTED]`.
      return `${separator}${rawKey}=${encodeURIComponent(REDACTED)}`;
    }

    // Recurse into JSON-shaped values so credentials buried in a
    // form-encoded JSON payload (e.g. `data=%7B%22password%22%3A...%7D`) get
    // redacted at the leaf rather than leaked as opaque bytes.
    const nestedJson = redactNestedJsonValue(decodedValue);
    if (nestedJson !== null) {
      changed = true;
      return `${separator}${rawKey}=${encodeURIComponent(nestedJson)}`;
    }

    // Check both raw and decoded forms of the value so `+` decoding can't be
    // used to escape pattern-based secret detection (e.g.
    // `key=AAAA+BBBB...` where the raw 64-char chunk matches but the
    // space-bearing decoded form doesn't).
    const valueLooksSecret =
      looksLikeSecret(rawValue) || (decodedValue !== undefined && looksLikeSecret(decodedValue));

    if (valueLooksSecret) {
      changed = true;
      return `${separator}${rawKey}=${encodeURIComponent(REDACTED)}`;
    }
    return match;
  });

  return changed ? result : value;
}

/**
 * Sanitize plain object fields
 */
function sanitizePlainObject(
  obj: any,
  depth: number,
  maxDepth: number,
  sanitizeUrls: boolean,
  isEnvMap: boolean,
): any {
  const sanitized: any = {};
  let keySuffix = 0;
  const isSecretKey = isEnvMap ? isSecretEnvVarName : isSecretField;
  for (const [rawKey, value] of Object.entries(obj)) {
    const redactedKey = sanitizeUrls && URL_REFERENCE.test(rawKey) ? sanitizeUrl(rawKey) : rawKey;
    let key = redactedKey;
    while (
      Object.prototype.hasOwnProperty.call(sanitized, key) ||
      (key !== rawKey && Object.prototype.hasOwnProperty.call(obj, key))
    ) {
      key = `${redactedKey}#${++keySuffix}`;
    }
    if (key === '__proto__') {
      Object.defineProperty(sanitized, key, {
        value: undefined,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    if (isSecretKey(key)) {
      sanitized[key] = REDACTED;
    } else if (key.toLowerCase() === 'headers' && value && typeof value === 'object') {
      sanitized[key] = Object.fromEntries(
        Object.entries(value).map(([name, item]) => [name, sanitizeHeaderValue(name, item)]),
      );
    } else if (
      typeof value === 'string' &&
      (key === 'apiHost' || (isEnvMap && key.toUpperCase().endsWith('_HOST')))
    ) {
      const scheme = /^[a-z][a-z\d+.-]*:\/\//i;
      const hasScheme = scheme.test(value);
      const endpoint = sanitizeUrlForLogging(hasScheme ? value : `https://${value}`);
      const host = hasScheme ? endpoint : endpoint.replace(/^https:\/\//, '');
      const hasPath = value.replace(scheme, '').split(/[?#]/, 1)[0].includes('/');
      sanitized[key] = hasPath ? host : host.replace(/\/(?=[?#]|$)/, '');
    } else if (
      typeof value === 'string' &&
      (key === 'url' ||
        key === 'apiBaseUrl' ||
        key === 'server_url' ||
        (isEnvMap && key.toUpperCase().endsWith('_URL')))
    ) {
      sanitized[key] =
        key === 'url' ||
        (isEnvMap && key.toUpperCase().endsWith('_URL') && !/^OPENAI_(?:API_)?BASE_URL$/i.test(key))
          ? sanitizeUrl(value)
          : sanitizeUrlForLogging(value);
    } else if (typeof value === 'string' && looksLikeSecret(value)) {
      // Redact opaque credential values before trying URL-specific handling.
      sanitized[key] = REDACTED;
    } else {
      // An `env` map is handed verbatim to a subprocess, so its keys are environment
      // variable names and get the broader credential-word match one level down.
      const sanitizedValue = recursiveSanitize(
        value,
        depth + 1,
        maxDepth,
        sanitizeUrls,
        key === 'env',
      );
      sanitized[key] =
        typeof sanitizedValue === 'string' &&
        (key.toLowerCase() === 'url' ||
          (sanitizeUrls && /(?:url|uri|host|endpoint|proxy)$/i.test(key)))
          ? sanitizeUrl(sanitizedValue)
          : sanitizedValue;
    }
  }
  return sanitized;
}

/**
 * Recursively sanitize an object, redacting secret fields at any depth
 */
function recursiveSanitize(
  obj: any,
  depth = 0,
  maxDepth = MAX_DEPTH,
  sanitizeUrls = false,
  isEnvMap = false,
): any {
  if (typeof obj === 'function') {
    return `[Function] ${obj.name}`;
  }

  // Handle strings - check if they're JSON and sanitize if so
  if (typeof obj === 'string') {
    return sanitizeUrls && URL_REFERENCE.test(obj)
      ? sanitizeUrl(obj)
      : sanitizeJsonString(obj, depth, maxDepth, sanitizeUrls);
  }

  // Handle primitives and null/undefined
  if (obj === null || obj === undefined || typeof obj !== 'object') {
    return obj;
  }

  // Enforce depth limit for objects and arrays
  if (depth > maxDepth) {
    return '[...]';
  }

  // Handle arrays
  if (Array.isArray(obj)) {
    return obj.map((item) => recursiveSanitize(item, depth + 1, maxDepth, sanitizeUrls));
  }

  // Handle class instances
  if (isClassInstance(obj)) {
    const constructorName = obj.constructor?.name || 'Object';
    return `[${constructorName} Instance]`;
  }

  // Handle plain objects
  return sanitizePlainObject(obj, depth, maxDepth, sanitizeUrls, isEnvMap);
}

/**
 * Generic function to sanitize any object by removing or redacting sensitive information
 * @param obj - The object to sanitize
 * @param options - Optional configuration
 * @returns A sanitized copy of the object with secrets redacted
 */
export function sanitizeObject(
  obj: any,
  options: {
    context?: string;
    throwOnError?: boolean;
    maxDepth?: number;
    // Config output and provider configs can carry credentials in any URL string or map key.
    sanitizeUrls?: boolean;
  } = {},
): any {
  const {
    context = 'object',
    throwOnError = false,
    maxDepth = MAX_DEPTH,
    sanitizeUrls = false,
  } = options;

  try {
    // Handle null/undefined
    if (obj === null || obj === undefined) {
      return obj;
    }

    // Handle strings - check if they're JSON and sanitize if so
    if (typeof obj === 'string') {
      return recursiveSanitize(obj, 0, maxDepth, sanitizeUrls);
    }

    // Handle other primitives
    if (typeof obj !== 'object') {
      return obj;
    }

    // Error fields are not enumerable. Retain the name and message for redaction.
    const replacer = createCircularReplacer('[Circular]', (value) =>
      value instanceof Error ? { name: value.name, message: value.message } : value,
    );
    const safeObj = JSON.parse(JSON.stringify(obj, replacer));

    // Apply recursive sanitization with depth limiting
    return recursiveSanitize(safeObj, 0, maxDepth, sanitizeUrls);
  } catch (error) {
    if (throwOnError) {
      throw error;
    }

    // Can't use logger here as it would create circular dependency
    // Getters and toJSON can throw errors containing the secret being redacted.
    console.error(`Error sanitizing ${context}`);

    return REDACTED;
  }
}

// Legacy exports for backward compatibility
export const sanitizeBody = sanitizeObject;
export const sanitizeHeaders = sanitizeObject;
export const sanitizeQueryParams = sanitizeObject;

function getSecretLookingRawQueryKeys(search: string): Set<string> {
  const secretKeys = new Set<string>();

  for (const segment of search.slice(1).split('&')) {
    const separatorIndex = segment.indexOf('=');
    if (separatorIndex < 0) {
      continue;
    }

    const rawValue = segment.slice(separatorIndex + 1);
    if (!looksLikeSecret(rawValue)) {
      continue;
    }

    const rawKey = segment.slice(0, separatorIndex);
    const decodedKey = decodeFormComponent(rawKey);
    if (decodedKey !== undefined) {
      secretKeys.add(decodedKey);
    }
  }

  return secretKeys;
}

function sanitizeTemplatedUrl(url: string): string {
  // A template may coexist with an already-rendered env credential. Avoid URL
  // parsing here because it encodes the remaining Nunjucks syntax, but still
  // scrub literal query and fragment credentials before the value is logged or
  // persisted.
  if (hasUrlUserinfo(url)) {
    return REDACTED;
  }

  const hashIndex = url.indexOf('#');
  const beforeHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : url.slice(hashIndex + 1);
  const queryIndex = beforeHash.indexOf('?');
  const beforeQuery = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : beforeHash.slice(queryIndex + 1);
  const sanitizedQuery = query ? sanitizeUrlEncodedString(query) : query;
  const sanitizedHash = hash ? sanitizeUrlEncodedString(hash) : hash;

  return `${beforeQuery}${queryIndex === -1 ? '' : `?${sanitizedQuery}`}${hashIndex === -1 ? '' : `#${sanitizedHash}`}`;
}

export function sanitizeUrl(url: string): string {
  try {
    // Ensure url is a string and handle edge cases
    if (typeof url !== 'string' || !url.trim()) {
      return url;
    }

    // Preserve unresolved template syntax while redacting any literal credentials
    // that were already rendered into another part of the same URL.
    if (url.includes('{{') && url.includes('}}')) {
      return sanitizeTemplatedUrl(url);
    }

    const nestedJson = redactNestedJsonValue(url);
    if (nestedJson !== null) {
      return nestedJson;
    }

    // Handle path-only URLs (e.g., /api/openai/completion from raw HTTP request mode).
    // new URL() requires a fully qualified URL, so prepend a dummy base for parsing.
    const isPathOnly = url.startsWith('/') && !url.startsWith('//');
    const parsedUrl = isPathOnly ? new URL(url, DUMMY_BASE) : new URL(url);

    // Create a copy for sanitization to avoid modifying the original URL
    // Use href instead of toString() for better cross-platform compatibility
    const sanitizedUrl = new URL(parsedUrl.href);

    if (sanitizedUrl.username || sanitizedUrl.password) {
      sanitizedUrl.username = '***';
      sanitizedUrl.password = '***';
    }

    // Sanitize query parameters that might contain sensitive data
    const rawSecretParamKeys = getSecretLookingRawQueryKeys(parsedUrl.search);

    try {
      for (const [key, value] of Array.from(sanitizedUrl.searchParams.entries())) {
        if (
          isSecretParameter(key, value) ||
          rawSecretParamKeys.has(key) ||
          looksLikeSecret(value) ||
          // URLSearchParams only splits on `&`, so a `;`-delimited credential
          // (`data=ok;api_key=sk-...`, legacy but still accepted by some stacks)
          // hides inside one value. Redact the whole value when it conceals one.
          (value.includes(';') && hasSecretFormSegment(value))
        ) {
          sanitizedUrl.searchParams.set(key, '[REDACTED]');
        } else {
          const nestedJson = redactNestedJsonValue(value);
          if (nestedJson !== null) {
            sanitizedUrl.searchParams.set(key, nestedJson);
          }
        }
      }
    } catch (paramError) {
      // Can't use logger here as it would create a circular dependency.
      console.warn(`Failed to sanitize URL parameters: ${paramError}`);
      return REDACTED;
    }

    // Redact credentials carried in the fragment too (e.g. the OAuth implicit-flow
    // shape `#access_token=...`). The hash is a `key=value(&...)` string after the
    // leading `#`, so reuse the same form-pair scrubbing as the query.
    if (sanitizedUrl.hash.length > 1) {
      const sanitizedHash = sanitizeUrlEncodedString(sanitizedUrl.hash.slice(1));
      sanitizedUrl.hash = sanitizedHash ? `#${sanitizedHash}` : '';
    }

    // Preserve spelling, encoding, and trailing slashes when no credential changed.
    if (sanitizedUrl.href === parsedUrl.href) {
      return url;
    }

    // For path-only URLs, return just the path (+ search + hash), not the dummy base
    if (isPathOnly) {
      return sanitizedUrl.pathname + sanitizedUrl.search + sanitizedUrl.hash;
    }

    return sanitizedUrl.toString();
  } catch {
    // Fail closed only when the unparseable value plausibly carries a credential.
    // sanitizeObject runs this on any field literally named `url`, so blanket
    // redaction would destroy non-secret bare domains, relative paths, and prose
    // in persisted eval results and user-facing config error messages.
    return unparseableUrlMightLeakSecret(url) ? REDACTED : url;
  }
}

/**
 * Sanitize a URL specifically for diagnostic output. Opaque path segments can be
 * legitimate resource IDs in persisted provider results, so only logging paths
 * use this stricter redaction.
 */
export function sanitizeUrlForLogging(url: string): string {
  const sanitized = sanitizeUrl(url);
  try {
    const isPathOnly = sanitized.startsWith('/') && !sanitized.startsWith('//');
    const parsed = isPathOnly ? new URL(sanitized, DUMMY_BASE) : new URL(sanitized);
    const sanitizedPathname = parsed.pathname
      .split('/')
      .map((segment, index, segments) => {
        const previous = decodeFormComponent(segments[index - 1] ?? '') ?? '';
        try {
          const decoded = decodeURIComponent(segment);
          // Credential routes can also contain ordinary words such as /auth/proxy.
          const opaqueValue =
            isSecretField(previous) &&
            /^[a-z0-9._~+-]{12,}$/i.test(decoded) &&
            /[a-z]/i.test(decoded) &&
            /[0-9]/.test(decoded);
          return opaqueValue ||
            OPAQUE_CREDENTIAL_PATH_SEGMENT.test(decoded) ||
            looksLikeSecret(decoded)
            ? '%5BREDACTED%5D'
            : segment;
        } catch {
          return isSecretField(previous) ? '%5BREDACTED%5D' : segment;
        }
      })
      .join('/');
    if (sanitizedPathname === parsed.pathname) {
      return sanitized;
    }
    parsed.pathname = sanitizedPathname;
    return isPathOnly ? parsed.pathname + parsed.search + parsed.hash : parsed.toString();
  } catch {
    const hasOpaquePath = url
      .split(/[/?#]/)
      .some((segment) =>
        OPAQUE_CREDENTIAL_PATH_SEGMENT.test(decodeFormComponent(segment) ?? segment),
      );
    return unparseableUrlMightLeakSecret(url) || hasOpaquePath ? REDACTED : sanitized;
  }
}

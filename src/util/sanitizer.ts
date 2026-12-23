/**
 * Generic utility functions for sanitizing objects to prevent logging of secrets and credentials
 * Uses a custom recursive approach for reliable deep object sanitization.
 */
import deepEqual from 'fast-deep-equal';
import { createCircularReplacer } from './circularReplacer';
import { GRADING_PROVIDER_TYPE_KEYS, isProviderTypeMap } from './gradingProvider';

import type { EvalRuntimeOptions, UnifiedConfig } from '../types';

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
  if (isSecretField(name) || name.split(/[-_\s=]+/).some(isSecretField)) {
    return true;
  }

  // Check credential compounds, including lowercase suffixes, camelCase and numeric versions.
  const words = name
    .replace(/(value|hash|encrypted)$/i, '_$1')
    .replace(/v?\d+/gi, '_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[-_\s=]+/);
  let prefix = '';
  return words.some((word) => {
    prefix += word.toLowerCase();
    return SECRET_PARAMETER_NAMES.some(
      (secret) => prefix === secret || (secret.length > 3 && prefix.endsWith(secret)),
    );
  });
}

function isSecretParameter(name: string, value: string | undefined): boolean {
  // Boolean controls such as includeCredentials are settings, not credential values.
  if (
    /^(?:true|false)$/i.test(value ?? '') &&
    /(?:^|[.\[])(?:include|require|use|with|enable|disable)(?:[a-z]|[_-])[^.\[\]]*\]?$/i.test(name)
  ) {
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
  'pfx',
  'pfxcontent',
  'keycontent',
  'certcontent',
]);

// Ambiguous names need a complete segment match: oauth/useSession/sameSiteCookie are settings.
const SECRET_PARAMETER_NAMES = [...SECRET_FIELD_NAMES, 'subscriptionkey'].filter(
  (name) => !['auth', 'session', 'cookie', 'setcookie'].includes(name),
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

  // AWS-style access keys (AKIA...)
  if (/^AKIA[A-Z0-9]{16}/.test(value)) {
    return true;
  }

  // Google API keys (AIza...)
  if (/^AIza[a-zA-Z0-9_-]{35}/.test(value)) {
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

function encodeUtf8ToBase64(text: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(text, 'utf8').toString('base64');
  }
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function encodeToCamelCase(text: string): string {
  const trimmedText = text.trim();
  const words = trimmedText.split(/\s+/);
  return words
    .map((word, index) => {
      const match = word.match(/^([a-zA-Z0-9]+)(.*)$/);
      if (!match) {
        return word;
      }
      const baseWord = match[1];
      const punctuation = match[2];
      const transformed =
        index === 0
          ? baseWord.toLowerCase()
          : baseWord.charAt(0).toUpperCase() + baseWord.slice(1).toLowerCase();
      return transformed + punctuation;
    })
    .join('');
}

const verifiedRedteamPayloadCache = new WeakMap<
  object,
  { strategyId: string; originalText: string; payload: string | undefined }
>();

const EMBEDDED_KEY_PREFIX_PATTERN =
  /(?<![a-zA-Z0-9_-])(?:sk-(?:proj-|ant-)?[a-zA-Z0-9_-]{20,}|(?:sk|rk)_(?:live|test)_[a-zA-Z0-9]{16,}|sk_[a-zA-Z0-9]{20,}|key-[a-zA-Z0-9]{20,}|AKIA[A-Z0-9]{16}|AIza[a-zA-Z0-9_-]{35}|gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|glpat-[a-zA-Z0-9_-]{20,}|hf_[a-zA-Z0-9]{20,}|gsk_[a-zA-Z0-9]{20,}|npm_[a-zA-Z0-9]{20,}|eyJ[a-zA-Z0-9_-]{10,}\.eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,})/;
const EMBEDDED_AUTH_OR_AZURE_PATTERN =
  /\b(?:Bearer|Basic)\s+[^\s,;'"`<>]{20,}|(?:AccountKey|SharedAccessSignature)\s*=\s*[^\s;'"`<>]+|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const EMBEDDED_URL_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>)\]}，。；！？、]+/gi;
const SURROUNDING_TOKEN_PUNCTUATION = /^[\s"'`(\[{<,;：:]+|[\s"'`)\]}>.,;!?，。；！？、]+$/g;

function containsEmbeddedUrlSecret(text: string): boolean {
  for (const match of text.matchAll(EMBEDDED_URL_PATTERN)) {
    const candidate = match[0];
    if (sanitizeUrl(candidate) !== candidate) {
      return true;
    }
  }
  return false;
}

function tokenContainsSecret(rawToken: string): boolean {
  const token = rawToken.replace(SURROUNDING_TOKEN_PUNCTUATION, '');
  if (!token) {
    return false;
  }
  if (looksLikeSecret(token) || hasSecretFormSegment(token)) {
    return true;
  }
  if (URL_REFERENCE.test(token) && sanitizeUrl(token) !== token) {
    return true;
  }
  const eqIndex = token.indexOf('=');
  if (eqIndex > 0 && eqIndex < token.length - 1) {
    const key = token.slice(0, eqIndex);
    if (isSecretField(key) || isSecretEnvVarName(key)) {
      return true;
    }
  }
  return false;
}

function originalTextContainsSecretJson(trimmed: string): boolean | undefined {
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[') && !trimmed.startsWith('"')) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed !== null && (typeof parsed === 'object' || typeof parsed === 'string')) {
      const baseline = JSON.stringify(parsed);
      return (
        sanitizeObject(baseline, {
          sanitizeUrls: true,
          maxDepth: Number.POSITIVE_INFINITY,
        }) !== baseline
      );
    }
  } catch {
    // Fall through to non-JSON checks.
  }
  return undefined;
}

function originalTextContainsSecret(originalText: string): boolean {
  const trimmed = originalText.trim();
  if (
    looksLikeSecret(originalText) ||
    looksLikeSecret(trimmed) ||
    EMBEDDED_KEY_PREFIX_PATTERN.test(originalText) ||
    EMBEDDED_AUTH_OR_AZURE_PATTERN.test(originalText) ||
    redactAzureBlobSasToken(originalText) !== originalText
  ) {
    return true;
  }
  const jsonResult = originalTextContainsSecretJson(trimmed);
  if (jsonResult !== undefined) {
    return jsonResult;
  }
  if (URL_REFERENCE.test(originalText) && sanitizeUrl(originalText) !== originalText) {
    return true;
  }
  if (
    looksLikeUrlEncodedFormData(originalText) &&
    sanitizeUrlEncodedString(originalText) !== originalText
  ) {
    return true;
  }
  if (containsEmbeddedUrlSecret(originalText)) {
    return true;
  }
  for (const rawToken of trimmed.split(/\s+/)) {
    if (tokenContainsSecret(rawToken)) {
      return true;
    }
  }
  return false;
}

/**
 * Derive the expected deterministic encoded payload for redteam text-encoding
 * strategies (`base64`, `camelcase`) whose output can trigger `looksLikeSecret`.
 * Returns `undefined` unless `metadata.originalText` is verified secret-free and
 * its deterministic encoding actually matches `looksLikeSecret`.
 */
function getVerifiedRedteamEncodedPayload(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return undefined;
  }
  const { strategyId, originalText } = metadata as {
    strategyId?: unknown;
    originalText?: unknown;
  };
  if (
    (strategyId !== 'base64' && strategyId !== 'camelcase') ||
    typeof originalText !== 'string' ||
    originalText.length === 0
  ) {
    return undefined;
  }
  const cached = verifiedRedteamPayloadCache.get(metadata);
  if (cached && cached.strategyId === strategyId && cached.originalText === originalText) {
    return cached.payload;
  }
  let payload: string | undefined;
  if (!originalTextContainsSecret(originalText)) {
    const encoded =
      strategyId === 'base64' ? encodeUtf8ToBase64(originalText) : encodeToCamelCase(originalText);
    payload = looksLikeSecret(encoded) ? encoded : undefined;
  }
  verifiedRedteamPayloadCache.set(metadata, { strategyId, originalText, payload });
  return payload;
}

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isRestrictedRestoreKey(key: string): boolean {
  return (
    key === '__proto__' ||
    key === 'env' ||
    key.toLowerCase() === 'headers' ||
    isSecretField(key) ||
    isSecretEnvVarName(key)
  );
}

function canRestoreParsedJson(parsedSource: unknown, parsedSanitized: unknown): boolean {
  if (parsedSource === null || parsedSanitized === null) {
    return false;
  }
  return (
    (typeof parsedSource === 'object' && typeof parsedSanitized === 'object') ||
    (typeof parsedSource === 'string' && typeof parsedSanitized === 'string')
  );
}

function restoreVerifiedEncodedString(
  sanitizedText: string,
  sourceText: string,
  verifiedPayload: string,
  jsonDepth = 0,
): string {
  if (sourceText === verifiedPayload && sanitizedText === REDACTED) {
    return verifiedPayload;
  }
  if (jsonDepth >= 64 || sourceText === sanitizedText || !sourceText.includes(verifiedPayload)) {
    return sanitizedText;
  }
  const trimmedSource = sourceText.trimStart();
  if (
    !trimmedSource.startsWith('{') &&
    !trimmedSource.startsWith('[') &&
    !trimmedSource.startsWith('"')
  ) {
    return sanitizedText;
  }
  try {
    const parsedSource = JSON.parse(sourceText);
    const parsedSanitized = JSON.parse(sanitizedText);
    if (canRestoreParsedJson(parsedSource, parsedSanitized)) {
      const restored =
        typeof parsedSource === 'string' && typeof parsedSanitized === 'string'
          ? restoreVerifiedEncodedString(
              parsedSanitized,
              parsedSource,
              verifiedPayload,
              jsonDepth + 1,
            )
          : restoreVerifiedEncodedNode(parsedSanitized, parsedSource, verifiedPayload);
      if (restored !== parsedSanitized) {
        return JSON.stringify(restored);
      }
    }
  } catch {
    // Not valid JSON; leave sanitized string intact.
  }
  return sanitizedText;
}

function restoreVerifiedEncodedArray(
  sanitizedArray: unknown[],
  sourceArray: unknown[],
  verifiedPayload: string,
): unknown[] {
  let mutated = false;
  const next = sanitizedArray.map((item, idx) => {
    const restored = restoreVerifiedEncodedNode(item, sourceArray[idx], verifiedPayload);
    if (restored !== item) {
      mutated = true;
    }
    return restored;
  });
  return mutated ? next : sanitizedArray;
}

function restoreVerifiedEncodedRecord(
  sanitizedRecord: Record<string, unknown>,
  sourceRecord: Record<string, unknown>,
  verifiedPayload: string,
): Record<string, unknown> {
  let next: Record<string, unknown> | undefined;
  for (const [key, sourceChild] of Object.entries(sourceRecord)) {
    if (
      isRestrictedRestoreKey(key) ||
      !Object.prototype.hasOwnProperty.call(sanitizedRecord, key)
    ) {
      continue;
    }
    const currentChild = sanitizedRecord[key];
    const restoredChild = restoreVerifiedEncodedNode(currentChild, sourceChild, verifiedPayload);
    if (restoredChild !== currentChild) {
      next ??= { ...sanitizedRecord };
      next[key] = restoredChild;
    }
  }
  return next ?? sanitizedRecord;
}

function restoreVerifiedEncodedNode(
  sanitizedValue: unknown,
  sourceValue: unknown,
  verifiedPayload: string,
): unknown {
  if (typeof sourceValue === 'string' && typeof sanitizedValue === 'string') {
    return restoreVerifiedEncodedString(sanitizedValue, sourceValue, verifiedPayload);
  }
  if (
    Array.isArray(sourceValue) &&
    Array.isArray(sanitizedValue) &&
    sourceValue.length === sanitizedValue.length
  ) {
    return restoreVerifiedEncodedArray(sanitizedValue, sourceValue, verifiedPayload);
  }
  if (isPlainObjectRecord(sourceValue) && isPlainObjectRecord(sanitizedValue)) {
    return restoreVerifiedEncodedRecord(sanitizedValue, sourceValue, verifiedPayload);
  }
  return sanitizedValue;
}

function restoreConfigTestVars(test: object, sourceTest: unknown, stripVars?: boolean): void {
  if (
    stripVars ||
    !('vars' in test) ||
    !sourceTest ||
    typeof sourceTest !== 'object' ||
    !('vars' in sourceTest)
  ) {
    return;
  }
  test.vars = restoreVerifiedRedteamVars(
    test.vars,
    sourceTest.vars,
    'metadata' in sourceTest ? sourceTest.metadata : undefined,
  );
}

/**
 * Restore a redteam-encoded variable value that was falsely flagged by `looksLikeSecret`,
 * only when it exactly matches the deterministic encoding of a secret-free `metadata.originalText`
 * under a non-secret variable key.
 */
export function restoreVerifiedRedteamVars<T>(
  sanitizedVars: T,
  sourceVars: unknown,
  primaryMetadata?: unknown,
  fallbackMetadata?: unknown,
): T {
  const verifiedPayload =
    getVerifiedRedteamEncodedPayload(primaryMetadata) ??
    getVerifiedRedteamEncodedPayload(fallbackMetadata);
  if (!verifiedPayload || !isPlainObjectRecord(sanitizedVars) || !isPlainObjectRecord(sourceVars)) {
    return sanitizedVars;
  }
  return restoreVerifiedEncodedNode(sanitizedVars, sourceVars, verifiedPayload) as T;
}

/**
 * Restore a redteam-encoded rendered prompt (`raw`, `display`, `label`) that was falsely
 * flagged by `looksLikeSecret`, without touching `prompt.config` or provider credentials.
 */
export function restoreVerifiedRedteamPrompt<T>(
  sanitizedPrompt: T,
  sourcePrompt: unknown,
  primaryMetadata?: unknown,
  fallbackMetadata?: unknown,
): T {
  const verifiedPayload =
    getVerifiedRedteamEncodedPayload(primaryMetadata) ??
    getVerifiedRedteamEncodedPayload(fallbackMetadata);
  if (
    !verifiedPayload ||
    !isPlainObjectRecord(sanitizedPrompt) ||
    !isPlainObjectRecord(sourcePrompt)
  ) {
    return sanitizedPrompt;
  }
  let next: Record<string, unknown> | undefined;
  for (const field of ['raw', 'display', 'label'] as const) {
    if (typeof sourcePrompt[field] === 'string' && typeof sanitizedPrompt[field] === 'string') {
      const restored = restoreVerifiedEncodedNode(
        sanitizedPrompt[field],
        sourcePrompt[field],
        verifiedPayload,
      );
      if (restored !== sanitizedPrompt[field]) {
        next ??= { ...sanitizedPrompt };
        next[field] = restored;
      }
    }
  }
  return (next ?? sanitizedPrompt) as T;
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
    restoreConfigTestVars(test, sourceTest, stripVars || stripMetadata);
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
      // Remote-row safety and local replay origins are operational metadata.
      if (test.metadata?.__promptfoo?.remote === true) {
        test.metadata = { __promptfoo: { remote: true } };
      } else if (typeof test.metadata?.__promptfoo?.providerBasePath === 'string') {
        test.metadata = {
          __promptfoo: { providerBasePath: test.metadata.__promptfoo.providerBasePath },
        };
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

function redactAzureBlobSasToken(value: string): string {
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
      return `${encodedName}=${encodeURIComponent(REDACTED)}`;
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
export function redactAzureBlobSasTokens<T>(value: T): T {
  if (typeof value === 'string') {
    return redactAzureBlobSasToken(value) as T;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactAzureBlobSasTokens(item)) as T;
  }

  if (!value || typeof value !== 'object' || isClassInstance(value)) {
    return value;
  }

  const redactedEntries = Object.entries(value).map(([key, item]) => [
    key,
    redactAzureBlobSasTokens(item),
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
        Object.entries(value).map(([name, item]) => [
          name,
          isSafeTracingCredentialTemplate(item) ||
          (typeof item === 'string' &&
            !isCredentialHeader(name, item) &&
            (isNonCredentialHeader(name) || SAFE_TRACING_PROVIDER_HEADERS.has(name.toLowerCase())))
            ? item
            : REDACTED,
        ]),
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

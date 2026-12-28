import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import {
  looksLikeSecret,
  REDACTED,
  redactAzureBlobSasTokens,
  sanitizeUrlForLogging,
} from '../../../util/sanitizer';
import {
  isProviderOptionsMap,
  normalizeLocalProviders,
} from '../pages/redteam/setup/components/Targets/helpers';

import type { EvaluateTestSuiteWithEvaluateOptions, UnifiedConfig } from '../../../types/index';

export interface EvalConfigState {
  config: Partial<UnifiedConfig>;
  /** Replace the entire config */
  setConfig: (config: Partial<UnifiedConfig>) => void;
  /** Merge updates into the existing config */
  updateConfig: (updates: Partial<UnifiedConfig>) => void;
  /** Reset config to defaults */
  reset: () => void;
  /** Get the test suite in the expected format */
  getTestSuite: () => EvaluateTestSuiteWithEvaluateOptions;
}

export const DEFAULT_CONFIG: Partial<UnifiedConfig> = {
  description: '',
  providers: [],
  prompts: [],
  tests: [],
  defaultTest: {},
  derivedMetrics: [],
  env: {},
  evaluateOptions: {},
  scenarios: [],
  extensions: [],
};

const CREDENTIAL_TOKEN_PATTERN =
  /(?:^|_)(ssh_?key|id_?token|jwt_?token|x_?api_?key|json_?web_?token|api_?key|api_?secret|key|secret|token|password|passphrase|credential|signature|cookie|authorization|bearer)s?(?:_|$)/;

// Fields carrying inline keys, keystores or request headers.
const INLINE_CREDENTIAL_MATERIAL_NAMES = new Set([
  'anthropic_custom_headers',
  'certificate_content',
  'jks_content',
  'key_content',
  'keystore_content',
  'pfx',
  'pfx_content',
]);

// Without this override, the SDK sends ambient headers to the draft's endpoint.
// The wizard marks removed fields for re-entry. The eval editor needs an empty mask.
const redactEnvField = (key: string, marker?: string) =>
  key === 'ANTHROPIC_CUSTOM_HEADERS' && !marker ? [[key, '']] : [];

// Bare auth-carrier header names that escape the main regex. Only consulted
// when the parent key is the `headers` bag.
const HEADER_CREDENTIAL_NAMES = new Set([
  'auth',
  'x_auth',
  'x_honeycomb_team',
  'proxy_authorization',
  'x_amz_security_token',
]);
const SAFE_TRACING_PROVIDER_HEADER_NAMES = new Set([
  'accept',
  'content_type',
  'x_org_id',
  'x_organization_id',
  'x_scope_org_id',
  'x_tenant_id',
]);
// Bare parameter aliases are credential carriers only in HTTP request data
// (query params, form bodies, and multipart fields).
const BARE_CREDENTIAL_PARAMETER_NAMES = new Set(['auth', 'passwd', 'pwd']);

const NON_SECRET_CREDENTIAL_NAME_PATTERNS = [
  /(?:^|_)api_key_required$/,
  /(?:^|_)azure_token_scope$/,
  /^(?:budget|min_new|truncate_input)_tokens$/,
  /(?:^|_)langfuse_public_key$/,
  /(?:^|_)key_alias$/,
  /(?:^|_)key_filename$/,
  /(?:^|_)key_input_type$/,
  /(?:^|_)key_name$/,
  /(?:^|_)key_path$/,
  /(?:^|_)max(?:_[a-z0-9]+)*_tokens?(?:_[a-z0-9]+)*$/,
  /(?:^|_)pay_per_token$/,
  /(?:^|_)private_key_path$/,
  /(?:^|_)prompt_cache_key$/,
  /(?:^|_)session_key$/,
  /(?:^|_)signature_auth$/,
  /(?:^|_)signature_(?:algorithm|validity_ms|data_template|refresh_buffer_ms)$/,
  /(?:^|_)token_estimation$/,
  /(?:^|_)token_url$/,
];

// Provider-config subtrees that are model-facing contracts, not credentials.
// Walking them would corrupt JSON schemas (e.g. a tool parameter literally
// named `password`). The check fires at the entry point — children of an
// opaque key are protected transitively.
const OPAQUE_PROVIDER_CONFIG_KEYS = new Set([
  'tools',
  'functions',
  'tool_choice',
  'response_format',
  'output_schema',
  'json_schema',
]);

// Normalize so the credential regex can match any casing convention
// (camelCase, PascalCase, ALL_CAPS, kebab-case, all-caps acronyms).
const normalizeCredentialName = (name: string): string =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/-/g, '_')
    .toLowerCase();

const looksLikeCredential = (name: string): boolean => {
  const normalized = normalizeCredentialName(name);
  if (NON_SECRET_CREDENTIAL_NAME_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return false;
  }
  return (
    CREDENTIAL_TOKEN_PATTERN.test(normalized) || INLINE_CREDENTIAL_MATERIAL_NAMES.has(normalized)
  );
};

export const looksLikeCredentialHeader = (headerName: string): boolean => {
  const normalized = normalizeCredentialName(headerName);
  return HEADER_CREDENTIAL_NAMES.has(normalized) || looksLikeCredential(headerName);
};

export const looksLikeRequestCredentialParameter = (name: string): boolean =>
  BARE_CREDENTIAL_PARAMETER_NAMES.has(normalizeCredentialName(name)) || looksLikeCredential(name);

const URL_USERINFO = /^((?:webhook:)?[a-z][a-z0-9+.-]*:\/\/)([^/?#@\r\n]+)@/i;
const URL_QUERY_PARAMETER = /([?&])([^=&#]+)=([^&#]*)/g;
const URL_PATH_SEGMENT = /\/([^/?#\s]+)/g;
const URL_PROTOCOL = /^(?:webhook:)?[a-z][a-z0-9+.-]*:\/\//i;
const URL_HOST = /^(?:webhook:)?[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@\r\n]+@)?([^/:?#\s]+)(?::\d+)?/i;
const NUNJUCKS_REFERENCE = /\{\{[^{}]*\}\}/g;
const NUNJUCKS_NAME_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*/;
const NUNJUCKS_BRACKET_SEGMENT = /\[(?:"([^"\\\r\n]+)"|'([^'\\\r\n]+)')\]/y;
const SAFE_CREDENTIAL_TEMPLATE_FILTERS = new Set(['trim', 'urlencode']);

const serializeCredentialTemplatePath = (path: string[]): string => JSON.stringify(path);

const deserializeCredentialTemplatePath = (path: string): string[] => JSON.parse(path) as string[];

const parseSafeNunjucksPath = (path: string): string[] | undefined => {
  const initial = path.match(NUNJUCKS_NAME_PREFIX);
  if (!initial) {
    return undefined;
  }
  const segments = [initial[0]];
  let index = initial[0].length;
  while (index < path.length) {
    while (path[index] !== undefined && /\s/.test(path[index])) {
      index += 1;
    }
    if (path[index] === '.') {
      index += 1;
      while (path[index] !== undefined && /\s/.test(path[index])) {
        index += 1;
      }
      const name = path.slice(index).match(NUNJUCKS_NAME_PREFIX)?.[0];
      if (!name) {
        return undefined;
      }
      segments.push(name);
      index += name.length;
      continue;
    }
    NUNJUCKS_BRACKET_SEGMENT.lastIndex = index;
    const bracketMatch = NUNJUCKS_BRACKET_SEGMENT.exec(path);
    const bracketKey = bracketMatch?.[1] ?? bracketMatch?.[2];
    if (!bracketMatch || !bracketKey) {
      return undefined;
    }
    segments.push(bracketKey);
    index = NUNJUCKS_BRACKET_SEGMENT.lastIndex;
  }
  return segments;
};

const getNunjucksReferencePath = (reference: string): string[] | undefined => {
  const [path] = reference
    .slice(2, -2)
    .split('|')
    .map((part) => part.trim());
  return parseSafeNunjucksPath(path);
};

const getSafeNunjucksPath = (reference: string): string[] | undefined => {
  const [, ...filters] = reference
    .slice(2, -2)
    .split('|')
    .map((part) => part.trim());
  const safePath = getNunjucksReferencePath(reference);
  const safeFilters = filters.every((filter) => SAFE_CREDENTIAL_TEMPLATE_FILTERS.has(filter));
  return safePath && safeFilters ? safePath : undefined;
};

const stripSafeNunjucksReferences = (value: string): string =>
  value.replace(NUNJUCKS_REFERENCE, (reference) =>
    getSafeNunjucksPath(reference) === undefined ? reference : '',
  );

const recordCredentialTemplatePaths = (value: string, paths?: Set<string>): void => {
  if (!paths) {
    return;
  }
  for (const match of value.matchAll(NUNJUCKS_REFERENCE)) {
    const path = getNunjucksReferencePath(match[0]);
    if (path) {
      paths.add(serializeCredentialTemplatePath(path));
    }
  }
};

const isTemplatedCredentialReference = (value: unknown): boolean => {
  if (typeof value !== 'string' || !value.includes('{{')) {
    return false;
  }
  const literal = stripSafeNunjucksReferences(value);
  if (literal === value) {
    return false;
  }
  const trimmedLiteral = literal.trim();
  return trimmedLiteral === '' || /^(?:bearer|basic|token|api[-_]?key)$/i.test(trimmedLiteral);
};

const preserveCredentialTemplate = (value: unknown, paths?: Set<string>): boolean => {
  if (typeof value === 'string') {
    recordCredentialTemplatePaths(value, paths);
  }
  if (!isTemplatedCredentialReference(value)) {
    return false;
  }
  return true;
};

const isTemplatedUrlUserinfo = (value: string, paths?: Set<string>): boolean => {
  if (!value.includes('{{')) {
    return false;
  }
  recordCredentialTemplatePaths(value, paths);
  const literal = stripSafeNunjucksReferences(value);
  const templated = literal !== value && /^:?$/.test(literal.trim());
  return templated;
};

const looksLikeUrlCredentialParameter = (rawName: string): boolean => {
  let name = rawName;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    // Keep malformed parameter names unchanged for conservative matching.
  }
  return (
    normalizeCredentialName(name) === 'sig' ||
    looksLikeRequestCredentialParameter(name) ||
    looksLikeCredentialHeader(name)
  );
};

const looksLikeCredentialPathSegment = (rawValue: string): boolean => {
  let value = rawValue;
  try {
    value = decodeURIComponent(rawValue);
  } catch {
    // Keep malformed segments unchanged for conservative matching.
  }
  return looksLikeSecret(value);
};

// Collect references separately per provider, keeping the same inline
// replacement throughout a projection (including raw HTTP and JSON).
class CredentialPaths extends Set<string> {
  constructor(readonly marker?: string) {
    super();
  }
}

const scrubCredentialPathSegments = (value: string, marker: string): string =>
  value.replace(URL_PATH_SEGMENT, (match, segment) =>
    looksLikeCredentialPathSegment(segment) ? '/' + marker : match,
  );

const scrubKnownWebhookPathCredentials = (value: string, marker: string): string => {
  const hostname = value.match(URL_HOST)?.[1]?.toLowerCase();
  if (hostname === 'hooks.slack.com') {
    return value.replace(
      /(\/services\/[^/?#\s]+\/[^/?#\s]+\/)[^/?#\s]+/i,
      (_match, prefix) => prefix + marker,
    );
  }
  if (
    hostname === 'discord.com' ||
    hostname?.endsWith('.discord.com') ||
    hostname === 'discordapp.com' ||
    hostname?.endsWith('.discordapp.com')
  ) {
    return value.replace(
      /(\/api\/webhooks\/[^/?#\s]+\/)[^/?#\s]+/i,
      (_match, prefix) => prefix + marker,
    );
  }
  return value;
};

// Operate on URL text so Nunjucks placeholders remain intact and safe query
// settings retain their exact representation.
const scrubProviderUrl = (value: string, templatePaths?: CredentialPaths): string => {
  const marker = templatePaths?.marker ?? REDACTED;
  const scrubbed = value
    .replace(URL_USERINFO, (match, prefix, userinfo) =>
      isTemplatedUrlUserinfo(userinfo, templatePaths) ? match : `${prefix}${marker}@`,
    )
    .replace(URL_QUERY_PARAMETER, (match, separator, name, parameterValue) =>
      looksLikeUrlCredentialParameter(name) &&
      !preserveCredentialTemplate(parameterValue, templatePaths)
        ? `${separator}${name}=${marker}`
        : match,
    );
  return URL_PROTOCOL.test(scrubbed)
    ? scrubKnownWebhookPathCredentials(scrubCredentialPathSegments(scrubbed, marker), marker)
    : scrubbed;
};

export const looksLikeCredentialValue = (value: string, templatePaths?: Set<string>): boolean =>
  !isTemplatedCredentialReference(value) &&
  (looksLikeSecret(value.trim()) || scrubProviderUrl(value, templatePaths) !== value);

const looksLikeHeaderCredential = (
  headerName: string,
  value: unknown,
  templatePaths?: Set<string>,
): boolean =>
  looksLikeCredentialHeader(headerName) ||
  (typeof value === 'string' && looksLikeCredentialValue(value, templatePaths));

const FORM_PARAMETER = /(^|&)([^=&#]+)=([^&]*)/g;
const MULTIPART_BOUNDARY_PARAMETER =
  /^Content-Type\s*:\s*multipart\/form-data[^\r\n]*?\bboundary=(?:"([^"]+)"|([^;\s]+))/im;
const MULTIPART_FIELD_NAME = /Content-Disposition\s*:[^\r\n]*\bname=(?:"([^"]+)"|([^;\s]+))/i;

const scrubHttpBodyString = (body: string, templatePaths?: CredentialPaths): string => {
  const marker = templatePaths?.marker ?? REDACTED;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed && typeof parsed === 'object') {
      return JSON.stringify(walkValue(parsed, 'body', new WeakSet<object>(), 0, templatePaths));
    }
  } catch {
    // A template with unquoted substitutions may only become JSON at
    // runtime. Fail closed if we cannot isolate a credential's value.
    if (/^\s*[[{]/.test(body)) {
      for (const [, name] of body.matchAll(/"([^"\r\n]+)"\s*:/g)) {
        if (name.includes('\\') || looksLikeRequestCredentialParameter(name)) {
          recordCredentialTemplatePaths(body, templatePaths);
          return marker;
        }
      }
    }
  }

  if (!body.includes('=')) {
    return looksLikeCredentialValue(body, templatePaths) ? marker : body;
  }

  const scrubbed = body.replace(FORM_PARAMETER, (match, separator, key, value) =>
    (looksLikeUrlCredentialParameter(key) || looksLikeCredentialValue(value, templatePaths)) &&
    !preserveCredentialTemplate(value, templatePaths)
      ? `${separator}${key}=${marker}`
      : match,
  );
  return scrubbed !== body || !looksLikeCredentialValue(body, templatePaths) ? scrubbed : marker;
};

const scrubRawMultipartBody = (
  body: string,
  boundary: string,
  templatePaths?: CredentialPaths,
): string =>
  body
    .split(`--${boundary}`)
    .map((part) => {
      const nameMatch = part.match(MULTIPART_FIELD_NAME);
      const name = nameMatch?.[1] ?? nameMatch?.[2];
      const separator = part.match(/\r?\n\r?\n/);
      if (!name || !separator) {
        return part;
      }
      const valueStart = (separator.index ?? 0) + separator[0].length;
      const ending = part.endsWith('\r\n') ? '\r\n' : part.endsWith('\n') ? '\n' : '';
      const value = part.slice(valueStart, part.length - ending.length);
      const credentialField = looksLikeRequestCredentialParameter(name);
      if (credentialField) {
        if (preserveCredentialTemplate(value.trim(), templatePaths)) {
          return part;
        }
        return `${part.slice(0, valueStart)}${templatePaths?.marker ?? REDACTED}${ending}`;
      }
      const scrubbedValue = scrubHttpBodyString(value, templatePaths);
      return scrubbedValue === value
        ? part
        : `${part.slice(0, valueStart)}${scrubbedValue}${ending}`;
    })
    .join(`--${boundary}`);

// Only scan the header block, so body content that happens to resemble a
// credential header is not rewritten during persistence.
const scrubRawHttpRequest = (raw: string, templatePaths?: CredentialPaths): string => {
  const marker = templatePaths?.marker ?? REDACTED;
  const boundary = raw.match(/\r?\n\r?\n/);
  const headerEnd = boundary?.index ?? raw.length;
  const headerBlock = raw.slice(0, headerEnd);
  const separator = boundary?.[0] ?? '';
  const body = boundary ? raw.slice(headerEnd + separator.length) : '';
  const multipartBoundary = headerBlock.match(MULTIPART_BOUNDARY_PARAMETER);
  const requestLine = /^(\S+[ \t]+)([^\r\n]*?)([ \t]+HTTP\/\d(?:\.\d)?[^\r\n]*)$/im;
  const headerLine = /^([ \t]*)([^:\r\n]+)([ \t]*:[ \t]*)(.*)$/gm;

  return (
    headerBlock
      .replace(
        requestLine,
        (_match, method, target, protocol) =>
          `${method}${scrubCredentialPathSegments(scrubProviderUrl(target, templatePaths), marker)}${protocol}`,
      )
      .replace(headerLine, (match, indent, name, headerSeparator, value) =>
        looksLikeHeaderCredential(name, value, templatePaths) &&
        !preserveCredentialTemplate(value, templatePaths)
          ? `${indent}${name}${headerSeparator}${marker}`
          : match,
      ) +
    separator +
    (boundary
      ? multipartBoundary
        ? scrubRawMultipartBody(
            body,
            multipartBoundary[1] ?? multipartBoundary[2] ?? '',
            templatePaths,
          )
        : scrubHttpBodyString(body, templatePaths)
      : body)
  );
};

const isMultipartFieldPart = (value: Record<string, unknown>): boolean =>
  value.kind === 'field' && typeof value.name === 'string';

// Guard against pathological user input: a cycle or extreme nesting in the
// in-memory config must not throw and bypass redaction. Both limits are far
// above any realistic provider config.
const MAX_WALK_DEPTH = 64;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const hasOwn = (value: object, key: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

const CREDENTIAL_ENV_SELECTOR_NAMES = new Set([
  'api_key_envar',
  'api_bearer_token_envar',
  'cf_aig_token_envar',
]);

// Provider selectors may contain an environment name, never an inline secret.
const isSafeEnvSelector = (parent: string | undefined, key: string, value: unknown) =>
  (parent === undefined || parent === 'config') &&
  CREDENTIAL_ENV_SELECTOR_NAMES.has(key) &&
  typeof value === 'string' &&
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) &&
  !looksLikeSecret(value);

const collectCredentialEnvSelectors = (
  value: unknown,
  selectors: Set<string>,
  seen: WeakSet<object>,
  depth: number,
  parentKey?: string,
): void => {
  if (!value || typeof value !== 'object' || depth > MAX_WALK_DEPTH || seen.has(value as object)) {
    return;
  }
  const normalizedParent = parentKey === undefined ? undefined : normalizeCredentialName(parentKey);
  if (normalizedParent !== undefined && OPAQUE_PROVIDER_CONFIG_KEYS.has(normalizedParent)) {
    return;
  }
  seen.add(value as object);
  try {
    if (Array.isArray(value)) {
      value.forEach((item) =>
        collectCredentialEnvSelectors(item, selectors, seen, depth + 1, parentKey),
      );
      return;
    }
    Object.entries(value as Record<string, unknown>).forEach(([key, nestedValue]) => {
      if (
        CREDENTIAL_ENV_SELECTOR_NAMES.has(normalizeCredentialName(key)) &&
        typeof nestedValue === 'string'
      ) {
        selectors.add(nestedValue);
      }
      collectCredentialEnvSelectors(nestedValue, selectors, seen, depth + 1, key);
    });
  } finally {
    seen.delete(value as object);
  }
};

const omitOpaqueToolCredentials = (tool: unknown, templatePaths?: Set<string>): unknown => {
  if (!isRecord(tool) || tool.type !== 'mcp') {
    return tool;
  }

  const { authorization: _authorization, ...toolWithoutAuthorization } = tool;
  return {
    ...toolWithoutAuthorization,
    ...(preserveCredentialTemplate(tool.authorization, templatePaths)
      ? { authorization: tool.authorization }
      : {}),
    ...(typeof tool.server_url === 'string'
      ? { server_url: scrubProviderUrl(tool.server_url, templatePaths) }
      : {}),
    ...(isRecord(tool.headers)
      ? {
          headers: Object.fromEntries(
            Object.entries(tool.headers).filter(
              ([key, value]) =>
                !looksLikeHeaderCredential(key, value, templatePaths) ||
                preserveCredentialTemplate(value, templatePaths),
            ),
          ),
        }
      : {}),
  };
};

// HTTP body names like "schema" and "tools" are not safe to skip wholesale.
// Exempt only declaration names; their contents still go through the walker.
const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions']);
const SCHEMA_TYPE = /^(array|boolean|integer|null|number|object|string)$/i;
const isSchemaDeclaration = (value: unknown) => {
  if (!isRecord(value)) {
    return typeof value === 'boolean';
  }
  // A literal value for a credential-named property can itself be a credential.
  const literal = [value.default, value.const].some((v) => typeof v === 'string' && v);
  if (hasOwn(value, 'value') || literal) {
    return false;
  }
  if (hasOwn(value, 'type')) {
    const types = Array.isArray(value.type) ? value.type : [value.type];
    return (
      types.length > 0 && types.every((type) => typeof type === 'string' && SCHEMA_TYPE.test(type))
    );
  }
  return (
    Object.keys(value).length === 0 ||
    ['$ref', 'anyOf', 'oneOf', 'allOf', 'properties', 'enum'].some((key) => hasOwn(value, key))
  );
};

/**
 * Redacts credentials while cloning one persisted configuration subtree.
 *
 * `inHttpBody` broadens credential-name matching for request payloads.
 * `credentialEnvSelectors` identifies env values declared as provider credentials.
 */
const walkValue = (
  value: unknown,
  parentKey: string | undefined,
  seen: WeakSet<object>,
  depth: number,
  templatePaths?: CredentialPaths,
  inHttpBody = false,
  credentialEnvSelectors?: ReadonlySet<string>,
): unknown => {
  if (typeof value === 'string') {
    if (parentKey === 'request') {
      return scrubRawHttpRequest(value, templatePaths);
    }
    if (parentKey === 'body' || parentKey === 'messageTemplate') {
      return scrubHttpBodyString(value, templatePaths);
    }
    const scrubbedUrl = scrubProviderUrl(value, templatePaths);
    return scrubbedUrl !== value || !looksLikeSecret(value.trim())
      ? scrubbedUrl
      : (templatePaths?.marker ?? REDACTED);
  }

  if (!value || typeof value !== 'object') {
    return value;
  }

  if (depth > MAX_WALK_DEPTH || seen.has(value as object)) {
    // Fail closed: drop the subtree rather than persist it unredacted.
    return Array.isArray(value) ? [] : {};
  }
  seen.add(value as object);

  try {
    const normalizedParent =
      parentKey === undefined ? undefined : normalizeCredentialName(parentKey);
    const isHttpBody = inHttpBody || normalizedParent === 'body';

    if (
      !isHttpBody &&
      normalizedParent !== undefined &&
      OPAQUE_PROVIDER_CONFIG_KEYS.has(normalizedParent)
    ) {
      if (normalizedParent === 'tools') {
        return Array.isArray(value)
          ? value.map((tool) => omitOpaqueToolCredentials(tool, templatePaths))
          : omitOpaqueToolCredentials(value, templatePaths);
      }
      return value;
    }

    if (Array.isArray(value)) {
      return value.map((item) =>
        walkValue(
          item,
          parentKey,
          seen,
          depth + 1,
          templatePaths,
          isHttpBody,
          credentialEnvSelectors,
        ),
      );
    }

    const record = value as Record<string, unknown>;
    // Mark body fields before JSON or multipart data is serialized.
    const missing = (key: string, field: unknown) =>
      isHttpBody && templatePaths?.marker && field !== undefined
        ? [[key, templatePaths.marker]]
        : [];
    // Empty credentials can intentionally mask server-provided values.
    const secretField = (key: string, field: unknown) =>
      field === '' || field === null || preserveCredentialTemplate(field, templatePaths)
        ? [[key, field]]
        : normalizedParent === 'env' && !isHttpBody
          ? redactEnvField(key, templatePaths?.marker)
          : missing(key, field);

    // HTTP multipart values are request-body content; credential field names
    // remove their value, while neutral fields still get body-string scrubbing.
    if (isMultipartFieldPart(record)) {
      const credentialField = looksLikeRequestCredentialParameter(record.name as string);
      return Object.fromEntries(
        Object.entries(record).flatMap(([key, nested]) => {
          if (key === 'value' && credentialField) {
            return secretField(key, nested);
          }
          if (key === 'value' && typeof nested === 'string') {
            return [[key, scrubHttpBodyString(nested, templatePaths)]];
          }
          if (credentialField && looksLikeCredential(key)) {
            return secretField(key, nested);
          }
          return [
            [
              key,
              walkValue(nested, key, seen, depth + 1, templatePaths, true, credentialEnvSelectors),
            ],
          ];
        }),
      );
    }

    const isApiKeyAuth = normalizedParent === 'auth' && record.type === 'api_key';
    const isHeaders = normalizedParent === 'headers';
    const isQueryParams = normalizedParent === 'query_params';
    const isEnv = normalizedParent === 'env';
    const declarations = SCHEMA_MAPS.has(parentKey ?? '');

    return Object.fromEntries(
      Object.entries(record).flatMap(([key, nestedValue]) => {
        const declaration = declarations && isSchemaDeclaration(nestedValue);
        const normalizedKey = normalizeCredentialName(key);
        if (!isHttpBody && isSafeEnvSelector(normalizedParent, normalizedKey, nestedValue)) {
          return [[key, nestedValue]];
        }
        // This credential selector is safe to persist only as a literal boolean.
        // Imported YAML can contain strings or nested values despite the TS type.
        if (!declaration && normalizedKey === 'use_default_api_key') {
          if (typeof nestedValue === 'string') {
            recordCredentialTemplatePaths(nestedValue, templatePaths);
          }
          return typeof nestedValue === 'boolean'
            ? [[key, nestedValue]]
            : missing(key, nestedValue);
        }
        const credential = isHeaders
          ? looksLikeHeaderCredential(key, nestedValue)
          : isQueryParams
            ? looksLikeUrlCredentialParameter(key)
            : isHttpBody
              ? looksLikeRequestCredentialParameter(key)
              : looksLikeCredential(key);
        if (
          (credential && !declaration) ||
          (isApiKeyAuth && key === 'value') ||
          (isEnv && credentialEnvSelectors?.has(key))
        ) {
          return secretField(key, nestedValue);
        }
        return [
          [
            key,
            walkValue(
              nestedValue,
              declaration ? undefined : key,
              seen,
              depth + 1,
              templatePaths,
              isHttpBody,
              credentialEnvSelectors,
            ),
          ],
        ];
      }),
    );
  } finally {
    seen.delete(value as object);
  }
};

// A provider can supply its own env overrides, which are merged before
// credential templates in its headers or URLs are rendered. Remove only
// provider-local env values referenced from those credential-bearing fields.
const omitReferencedProviderEnv = (
  value: unknown,
  templatePaths: Set<string>,
  parentKey?: string,
): unknown => {
  if (!value || typeof value !== 'object' || templatePaths.size === 0) {
    return value;
  }
  const normalizedParent = parentKey === undefined ? undefined : normalizeCredentialName(parentKey);
  if (normalizedParent !== undefined && OPAQUE_PROVIDER_CONFIG_KEYS.has(normalizedParent)) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => omitReferencedProviderEnv(item, templatePaths, parentKey));
  }
  if (normalizedParent === 'env' && isRecord(value)) {
    return Array.from(templatePaths, deserializeCredentialTemplatePath)
      .filter((path) => path[0] === 'env')
      .reduce<Record<string, unknown>>(
        (sanitized, path) => omitNestedPath(sanitized, path.slice(1)),
        value,
      );
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, nestedValue]) => [
      key,
      omitReferencedProviderEnv(nestedValue, templatePaths, key),
    ]),
  );
};

export const omitProviderCredentials = (
  value: unknown,
  parentKey?: string,
  templatePaths?: CredentialPaths,
): unknown => {
  const credentialEnvSelectors = new Set<string>();
  const providerTemplatePaths = new CredentialPaths(templatePaths?.marker);
  collectCredentialEnvSelectors(value, credentialEnvSelectors, new WeakSet<object>(), 0);
  credentialEnvSelectors.forEach((name) =>
    providerTemplatePaths.add(serializeCredentialTemplatePath(['env', name])),
  );
  const sanitized = walkValue(
    value,
    parentKey,
    new WeakSet<object>(),
    0,
    providerTemplatePaths,
    false,
    credentialEnvSelectors,
  );
  providerTemplatePaths.forEach((path) => templatePaths?.add(path));
  return omitReferencedProviderEnv(sanitized, providerTemplatePaths);
};

const scrubProviderIdentifier = (value: string, templatePaths?: CredentialPaths): string =>
  scrubProviderUrl(redactAzureBlobSasTokens(value, templatePaths?.marker), templatePaths);

const normalizeLocalConfig = (config: Partial<UnifiedConfig>): Partial<UnifiedConfig> =>
  hasOwn(config, 'providers')
    ? { ...config, providers: normalizeLocalProviders(config.providers) }
    : config;

// walkValue never rewrites object keys, so after the walk the surviving
// top-level keys are scrubbed here. This covers a credential-bearing id key on
// a malformed map that failed the strict shape check above (e.g. paired with a
// non-record sibling); keys whose name already matches the credential patterns
// were dropped by the walk itself. Plain field names are untouched.
const scrubRecordKeys = (value: unknown, templatePaths?: Set<string>): unknown =>
  isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).map(([key, nested]) => [
          scrubProviderIdentifier(key, templatePaths),
          nested,
        ]),
      )
    : value;

const omitConfiguredProviderCredentials = (
  provider: unknown,
  templatePaths?: Set<string>,
): unknown =>
  isProviderOptionsMap(provider)
    ? Object.fromEntries(
        Object.entries(provider).map(([id, options]) => [
          scrubProviderIdentifier(id, templatePaths),
          omitProviderCredentials(options, undefined, templatePaths),
        ]),
      )
    : scrubRecordKeys(omitProviderCredentials(provider, undefined, templatePaths), templatePaths);

const omitConfiguredProvidersCredentials = (
  providers: unknown,
  templatePaths?: Set<string>,
): unknown =>
  Array.isArray(providers)
    ? providers.map((provider) => omitConfiguredProviderCredentials(provider, templatePaths))
    : omitConfiguredProviderCredentials(providers, templatePaths);

const omitAssertionProviderCredentials = (
  assertions: unknown,
  templatePaths?: CredentialPaths,
): unknown => {
  if (!Array.isArray(assertions)) {
    return assertions;
  }

  return assertions.map((assertion) => {
    if (!isRecord(assertion)) {
      return assertion;
    }

    const assertionType = typeof assertion.type === 'string' ? assertion.type.toLowerCase() : '';
    return {
      ...assertion,
      ...(typeof assertion.value === 'string' &&
      (assertionType === 'webhook' || assertionType === 'not-webhook')
        ? { value: scrubProviderIdentifier(assertion.value, templatePaths) }
        : {}),
      ...(hasOwn(assertion, 'provider')
        ? { provider: omitConfiguredProviderCredentials(assertion.provider, templatePaths) }
        : {}),
      ...(hasOwn(assertion, 'config')
        ? { config: omitProviderCredentials(assertion.config, undefined, templatePaths) }
        : {}),
      ...(hasOwn(assertion, 'assert')
        ? { assert: omitAssertionProviderCredentials(assertion.assert, templatePaths) }
        : {}),
    };
  });
};

// `test.options` is merged into provider config at runtime, so any field on it
// (`headers`, `transform`, etc.) can end up holding credential material. We
// walk it the same way we walk a provider config.
const omitTestOptionsCredentials = (options: unknown, templatePaths?: Set<string>): unknown => {
  if (!isRecord(options)) {
    return options;
  }
  return omitProviderCredentials(options, undefined, templatePaths);
};

// Redteam execution reads plugin and strategy configuration from test metadata.
// Keep ordinary metadata intact, but scrub those provider-like configuration surfaces.
const omitTestMetadataCredentials = (metadata: unknown, templatePaths?: Set<string>): unknown => {
  if (!isRecord(metadata)) {
    return metadata;
  }

  return {
    ...metadata,
    ...(hasOwn(metadata, 'pluginConfig')
      ? { pluginConfig: omitProviderCredentials(metadata.pluginConfig, undefined, templatePaths) }
      : {}),
    ...(hasOwn(metadata, 'strategyConfig')
      ? {
          strategyConfig: omitProviderCredentials(
            metadata.strategyConfig,
            undefined,
            templatePaths,
          ),
        }
      : {}),
  };
};

const omitTestCaseProviderCredentials = (
  testCase: unknown,
  templatePaths?: Set<string>,
): unknown => {
  if (!isRecord(testCase)) {
    return testCase;
  }

  return {
    ...testCase,
    ...(hasOwn(testCase, 'provider')
      ? { provider: omitConfiguredProviderCredentials(testCase.provider, templatePaths) }
      : {}),
    ...(hasOwn(testCase, 'providers')
      ? {
          // Raw-editor YAML can carry a single (non-array) provider here despite the
          // schema; redact it the same way so no shape bypasses persistence scrubbing.
          providers: omitConfiguredProvidersCredentials(testCase.providers, templatePaths),
        }
      : {}),
    ...(hasOwn(testCase, 'options')
      ? { options: omitTestOptionsCredentials(testCase.options, templatePaths) }
      : {}),
    ...(hasOwn(testCase, 'assert')
      ? { assert: omitAssertionProviderCredentials(testCase.assert, templatePaths) }
      : {}),
    ...(hasOwn(testCase, 'metadata')
      ? { metadata: omitTestMetadataCredentials(testCase.metadata, templatePaths) }
      : {}),
  };
};

const omitTestGeneratorCredentials = (
  testGenerator: unknown,
  templatePaths?: Set<string>,
): unknown => {
  if (!isRecord(testGenerator) || typeof testGenerator.path !== 'string') {
    return omitTestCaseProviderCredentials(testGenerator, templatePaths);
  }

  return {
    ...testGenerator,
    ...(hasOwn(testGenerator, 'config')
      ? { config: omitProviderCredentials(testGenerator.config, undefined, templatePaths) }
      : {}),
  };
};

const omitTestsCredentials = (tests: unknown, templatePaths?: Set<string>): unknown => {
  if (typeof tests === 'string') {
    return redactAzureBlobSasTokens(tests);
  }
  if (Array.isArray(tests)) {
    return tests.map((test) =>
      typeof test === 'string'
        ? redactAzureBlobSasTokens(test)
        : omitTestGeneratorCredentials(test, templatePaths),
    );
  }
  return omitTestGeneratorCredentials(tests, templatePaths);
};

const omitScenarioProviderCredentials = (
  scenario: unknown,
  templatePaths?: Set<string>,
): unknown => {
  if (!isRecord(scenario)) {
    return scenario;
  }

  return {
    ...scenario,
    ...(Array.isArray(scenario.config)
      ? {
          config: scenario.config.map((test) =>
            omitTestCaseProviderCredentials(test, templatePaths),
          ),
        }
      : {}),
    ...(Array.isArray(scenario.tests)
      ? {
          tests: scenario.tests.map((test) => omitTestCaseProviderCredentials(test, templatePaths)),
        }
      : {}),
  };
};

const omitRedteamProviderCredentials = (redteam: unknown, templatePaths?: Set<string>): unknown => {
  if (!isRecord(redteam)) {
    return redteam;
  }

  return {
    ...redteam,
    ...(hasOwn(redteam, 'provider')
      ? { provider: omitConfiguredProviderCredentials(redteam.provider, templatePaths) }
      : {}),
    ...(Array.isArray(redteam.plugins)
      ? {
          plugins: redteam.plugins.map((plugin) =>
            isRecord(plugin) && hasOwn(plugin, 'config')
              ? {
                  ...plugin,
                  config: omitProviderCredentials(plugin.config, undefined, templatePaths),
                }
              : plugin,
          ),
        }
      : {}),
    ...(Array.isArray(redteam.strategies)
      ? {
          strategies: redteam.strategies.map((strategy) => {
            if (!isRecord(strategy) || !hasOwn(strategy, 'config')) {
              return strategy;
            }
            return {
              ...strategy,
              config: omitProviderCredentials(strategy.config, undefined, templatePaths),
            };
          }),
        }
      : {}),
  };
};

// Prompts can be either strings or `{ raw, label, config }` objects whose
// `config` is merged into provider config at runtime. Walk the embedded
// configs so we do not bypass redaction via the prompt slot.
const omitPromptCredentials = (prompts: unknown, templatePaths?: CredentialPaths): unknown => {
  if (typeof prompts === 'string' || prompts === undefined || prompts === null) {
    return prompts;
  }
  if (Array.isArray(prompts)) {
    return prompts.map((prompt) => omitPromptCredentials(prompt, templatePaths));
  }
  if (!isRecord(prompts)) {
    return prompts;
  }
  if (!hasOwn(prompts, 'config')) {
    return Object.fromEntries(
      Object.entries(prompts).map(([key, value]) => [
        redactAzureBlobSasTokens(key, templatePaths?.marker),
        value,
      ]),
    );
  }
  return {
    ...prompts,
    config: omitProviderCredentials(prompts.config, undefined, templatePaths),
  };
};

// OTLP forwarding and external trace providers can both contain credentials.
const omitTracingCredentials = (tracing: unknown, templatePaths?: Set<string>): unknown => {
  if (!isRecord(tracing)) {
    return tracing;
  }

  const sanitizedProvider = isRecord(tracing.provider)
    ? (omitProviderCredentials(tracing.provider, undefined, templatePaths) as Record<
        string,
        unknown
      >)
    : undefined;
  if (sanitizedProvider && typeof sanitizedProvider.endpoint === 'string') {
    const providerEndpoint = sanitizedProvider.endpoint;
    try {
      const endpoint = new URL(providerEndpoint);
      if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
        endpoint.username = '';
        endpoint.password = '';
        endpoint.search = '';
        endpoint.hash = '';
        sanitizedProvider.endpoint = endpoint.toString();
      }
      const safeEndpoint = sanitizeUrlForLogging(endpoint.toString());
      if (safeEndpoint !== endpoint.toString()) {
        sanitizedProvider.endpoint = safeEndpoint;
      }
    } catch {
      sanitizedProvider.endpoint = scrubProviderUrl(providerEndpoint, templatePaths);
    }
  }
  if (sanitizedProvider && isRecord(sanitizedProvider.headers)) {
    sanitizedProvider.headers = Object.fromEntries(
      Object.entries(sanitizedProvider.headers).filter(([name, value]) => {
        if (typeof value !== 'string') {
          return false;
        }
        const knownSafeHeader = SAFE_TRACING_PROVIDER_HEADER_NAMES.has(
          normalizeCredentialName(name),
        );
        if (isTemplatedCredentialReference(value)) {
          if (!knownSafeHeader) {
            preserveCredentialTemplate(value, templatePaths);
          }
          return true;
        }
        return knownSafeHeader && !looksLikeHeaderCredential(name, value, templatePaths);
      }),
    );
  }

  const sanitizedTracing = {
    ...tracing,
    ...(sanitizedProvider ? { provider: sanitizedProvider } : {}),
  };

  if (!isRecord(tracing.forwarding)) {
    return sanitizedTracing;
  }

  const forwarding = tracing.forwarding;
  return {
    ...sanitizedTracing,
    forwarding: {
      ...forwarding,
      ...(typeof forwarding.endpoint === 'string'
        ? { endpoint: scrubProviderUrl(forwarding.endpoint, templatePaths) }
        : {}),
      ...(isRecord(forwarding.headers)
        ? {
            headers: Object.fromEntries(
              Object.entries(forwarding.headers).filter(
                ([key, value]) =>
                  !looksLikeHeaderCredential(key, value, templatePaths) ||
                  preserveCredentialTemplate(value, templatePaths),
              ),
            ),
          }
        : {}),
    },
  };
};

const omitSharingCredentials = (sharing: unknown, templatePaths?: Set<string>): unknown => {
  if (!isRecord(sharing)) {
    return sharing;
  }

  return {
    ...sharing,
    ...(typeof sharing.apiBaseUrl === 'string'
      ? { apiBaseUrl: scrubProviderUrl(sharing.apiBaseUrl, templatePaths) }
      : {}),
    ...(typeof sharing.appBaseUrl === 'string'
      ? { appBaseUrl: scrubProviderUrl(sharing.appBaseUrl, templatePaths) }
      : {}),
  };
};

const omitProviderPromptMapCredentials = (
  providerPromptMap: unknown,
  templatePaths?: Set<string>,
): unknown => {
  if (!isRecord(providerPromptMap)) {
    return providerPromptMap;
  }
  return Object.fromEntries(
    Object.entries(providerPromptMap).map(([providerId, prompts]) => [
      scrubProviderIdentifier(providerId, templatePaths),
      prompts,
    ]),
  );
};

const omitCommandLineOptionsCredentials = (
  commandLineOptions: unknown,
  templatePaths?: Set<string>,
): unknown => {
  if (!isRecord(commandLineOptions)) {
    return commandLineOptions;
  }
  return {
    ...commandLineOptions,
    ...(typeof commandLineOptions.grader === 'string'
      ? { grader: scrubProviderIdentifier(commandLineOptions.grader, templatePaths) }
      : {}),
    ...(Array.isArray(commandLineOptions.providers)
      ? {
          providers: commandLineOptions.providers.map((provider) =>
            typeof provider === 'string'
              ? scrubProviderIdentifier(provider, templatePaths)
              : provider,
          ),
        }
      : {}),
  };
};

const omitSensitiveEnv = (
  env: Partial<UnifiedConfig>['env'],
  marker?: string,
): Partial<UnifiedConfig>['env'] => {
  if (!env || typeof env !== 'object') {
    return env;
  }
  const filtered = Object.fromEntries(
    Object.entries(env).flatMap(([key, value]) =>
      value === '' ||
      (!looksLikeCredential(key) && !(typeof value === 'string' && looksLikeCredentialValue(value)))
        ? [[key, value]]
        : redactEnvField(key, marker),
    ),
  );
  return filtered as Partial<UnifiedConfig>['env'];
};

const omitNestedPath = (
  record: Record<string, unknown>,
  path: string[],
): Record<string, unknown> => {
  const [head, ...tail] = path;
  if (!head || !hasOwn(record, head) || record[head] === '') {
    return record;
  }
  if (tail.length === 0) {
    const { [head]: _removed, ...rest } = record;
    return rest;
  }
  if (!isRecord(record[head])) {
    return record;
  }
  return { ...record, [head]: omitNestedPath(record[head], tail) };
};

const omitReferencedCredentialVars = (vars: unknown, templatePaths: Set<string>): unknown => {
  if (!isRecord(vars) || templatePaths.size === 0) {
    return vars;
  }
  return Array.from(templatePaths, deserializeCredentialTemplatePath)
    .filter((path) => path[0] !== 'env')
    .reduce((sanitized, path) => omitNestedPath(sanitized, path), vars);
};

const omitReferencedCredentialEnv = (
  env: Partial<UnifiedConfig>['env'],
  templatePaths: Set<string>,
): Partial<UnifiedConfig>['env'] => {
  if (!isRecord(env) || templatePaths.size === 0) {
    return env;
  }
  return Array.from(templatePaths, deserializeCredentialTemplatePath)
    .filter((path) => path[0] === 'env')
    .reduce(
      (sanitized, path) => omitNestedPath(sanitized, path.slice(1)),
      env,
    ) as Partial<UnifiedConfig>['env'];
};

const omitTestCaseCredentialVars = (testCase: unknown, templatePaths: Set<string>): unknown => {
  if (!isRecord(testCase) || !hasOwn(testCase, 'vars')) {
    return testCase;
  }
  return { ...testCase, vars: omitReferencedCredentialVars(testCase.vars, templatePaths) };
};

const omitTestsCredentialVars = (tests: unknown, templatePaths: Set<string>): unknown =>
  Array.isArray(tests)
    ? tests.map((test) => omitTestCaseCredentialVars(test, templatePaths))
    : omitTestCaseCredentialVars(tests, templatePaths);

const omitScenarioCredentialVars = (scenario: unknown, templatePaths: Set<string>): unknown => {
  if (!isRecord(scenario)) {
    return scenario;
  }
  return {
    ...scenario,
    ...(Array.isArray(scenario.config)
      ? { config: scenario.config.map((test) => omitTestCaseCredentialVars(test, templatePaths)) }
      : {}),
    ...(Array.isArray(scenario.tests)
      ? { tests: scenario.tests.map((test) => omitTestCaseCredentialVars(test, templatePaths)) }
      : {}),
  };
};

const omitRedteamContextCredentialVars = (
  redteam: unknown,
  templatePaths: Set<string>,
): unknown => {
  if (!isRecord(redteam) || !Array.isArray(redteam.contexts)) {
    return redteam;
  }
  return {
    ...redteam,
    contexts: redteam.contexts.map((context) =>
      isRecord(context) && hasOwn(context, 'vars')
        ? { ...context, vars: omitReferencedCredentialVars(context.vars, templatePaths) }
        : context,
    ),
  };
};

const buildSanitizedConfig = (
  config: Partial<UnifiedConfig>,
  marker?: string,
): Partial<UnifiedConfig> => {
  const templatePaths = new CredentialPaths(marker);
  const configWithoutAzureSas = redactAzureBlobSasTokens(config, marker);
  // The YAML editor may contain untyped fields before server-side schema parsing.
  const rawEditorConfig = configWithoutAzureSas as Partial<UnifiedConfig> & {
    providerPromptMap?: unknown;
  };
  const sanitized = {
    ...configWithoutAzureSas,
    env: omitSensitiveEnv(configWithoutAzureSas.env, marker),
    providers: omitConfiguredProvidersCredentials(
      configWithoutAzureSas.providers,
      templatePaths,
    ) as Partial<UnifiedConfig>['providers'],
    targets: omitConfiguredProvidersCredentials(
      configWithoutAzureSas.targets,
      templatePaths,
    ) as Partial<UnifiedConfig>['targets'],
    prompts: omitPromptCredentials(
      configWithoutAzureSas.prompts,
      templatePaths,
    ) as Partial<UnifiedConfig>['prompts'],
    defaultTest: omitTestCaseProviderCredentials(
      configWithoutAzureSas.defaultTest,
      templatePaths,
    ) as Partial<UnifiedConfig>['defaultTest'],
    tests: omitTestsCredentials(
      configWithoutAzureSas.tests,
      templatePaths,
    ) as Partial<UnifiedConfig>['tests'],
    scenarios: Array.isArray(configWithoutAzureSas.scenarios)
      ? (configWithoutAzureSas.scenarios.map((scenario) =>
          omitScenarioProviderCredentials(scenario, templatePaths),
        ) as Partial<UnifiedConfig>['scenarios'])
      : configWithoutAzureSas.scenarios,
    redteam: omitRedteamProviderCredentials(
      configWithoutAzureSas.redteam,
      templatePaths,
    ) as Partial<UnifiedConfig>['redteam'],
    ...(hasOwn(configWithoutAzureSas, 'tracing')
      ? {
          tracing: omitTracingCredentials(
            configWithoutAzureSas.tracing,
            templatePaths,
          ) as Partial<UnifiedConfig>['tracing'],
        }
      : {}),
    ...(hasOwn(configWithoutAzureSas, 'sharing')
      ? {
          sharing: omitSharingCredentials(
            configWithoutAzureSas.sharing,
            templatePaths,
          ) as Partial<UnifiedConfig>['sharing'],
        }
      : {}),
    ...(hasOwn(rawEditorConfig, 'providerPromptMap')
      ? {
          providerPromptMap: omitProviderPromptMapCredentials(
            rawEditorConfig.providerPromptMap,
            templatePaths,
          ),
        }
      : {}),
    ...(hasOwn(configWithoutAzureSas, 'commandLineOptions')
      ? {
          commandLineOptions: omitCommandLineOptionsCredentials(
            configWithoutAzureSas.commandLineOptions,
            templatePaths,
          ) as Partial<UnifiedConfig>['commandLineOptions'],
        }
      : {}),
  };
  return {
    ...sanitized,
    env: omitReferencedCredentialEnv(sanitized.env, templatePaths),
    defaultTest: omitTestCaseCredentialVars(
      sanitized.defaultTest,
      templatePaths,
    ) as Partial<UnifiedConfig>['defaultTest'],
    tests: omitTestsCredentialVars(
      sanitized.tests,
      templatePaths,
    ) as Partial<UnifiedConfig>['tests'],
    scenarios: Array.isArray(sanitized.scenarios)
      ? (sanitized.scenarios.map((scenario) =>
          omitScenarioCredentialVars(scenario, templatePaths),
        ) as Partial<UnifiedConfig>['scenarios'])
      : sanitized.scenarios,
    redteam: omitRedteamContextCredentialVars(
      sanitized.redteam,
      templatePaths,
    ) as Partial<UnifiedConfig>['redteam'],
  };
};

// Fail closed: if redaction throws (e.g. on a pathological config) we must
// never let zustand persist the raw state instead. Returning the defaults
// loses unsaved UI work but never leaks credentials.
export const omitPersistedSensitiveValues = (
  config: Partial<UnifiedConfig>,
  marker?: string,
): Partial<UnifiedConfig> => {
  try {
    return buildSanitizedConfig(config, marker);
  } catch (err) {
    if (typeof console !== 'undefined' && console.error) {
      console.error('[evalConfig] credential redaction failed; persisting defaults', err);
    }
    return { ...DEFAULT_CONFIG };
  }
};

export const useStore = create<EvalConfigState>()(
  persist(
    (set, get) => ({
      config: { ...DEFAULT_CONFIG },

      setConfig: (config) => set({ config: normalizeLocalConfig(config) }),

      updateConfig: (updates) =>
        set((state) => ({
          config: normalizeLocalConfig({ ...state.config, ...updates }),
        })),

      reset: () => set({ config: { ...DEFAULT_CONFIG } }),

      getTestSuite: () => {
        const { config } = get();

        // Transform config to match the expected EvaluateTestSuiteWithEvaluateOptions format
        // Note: The 'tests' field in UnifiedConfig maps to 'testCases' in the old store
        return {
          description: config.description,
          env: config.env,
          extensions: config.extensions,
          prompts: config.prompts,
          providers: normalizeLocalProviders(config.providers, { forRuntime: true }),
          scenarios: config.scenarios,
          tests: config.tests || [], // This is what was 'testCases' before
          tracing: config.tracing,
          evaluateOptions: config.evaluateOptions,
          defaultTest: config.defaultTest,
          derivedMetrics: config.derivedMetrics,
        } as EvaluateTestSuiteWithEvaluateOptions;
      },
    }),
    {
      name: 'promptfoo',
      skipHydration: true,
      partialize: (state) => ({
        config: normalizeLocalConfig(omitPersistedSensitiveValues(state.config)),
      }),
      merge: (persistedState, currentState) => {
        const persistedConfig = (persistedState as Partial<EvalConfigState> | undefined)?.config;

        return {
          ...currentState,
          ...(persistedState as Partial<EvalConfigState> | undefined),
          config: normalizeLocalConfig(
            omitPersistedSensitiveValues({
              ...DEFAULT_CONFIG,
              ...persistedConfig,
            }),
          ),
        };
      },
      onRehydrateStorage: () => (state) => {
        // Re-persist so credentials dropped during merge are also cleared from storage.
        state?.setConfig(state.config);
      },
    },
  ),
);

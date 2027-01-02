import { hash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { extractBlobHashesFromValue } from '../blobs/blobRefs';
import cliState from '../cliState';
import { type EnvVarKey, getEnvBool, parseEnvBool } from '../envars';
import logger from '../logger';
import { PromptfooAttributes } from '../tracing/genaiTracer';
import { isApiProvider, isProviderOptions } from '../types/providers';
import {
  GRADING_PROVIDER_TYPE_KEYS,
  isProviderTypeMap,
  providerDeclarations,
} from '../util/gradingProvider';
import {
  copyRestoredVars,
  getAssertionsIdentity,
  getDeclaredVars,
  getFailedAssertionLabels,
  getGraderOptionsIdentity,
  getPromptAffixes,
  getPromptExportName,
  getPromptIdentity,
  getRedteamGradingIdentity,
  getRedteamPluginId,
  getTargetDefaults,
  getTargetOverrides,
  getTestOptionsIdentity,
  hashConversationId,
  removeBasePath,
  safeJsonStringify,
  stableStringify,
} from '../util/json';
import {
  isSecretField,
  mapTestProviderRefs,
  projectOperationalMetadata,
  REDACTED,
  sanitizeObject,
  stripProviderPromptSelectors,
  stripTestProviderPromptSelectors,
} from '../util/sanitizer';

import type { ProviderConfig } from '../providers/shared';
import type {
  ApiProvider,
  AtomicTestCase,
  EnvOverrides,
  EvalRegisters,
  EvaluateResult,
  Prompt,
  ProviderOptions,
  ProviderResponse,
  TraceData,
  Vars,
} from '../types/index';

function sanitizeProviderConfig(config: ProviderConfig): ProviderConfig {
  return sanitizeObject(JSON.parse(safeJsonStringify(config) as string), {
    context: 'provider config',
    sanitizeUrls: true,
    maxDepth: Number.POSITIVE_INFINITY,
  }) as ProviderConfig;
}

function stripMediaReferences(value: unknown): unknown {
  if (
    extractBlobHashesFromValue(value).length > 0 ||
    (typeof value === 'string' && /^data:[^,]*,/i.test(value))
  ) {
    return '[output stripped]';
  }
  if (Array.isArray(value)) {
    return value.map(stripMediaReferences);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, stripMediaReferences(item)]),
    );
  }
  return value;
}

export function projectOutputMetadata<T>(
  metadata: T,
  stripOutput: boolean,
  responseMetadata: ProviderResponse['metadata'],
  testMetadata?: AtomicTestCase['metadata'],
): T {
  if (!stripOutput || !metadata || !responseMetadata || typeof metadata !== 'object') {
    return metadata;
  }
  return Object.fromEntries(
    Object.entries(metadata).flatMap(([key, value]) => {
      if (
        !Object.prototype.hasOwnProperty.call(responseMetadata, key) ||
        (testMetadata && isDeepStrictEqual(value, testMetadata[key]))
      ) {
        return [[key, value]];
      }
      return key === 'audio' || key === 'blobUris'
        ? []
        : [[key, stripMediaReferences(sanitizeForDb(value))]];
    }),
  ) as T;
}

export function projectProviderResponse(
  response: ProviderResponse | undefined,
  options: { stripMetadata: boolean; stripOutput: boolean },
): ProviderResponse | undefined {
  if (!response) {
    return response;
  }

  if (!options.stripMetadata && !options.stripOutput) {
    return response;
  }

  const projectedResponse: ProviderResponse = options.stripMetadata
    ? (({ metadata: _metadata, ...rest }) => rest)(response)
    : { ...response };

  if (options.stripOutput) {
    projectedResponse.output = '[output stripped]';
    delete projectedResponse.raw;
    delete projectedResponse.providerTransformedOutput;
    delete projectedResponse.conversationOutput;
    delete projectedResponse.audio;
    delete projectedResponse.video;
    delete projectedResponse.images;
    if (projectedResponse.metadata) {
      projectedResponse.metadata = projectOutputMetadata(
        projectedResponse.metadata,
        true,
        projectedResponse.metadata,
      );
    }
  }

  return projectedResponse;
}

export function projectPrompt<T extends Prompt>(prompt: T, stripPromptText: boolean): T {
  return stripPromptText
    ? {
        ...prompt,
        promptIdentity: getPromptIdentity(prompt),
        raw: '[prompt stripped]',
        template: undefined,
        ...(prompt.config?.provider && {
          config: {
            ...prompt.config,
            provider: stripProviderPromptSelectors(prompt.config.provider),
          },
        }),
      }
    : prompt;
}

export function projectTracesForOutput(
  traces: TraceData[],
  {
    shouldStripMetadata,
    shouldStripPromptText,
    shouldStripResponseOutput,
    shouldStripTestVars,
  }: ReturnType<typeof getStripFlags>,
) {
  if (
    !shouldStripMetadata &&
    !shouldStripPromptText &&
    !shouldStripResponseOutput &&
    !shouldStripTestVars
  ) {
    return traces;
  }

  return traces.map((trace) => {
    let projectedTrace = trace;
    if (shouldStripMetadata) {
      const { metadata: _metadata, ...traceWithoutMetadata } = trace;
      projectedTrace = traceWithoutMetadata;
    } else if (shouldStripTestVars && trace.metadata && 'vars' in trace.metadata) {
      const { metadata: traceMetadata, ...traceWithoutMetadata } = trace;
      const { vars: _vars, ...metadata } = traceMetadata;
      projectedTrace = {
        ...traceWithoutMetadata,
        ...(Object.keys(metadata).length > 0 && { metadata }),
      };
    }

    if (!shouldStripPromptText && !shouldStripResponseOutput) {
      return projectedTrace;
    }

    return {
      ...projectedTrace,
      spans: projectedTrace.spans.map((span) => {
        if (!span.attributes) {
          return span;
        }

        const projectedAttributes = { ...span.attributes };
        if (shouldStripPromptText) {
          delete projectedAttributes[PromptfooAttributes.REQUEST_BODY];
        }
        if (shouldStripResponseOutput) {
          delete projectedAttributes[PromptfooAttributes.RESPONSE_BODY];
        }

        const { attributes: _attributes, ...projectedSpan } = span;
        return {
          ...projectedSpan,
          ...(Object.keys(projectedAttributes).length > 0 && {
            attributes: projectedAttributes,
          }),
        };
      }),
    };
  });
}

export function projectTestCase(
  testCase: AtomicTestCase,
  options: {
    stripMetadata: boolean;
    stripVars: boolean;
    stripOutput: boolean;
    stripPromptText: boolean;
  },
): AtomicTestCase {
  if (
    !options.stripMetadata &&
    !options.stripVars &&
    !options.stripOutput &&
    !options.stripPromptText
  ) {
    return testCase;
  }

  const projectedTestCase: AtomicTestCase = options.stripMetadata
    ? (({ metadata: _metadata, ...rest }) => rest)(testCase)
    : { ...testCase };

  if (options.stripVars) {
    projectedTestCase.vars = undefined;
  }
  if (options.stripOutput) {
    delete projectedTestCase.providerOutput;
  }
  if (options.stripMetadata) {
    const metadata = projectOperationalMetadata(testCase.metadata, projectedTestCase.vars);
    if (metadata) {
      projectedTestCase.metadata = metadata;
    }
  }

  return options.stripPromptText
    ? stripTestProviderPromptSelectors(projectedTestCase)
    : projectedTestCase;
}

/** Map only grading assertion providers and component results. */
function mapGradingResultProviderRefs<T>(
  gradingResult: T,
  mapProvider: (provider: unknown) => unknown,
): T {
  const visited = new WeakMap<object, Record<string, unknown>>();
  const project = (value: unknown): unknown => {
    const result = asRecord(value);
    if (!result) {
      return value;
    }
    const previous = visited.get(result);
    if (previous) {
      return previous;
    }
    const projected = { ...result };
    visited.set(result, projected);
    if (result.assertion) {
      projected.assertion = mapTestProviderRefs(result.assertion, mapProvider);
    }
    if (Array.isArray(result.componentResults)) {
      projected.componentResults = result.componentResults.map(project);
    }
    return projected;
  };
  return project(gradingResult) as T;
}

/** Project assertion providers only, preserving grading details and unrelated metadata. */
export function projectGradingResult<T>(gradingResult: T, stripPromptText: boolean): T {
  return stripPromptText
    ? mapGradingResultProviderRefs(gradingResult, stripProviderPromptSelectors)
    : gradingResult;
}

// Removes circular references from the provider object and ensures consistent format
export function sanitizeProvider(
  provider: ApiProvider | ProviderOptions | string,
): ProviderOptions {
  try {
    if (isApiProvider(provider)) {
      return {
        id: provider.id(),
        label: provider.label,
        ...(provider.config && {
          config: sanitizeProviderConfig(provider.config),
        }),
      };
    }
    if (isProviderOptions(provider)) {
      return {
        id: provider.id,
        label: provider.label,
        ...(provider.config && {
          config: sanitizeProviderConfig(provider.config),
        }),
      };
    }
    if (typeof provider === 'object' && provider) {
      const providerObj = provider as {
        id: string | (() => string);
        label?: string;
        config?: ProviderConfig;
      };
      return {
        id: typeof providerObj.id === 'function' ? providerObj.id() : providerObj.id,
        label: providerObj.label,
        ...(providerObj.config && {
          config: sanitizeProviderConfig(providerObj.config),
        }),
      };
    }
  } catch {}
  return JSON.parse(safeJsonStringify(provider) as string);
}

// Transport URLs and commands can contain credentials absent from the result ID.
function isReplayableId(id: string): boolean {
  return (
    (!id.includes('://') && !id.startsWith('exec:')) || /^promptfoo:\/\/provider\/[\w-]+$/.test(id)
  );
}

type ReplayRole = 'target' | 'grader';

function serializeDeclaration(provider: ApiProvider, saved: ProviderOptions, role: ReplayRole) {
  const declaration = providerDeclarations.get(provider);
  if (!declaration || typeof saved.id !== 'string') {
    return saved;
  }
  const [adapterPath, ...ids] = declaration.ids;
  const path = isReplayableId(adapterPath) ? adapterPath : saved.id;
  const { defaultApiKeyEnvar, defaultHeaders, scopedApiKey } = declaration;
  if (
    defaultApiKeyEnvar &&
    provider.config?.apiKeyEnvar === defaultApiKeyEnvar &&
    saved.config?.apiKeyEnvar === REDACTED
  ) {
    delete saved.config.apiKeyEnvar;
  }
  // A scoped credential must be supplied again. Omitting its source would
  // silently select a process-wide key on the next load.
  if (scopedApiKey) {
    saved.env = { [scopedApiKey]: REDACTED };
  }
  const headers = asRecord(saved.config?.headers);
  if (headers) {
    for (const [name, value] of defaultHeaders) {
      if (headers[name] === REDACTED && provider.config?.headers?.[name] === value) {
        delete headers[name];
      }
    }
  }
  if (role === 'grader') {
    return { ...saved, id: path };
  }
  const aliases = ids.filter((id) => id !== path && id !== saved.id && isReplayableId(id));
  if (aliases.length) {
    saved.config = { ...saved.config, __promptfooProviderAliases: aliases };
  }
  // The map form loads the original adapter and retains the ID shown in the results.
  return path === saved.id ? saved : { [path]: saved };
}

/** Snapshot live provider references without retaining runtime client state. */
export function toSerializableProviderRef(provider: unknown, replayRole?: ReplayRole): unknown {
  if (isApiProvider(provider)) {
    const saved = {
      ...sanitizeProvider(provider),
      ...sanitizeObject(
        {
          transform: typeof provider.transform === 'string' ? provider.transform : undefined,
          delay: provider.delay,
          inputs: provider.inputs,
        },
        { context: 'provider options', sanitizeUrls: true, maxDepth: Number.POSITIVE_INFINITY },
      ),
      ...(provider.prompts && { prompts: [...provider.prompts] }),
    };
    return replayRole ? serializeDeclaration(provider, saved, replayRole) : saved;
  }
  if (Array.isArray(provider)) {
    return provider.map((value) => toSerializableProviderRef(value, replayRole));
  }
  if (isProviderTypeMap(provider)) {
    let serialized: Record<string, unknown> | undefined;
    for (const type of GRADING_PROVIDER_TYPE_KEYS) {
      if (isApiProvider(provider[type])) {
        serialized ??= { ...provider };
        serialized[type] = toSerializableProviderRef(provider[type], replayRole);
      }
    }
    return serialized ?? provider;
  }
  return provider;
}

/** Snapshot live grading references before generic result serialization invokes provider toJSON. */
export function serializeResultProviderRefs<T extends object>(result: T): T {
  const record = result as Record<string, unknown>;
  const serializeProvider = (provider: unknown) => {
    if (!isApiProvider(provider) && !isProviderTypeMap(provider)) {
      return provider;
    }
    return sanitizeObject(toSerializableProviderRef(provider), {
      context: 'grading provider',
      sanitizeUrls: true,
      maxDepth: Number.POSITIVE_INFINITY,
      throwOnError: true,
    });
  };
  const projected: Record<string, unknown> = { ...record };
  if (record.testCase) {
    projected.testCase = mapTestProviderRefs(record.testCase, serializeProvider);
  }
  const prompt = asRecord(record.prompt);
  const config = asRecord(prompt?.config);
  if (config?.provider !== undefined) {
    projected.prompt = {
      ...prompt,
      config: { ...config, provider: serializeProvider(config.provider) },
    };
  }
  if (record.gradingResult) {
    projected.gradingResult = mapGradingResultProviderRefs(record.gradingResult, serializeProvider);
  }
  return projected as T;
}

/**
 * Sanitize an object for database storage by removing circular references
 * and non-serializable values (functions, Timeout objects, etc.).
 * Uses safeJsonStringify which handles circular references gracefully.
 *
 * This prevents "Converting circular structure to JSON" errors that can occur
 * when Node.js Timeout objects or other non-serializable data leaks into results.
 * See: https://github.com/promptfoo/promptfoo/issues/7266
 */
export function sanitizeForDb<T>(obj: T): T {
  if (obj === null || obj === undefined) {
    return obj;
  }
  try {
    const serialized = safeJsonStringify(obj);
    if (serialized === undefined) {
      // safeJsonStringify returns undefined for non-serializable objects (e.g., BigInt)
      // This is a rare edge case - log for debugging and return type-appropriate fallback
      logger.debug('sanitizeForDb: Failed to serialize object, using fallback', {
        valueType: typeof obj,
        isArray: Array.isArray(obj),
      });
      // Preserve JSON shape: arrays return [], objects/primitives return null
      return (Array.isArray(obj) ? [] : null) as T;
    }
    return JSON.parse(serialized);
  } catch (error) {
    // If parsing fails, return type-appropriate fallback
    logger.debug('sanitizeForDb: Parse error, using fallback', { error });
    return (Array.isArray(obj) ? [] : null) as T;
  }
}

/**
 * Sanitize a per-test-case field for persistence: strips circular refs,
 * collapses class instances (e.g. live SDK clients that leaked in via
 * `defaultTest.options.provider`), and redacts credential fields (`apiKey`,
 * `token`, etc.) at any depth. Use this for any slot that can carry a provider
 * config — notably `testCase.options.provider` and `prompt.config.provider`,
 * where the resolved runtime provider (with its Anthropic / Bedrock SDK
 * client) flows in from the evaluator. Without this, credentials configured on
 * the judge provider end up in the Eval results both in the DB and in the
 * polling response served by `/api/eval/job/:id`.
 */
export function sanitizeForDbWithSecrets<T>(obj: T): T {
  if (obj === null || obj === undefined) {
    return obj;
  }
  return sanitizeObject(obj, {
    context: 'evalResult field',
    // Nested provider configs can be deeper than the default maxDepth (4);
    // match the behavior of `sanitizeConfigForOutput` in `src/util/output.ts`.
    maxDepth: Number.POSITIVE_INFINITY,
  }) as T;
}

// Headers that may carry credentials, session state, or PII / org-level identifiers
// when echoed back from OpenAI / edge proxies. We redact these on the persistence
// and JSONL artifact boundaries only — keep them in-memory so callers / hooks
// still see real values.
//
// Note: `sanitizeForDbWithSecrets` already redacts well-known credential-shaped keys
// (`set-cookie`, `cookie`, `authorization`, …) via `SECRET_FIELD_NAMES`, and
// `looksLikeSecret` redacts values that match common API-key shapes. This list adds
// the headers those passes don't catch (project/org IDs, request IDs, ratelimit hints,
// trace IDs, edge-proxy markers).
const SENSITIVE_RESPONSE_HEADER_NAMES = new Set<string>([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'openai-organization',
  'openai-project',
  'openai-version',
  'x-request-id',
  'x-amzn-requestid',
  'x-amzn-trace-id',
  'x-amz-security-token',
  'x-amz-cf-id',
  'x-azure-ref',
  'x-correlation-id',
  'x-trace-id',
  'cf-ray',
  'cf-cache-status',
  'x-openai-proxy-wasm',
  'via',
]);

const SENSITIVE_RESPONSE_HEADER_PREFIXES = ['x-ratelimit-'];

function isSensitiveResponseHeader(headerName: string): boolean {
  const normalized = headerName.toLowerCase();
  if (SENSITIVE_RESPONSE_HEADER_NAMES.has(normalized)) {
    return true;
  }
  return SENSITIVE_RESPONSE_HEADER_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

// Request headers can carry credentials the response-header list doesn't enumerate
// (api-key / x-api-key / x-auth-token / bearer …); fold in the shared secret-field matcher.
function isSensitiveRequestHeader(headerName: string): boolean {
  return isSensitiveResponseHeader(headerName) || isSecretField(headerName);
}

// Redact sensitive headers, but only when the value originates from `sourceHeaders` (the
// transport headers). The provenance check matters for the legacy top-level `metadata.headers`
// slot, which also holds arbitrary user metadata: a header is redacted only if it deep-equals
// the value the transport actually sent. For the canonical `metadata.http.*` slots the source
// is the slot itself, so the guard reduces to the plain name check.
function redactSensitiveHeaders(
  headers: Record<string, unknown>,
  sourceHeaders: Record<string, unknown> = headers,
  isSensitiveHeader: (headerName: string) => boolean = isSensitiveResponseHeader,
): Record<string, unknown> | null {
  let mutated = false;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (
      Object.prototype.hasOwnProperty.call(sourceHeaders, key) &&
      isDeepStrictEqual(sourceHeaders[key], value) &&
      isSensitiveHeader(key)
    ) {
      next[key] = REDACTED;
      mutated = true;
    } else {
      next[key] = value;
    }
  }
  return mutated ? next : null;
}

// Redact transport headers on a single metadata object. Providers populate
// `metadata.http.headers` / `requestHeaders`, while some legacy integrations still use a
// top-level `metadata.headers`. The legacy slot is only redacted when its transport source
// is known (`redactLegacyHeaders` for a response's own metadata, or `legacyHeadersSource` for
// result-level metadata that echoes the response) because top-level result metadata also holds
// arbitrary user-authored test metadata. Does NOT recurse into other keys (e.g. `output`,
// `audio`, arbitrary model output) — walking arbitrary subtrees risks rewriting user-controlled
// content that legitimately uses an `http` key (see
// https://github.com/promptfoo/promptfoo/pull/8876#issuecomment-4315002350).
function redactHttpHeadersOnMetadata<T>(
  metadata: T,
  options?: { legacyHeadersSource?: unknown; redactLegacyHeaders?: boolean },
): T {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return metadata;
  }

  const m = metadata as Record<string, unknown>;
  let nextMetadata: Record<string, unknown> | undefined;

  const legacyHeaders = m.headers;
  const legacyHeadersSource = options?.redactLegacyHeaders
    ? legacyHeaders
    : (options?.legacyHeadersSource as Record<string, unknown> | undefined)?.headers;
  if (
    legacyHeaders &&
    typeof legacyHeaders === 'object' &&
    !Array.isArray(legacyHeaders) &&
    legacyHeadersSource &&
    typeof legacyHeadersSource === 'object' &&
    !Array.isArray(legacyHeadersSource)
  ) {
    // The legacy slot mirrors transport request/response headers, so use the request-header
    // matcher (a strict superset) — otherwise api-key / x-auth-token / bearer would be redacted
    // in metadata.http.requestHeaders but leak in cleartext here.
    const redacted = redactSensitiveHeaders(
      legacyHeaders as Record<string, unknown>,
      legacyHeadersSource as Record<string, unknown>,
      isSensitiveRequestHeader,
    );
    if (redacted) {
      nextMetadata = { ...m, headers: redacted };
    }
  }

  const http = m.http;
  if (!http || typeof http !== 'object' || Array.isArray(http)) {
    return (nextMetadata ?? metadata) as T;
  }

  const httpRecord = http as Record<string, unknown>;
  let nextHttp: Record<string, unknown> | undefined;

  for (const slot of ['headers', 'requestHeaders'] as const) {
    const slotValue = httpRecord[slot];
    if (slotValue && typeof slotValue === 'object' && !Array.isArray(slotValue)) {
      const redacted =
        slot === 'requestHeaders'
          ? redactSensitiveHeaders(
              slotValue as Record<string, unknown>,
              slotValue as Record<string, unknown>,
              isSensitiveRequestHeader,
            )
          : redactSensitiveHeaders(slotValue as Record<string, unknown>);
      if (redacted) {
        nextHttp ??= { ...httpRecord };
        nextHttp[slot] = redacted;
      }
    }
  }

  if (!nextHttp) {
    return (nextMetadata ?? metadata) as T;
  }
  nextMetadata ??= { ...m };
  nextMetadata.http = nextHttp;
  return nextMetadata as T;
}

// Walk a `GradingResult`-shaped value and redact `metadata.http` on the result and
// every nested `componentResults[]`. Limits recursion to the documented schema
// (`componentResults` only) — does not descend into arbitrary subtrees.
function redactHttpHeadersOnGradingResult<T>(gradingResult: T): T {
  if (!gradingResult || typeof gradingResult !== 'object' || Array.isArray(gradingResult)) {
    return gradingResult;
  }

  const gr = gradingResult as Record<string, unknown>;
  let mutated = false;
  const next: Record<string, unknown> = { ...gr };

  if (gr.metadata !== undefined) {
    const redacted = redactHttpHeadersOnMetadata(gr.metadata);
    if (redacted !== gr.metadata) {
      next.metadata = redacted;
      mutated = true;
    }
  }

  if (Array.isArray(gr.componentResults)) {
    let componentMutated = false;
    const nextComponents = gr.componentResults.map((component) => {
      const redacted = redactHttpHeadersOnGradingResult(component);
      if (redacted !== component) {
        componentMutated = true;
      }
      return redacted;
    });
    if (componentMutated) {
      next.componentResults = nextComponents;
      mutated = true;
    }
  }

  return (mutated ? next : gradingResult) as T;
}

function sanitizeResponseForDb<T extends ProviderResponse | null | undefined>(response: T): T {
  if (!response) {
    return response;
  }

  const redactedMetadata = redactHttpHeadersOnMetadata((response as ProviderResponse).metadata, {
    redactLegacyHeaders: true,
  });
  if (redactedMetadata === (response as ProviderResponse).metadata) {
    return response;
  }
  return { ...response, metadata: redactedMetadata } as T;
}

// `responseMetadata` is the (pre-redaction) provider response metadata, used as the provenance
// source so a legacy top-level `metadata.headers` is redacted only where it echoes the
// transport — leaving user-authored test metadata headers intact.
function sanitizeMetadataForDb<T>(metadata: T, responseMetadata?: unknown): T {
  return redactHttpHeadersOnMetadata(metadata, {
    legacyHeadersSource: sanitizeForDb(responseMetadata),
  });
}

function sanitizeGradingResultAssertions<T>(gradingResult: T): T {
  if (!gradingResult || typeof gradingResult !== 'object' || Array.isArray(gradingResult)) {
    return gradingResult;
  }

  const gr = gradingResult as Record<string, unknown>;
  const assertion = asRecord(gr.assertion);
  const sanitizedAssertion = assertion && { ...assertion };
  if (sanitizedAssertion) {
    for (const field of ['provider', 'config']) {
      if (Object.prototype.hasOwnProperty.call(sanitizedAssertion, field)) {
        sanitizedAssertion[field] = sanitizeObject(sanitizedAssertion[field], {
          context: 'grading assertion',
          maxDepth: Number.POSITIVE_INFINITY,
          sanitizeUrls: true,
          throwOnError: true,
        });
      }
    }
  }
  return {
    ...gr,
    ...(sanitizedAssertion && { assertion: sanitizedAssertion }),
    ...(Array.isArray(gr.componentResults) && {
      componentResults: gr.componentResults.map(sanitizeGradingResultAssertions),
    }),
  } as T;
}

export function sanitizeGradingResultForDb<T>(gradingResult: T): T {
  return redactHttpHeadersOnGradingResult(sanitizeGradingResultAssertions(gradingResult));
}

// `__promptfoo` is reserved at the metadata top level for promptfoo-internal namespaced data
// (currently `traceLinkage` and `repeatLinkage`). User-supplied non-object values are overwritten —
// log so the rare collision is visible. Mirrored in `EvalQueries.getMetadataKeysFromEval` /
// `getMetadataValuesFromEval`, which hide the namespace from the metadata-discovery API.
export const PROMPTFOO_METADATA_KEY = '__promptfoo';
const TRACE_LINKAGE_KEY = 'traceLinkage';
const REPEAT_LINKAGE_KEY = 'repeatLinkage';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// Preserve nested callbacks only in the hash input, never in stored configuration.
function serializeForHash(input: unknown) {
  const serialized = safeJsonStringify(input, false, (value) =>
    typeof value === 'function'
      ? { functionSource: Function.prototype.toString.call(value) }
      : value,
  );
  return serialized === undefined ? null : JSON.parse(serialized);
}

// The test reader resolves file variables against the suite directory. Undo
// that expansion only in the digest, including for nested objects and arrays.
function hashResultInput(input: unknown) {
  const serialized = safeJsonStringify(input, false, (value) => {
    if (typeof value !== 'string' || !value.startsWith('file://')) {
      return value;
    }
    const file = value.slice('file://'.length);
    if (!path.isAbsolute(file)) {
      return value;
    }
    const relative = path.relative(cliState.basePath || process.cwd(), file);
    return `file://${relative.split(path.sep).join('/')}`;
  });
  return hash('sha256', stableStringify(serialized === undefined ? null : JSON.parse(serialized)));
}

// Loading replaces a scorer reference with a function. Python wrappers all have the
// same source, and JavaScript exports can differ only in values they close over.
const scorerReferences = new WeakMap<Function, string>();

export function rememberScorerReference(scorer: Function, filePath: string, functionName?: string) {
  const file = path.resolve(cliState.basePath || process.cwd(), filePath);
  const name = functionName || (file.endsWith('.py') ? 'func' : '');
  scorerReferences.set(scorer, `file://${file}${name && `:${name}`}`);
}

function hashScorer(scorer: NonNullable<AtomicTestCase['assertScoringFunction']>) {
  const reference = typeof scorer === 'function' ? scorerReferences.get(scorer) : undefined;
  return reference
    ? hashResultInput({ reference, source: serializeForHash(scorer) })
    : hash('sha256', stableStringify(serializeForHash(scorer)));
}

export function hashPromptExport(prompt: Prompt) {
  const name = getPromptExportName(prompt);
  return name && hash('sha256', name);
}

// Keep the digest separate from variables passed to templates and providers.
const authoredVarsHashes = new WeakMap<object, string>();

interface AuthoredVars {
  varHashes: Record<string, string>;
  transformVars: unknown;
}

const authoredVarsInputs = new WeakMap<object, AuthoredVars>();

// Capture the variables before the transform runs, because it can change them in place.
export function captureAuthoredVars(
  vars: AtomicTestCase['vars'],
  transformVars: unknown,
): AuthoredVars {
  return {
    varHashes: Object.fromEntries(
      Object.entries(getDeclaredVars(vars) ?? {}).map(([key, value]) => [
        key,
        hashResultInput(value),
      ]),
    ),
    transformVars: serializeForHash(transformVars),
  };
}

export function rememberTransformedVars(vars: object, authored: AuthoredVars) {
  authoredVarsInputs.set(vars, authored);
  authoredVarsHashes.set(vars, hashResultInput(authored));
}

export function rememberExpandedVars(
  vars: AtomicTestCase['vars'],
  combinations: AtomicTestCase['vars'][],
) {
  for (const combination of combinations) {
    copyRestoredVars(vars, combination);
  }
  const authored = vars && authoredVarsInputs.get(vars);
  if (!authored || !vars) {
    return;
  }
  for (const combination of combinations) {
    if (!combination) {
      continue;
    }
    const varHashes = { ...authored.varHashes };
    const transformedChoices: Record<string, string> = {};
    // Include only expanded choices. Scalar values can contain a fresh session ID.
    for (const [key, value] of Object.entries(combination)) {
      if (value === vars[key]) {
        continue;
      }
      // A choice replaces its authored list, so the other choices do not change the row.
      // A list that the transform made has no authored choice to select.
      const isAuthoredList = varHashes[key] === hashResultInput(vars[key]);
      (isAuthoredList ? varHashes : transformedChoices)[key] = hashResultInput(value);
    }
    authoredVarsHashes.set(
      combination,
      hashResultInput({
        ...authored,
        varHashes,
        ...(Object.keys(transformedChoices).length && { transformedChoices }),
      }),
    );
  }
}

// Dispatch substitutes a fresh receipt for the authored case ID. Preserve the
// original inputs (including any transform) without changing the sent variables.
export function rememberDispatchedVars(original: Vars, dispatched: Vars) {
  authoredVarsHashes.set(
    dispatched,
    authoredVarsHashes.get(original) ?? hashResultInput(getDeclaredVars(original)),
  );
}

// Capture the variables before an extension hook runs, because it can change them in place.
export function captureHookVars(vars: AtomicTestCase['vars']) {
  const digest = vars && authoredVarsHashes.get(vars);
  return {
    vars,
    digest,
    varHashes: digest ? captureAuthoredVars(vars, undefined).varHashes : {},
  };
}

// A hook can also return the variables as a new object. Keep their authored digest,
// and add only the variables that the hook changed.
export function rememberHookedVars(
  before: ReturnType<typeof captureHookVars>,
  after: AtomicTestCase['vars'],
) {
  const { digest, varHashes, vars } = before;
  if (!digest || !after) {
    copyRestoredVars(vars, after);
    return;
  }
  const missing = hashResultInput(undefined);
  const changes = Object.fromEntries(
    [...new Set([...Object.keys(varHashes), ...Object.keys(after)])]
      .map((key) => [key, hashResultInput(after[key])])
      .filter(([key, value]) => (varHashes[key] ?? missing) !== value),
  );
  authoredVarsHashes.set(
    after,
    Object.keys(changes).length ? hashResultInput({ digest, changes }) : digest,
  );
}

// Keep authored identities out of the history exposed to templates and providers.
// A rendered turn can contain earlier model answers even in its input field.
const authoredTurnHashes = new WeakMap<object, string>();

export function hashConversationTurn(
  prompt: Prompt,
  test: AtomicTestCase,
  registerInputs?: string,
) {
  const input = {
    template: prompt.raw,
    vars: (test.vars && authoredVarsHashes.get(test.vars)) ?? getDeclaredVars(test.vars),
    affixes: getPromptAffixes(test.options),
    registerInputs,
    // A seeded answer is authored input. It replaces the provider call.
    providerOutput: test.providerOutput || undefined,
  };
  return hashResultInput(input);
}

// storeOutputAs puts a generated answer into the variables of later tests. Keep a digest of
// the authored input that produced each answer, because the answer itself is not stable.
const registerInputHashes = new WeakMap<EvalRegisters, Map<string, string>>();

export function rememberRegisterInput(
  registers: EvalRegisters,
  name: string,
  prompt: Prompt,
  test: AtomicTestCase,
  registerInputs?: string,
) {
  const inputs = registerInputHashes.get(registers) ?? new Map<string, string>();
  registerInputHashes.set(registers, inputs);
  inputs.set(
    name,
    hashResultInput({
      turn: hashConversationTurn(prompt, test, registerInputs),
      options: getTestOptionsIdentity(test.options),
    }),
  );
}

/** Digest of the authored inputs behind the registers that this row mentions. */
export function hashConsumedRegisters(
  registers: EvalRegisters | undefined,
  prompt: Prompt,
  test: AtomicTestCase,
  targetConfig: unknown,
) {
  const inputs = registers && registerInputHashes.get(registers);
  if (!inputs) {
    return undefined;
  }
  // Prompt functions, scripts and request templates can all read a register, so look for
  // its name in the text. An unrelated register must not change the row.
  const text = stableStringify(
    serializeForHash([
      prompt.raw,
      getPromptAffixes(test.options),
      test.vars,
      test.assert,
      targetConfig,
    ]),
  ).replace(/\\[nrt]/g, ' ');
  const consumed = [...inputs].filter(([name]) => mentionsName(text, name));
  return consumed.length ? hashResultInput(Object.fromEntries(consumed)) : undefined;
}

function mentionsName(text: string, name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`).test(text);
}

export function rememberConversationTurn(turn: object, inputHash: string) {
  authoredTurnHashes.set(turn, inputHash);
}

function getAdapterFingerprintConfig(
  provider: ApiProvider,
  test: AtomicTestCase,
  promptConfig: Prompt['config'],
) {
  const config = provider.getFingerprintConfig?.({
    conversationId: test.metadata?.conversationId,
    promptConfig,
  });
  if (config !== undefined) {
    return config;
  }
  // Many adapters keep the model outside their config, and an explicit ID can hide it.
  const modelName = 'modelName' in provider ? provider.modelName : undefined;
  return typeof modelName === 'string' ? { ...provider.config, modelName } : undefined;
}

// The loader adds the suite directory to each config. Keep only a directory that the
// user wrote, relative to the suite, because it can select a different script.
function getTargetSettings(
  provider: ApiProvider,
  test: AtomicTestCase,
  promptConfig: Prompt['config'],
) {
  const config = getTargetDefaults(getAdapterFingerprintConfig(provider, test, promptConfig));
  const authored = providerDeclarations.get(provider)?.basePath;
  const basePath =
    authored && path.relative(cliState.basePath || process.cwd(), path.resolve(authored));
  return basePath
    ? {
        ...asRecord(config ?? getTargetDefaults(provider.config)),
        basePath: basePath.split(path.sep).join('/'),
      }
    : config;
}

// Some adapters keep settings private. Retain only their digest on the result.
export function hashPrivateProviderConfig(
  provider: ApiProvider,
  test: AtomicTestCase,
  promptConfig: Prompt['config'],
) {
  const config = getTargetSettings(provider, test, promptConfig);
  if (provider.transform) {
    return hash(
      'sha256',
      stableStringify(
        serializeForHash({
          config: config ?? getTargetDefaults(provider.config),
          transform: provider.transform,
        }),
      ),
    );
  }
  return config === undefined
    ? undefined
    : hash('sha256', stableStringify(serializeForHash(config)));
}

function getLiveProviderIdentity(
  provider: ApiProvider,
  test: AtomicTestCase = {},
  promptConfig?: Prompt['config'],
) {
  return {
    id: provider.id(),
    label: provider.label,
    config: getTargetSettings(provider, test, promptConfig) ?? getTargetDefaults(provider.config),
  };
}

// Live graders already have the authored directory only. Other graders can still have the
// directory that loading adds.
function getGraderIdentity(provider: unknown, onLiveGrader?: () => void): unknown {
  if (isApiProvider(provider)) {
    onLiveGrader?.();
    return { ...getLiveProviderIdentity(provider), transform: provider.transform };
  }
  if (Array.isArray(provider)) {
    return provider.map((entry) => getGraderIdentity(entry, onLiveGrader));
  }
  return isProviderTypeMap(provider)
    ? Object.fromEntries(
        Object.entries(provider).map(([key, value]) => [
          key,
          getGraderIdentity(value, onLiveGrader),
        ]),
      )
    : removeBasePath(provider);
}

function hashGraderOptions(test: AtomicTestCase) {
  const options = getGraderOptionsIdentity(test);
  return (
    options &&
    hashResultInput(
      serializeForHash({
        ...options,
        provider: getGraderIdentity(options.provider),
      }),
    )
  );
}

// Serialization redacts live graders. Hash their full configuration before that.
function hashLiveGraderAssertions(assertions: AtomicTestCase['assert']) {
  let hasLiveGrader = false;
  const identity = mapTestProviderRefs({ assert: assertions }, (provider) =>
    getGraderIdentity(provider, () => {
      hasLiveGrader = true;
    }),
  ).assert;
  return hasLiveGrader ? hash('sha256', stableStringify(serializeForHash(identity))) : undefined;
}

// A row can call a different target from the suite column. Snapshot only its
// declared identity before provider serialization removes credentials and methods.
export function serializeResultForStorage(result: EvaluateResult): EvaluateResult {
  const target = result.testCase?.provider;
  const testAssertionsHash = hashLiveGraderAssertions(result.testCase?.assert);
  const rowProviderHash = isApiProvider(target)
    ? hash(
        'sha256',
        stableStringify(
          serializeForHash(getLiveProviderIdentity(target, result.testCase, result.prompt.config)),
        ),
      )
    : undefined;
  // An imported row keeps its digests, because its stored settings can be redacted.
  const stored = asRecord(result.metadata?.[PROMPTFOO_METADATA_KEY]);
  const graderOptionsHash =
    stored?.graderOptionsHash ?? (result.testCase && hashGraderOptions(result.testCase));
  const redteamGrading = getRedteamGradingIdentity(result.testCase?.metadata);
  const redteamGradingHash =
    stored?.redteamGradingHash ??
    (redteamGrading && hashResultInput(serializeForHash(redteamGrading)));
  if (!testAssertionsHash && !rowProviderHash && !graderOptionsHash && !redteamGradingHash) {
    return serializeResultProviderRefs(result);
  }
  return {
    ...serializeResultProviderRefs(result),
    metadata: {
      ...result.metadata,
      [PROMPTFOO_METADATA_KEY]: {
        ...stored,
        ...(graderOptionsHash !== undefined && { graderOptionsHash }),
        ...(redteamGradingHash !== undefined && { redteamGradingHash }),
        ...(rowProviderHash && { rowProviderHash }),
        ...(testAssertionsHash && { testAssertionsHash }),
      },
    },
  };
}

const IDENTITY_DIGEST_KEYS = [
  'providerConfigHash',
  'promptExportHash',
  'rowProviderHash',
  'targetOverridesHash',
  'conversationInputsHash',
  'testAssertionsHash',
  'testScorerHash',
  'testVarsHash',
  'testOptionsHash',
  'providerOutputHash',
  'registerInputsHash',
  'graderOptionsHash',
  'redteamGradingHash',
  'conversationIdHash',
];

// Code scanning also classifies a row by these values. They contain no test content.
const CLASSIFICATION_KEYS = ['pluginId', 'severity', 'strategyId', 'failedAssertions'];

// A stored digest replaces the hash of the row, so the target must not supply one.
export function removeIdentityDigests(metadata: Record<string, unknown>) {
  const internal = asRecord(metadata[PROMPTFOO_METADATA_KEY]);
  for (const key of internal ? [...IDENTITY_DIGEST_KEYS, ...CLASSIFICATION_KEYS] : []) {
    delete internal![key];
  }
}

/**
 * Metadata of an exported row. Stripping removes the metadata and the grading result, but a
 * failed row keeps its digests and its classification, so an import still finds its alert.
 */
export function projectIdentityMetadata(
  result: Pick<EvaluateResult, 'gradingResult' | 'metadata' | 'success' | 'testCase'>,
  exported: EvaluateResult['metadata'],
  { stripMetadata, stripGradingResult }: { stripMetadata: boolean; stripGradingResult: boolean },
): EvaluateResult['metadata'] {
  const kept = stripMetadata ? {} : exported;
  if (result.success || (!stripMetadata && !stripGradingResult)) {
    return kept;
  }
  const stored = asRecord(result.metadata?.[PROMPTFOO_METADATA_KEY]);
  const { conversationId, severity, strategyId } = result.testCase?.metadata ?? {};
  const pluginId = getRedteamPluginId(result.testCase?.metadata);
  const identity = {
    ...(stripMetadata && {
      ...Object.fromEntries(
        [...IDENTITY_DIGEST_KEYS, ...CLASSIFICATION_KEYS].map((key) => [key, stored?.[key]]),
      ),
      ...(conversationId && { conversationIdHash: hashConversationId(conversationId) }),
      ...(pluginId && { pluginId }),
      ...(severity && { severity }),
      ...(strategyId && { strategyId }),
    }),
    ...(stripGradingResult &&
      result.gradingResult &&
      !result.gradingResult.pass && {
        failedAssertions: getFailedAssertionLabels(result.gradingResult),
      }),
  };
  const entries = Object.entries(identity).filter(([, value]) => value !== undefined);
  return entries.length === 0
    ? kept
    : {
        ...kept,
        [PROMPTFOO_METADATA_KEY]: {
          ...asRecord(kept?.[PROMPTFOO_METADATA_KEY]),
          ...Object.fromEntries(entries),
        },
      };
}

// Keep digests for inputs that redaction or export can remove.
export function sanitizeResultInputs({
  provider,
  testCase,
  metadata,
  prompt,
  vars,
}: Pick<EvaluateResult, 'testCase' | 'metadata' | 'prompt' | 'vars'> & {
  provider: ProviderOptions;
}) {
  const sanitizedPrompt = sanitizeForDbWithSecrets(prompt);
  const sanitizedProvider = provider ? sanitizeProvider(provider) : provider;
  const sanitized = sanitizeForDbWithSecrets(testCase);
  const hashes: {
    providerConfigHash?: string;
    targetOverridesHash?: string;
    conversationInputsHash?: string;
    testAssertionsHash?: string;
    testScorerHash?: string;
    testVarsHash?: string;
    testOptionsHash?: string;
    providerOutputHash?: string;
  } = {};
  const overrides = getTargetOverrides(prompt.config);
  if (!isDeepStrictEqual(overrides, getTargetOverrides(sanitizedPrompt.config))) {
    hashes.targetOverridesHash = hash('sha256', stableStringify(serializeForHash(overrides)));
  }
  // Runtime history is absent from the stored test case. Keep turn order and
  // repeated inputs, but exclude generated responses and provider metadata.
  // An imported row keeps its digest, because its stored history can be redacted.
  if (
    typeof metadata?.__promptfoo?.conversationInputsHash !== 'string' &&
    Array.isArray(vars?._conversation)
  ) {
    const inputs = vars._conversation.map((turn) => {
      const entry = asRecord(turn);
      // Explicitly supplied histories have no evaluator-side identity.
      return entry ? (authoredTurnHashes.get(entry) ?? entry.input ?? entry.prompt) : turn;
    });
    hashes.conversationInputsHash = hashResultInput(inputs);
  }
  // The adapter snapshot can include resolved settings absent from the public config.
  // JSON export omits even unredacted provider configs.
  if (typeof metadata?.__promptfoo?.providerConfigHash !== 'string' && provider?.config) {
    hashes.providerConfigHash = hash(
      'sha256',
      stableStringify(serializeForHash(getTargetDefaults(provider.config))),
    );
  }
  if (
    typeof metadata?.__promptfoo?.testAssertionsHash !== 'string' &&
    !isDeepStrictEqual(testCase?.assert, sanitized?.assert)
  ) {
    hashes.testAssertionsHash = hash(
      'sha256',
      stableStringify(serializeForHash(getAssertionsIdentity(testCase.assert))),
    );
  }
  // Storage drops functions, so keep a digest of the custom scorer.
  if (testCase?.assertScoringFunction) {
    hashes.testScorerHash = hashScorer(testCase.assertScoringFunction);
  }
  // JSON export can strip variables even when sanitization leaves them unchanged.
  if (
    typeof metadata?.__promptfoo?.testVarsHash !== 'string' &&
    testCase?.vars &&
    (authoredVarsHashes.has(testCase.vars) || Object.keys(testCase.vars).length > 0)
  ) {
    const declared = getDeclaredVars(testCase.vars);
    hashes.testVarsHash =
      authoredVarsHashes.get(testCase.vars) ??
      // A test can have only restored variables. Then it has the digest of absent variables.
      hashResultInput(Object.keys(declared).length > 0 ? declared : null);
  }
  if (
    typeof metadata?.__promptfoo?.providerOutputHash !== 'string' &&
    testCase?.providerOutput !== undefined
  ) {
    hashes.providerOutputHash = hash(
      'sha256',
      stableStringify(sanitizeForDb(testCase.providerOutput) ?? null),
    );
  }
  const options = getTestOptionsIdentity(testCase?.options);
  if (
    options &&
    typeof metadata?.__promptfoo?.testOptionsHash !== 'string' &&
    !isDeepStrictEqual(options, getTestOptionsIdentity(sanitized?.options))
  ) {
    hashes.testOptionsHash = hash('sha256', stableStringify(options));
  }
  if (Object.keys(hashes).length === 0) {
    return { prompt: sanitizedPrompt, provider: sanitizedProvider, testCase: sanitized, metadata };
  }
  return {
    prompt: sanitizedPrompt,
    provider: sanitizedProvider,
    testCase: sanitized,
    metadata: {
      ...metadata,
      [PROMPTFOO_METADATA_KEY]: {
        ...asRecord(metadata?.[PROMPTFOO_METADATA_KEY]),
        ...hashes,
      },
    },
  };
}

export function persistTraceMetadata(
  metadata: EvaluateResult['metadata'],
  traceId: EvaluateResult['traceId'],
  evaluationId: EvaluateResult['evaluationId'],
): EvaluateResult['metadata'] {
  if (!traceId && !evaluationId) {
    return stripTraceLinkageFromMetadata(metadata);
  }

  const metadataRecord = metadata ?? {};
  const promptfooMetadata = asRecord(metadataRecord[PROMPTFOO_METADATA_KEY]);
  if (metadataRecord[PROMPTFOO_METADATA_KEY] !== undefined && promptfooMetadata === undefined) {
    logger.warn(
      `[EvalResult] Overwriting non-object metadata.${PROMPTFOO_METADATA_KEY} with internal trace linkage; the key is reserved for promptfoo internals.`,
    );
  }
  if (promptfooMetadata && TRACE_LINKAGE_KEY in promptfooMetadata) {
    logger.warn(
      `[EvalResult] Overwriting metadata.${PROMPTFOO_METADATA_KEY}.${TRACE_LINKAGE_KEY} with internal trace linkage; the path is reserved for promptfoo internals.`,
    );
  }

  // `traceId`/`evaluationId` are only persisted when truthy — JSON.stringify strips
  // undefined values, and `surfaceTraceMetadata` requires `typeof === 'string'` on read.
  return {
    ...metadataRecord,
    [PROMPTFOO_METADATA_KEY]: {
      ...(promptfooMetadata ?? {}),
      [TRACE_LINKAGE_KEY]: { traceId, evaluationId },
    },
  };
}

export function stripTraceLinkageFromMetadata<T extends Record<string, unknown> | null | undefined>(
  metadata: T,
): T {
  const metadataRecord = asRecord(metadata);
  const promptfooMetadata = asRecord(metadataRecord?.[PROMPTFOO_METADATA_KEY]);
  if (!metadataRecord || !promptfooMetadata || !(TRACE_LINKAGE_KEY in promptfooMetadata)) {
    return metadata;
  }

  const { [TRACE_LINKAGE_KEY]: _traceLinkage, ...remainingPromptfooMetadata } = promptfooMetadata;
  const strippedMetadata = { ...metadataRecord };
  delete strippedMetadata[PROMPTFOO_METADATA_KEY];
  if (Object.keys(remainingPromptfooMetadata).length > 0) {
    strippedMetadata[PROMPTFOO_METADATA_KEY] = remainingPromptfooMetadata;
  }

  return strippedMetadata as T;
}

export function persistRepeatMetadata(
  metadata: EvaluateResult['metadata'],
  repeatIndex: EvaluateResult['repeatIndex'],
  repeatGroupId: EvaluateResult['repeatGroupId'],
): EvaluateResult['metadata'] {
  if (repeatIndex === undefined || !repeatGroupId) {
    return stripRepeatLinkageFromMetadata(metadata);
  }

  const metadataRecord = metadata ?? {};
  const promptfooMetadata = asRecord(metadataRecord[PROMPTFOO_METADATA_KEY]);
  if (metadataRecord[PROMPTFOO_METADATA_KEY] !== undefined && promptfooMetadata === undefined) {
    logger.warn(
      `[EvalResult] Overwriting non-object metadata.${PROMPTFOO_METADATA_KEY} with internal repeat linkage; the key is reserved for promptfoo internals.`,
    );
  }
  if (promptfooMetadata && REPEAT_LINKAGE_KEY in promptfooMetadata) {
    logger.warn(
      `[EvalResult] Overwriting metadata.${PROMPTFOO_METADATA_KEY}.${REPEAT_LINKAGE_KEY} with internal repeat linkage; the path is reserved for promptfoo internals.`,
    );
  }

  return {
    ...metadataRecord,
    [PROMPTFOO_METADATA_KEY]: {
      ...(promptfooMetadata ?? {}),
      [REPEAT_LINKAGE_KEY]: { repeatIndex, repeatGroupId },
    },
  };
}

export function stripRepeatLinkageFromMetadata<
  T extends Record<string, unknown> | null | undefined,
>(metadata: T): T {
  const metadataRecord = asRecord(metadata);
  const promptfooMetadata = asRecord(metadataRecord?.[PROMPTFOO_METADATA_KEY]);
  if (!metadataRecord || !promptfooMetadata || !(REPEAT_LINKAGE_KEY in promptfooMetadata)) {
    return metadata;
  }

  const { [REPEAT_LINKAGE_KEY]: _repeatLinkage, ...remainingPromptfooMetadata } = promptfooMetadata;
  const strippedMetadata = { ...metadataRecord };
  delete strippedMetadata[PROMPTFOO_METADATA_KEY];
  if (Object.keys(remainingPromptfooMetadata).length > 0) {
    strippedMetadata[PROMPTFOO_METADATA_KEY] = remainingPromptfooMetadata;
  }

  return strippedMetadata as T;
}

export function surfaceRepeatMetadata(metadata: Record<string, unknown> | null | undefined): {
  repeatIndex?: number;
  repeatGroupId?: string;
  metadata: Record<string, unknown>;
} {
  const metadataRecord = metadata ?? {};
  const promptfooMetadata = asRecord(metadataRecord[PROMPTFOO_METADATA_KEY]);
  const repeatLinkage = asRecord(promptfooMetadata?.[REPEAT_LINKAGE_KEY]);

  const repeatIndex =
    typeof repeatLinkage?.repeatIndex === 'number' &&
    Number.isInteger(repeatLinkage.repeatIndex) &&
    repeatLinkage.repeatIndex >= 0
      ? repeatLinkage.repeatIndex
      : undefined;
  const repeatGroupId =
    typeof repeatLinkage?.repeatGroupId === 'string' && repeatLinkage.repeatGroupId.length > 0
      ? repeatLinkage.repeatGroupId
      : undefined;

  const hasRepeatLinkage = promptfooMetadata != null && REPEAT_LINKAGE_KEY in promptfooMetadata;
  return {
    repeatIndex,
    repeatGroupId,
    metadata: hasRepeatLinkage ? stripRepeatLinkageFromMetadata(metadataRecord) : metadataRecord,
  };
}

export function surfaceTraceMetadata(metadata: Record<string, unknown> | null | undefined): {
  traceId?: string;
  evaluationId?: string;
  metadata: Record<string, unknown>;
} {
  const metadataRecord = metadata ?? {};
  const promptfooMetadata = asRecord(metadataRecord[PROMPTFOO_METADATA_KEY]);
  const traceLinkage = asRecord(promptfooMetadata?.[TRACE_LINKAGE_KEY]);

  const traceId = typeof traceLinkage?.traceId === 'string' ? traceLinkage.traceId : undefined;
  const evaluationId =
    typeof traceLinkage?.evaluationId === 'string' ? traceLinkage.evaluationId : undefined;

  // Strip the reserved namespace whenever a `traceLinkage` entry exists — even if the
  // stored ids are malformed (non-string), the internal namespace must never surface to
  // users. Gate on presence of the key, not on whether the ids read back as valid strings.
  const hasTraceLinkage = promptfooMetadata != null && TRACE_LINKAGE_KEY in promptfooMetadata;
  if (!hasTraceLinkage) {
    return { traceId, evaluationId, metadata: metadataRecord };
  }

  return {
    traceId,
    evaluationId,
    metadata: stripTraceLinkageFromMetadata(metadataRecord),
  };
}

// Apply the credential-header redaction trio to the already-`sanitizeForDb`'d fields bound for
// the database or a JSONL artifact. Single source of truth for which redactor pairs with which
// field, shared by DB persistence (`createFromEvaluateResult` / `createManyFromEvaluateResult`)
// and the JSONL artifact boundary (`sanitizeResultForJsonlArtifact`) so a newly added sensitive
// field can't be redacted on one path while leaking from another.
export function redactSensitiveResultFieldsForDb<
  R extends ProviderResponse | null | undefined,
  G,
  M,
>(fields: {
  response: R;
  gradingResult: G;
  metadata: M;
}): {
  response: R;
  gradingResult: G;
  metadata: M;
} {
  return {
    response: sanitizeResponseForDb(fields.response),
    gradingResult: sanitizeGradingResultForDb(fields.gradingResult),
    // Pass the response metadata as the legacy-header provenance source (see
    // sanitizeMetadataForDb). fields.response is the raw input, so its headers are still
    // cleartext here and can be matched against an echoed result-level metadata.headers.
    metadata: sanitizeMetadataForDb(
      fields.metadata,
      (fields.response as ProviderResponse | null | undefined)?.metadata,
    ),
  };
}

// Shared by configuration and result-row output projections.
export function getStripFlags(env?: EnvOverrides) {
  const getFlag = (key: EnvVarKey) => {
    const value = env?.[key];
    return value === undefined ? getEnvBool(key, false) : parseEnvBool(String(value), false);
  };
  return {
    shouldStripPromptText: getFlag('PROMPTFOO_STRIP_PROMPT_TEXT'),
    shouldStripResponseOutput: getFlag('PROMPTFOO_STRIP_RESPONSE_OUTPUT'),
    shouldStripTestVars: getFlag('PROMPTFOO_STRIP_TEST_VARS'),
    shouldStripGradingResult: getFlag('PROMPTFOO_STRIP_GRADING_RESULT'),
    shouldStripMetadata: getFlag('PROMPTFOO_STRIP_METADATA'),
  };
}

/**
 * Sanitize a result before it is serialized into a JSONL output artifact. This is the
 * JSONL-boundary equivalent of the database-persistence sanitization and must stay in sync
 * with it: it redacts credential-bearing HTTP headers from the response / grading / metadata
 * and applies the `PROMPTFOO_STRIP_*` projections (prompt text, response output, test vars,
 * grading result, metadata). In-memory rows keep their real values for hooks; only the
 * on-disk copy is sanitized.
 */
export function sanitizeResultForJsonlArtifact<T extends object>(
  result: T,
  stripFlags = getStripFlags(),
): T {
  const {
    shouldStripPromptText,
    shouldStripResponseOutput,
    shouldStripTestVars,
    shouldStripGradingResult,
    shouldStripMetadata,
  } = stripFlags;

  const artifactResult = serializeResultProviderRefs(result) as T & Record<string, unknown>;
  const redacted = redactSensitiveResultFieldsForDb({
    response: sanitizeForDb(artifactResult.response as ProviderResponse | null | undefined),
    gradingResult: sanitizeForDb(artifactResult.gradingResult),
    metadata: sanitizeForDb(artifactResult.metadata),
  });
  const response = projectProviderResponse(redacted.response ?? undefined, {
    stripMetadata: shouldStripMetadata,
    stripOutput: shouldStripResponseOutput,
  });

  return {
    ...result,
    ...(artifactResult.testCase
      ? {
          testCase: projectTestCase(
            sanitizeForDbWithSecrets(artifactResult.testCase as AtomicTestCase),
            {
              stripMetadata: shouldStripMetadata,
              stripVars: shouldStripTestVars,
              stripOutput: shouldStripResponseOutput,
              stripPromptText: shouldStripPromptText,
            },
          ),
        }
      : {}),
    ...(artifactResult.vars === undefined
      ? {}
      : {
          vars: shouldStripTestVars ? {} : sanitizeForDbWithSecrets(artifactResult.vars),
        }),
    ...(artifactResult.prompt
      ? {
          prompt: projectPrompt(
            sanitizeForDbWithSecrets(artifactResult.prompt as Prompt),
            shouldStripPromptText,
          ),
        }
      : {}),
    ...(artifactResult.provider
      ? {
          provider: sanitizeProvider(
            artifactResult.provider as ApiProvider | ProviderOptions | string,
          ),
        }
      : {}),
    response,
    gradingResult: shouldStripGradingResult
      ? null
      : projectGradingResult(redacted.gradingResult, shouldStripPromptText),
    namedScores: sanitizeForDb(artifactResult.namedScores),
    metadata: shouldStripMetadata
      ? {}
      : projectOutputMetadata(
          redacted.metadata,
          shouldStripResponseOutput,
          redacted.response?.metadata,
          (artifactResult.testCase as AtomicTestCase | undefined)?.metadata,
        ),
  } as T;
}

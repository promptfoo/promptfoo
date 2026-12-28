import { isDeepStrictEqual, types } from 'node:util';

import { z } from 'zod';
import { extractBlobHashesFromValue } from '../blobs/blobRefs';
import { BaseTokenUsageSchema } from '../contracts/shared';
import { type EnvVarKey, getEnvBool, parseEnvBool } from '../envars';
import logger from '../logger';
import { PromptfooAttributes } from '../tracing/genaiTracer';
import { isApiProvider, isProviderOptions } from '../types/providers';
import {
  GRADING_PROVIDER_TYPE_KEYS,
  isProviderTypeMap,
  providerDeclarations,
} from '../util/gradingProvider';
import { safeJsonStringify } from '../util/json';
import {
  isSecretField,
  mapTestProviderRefs,
  REDACTED,
  sanitizeObject,
  stripProviderPromptSelectors,
  stripTestProviderPromptSelectors,
} from '../util/sanitizer';
import { assertCheckpointBounds } from './checkpointMetadata';

import type { ProviderConfig } from '../providers/shared';
import type {
  ApiProvider,
  AtomicTestCase,
  EnvOverrides,
  EvaluateResult,
  Prompt,
  ProviderOptions,
  ProviderResponse,
  TraceData,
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

/** Detect output media before projection removes its identifying fields. */
function containsCheckpointMedia(
  value: unknown,
  {
    excludedRootKeys = [],
    scanCheckpointChildren = false,
  }: { excludedRootKeys?: string[]; scanCheckpointChildren?: boolean } = {},
): boolean {
  const pending = [value];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (
      extractBlobHashesFromValue(current).length > 0 ||
      (typeof current === 'string' && /^data:[^,]*,/i.test(current))
    ) {
      return true;
    }
    if (!current || typeof current !== 'object' || visited.has(current)) {
      continue;
    }
    visited.add(current);
    const record = current as Record<string, unknown>;
    if (record.isBase64 === true) {
      return true;
    }
    for (const key of ['audio', 'video', 'images']) {
      const media = record[key];
      const items = Array.isArray(media) ? media : [media];
      if (
        items.some((item) => {
          const payload = asRecord(item);
          return payload && ['data', 'blobRef', 'url'].some((field) => payload[field] != null);
        })
      ) {
        return true;
      }
    }
    for (const [key, child] of Object.entries(record)) {
      if (
        (current === value && excludedRootKeys.includes(key)) ||
        (current === value &&
          !scanCheckpointChildren &&
          record.interruptedStrategy === true &&
          key === 'completedTargetResponses')
      ) {
        continue;
      }
      pending.push(child);
    }
  }
  return false;
}

export function projectOutputMetadata<T>(
  metadata: T,
  options: ResponseProjectionOptions,
  responseMetadata: ProviderResponse['metadata'],
  testMetadata?: AtomicTestCase['metadata'],
): T {
  const checkpointOutput =
    options.checkpointOutput || asRecord(metadata)?.interruptedStrategy === true;
  const metadataIsMedia =
    checkpointOutput &&
    options.stripOutput &&
    (options.inheritedMediaOutput || containsCheckpointMedia(metadata));
  let projected = metadata;
  if (metadataIsMedia) {
    // Media output can carry bytes under arbitrary child keys. Keep only
    // an explicitly owned checkpoint wrapper for independent input projection.
    const record = asRecord(metadata);
    projected = (
      record?.interruptedStrategy === true
        ? {
            interruptedStrategy: true,
            completedTargetResponses: record.completedTargetResponses,
          }
        : '[output stripped]'
    ) as T;
  } else if (checkpointOutput && options.stripOutput && !asRecord(metadata)) {
    return stripMediaReferences(sanitizeForDb(metadata)) as T;
  } else if (options.stripOutput && metadata && responseMetadata && typeof metadata === 'object') {
    projected = Object.fromEntries(
      Object.entries(metadata).flatMap(([key, value]) => {
        if (
          !Object.prototype.hasOwnProperty.call(responseMetadata, key) ||
          (testMetadata && isDeepStrictEqual(value, testMetadata[key])) ||
          // Checkpoints contain target inputs as well as outputs; project their
          // response fields below instead of stripping input media references.
          (key === 'completedTargetResponses' && asRecord(metadata)?.interruptedStrategy === true)
        ) {
          return [[key, value]];
        }
        return key === 'audio' || key === 'blobUris'
          ? []
          : [[key, stripMediaReferences(sanitizeForDb(value))]];
      }),
    ) as T;
  }
  if (
    options.stripPromptText &&
    Object.prototype.hasOwnProperty.call(asRecord(projected) ?? {}, 'redteamFinalPrompt')
  ) {
    projected = { ...projected, redteamFinalPrompt: '[prompt stripped]' };
  }
  const childOptions = metadataIsMedia ? { ...options, inheritedMediaOutput: true } : options;
  return mapCompletedTargetResponses(
    sanitizeCompletedTargetResponses(projected),
    (entry) => {
      const { prompt, response, ...extra } = entry;
      const entryIsMedia =
        options.stripOutput &&
        containsCheckpointMedia(entry, { excludedRootKeys: ['prompt', 'response'] });
      // Only prompt/response are declared checkpoint fields. Additional imported
      // fields retain the generic media scrub, including a media-shaped remainder.
      const projectedExtra = options.stripOutput
        ? childOptions.inheritedMediaOutput || entryIsMedia
          ? {}
          : stripMediaReferences(sanitizeForDb(extra))
        : extra;
      return {
        ...(asRecord(projectedExtra) ?? {}),
        ...('prompt' in entry
          ? { prompt: options.stripPromptText ? '[prompt stripped]' : prompt }
          : {}),
        // Old stored rows and non-persisted JSON/JSONL exports also cross this boundary.
        response: projectProviderResponse(response, {
          ...childOptions,
          checkpointOutput: true,
          inheritedMediaOutput: childOptions.inheritedMediaOutput || entryIsMedia,
        })!,
      };
    },
    (value) => {
      if (
        options.stripPromptText &&
        Object.prototype.hasOwnProperty.call(asRecord(value) ?? {}, 'prompt')
      ) {
        value = { ...asRecord(value), prompt: '[prompt stripped]' };
      }
      if (!options.stripOutput) {
        return value;
      }
      return childOptions.inheritedMediaOutput ||
        containsCheckpointMedia(value, { scanCheckpointChildren: true })
        ? '[output stripped]'
        : stripMediaReferences(sanitizeForDb(value));
    },
  );
}

interface ResponseProjectionOptions {
  stripMetadata: boolean;
  stripOutput: boolean;
  stripPromptText: boolean;
  stripVars: boolean;
  checkpointOutput?: boolean;
  // An ancestor was media: child output payloads share its exclusion policy.
  inheritedMediaOutput?: boolean;
}

const CHECKPOINT_INPUT_FIELDS = new Set([
  'prompt',
  'input',
  'materializedVars',
  'inputMaterialization',
]);

// Numeric/boolean ProviderResponse controls have an unambiguous non-output role
// on a media record. Validate them independently so malformed payload aliases
// cannot hide in them. Ordinary non-media responses keep their diagnostics.
const CHECKPOINT_CONTROL_SCHEMAS = {
  tokenUsage: BaseTokenUsageSchema.refine((usage) => Object.keys(usage).length > 0),
  cached: z.boolean(),
  cost: z.number(),
  incurredCost: z.number(),
  materializationHandled: z.boolean(),
  isBase64: z.boolean(),
  logProbs: z.array(z.number()),
  latencyMs: z.number(),
  isRefusal: z.boolean(),
  conversationEnded: z.boolean(),
  guardrails: z.object({
    flaggedInput: z.boolean().optional(),
    flaggedOutput: z.boolean().optional(),
    flagged: z.boolean().optional(),
  }),
};

export function projectProviderResponse(
  response: ProviderResponse | undefined,
  options: ResponseProjectionOptions,
): ProviderResponse | undefined {
  if (!response || (!asRecord(response) && !options.stripMetadata && !options.stripOutput)) {
    return response;
  }

  if (
    !options.stripMetadata &&
    !options.stripOutput &&
    !options.stripPromptText &&
    !options.stripVars &&
    response.metadata?.interruptedStrategy !== true
  ) {
    return response;
  }

  const checkpointOutput =
    options.checkpointOutput || response.metadata?.interruptedStrategy === true;
  const mediaOutput =
    checkpointOutput &&
    options.stripOutput &&
    (options.inheritedMediaOutput ||
      containsCheckpointMedia(response, {
        excludedRootKeys: [...CHECKPOINT_INPUT_FIELDS, 'metadata', 'turns'],
      }));
  // A direct media record owns its descendants. A normal response containing
  // audio/images still projects its metadata and turns independently, retaining
  // unrelated diagnostics and the inputs of sibling checkpoint entries.
  const inheritedMediaOutput =
    options.inheritedMediaOutput || extractBlobHashesFromValue(response).length > 0;
  const childOptions = {
    ...options,
    checkpointOutput,
    inheritedMediaOutput: mediaOutput && inheritedMediaOutput,
  };

  let projectedResponse: ProviderResponse & { turns?: unknown } = options.stripMetadata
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
  }
  if (options.stripPromptText && 'prompt' in projectedResponse) {
    projectedResponse.prompt = '[prompt stripped]';
  }
  if (options.stripVars) {
    delete projectedResponse.materializedVars;
  }
  if (checkpointOutput && options.stripOutput) {
    if (mediaOutput) {
      // Direct media records may contain unknown inline payload aliases. Retain
      // only declared inputs, controls, and independently projected children.
      projectedResponse = {
        ...Object.fromEntries(
          Object.entries(projectedResponse).filter(
            ([key]) => CHECKPOINT_INPUT_FIELDS.has(key) || key === 'metadata' || key === 'turns',
          ),
        ),
        ...Object.fromEntries(
          Object.entries(CHECKPOINT_CONTROL_SCHEMAS).flatMap(([key, schema]) => {
            const parsed = schema.safeParse(projectedResponse[key as keyof ProviderResponse]);
            return parsed.success ? [[key, parsed.data]] : [];
          }),
        ),
        output: '[output stripped]',
      };
    }
    for (const [key, value] of Object.entries(projectedResponse)) {
      // Inputs and recursively projected metadata/turns retain their own
      // controls, even when the response also carries a direct BlobRef.
      if (CHECKPOINT_INPUT_FIELDS.has(key) || key === 'metadata' || key === 'turns') {
        continue;
      }
      Object.defineProperty(projectedResponse, key, {
        value: stripMediaReferences(sanitizeForDb(value)),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  if (projectedResponse.metadata) {
    projectedResponse.metadata = projectOutputMetadata(
      projectedResponse.metadata,
      childOptions,
      projectedResponse.metadata,
    );
  }

  // Ordinary turns retain unrelated attributes. Turns within media output keep
  // only their declared input/control fields and projected children.
  const stripUnsupportedTurn = (turn: unknown) =>
    mediaOutput || containsCheckpointMedia(turn, { scanCheckpointChildren: true })
      ? '[output stripped]'
      : stripMediaReferences(sanitizeForDb(turn));
  if (Array.isArray(projectedResponse.turns)) {
    projectedResponse.turns = projectedResponse.turns.map((turn) => {
      const record = asRecord(turn);
      return record
        ? projectProviderResponse(record, childOptions)
        : options.stripOutput
          ? stripUnsupportedTurn(turn)
          : turn;
    });
  } else if (options.stripOutput && projectedResponse.turns !== undefined) {
    projectedResponse.turns = stripUnsupportedTurn(projectedResponse.turns);
  }

  return projectedResponse;
}

export function projectPrompt<T extends Prompt>(prompt: T, stripPromptText: boolean): T {
  return stripPromptText
    ? {
        ...prompt,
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
  if (options.stripMetadata && testCase.metadata?.__promptfoo?.remote === true) {
    projectedTestCase.metadata = { __promptfoo: { remote: true } };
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
 * Detach JSON-compatible fields without joining their binary strings into one
 * JSON string. Native traversal preserves toJSON and circular/undefined behavior;
 * each string is replaced with its index and restored during parsing.
 */
export function snapshotForMediaExtraction<T>(obj: T): T {
  if (obj === null || obj === undefined) {
    return obj;
  }
  const ancestors: object[] = [];
  const strings: string[] = [];
  try {
    const serialized = JSON.stringify(obj, function (_key, value: unknown) {
      while (ancestors.length && ancestors[ancestors.length - 1] !== this) {
        ancestors.pop();
      }
      if ((JSON as { isRawJSON?: (v: unknown) => boolean }).isRawJSON?.(value)) {
        const raw = (value as { rawJSON: string }).rawJSON;
        if (raw.startsWith('"')) {
          value = JSON.parse(raw);
        }
      }
      if (typeof value === 'string' || types.isStringObject(value)) {
        return String(strings.push(String(value)) - 1);
      }
      if (value && typeof value === 'object') {
        if (ancestors.includes(value)) {
          return undefined;
        }
        ancestors.push(value);
      }
      return value;
    });
    if (serialized === undefined) {
      return (Array.isArray(obj) ? [] : null) as T;
    }
    return JSON.parse(serialized, (_key, value) =>
      typeof value === 'string' ? strings[Number(value)] : value,
    );
  } catch (error) {
    // Never silently truncate payloads if even their string-free structure is
    // too large. Other non-serializable SDK values keep the existing fallback.
    if (error instanceof RangeError && error.message.includes('Invalid string length')) {
      throw error;
    }
    logger.debug('snapshotForMediaExtraction: Failed to serialize object, using fallback', {
      valueType: typeof obj,
      isArray: Array.isArray(obj),
    });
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
  if (!response || !asRecord(response)) {
    return response;
  }

  const redactedMetadata = sanitizeCompletedTargetResponses(
    redactHttpHeadersOnMetadata((response as ProviderResponse).metadata, {
      redactLegacyHeaders: true,
    }),
  );
  const redactedPrompt = sanitizeForDbWithSecrets(response.prompt);
  const redacted = {
    ...response,
    metadata: redactedMetadata,
    ...('prompt' in response ? { prompt: redactedPrompt } : {}),
  };
  const turns = asRecord(response)?.turns;
  if (Array.isArray(turns)) {
    const redactedTurns = turns.map((turn) => {
      const record = asRecord(turn);
      return record ? sanitizeResponseForDb(record) : turn;
    });
    if (redactedTurns.some((turn, index) => turn !== turns[index])) {
      return { ...redacted, turns: redactedTurns } as T;
    }
  }
  if (redactedMetadata === response.metadata && redactedPrompt === response.prompt) {
    return response;
  }
  return redacted as T;
}

// `responseMetadata` is the (pre-redaction) provider response metadata, used as the provenance
// source so a legacy top-level `metadata.headers` is redacted only where it echoes the
// transport — leaving user-authored test metadata headers intact.
function sanitizeMetadataForDb<T>(metadata: T, responseMetadata?: unknown): T {
  return sanitizeCompletedTargetResponses(
    redactHttpHeadersOnMetadata(metadata, {
      legacyHeadersSource: responseMetadata,
    }),
  );
}

/** Traverse only the evaluator-owned interrupted-strategy checkpoint schema. */
function mapCompletedTargetResponses<T>(
  metadata: T,
  project: (entry: Record<string, unknown> & { response: ProviderResponse }) => unknown,
  projectUnsupported?: (value: unknown) => unknown,
): T {
  const record = asRecord(metadata);
  if (record?.interruptedStrategy !== true) {
    return metadata;
  }
  if (!Array.isArray(record.completedTargetResponses)) {
    return projectUnsupported && 'completedTargetResponses' in record
      ? ({
          ...record,
          completedTargetResponses: projectUnsupported(record.completedTargetResponses),
        } as T)
      : metadata;
  }
  return {
    ...record,
    completedTargetResponses: record.completedTargetResponses.map((entry) => {
      const target = asRecord(entry);
      const response = asRecord(target?.response);
      return target && response
        ? project({ ...target, response })
        : projectUnsupported
          ? projectUnsupported(entry)
          : entry;
    }),
  } as T;
}

function sanitizeCompletedTargetResponses<T>(metadata: T): T {
  const sanitizePrompt = (value: unknown) => {
    const entry = asRecord(value);
    return entry && 'prompt' in entry
      ? { ...entry, prompt: sanitizeForDbWithSecrets(entry.prompt) }
      : value;
  };
  return mapCompletedTargetResponses(
    metadata,
    (entry) => sanitizePrompt({ ...entry, response: sanitizeResponseForDb(entry.response) }),
    sanitizePrompt,
  );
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
  assertCheckpointBounds(fields.metadata, fields.response);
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
  assertCheckpointBounds(artifactResult.metadata, artifactResult.response);
  const redacted = redactSensitiveResultFieldsForDb({
    response: snapshotForMediaExtraction(
      artifactResult.response as ProviderResponse | null | undefined,
    ),
    gradingResult: sanitizeForDb(artifactResult.gradingResult),
    metadata: snapshotForMediaExtraction(artifactResult.metadata),
  });
  const responseProjection = {
    stripMetadata: shouldStripMetadata,
    stripOutput: shouldStripResponseOutput,
    stripPromptText: shouldStripPromptText,
    stripVars: shouldStripTestVars,
  };
  const response = projectProviderResponse(redacted.response ?? undefined, responseProjection);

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
          responseProjection,
          redacted.response?.metadata,
          (artifactResult.testCase as AtomicTestCase | undefined)?.metadata,
        ),
  } as T;
}

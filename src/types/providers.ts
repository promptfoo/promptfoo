import type winston from 'winston';

import type { MinimalApiProvider } from '../contracts/prompts';
import type {
  ProviderClassificationResponse,
  ProviderEmbeddingResponse,
  ProviderModerationResponse,
  ProviderResponse,
  ProviderSimilarityResponse,
} from '../contracts/providers';
import type { EnvOverrides } from './env';
import type { Prompt } from './prompts';
import type { Inputs, NunjucksFilterMap, TokenUsage, VarValue } from './shared';
import type { TransformFunction } from './transform';

export type {
  ChatMessage,
  GuardrailResponse,
  ImageOutput,
  ModerationFlag,
  ProviderClassificationResponse,
  ProviderEmbeddingResponse,
  ProviderModerationResponse,
  ProviderResponse,
  ProviderSimilarityResponse,
} from '../contracts/providers';
export type { TokenUsage } from './shared';
export type ProviderId = string;
export type ProviderLabel = string;
export type ProviderFunction = ApiProvider['callApi'];
export type ProviderOptionsMap = Record<ProviderId, ProviderOptions>;
export type ProviderConfig =
  | ProviderId
  | ProviderFunction
  | ApiProvider
  | ProviderOptions
  | ProviderOptionsMap;
export type ProvidersConfig = ProviderId | ProviderFunction | ApiProvider | ProviderConfig[];

export interface RemoteGenerationContext {
  /** Provider IDs used for filtering, retry, and target identity. */
  providerTargetIds: string[];
  /** Cloud target database ID sent to Promptfoo Cloud task handlers. */
  cloudTargetId?: string;
}

export type ProviderType = 'embedding' | 'classification' | 'text' | 'moderation';

export interface SkillCallEntry {
  name: string;
  input?: unknown;
  path?: string;
  source?: 'heuristic' | 'tool';
  is_error?: boolean;
}

export type ProviderTypeMap = Partial<Record<ProviderType, string | ProviderOptions | ApiProvider>>;

// Local interface to avoid circular dependency with src/types/index.ts
interface AtomicTestCase {
  description?: string;
  vars?: Record<string, VarValue>;
  providerResponse?: ProviderResponse;
  tokenUsage?: TokenUsage;
  success?: boolean;
  score?: number;
  failureReason?: string;
  metadata?: Record<string, any>;
  options?: Record<string, any>;
}
// Keep the legacy default while allowing adapters and callers to select a checked config type.
export interface ProviderOptions<TConfig = any> {
  id?: ProviderId;
  label?: ProviderLabel;
  config?: TConfig;
  prompts?: string[];
  transform?: string | TransformFunction;
  delay?: number;
  env?: EnvOverrides;
  inputs?: Inputs;
}

export interface CallApiContextParams {
  filters?: NunjucksFilterMap;
  getCache?: any;
  logger?: winston.Logger;
  originalProvider?: ApiProvider;
  prompt: Prompt;
  vars: Record<string, VarValue>;
  debug?: boolean;
  /** True for assertion-grader calls, independent of the prompt label. */
  isGrading?: boolean;
  // This was added so we have access to the grader inside the provider.
  // Vars and prompts should be access using the arguments above.
  test?: AtomicTestCase;
  bustCache?: boolean;

  // W3C Trace Context headers
  traceparent?: string; // Format: version-trace-id-parent-id-trace-flags
  tracestate?: string; // Optional vendor-specific trace state

  // Evaluation metadata (for manual correlation if needed)
  evaluationId?: string;
  testCaseId?: string;
  /**
   * Index of the test case within the current evaluation (row in results table).
   * Used for correlating blob references and other per-result metadata.
   */
  testIdx?: number;
  /**
   * Index of the prompt within the current evaluation (column in results table).
   * Used for correlating blob references and other per-result metadata.
   */
  promptIdx?: number;
  repeatIndex?: number;
}

export interface CallApiOptionsParams {
  includeLogProbs?: boolean;
  /**
   * Signal that can be used to abort the request
   */
  abortSignal?: AbortSignal;
  /**
   * @internal Notify the scheduler before cancellable post-processing or a
   * selected target-fetch backoff. Backoff observations retain their original
   * quota deadline even when a coalesced consumer joins later.
   */
  onResponseHeaders?: (
    headers: Record<string, string>,
    backoff?: { headers: Record<string, string>; status: number; resetAt: number },
  ) => void;
}

export interface ProviderCleanupContext {
  reason: 'evaluation-complete';
}

export interface ApiProvider extends MinimalApiProvider {
  callApi: CallApiFunction;
  callClassificationApi?: (
    prompt: string,
    options?: CallApiOptionsParams,
  ) => Promise<ProviderClassificationResponse>;
  callEmbeddingApi?: (input: string) => Promise<ProviderEmbeddingResponse>;
  /** Opt in to receiving evaluation cancellation through CancellableEmbeddingProvider. */
  supportsEmbeddingCancellation?: boolean;
  config?: any;
  delay?: number;
  /** True when callApi applies delay itself and the evaluator should not wait again. */
  handlesOwnDelay?: boolean;
  /**
   * True when callApi owns retries for its operations, including requests that
   * must not be replayed. Scheduling still applies, but the scheduler must not
   * retry the whole call after its transport or SDK has finished. Subclasses
   * replacing that behavior can override this with false to use scheduler retries.
   */
  handlesOwnRetries?: boolean;
  getSessionId?: () => string;
  /** Native audio input content format accepted by this provider and its configured model. */
  getAudioInputFormat?: () => 'openai' | 'google' | undefined;
  inputs?: Inputs;
  label?: ProviderLabel;
  /** Effective prompt selectors after provider configuration has been resolved. */
  prompts?: string[];
  transform?: string | TransformFunction;
  toJSON?: () => any;
  /**
   * Provider-wide cleanup hook for releasing long-lived resources such as worker
   * processes, browser sessions, or pooled connections. The CLI calls it without
   * arguments unless `cleanupAfterEvaluation` is implemented or the provider registers
   * itself for shutdown; a registered provider's `shutdown()` may delegate to this hook.
   * Request-scoped cancellation should be implemented with `abortSignal`.
   */
  cleanup?: () => void | Promise<void>;
  /** Release idle evaluation resources separately from an explicit `cleanup()` call. */
  cleanupAfterEvaluation?: (context: ProviderCleanupContext) => void | Promise<void>;
}

export interface ApiEmbeddingProvider extends ApiProvider {
  callEmbeddingApi: (input: string) => Promise<ProviderEmbeddingResponse>;
}

/** Embedding calls that explicitly reserve the third argument for evaluation cancellation. */
export interface CancellableEmbeddingProvider extends ApiEmbeddingProvider {
  supportsEmbeddingCancellation: true;
  callEmbeddingApi: (
    input: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ) => Promise<ProviderEmbeddingResponse>;
}

export interface ApiSimilarityProvider extends ApiProvider {
  callSimilarityApi: (reference: string, input: string) => Promise<ProviderSimilarityResponse>;
}

export interface ApiClassificationProvider extends ApiProvider {
  callClassificationApi: (
    prompt: string,
    options?: CallApiOptionsParams,
  ) => Promise<ProviderClassificationResponse>;
}

export interface ApiModerationProvider extends ApiProvider {
  callModerationApi: (
    prompt: string,
    response: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ) => Promise<ProviderModerationResponse>;
}

export type FilePath = string;

export type CallApiFunction = {
  (
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse>;
  label?: string;
};

export function isApiProvider(provider: any): provider is ApiProvider {
  return (
    typeof provider === 'object' &&
    provider != null &&
    'id' in provider &&
    typeof provider.id === 'function' &&
    'callApi' in provider &&
    typeof provider.callApi === 'function'
  );
}

export function isProviderOptions(provider: any): provider is ProviderOptions {
  return (
    typeof provider === 'object' &&
    provider != null &&
    'id' in provider &&
    typeof provider.id === 'string'
  );
}

// Index loaded providers and config references consistently. IDs win over labels
// regardless of input order. The null prototype allows arbitrary provider names.
export function buildConfiguredProviderMap<T extends ProviderConfig>(
  providers: T[],
): Record<string, T> {
  const map: Record<string, T> = Object.create(null);
  for (const provider of providers) {
    if (typeof provider === 'string') {
      map[provider] = provider;
      continue;
    }

    let id: string | undefined;
    let label: string | undefined;
    if (isApiProvider(provider) || isProviderOptions(provider)) {
      id = typeof provider.id === 'function' ? provider.id() : provider.id;
      label = provider.label;
    } else if (provider && typeof provider === 'object') {
      // The loader accepts single-key maps and needs the path even for a custom ID.
      const entries = Object.entries(provider);
      if (entries.length === 1) {
        const [path, options] = entries[0];
        id = options?.id || path;
        label = options?.label;
      }
    }
    if (id !== undefined) {
      map[id] = provider;
    }
    if (label) {
      map[label] ??= provider;
    }
  }
  return map;
}

export function normalizeGraderProvider<T extends { provider?: unknown; graderProvider?: unknown }>(
  options: T | undefined,
  path: string,
): T | undefined {
  if (options?.graderProvider === undefined) {
    return options;
  }
  if (options.provider !== undefined) {
    throw new Error(
      `Invariant failed: Specify only one of ${path}.provider or ${path}.graderProvider`,
    );
  }
  const { graderProvider, ...rest } = options;
  return { ...rest, provider: graderProvider } as T;
}

export const GRADING_PROVIDER_TYPE_KEYS = [
  'text',
  'embedding',
  'classification',
  'moderation',
] as const;

function isTypedProviderValue(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.length > 0;
  }
  if (isApiProvider(value)) {
    return true;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const id = (value as { id?: unknown }).id;
  return typeof id === 'string' && id.length > 0;
}

export function isProviderTypeMap(provider: unknown): provider is ProviderTypeMap {
  return Boolean(
    provider &&
      typeof provider === 'object' &&
      !Array.isArray(provider) &&
      !isApiProvider(provider) &&
      !Object.prototype.hasOwnProperty.call(provider, 'id') &&
      GRADING_PROVIDER_TYPE_KEYS.some(
        (providerType) =>
          Object.prototype.hasOwnProperty.call(provider, providerType) &&
          isTypedProviderValue((provider as Record<string, unknown>)[providerType]),
      ),
  );
}

export interface ProviderTestResponse {
  testResult: {
    message?: string;
    error?: string;
    changes_needed?: boolean;
    changes_needed_reason?: string;
    changes_needed_suggestions?: string[];
  };
  providerResponse: ProviderResponse;
  unalignedProviderResult?: ProviderResponse;
  redteamProviderResult?: ProviderResponse;
  transformedRequest?: any;
}

/**
 * Interface defining the default providers used by the application
 */
export interface DefaultProviders {
  embeddingProvider: ApiProvider;
  gradingJsonProvider: ApiProvider;
  gradingProvider: ApiProvider;
  llmRubricProvider?: ApiProvider;
  moderationProvider: ApiProvider;
  suggestionsProvider: ApiProvider;
  synthesizeProvider: ApiProvider;
  webSearchProvider?: ApiProvider;
}

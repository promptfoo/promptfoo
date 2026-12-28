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

/** Identity and lifecycle shared by providers, independently of their operation. */
export interface ProviderIdentity<TConfig = unknown> {
  id(): string;
  config?: TConfig;
  /** Omit for legacy method-based detection; declare to exclude inherited stubs. */
  promptfooCapabilities?: readonly ProviderCapability[];
  /**
   * Provider-wide cleanup hook for releasing long-lived resources such as worker
   * processes, browser sessions, or pooled connections. The CLI calls it without
   * arguments unless `cleanupAfterEvaluation` is implemented or the provider registers
   * itself for shutdown; a registered provider's `shutdown()` may delegate to this hook.
   * Request-scoped cancellation should be implemented with `abortSignal`.
   */
  cleanup?: () => void | Promise<void>;
}

export interface ProviderOperations {
  callApi: CallApiFunction;
  callEmbeddingApi: (input: string) => Promise<ProviderEmbeddingResponse>;
  callClassificationApi: (
    prompt: string,
    options?: CallApiOptionsParams,
  ) => Promise<ProviderClassificationResponse>;
  callSimilarityApi: (
    reference: string,
    input: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ) => Promise<ProviderSimilarityResponse>;
  callModerationApi: (
    prompt: string,
    response: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ) => Promise<ProviderModerationResponse>;
}

export type ProviderCapability = keyof ProviderOperations;

const inheritedProviderCapabilities = Symbol.for('promptfoo.inheritedProviderCapabilities');

/** Mark only the built-in declaration as inherited; a subclass assignment remains explicit. */
export function inheritProviderCapabilities(
  declared: readonly ProviderCapability[],
): readonly ProviderCapability[] {
  const inherited = [...declared];
  Object.defineProperty(inherited, inheritedProviderCapabilities, { value: true });
  return inherited;
}

/** Check the implementation and the closest explicit declaration for a single operation. */
export function hasProviderCapability<K extends ProviderCapability>(
  provider: unknown,
  capability: K,
): provider is ProviderIdentity & { [P in K]: Pick<ProviderOperations, P> }[K] {
  return (
    typeof provider === 'object' &&
    provider !== null &&
    'id' in provider &&
    typeof provider.id === 'function' &&
    allowsOperation(provider, capability) &&
    typeof Reflect.get(provider, capability) === 'function'
  );
}

// Resolve exclusions first. A provider can have throwing getters for unsupported operations.
function allowsOperation(provider: object, capability: ProviderCapability): boolean {
  const capabilities =
    'promptfooCapabilities' in provider ? provider.promptfooCapabilities : undefined;
  if (capabilities === undefined) {
    return true;
  }
  if (!Array.isArray(capabilities)) {
    return false;
  }
  if (!Object.prototype.hasOwnProperty.call(capabilities, inheritedProviderCapabilities)) {
    return capabilities.includes(capability);
  }

  // A wrapper's methods are forwarders. The delegate may restrict a built-in
  // capability or replace an inherited stub even if the copied list says otherwise.
  const delegate = Reflect.get(provider, Symbol.for('promptfoo.capabilityDelegate'));
  if (delegate !== undefined && delegate !== provider) {
    return hasProviderCapability(delegate, capability);
  }

  let overridden = Object.prototype.hasOwnProperty.call(provider, capability);
  let prototype = Object.getPrototypeOf(provider);
  while (prototype && prototype !== Object.prototype) {
    const explicit = Object.getOwnPropertyDescriptor(prototype, 'promptfooCapabilities');
    if (explicit) {
      const declared = explicit.get?.call(provider) ?? explicit.value;
      return Array.isArray(declared) && declared.includes(capability);
    }
    const parent = Object.getPrototypeOf(prototype);
    // The first declaring class owns the stubs. Only subclasses can override them.
    if (
      prototype.constructor?.declaredProviderCapabilities &&
      !parent?.constructor?.declaredProviderCapabilities
    ) {
      return overridden || capabilities.includes(capability);
    }
    overridden ||= Object.prototype.hasOwnProperty.call(prototype, capability);
    prototype = parent;
  }
  return capabilities.includes(capability);
}

// Keep the legacy text-provider shape and permissive default config at the public
// boundary. Internal adapters can specify TConfig and use operation guards.
export interface ApiProvider<TConfig = any> extends MinimalApiProvider, ProviderIdentity<TConfig> {
  callApi: ProviderOperations['callApi'];
  callClassificationApi?: ProviderOperations['callClassificationApi'];
  callEmbeddingApi?: ProviderOperations['callEmbeddingApi'];
  callSimilarityApi?: ProviderOperations['callSimilarityApi'];
  callModerationApi?: ProviderOperations['callModerationApi'];
  /** Opt in to receiving evaluation cancellation through CancellableEmbeddingProvider. */
  supportsEmbeddingCancellation?: boolean;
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
  /** Release idle evaluation resources separately from an explicit `cleanup()` call. */
  cleanupAfterEvaluation?: (context: ProviderCleanupContext) => void | Promise<void>;
}

export interface ApiEmbeddingProvider extends ApiProvider {
  callEmbeddingApi: ProviderOperations['callEmbeddingApi'];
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
  callSimilarityApi: ProviderOperations['callSimilarityApi'];
}

export interface ApiClassificationProvider extends ApiProvider {
  callClassificationApi: ProviderOperations['callClassificationApi'];
}

export interface ApiModerationProvider extends ApiProvider {
  callModerationApi: ProviderOperations['callModerationApi'];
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

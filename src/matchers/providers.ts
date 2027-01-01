import cliState from '../cliState';
import logger from '../logger';
import { loadApiProvider } from '../providers/index';
import { providerRegistry } from '../providers/providerRegistry';
import { shouldGenerateRemote } from '../redteam/remoteGeneration';
import { getCloudTargetIdFromProviders } from '../redteam/remoteGenerationContextFromProviders';
import {
  getProviderCallExecutionContext,
  getProviderCallTracingContext,
  runProviderCallWithAbort,
} from '../scheduler/providerCallExecutionContext';
import { createProviderRateLimitOptions, isRateLimitWrapped } from '../scheduler/providerWrapper';
import {
  isProviderTypeMap,
  isTypedProviderValue,
  providerDeclarations,
} from '../util/gradingProvider';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  CancellableEmbeddingProvider,
  GradingConfig,
  ProviderOptions,
  ProviderResponse,
  ProviderType,
  ProviderTypeMap,
  VarValue,
} from '../types/index';

// These wrappers keep src/matchers' imports of the redteam layer confined to this file.
// Inlining shouldGenerateRemote (or a context-payload helper) into similarity.ts and
// llmGrading.ts adds core->redteam import statements beyond the ratchet in
// architecture/edge-baseline.json and fails `npm run architecture:check`.
export function getRemoteGradingContext(): { targetId?: string } {
  const targetId = getCloudTargetIdFromProviders(
    cliState.selectedProviderConfigs ?? cliState.config?.providers,
  );
  return targetId ? { targetId } : {};
}

export function shouldUseRemoteGrading(
  options?: Parameters<typeof shouldGenerateRemote>[0],
): boolean {
  return shouldGenerateRemote(options);
}

export function getGradingProviderCallOptions(): CallApiOptionsParams | undefined {
  const abortSignal = getProviderCallExecutionContext()?.abortSignal;
  return abortSignal ? { abortSignal } : undefined;
}

export async function callEmbeddingProvider(
  provider: ApiProvider,
  input: string,
  context?: CallApiContextParams,
) {
  const options = getGradingProviderCallOptions();
  const result =
    (context || options) && provider.supportsEmbeddingCancellation
      ? await (provider as CancellableEmbeddingProvider).callEmbeddingApi(input, context, options)
      : await provider.callEmbeddingApi!(input);
  // A provider that cannot observe cancellation may report it as an error response.
  if (result.error) {
    options?.abortSignal?.throwIfAborted();
  }
  return result;
}

/**
 * Apply tracing, rate limits, and grouped scheduling to every grading-provider modality.
 */
export function callGradingProvider<T extends ProviderResponse>(
  provider: ApiProvider,
  label: string,
  invoke: (
    context: CallApiContextParams | undefined,
    onResponseHeaders?: CallApiOptionsParams['onResponseHeaders'],
  ) => Promise<T>,
  options: {
    callContext?: CallApiContextParams;
    operationName?: 'embeddings';
  } = {},
): Promise<T> {
  const { callContext, operationName } = options;
  const executionContext = getProviderCallExecutionContext();
  const tracingContext = getProviderCallTracingContext();
  const callProvider = (
    onResponseHeaders?: CallApiOptionsParams['onResponseHeaders'],
  ): Promise<T> =>
    providerRegistry.withProvider(
      provider,
      async () => {
        const invokeProvider = (context: CallApiContextParams | undefined) =>
          onResponseHeaders ? invoke(context, onResponseHeaders) : invoke(context);
        return tracingContext
          ? (tracingContext.withProviderSpan(
              { provider, callContext, operationName, role: 'grader', promptLabel: label },
              invokeProvider,
            ) as Promise<T>)
          : invokeProvider(callContext);
      },
      executionContext?.abortSignal,
    );

  const executeCall = async () => {
    // Never start a grader after cancellation; queued graders check once they reach the front.
    executionContext?.abortSignal?.throwIfAborted();
    if (executionContext?.rateLimitRegistry && !isRateLimitWrapped(provider)) {
      return executionContext.rateLimitRegistry.execute(
        provider,
        callProvider,
        createProviderRateLimitOptions(executionContext.abortSignal),
      );
    }

    return callProvider();
  };

  return runProviderCallWithAbort(
    () =>
      executionContext?.providerCallQueue
        ? executionContext.providerCallQueue.enqueue(
            provider.id(),
            executeCall,
            executionContext.abortSignal,
          )
        : executeCall(),
    executionContext?.abortSignal,
  );
}

/** Preserve evaluator context while adding this grading call's prompt metadata and cancellation. */
export function callProviderWithContext(
  provider: ApiProvider,
  prompt: string,
  label: string,
  vars: Record<string, VarValue>,
  context?: Partial<CallApiContextParams>,
  promptConfig?: Record<string, unknown>,
): Promise<ProviderResponse> {
  const callApiContext = {
    ...context,
    isGrading: true,
    prompt: {
      raw: prompt,
      label,
      ...(promptConfig && { config: promptConfig }),
    },
    vars,
  };
  const contextOptions = getGradingProviderCallOptions();
  return callGradingProvider(
    provider,
    label,
    (tracedContext, onResponseHeaders) => {
      const callApiOptions = onResponseHeaders
        ? { ...contextOptions, onResponseHeaders }
        : contextOptions;
      return callApiOptions
        ? provider.callApi(prompt, tracedContext, callApiOptions)
        : provider.callApi(prompt, tracedContext);
    },
    { callContext: callApiContext },
  );
}

function invalidGradingProvider(type: ProviderType) {
  return new Error(
    `Invalid provider definition for output type '${type}'. Set a provider id or configure the '${type}' entry in the grading provider map.`,
  );
}

async function implicitGrader(type: ProviderType, candidate: unknown) {
  if (!candidate) {
    return undefined;
  }
  const typed = isProviderTypeMap(candidate);
  // An omitted role can fall through. A malformed role must not select a different judge.
  if (typed && !Object.prototype.hasOwnProperty.call(candidate, type)) {
    return undefined;
  }
  const entry = typed ? candidate[type] : candidate;
  if (!isTypedProviderValue(entry)) {
    throw invalidGradingProvider(type);
  }
  // Skip known simulators before loading or validating their target configuration.
  const simulator = 'promptfoo:simulated-user';
  if ((typeof entry === 'string' ? entry : entry.id) === simulator) {
    return undefined;
  }

  // Keep the selected role wrapped so file-based graders receive evaluation overrides.
  const grader = await getGradingProvider(type, typed ? { [type]: entry } : entry, null);
  if (!grader) {
    return undefined;
  }
  // Files and templates can resolve to a simulator with a different runtime ID.
  const id = grader.id();
  if (id === simulator || providerDeclarations.get(grader)?.ids[0] === simulator) {
    logger.debug('[Grading] Skipping promptfoo:simulated-user as an implicit grader fallback');
    return undefined;
  }
  logger.debug('[Grading] Using provider from defaultTest fallback', { providerId: id });
  return grader;
}

export async function getGradingProvider(
  type: ProviderType,
  provider: GradingConfig['provider'],
  defaultProvider: ApiProvider | null,
): Promise<ApiProvider | null> {
  if (Array.isArray(provider)) {
    throw new Error(
      'Provider must be an object or string, but received an array. Remove the array around the grading provider.',
    );
  }

  let finalProvider: ApiProvider | null;
  if (typeof provider === 'string') {
    // Defined as a string
    finalProvider = await loadApiProvider(provider, { basePath: cliState.basePath });
  } else if (
    provider != null &&
    typeof provider === 'object' &&
    typeof (provider as ApiProvider).id === 'function'
  ) {
    // Defined as an ApiProvider interface
    finalProvider = provider as ApiProvider;
  } else if (provider != null && typeof provider === 'object') {
    const typeValue = (provider as ProviderTypeMap)[type];
    if (typeValue) {
      // Apply evaluation overrides only when the selected typed grader is loaded.
      // Capturing them in the test config would retain credentials across later runs.
      if (typeof typeValue === 'string') {
        finalProvider = await loadApiProvider(typeValue, {
          basePath: cliState.basePath,
          env: cliState.env,
        });
      } else if (typeof typeValue.id === 'string') {
        finalProvider = await loadApiProvider(typeValue.id, {
          options: typeValue as ProviderOptions,
          basePath: cliState.basePath,
          env: cliState.env,
        });
      } else {
        finalProvider = await getGradingProvider(type, typeValue, defaultProvider);
      }
    } else if ('id' in provider && typeof provider.id === 'string' && provider.id) {
      finalProvider = await loadApiProvider(provider.id, {
        options: provider,
        basePath: cliState.basePath,
      });
    } else {
      throw invalidGradingProvider(type);
    }
  } else {
    const defaults = cliState.config?.defaultTest;
    if (defaults && typeof defaults === 'object') {
      return (
        (await implicitGrader(type, defaults.provider)) ??
        (await implicitGrader(type, defaults.options?.provider)) ??
        defaultProvider
      );
    }
    return defaultProvider;
  }
  return finalProvider;
}

export async function getAndCheckProvider(
  type: ProviderType,
  provider: GradingConfig['provider'],
  defaultProvider: ApiProvider | null,
  checkName: string,
): Promise<ApiProvider> {
  const matchedProvider = await getGradingProvider(type, provider, defaultProvider);
  if (!matchedProvider) {
    if (defaultProvider) {
      logger.warn('[Grading] Falling back to default provider', {
        checkName,
        type,
      });
      return defaultProvider;
    } else {
      throw new Error(`No provider of type ${type} found for '${checkName}'`);
    }
  }

  let isValidProviderType = true;
  if (type === 'embedding') {
    isValidProviderType =
      'callEmbeddingApi' in matchedProvider || 'callSimilarityApi' in matchedProvider;
  } else if (type === 'classification') {
    isValidProviderType = 'callClassificationApi' in matchedProvider;
  } else if (type === 'moderation') {
    isValidProviderType = 'callModerationApi' in matchedProvider;
  }

  if (!isValidProviderType) {
    // If the user explicitly configured a provider that doesn't match the
    // required type, throw rather than silently falling back to a different
    // provider, which could produce results from an unintended model.
    if (provider) {
      throw new Error(
        `Provider ${matchedProvider.id()} is not a valid ${type} provider for '${checkName}'`,
      );
    }
    if (defaultProvider) {
      logger.warn('[Grading] Falling back to default provider after type check failed', {
        checkName,
        providerId: matchedProvider.id(),
        type,
      });
      return defaultProvider;
    }
    throw new Error(
      `Provider ${matchedProvider.id()} is not a valid ${type} provider for '${checkName}'`,
    );
  }

  return matchedProvider;
}

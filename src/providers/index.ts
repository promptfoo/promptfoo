import chalk from 'chalk';
import dedent from 'dedent';
import cliState from '../cliState';
import { getExplicitProviderEnv, setExplicitProviderEnv } from '../envOverrides';
import logger from '../logger';
import { isApiProvider } from '../types/providers';
import {
  getCloudDatabaseId,
  getProviderFromCloud,
  isCloudProvider,
  validateLinkedTargetId,
} from '../util/cloud';
import { providerDeclarations, publicCatalogReferences } from '../util/gradingProvider';
import invariant from '../util/invariant';
import { safeJsonStringify } from '../util/json';
import {
  isProviderConfigFileReference,
  loadProviderConfigsFromFile,
  normalizeProviderRef,
  readProviderConfigFile,
  UI_CATALOG_PROVIDER_PREFIX,
} from '../util/providerRef';
import { renderEnvOnlyInObject } from '../util/render';
import {
  isCredentialHeader,
  isSecretEnvVarName,
  isSecretField,
  REDACTED,
  sanitizeObject,
} from '../util/sanitizer';
import { getProviderEnvLayers, resolveProviderEnv } from './env';
import { getProviderFactories, mergeProviderEnv } from './registry';
import { shouldBustProviderCache } from './shared';
import { hasWebSearchCapability } from './webSearchUtils';

import type { EnvOverrides } from '../types/env';
import type { LoadApiProviderContext, TestSuiteConfig } from '../types/index';
import type {
  ApiModerationProvider,
  ApiProvider,
  ApiSimilarityProvider,
  ProviderConfig,
  ProviderFunction,
  ProviderOptions,
  ProviderResponse,
  ProvidersConfig,
} from '../types/providers';

type ProviderFunctionWithMetadata = ProviderFunction &
  Pick<ApiProvider, 'label' | 'prompts' | 'transform' | 'delay' | 'inputs' | 'config'>;

const FORWARDED_PROVIDER_METADATA_KEYS = [
  'label',
  'prompts',
  'transform',
  'delay',
  'inputs',
  'config',
] as const satisfies ReadonlyArray<keyof ProviderFunctionWithMetadata>;

function createProviderFromFunction(
  provider: ProviderFunctionWithMetadata,
  id: string,
  env: EnvOverrides | undefined,
): ApiProvider {
  const apiProvider: ApiProvider = {
    id: () => provider.label ?? id,
    callApi(...args) {
      return cliState.withEnv(env, () => provider.apply(this, args));
    },
  };
  // Only forward defined metadata so we don't overwrite downstream defaults
  // (e.g. a `config ?? {}` merge) with an explicit `undefined` key.
  const target = apiProvider as unknown as Record<string, unknown>;
  for (const key of FORWARDED_PROVIDER_METADATA_KEYS) {
    const value = provider[key];
    if (value !== undefined) {
      target[key] = value;
    }
  }
  return apiProvider;
}

function describeInvalidProvider(provider: unknown): string {
  try {
    const sanitizedProvider = sanitizeObject(provider, {
      context: 'invalid provider config',
      throwOnError: true,
    });
    return (safeJsonStringify(sanitizedProvider) ?? Object.prototype.toString.call(provider)).slice(
      0,
      200,
    );
  } catch (err) {
    logger.debug('Failed to sanitize invalid provider for error message', { error: err });
    return Object.prototype.toString.call(provider);
  }
}

// NOTE: loadApiProvider only accepts string paths. Callers use normalizeProviderRef
// (src/util/providerRef.ts) to classify provider shapes before calling this function.
export async function loadApiProvider(
  providerPath: string,
  context: LoadApiProviderContext = {},
): Promise<ApiProvider> {
  const suiteEnv = context.env ?? cliState.env;
  const env = suiteEnv && { ...suiteEnv };
  setExplicitProviderEnv(env, undefined);
  const basePath = context.basePath ?? cliState.basePath;
  return cliState.withBasePath(basePath, () =>
    cliState.withEnv(env, () =>
      createApiProvider(
        providerPath,
        { ...context, basePath, env },
        undefined,
        context.env ? env : undefined,
      ),
    ),
  );
}

function registerProviderDeclaration(
  provider: ApiProvider,
  ids: string[],
  config?: Record<string, unknown>,
  env?: ProviderOptions['env'],
): void {
  if (config) {
    // Snapshot only defaults that the same adapter can reconstruct. The live
    // config (including its nested headers) can change after loading.
    const selector = provider.config?.apiKeyEnvar;
    const defaultApiKeyEnvar =
      typeof selector === 'string' && !Object.prototype.hasOwnProperty.call(config, 'apiKeyEnvar')
        ? selector
        : undefined;
    const scopedApiKey =
      defaultApiKeyEnvar &&
      getProviderEnvLayers(env).some((layer) => layer?.[defaultApiKeyEnvar] !== undefined)
        ? defaultApiKeyEnvar
        : undefined;
    const defaultKey = defaultApiKeyEnvar
      ? resolveProviderEnv(env, [defaultApiKeyEnvar])?.value
      : undefined;
    const authoredHeaders = new Set(
      Object.keys(config.headers ?? {}).map((name) => name.toLowerCase()),
    );
    const defaultHeaders = new Map<string, string>();
    for (const [name, value] of Object.entries(provider.config?.headers ?? {})) {
      if (
        typeof value === 'string' &&
        !authoredHeaders.has(name.toLowerCase()) &&
        (!isCredentialHeader(name, value) || value === defaultKey)
      ) {
        defaultHeaders.set(name, value);
      }
    }
    providerDeclarations.set(provider, {
      ids,
      defaultApiKeyEnvar,
      defaultHeaders,
      scopedApiKey,
    });
  } else {
    // Cloud resolution already registered the underlying adapter.
    providerDeclarations.get(provider)?.ids.push(...ids);
  }
}

// Preloaded providers are replayed from sanitized snapshots. Only a new
// explicit credential can replace a redaction, never an ambient process key.
function resolveReplayCredentials(
  options: ProviderOptions = {},
  env?: EnvOverrides,
): ProviderOptions {
  if (
    Object.entries(options.config ?? {}).some(
      ([key, value]) => value === REDACTED && isSecretField(key),
    ) ||
    Object.entries(options.config?.headers ?? {}).some(
      ([key, value]) => value === REDACTED && isCredentialHeader(key, value),
    )
  ) {
    throw new Error('Replace redacted provider credentials before replaying.');
  }
  let overrides = options.env;
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === REDACTED && isSecretEnvVarName(key)) {
      const replacement = env?.[key];
      if (!replacement || replacement === REDACTED) {
        throw new Error(
          'Supply the redacted provider credential in the evaluation environment before replaying.',
        );
      }
      overrides = { ...overrides, [key]: replacement };
    }
  }
  return overrides === options.env ? options : { ...options, env: overrides };
}

async function createUiCatalogProvider(
  reference: string,
  promptSelectors?: string[],
): Promise<ApiProvider> {
  const { getUiCatalogProvider, redactCatalogError } = await import('../util/config/uiProviders');
  const selected = getUiCatalogProvider(reference);
  if (!selected?.id) {
    throw new Error('Unknown configured provider. Select it again from the provider catalog.');
  }
  // The selected configuration, including its environment and endpoint, belongs to the server.
  const providerId = selected.id;
  const basePath = process.cwd();
  const inCatalogScope = <T>(invoke: () => T): T =>
    cliState.withEnvFileOverrides(undefined, () =>
      cliState.withBasePath(basePath, () => cliState.withEnv(selected.env ?? {}, invoke)),
    );
  const provider = await inCatalogScope(() =>
    loadApiProvider(providerId, { options: selected, basePath, env: {} }),
  ).catch(() => {
    throw new Error('Could not initialize the selected provider catalog entry.');
  });
  async function callWithCatalogEnv<T extends ProviderResponse>(
    invoke: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | ProviderResponse> {
    try {
      const result = await inCatalogScope(invoke);
      if (result.error) {
        return redactCatalogError(result);
      }
      // A server-side response transform may intentionally omit fields from the raw envelope.
      if ('raw' in result) {
        const publicResult = { ...result };
        delete publicResult.raw;
        return publicResult;
      }
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      return redactCatalogError({}, error instanceof Error ? error : undefined);
    }
  }

  const embed = provider.callEmbeddingApi?.bind(provider);
  const classify = provider.callClassificationApi?.bind(provider);
  const similarity = (provider as Partial<ApiSimilarityProvider>).callSimilarityApi?.bind(provider);
  const moderate = (provider as Partial<ApiModerationProvider>).callModerationApi?.bind(provider);
  const rawRetries: unknown = provider.config?.maxRetries;
  const maxRetries =
    typeof rawRetries === 'string' && /^\d+$/.test(rawRetries.trim())
      ? Number(rawRetries)
      : rawRetries;
  const publicReference = (): ProviderOptions => ({
    id: reference,
    label: selected.label,
    ...(promptSelectors && { prompts: [...promptSelectors] }),
  });
  const wrapper: ApiProvider = {
    id: () => reference,
    toJSON: publicReference,
    ...(typeof maxRetries === 'number' &&
      Number.isSafeInteger(maxRetries) &&
      maxRetries >= 0 && {
        config: { maxRetries },
      }),
    label: selected.label,
    prompts: promptSelectors ?? provider.prompts,
    transform: provider.transform,
    delay: provider.delay,
    handlesOwnDelay: provider.handlesOwnDelay,
    handlesOwnRetries: provider.handlesOwnRetries,
    requiresSerialExecution:
      provider.id() === 'browser-provider' && provider.config?.persistSession === true,
    supportsEmbeddingCancellation: provider.supportsEmbeddingCancellation,
    ...(embed && {
      callEmbeddingApi: (...args: Parameters<typeof embed>) =>
        callWithCatalogEnv(() => embed(...args)),
    }),
    ...(classify && {
      callClassificationApi: (...args: Parameters<typeof classify>) =>
        callWithCatalogEnv(() => classify(...args), args[1]?.abortSignal),
    }),
    ...(similarity && {
      callSimilarityApi: (...args: Parameters<typeof similarity>) =>
        callWithCatalogEnv(() => similarity(...args)),
    }),
    ...(moderate && {
      callModerationApi: (...args: Parameters<typeof moderate>) =>
        callWithCatalogEnv(() => moderate(...args), args[3]?.abortSignal),
    }),
    inputs: provider.inputs,
    getSessionId: provider.getSessionId?.bind(provider),
    getAudioInputFormat: provider.getAudioInputFormat?.bind(provider),
    getImageInputFormat: provider.getImageInputFormat?.bind(provider),
    hasWebSearchCapability: () => hasWebSearchCapability(provider),
    cleanup: provider.cleanup?.bind(provider),
    cleanupAfterEvaluation: provider.cleanupAfterEvaluation?.bind(provider),
    callApi(prompt, ctx, options) {
      const callContext = ctx && {
        ...ctx,
        bustCache: shouldBustProviderCache(ctx),
        debug: false,
        prompt: { ...ctx.prompt, config: undefined },
      };
      return callWithCatalogEnv(async () => {
        const protectedOptions = { ...options, protectCatalogCredentials: true };
        if (!provider.config?.copy_working_dir) {
          return provider.callApi(prompt, callContext, protectedOptions);
        }
        // Create the copy privately. Neither the source directory nor its selection
        // may come from the browser's row overrides or template variables.
        const { createAgentWorkspaceForConfig } = await import('./agentWorkspace');
        const { copy_working_dir, working_dir } = provider.config;
        if (typeof working_dir !== 'string' || /\{[{%]/.test(working_dir)) {
          throw new Error('Catalog workspaces require a fixed directory.');
        }
        const workspace = await createAgentWorkspaceForConfig(
          { copy_working_dir, working_dir },
          {},
          options?.abortSignal,
        );
        if (!workspace) {
          throw new Error('Catalog workspace unavailable.');
        }
        try {
          return await provider.callApi(
            prompt,
            {
              vars: {},
              ...callContext,
              prompt: {
                raw: prompt,
                label: prompt,
                ...callContext?.prompt,
                config: { working_dir: workspace.dir },
              },
            },
            protectedOptions,
          );
        } finally {
          await workspace.remove();
        }
      }, options?.abortSignal);
    },
  };
  publicCatalogReferences.set(wrapper, publicReference);
  return wrapper;
}

async function createApiProvider(
  providerPath: string,
  context: LoadApiProviderContext,
  completeTemplateEnv?: EnvOverrides,
  callerEnv?: EnvOverrides,
): Promise<ApiProvider> {
  if (providerPath.startsWith(UI_CATALOG_PROVIDER_PREFIX)) {
    return createUiCatalogProvider(providerPath, context.options?.prompts);
  }

  const { basePath, env } = context;
  const options = resolveReplayCredentials(context.options, env);

  // Merge environment overrides: context.env (test suite level) is base,
  // options.env (provider-specific) takes precedence for per-provider customization
  // Explicit templates address named variables, so they need the complete map.
  // Alias precedence is only for implicit provider environment lookup.
  const templateEnv =
    completeTemplateEnv ??
    mergeProviderEnv({ id: providerPath, preserveAliases: true }, env, options.env);
  const renderTemplate = <T>(value: T): T =>
    cliState.withEnv(templateEnv, () => renderEnvOnlyInObject(value, templateEnv));
  const renderedProviderPath = renderTemplate(providerPath);

  // Render ONLY environment variable templates at load time (e.g., {{ env.AZURE_ENDPOINT }})
  // This allows constructors to access real env values while preserving runtime templates
  // like {{ vars.* }} for per-test customization at callApi() time
  const renderedConfig = options.config ? renderTemplate(options.config) : undefined;
  const renderedId = options.id ? renderTemplate(options.id) : undefined;
  const ids =
    renderedId && renderedId !== renderedProviderPath
      ? [renderedProviderPath, renderedId]
      : [renderedProviderPath];
  const mergedEnv = mergeProviderEnv(
    { id: renderedProviderPath, config: renderedConfig },
    env,
    options.env,
  );

  // Named selectors use the complete namespace, not implicit native-alias pruning.
  const apiKeyEnvar = renderedConfig?.apiKeyEnvar;
  if (
    mergedEnv &&
    templateEnv &&
    typeof apiKeyEnvar === 'string' &&
    Object.prototype.hasOwnProperty.call(templateEnv, apiKeyEnvar)
  ) {
    mergedEnv[apiKeyEnvar] = templateEnv[apiKeyEnvar];
    const explicit = getExplicitProviderEnv(templateEnv);
    if (explicit?.[apiKeyEnvar] !== undefined) {
      setExplicitProviderEnv(mergedEnv, {
        ...getExplicitProviderEnv(mergedEnv),
        [apiKeyEnvar]: explicit[apiKeyEnvar],
      });
    }
  }

  const providerOptions: ProviderOptions = {
    id: renderedId,
    config: {
      ...(basePath !== undefined && { basePath }),
      ...renderedConfig,
    },
    env: mergedEnv,
  };

  // Extra names from a saved evaluation are selectors only, never adapter settings.
  const aliases = providerOptions.config.__promptfooProviderAliases;
  if (Array.isArray(aliases)) {
    ids.push(...aliases.filter((id) => typeof id === 'string'));
    delete providerOptions.config.__promptfooProviderAliases;
  }

  // Validate linkedTargetId if present (Promptfoo Cloud feature)
  if (providerOptions.config?.linkedTargetId) {
    await validateLinkedTargetId(providerOptions.config.linkedTargetId);
  }

  if (isCloudProvider(renderedProviderPath)) {
    const cloudDatabaseId = getCloudDatabaseId(renderedProviderPath);

    const cloudProvider = await getProviderFromCloud(cloudDatabaseId, options);
    if (isCloudProvider(cloudProvider.id)) {
      throw new Error(
        `This cloud provider ${cloudDatabaseId} points to another cloud provider: ${cloudProvider.id}. This is not allowed. A cloud provider should point to a specific provider, not another cloud provider.`,
      );
    }

    const cloudTemplateEnv = mergeProviderEnv(
      { id: cloudProvider.id, preserveAliases: true },
      templateEnv,
      cloudProvider.env,
      options.env,
    );
    const resolvedCloudPath = cliState.withEnv(cloudTemplateEnv, () =>
      renderEnvOnlyInObject(cloudProvider.id, cloudTemplateEnv),
    );

    // Merge local config overrides with cloud provider config
    // Local config takes precedence to allow per-eval customization
    const mergedOptions: ProviderOptions = {
      ...cloudProvider,
      config: {
        ...cloudProvider.config,
        ...options.config,
      },
      // Allow local overrides for these fields
      label: options.label ?? cloudProvider.label,
      transform: options.transform ?? cloudProvider.transform,
      delay: options.delay ?? cloudProvider.delay,
      prompts: options.prompts ?? cloudProvider.prompts,
      inputs: options.inputs ?? cloudProvider.inputs,
      // Merge all three env sources: context (base) -> cloud -> local (highest priority)
      env: mergeProviderEnv(
        { id: resolvedCloudPath, config: { ...cloudProvider.config, ...renderedConfig } },
        env,
        cloudProvider.env,
        options.env,
      ),
    };

    logger.debug(
      `[Cloud Provider] Loaded ${cloudDatabaseId}, resolved to ${cloudProvider.id}${options.config ? ' with local config overrides' : ''}`,
    );

    const mergedContext = {
      ...context,
      options: mergedOptions,
      env: mergedOptions.env,
    };

    const provider = await cliState.withEnv(mergedOptions.env, () =>
      createApiProvider(cloudProvider.id, mergedContext, cloudTemplateEnv),
    );
    // Preserve the target already fetched above for per-evaluation grading context.
    provider.config ??= {};
    provider.config.linkedTargetId ??= renderedProviderPath;
    registerProviderDeclaration(provider, ids);
    return provider;
  }

  if (isProviderConfigFileReference(renderedProviderPath)) {
    const { configs, relativePath, wasArray } = readProviderConfigFile(
      renderedProviderPath,
      basePath,
    );
    const fileContent = configs[0];
    invariant(fileContent, `Provider config file ${relativePath} contains no providers`);

    // Multi-provider files must go through loadApiProviders
    if (wasArray) {
      throw new Error(
        `Multiple providers found in ${relativePath}. Use loadApiProviders instead of loadApiProvider.`,
      );
    }

    const fileProviderId = fileContent.id;
    invariant(fileProviderId, `Provider config ${relativePath} must have an id`);
    logger.info('Loaded provider from config file', {
      providerConfigPath: relativePath,
      providerId: fileContent.id,
    });

    const fileTemplateEnv = mergeProviderEnv(
      { id: fileProviderId, preserveAliases: true },
      templateEnv,
      fileContent.env,
      callerEnv,
      options.env,
    );
    const resolvedFilePath = cliState.withEnv(fileTemplateEnv, () =>
      renderEnvOnlyInObject(fileProviderId, fileTemplateEnv),
    );
    // Explicit callers override file defaults; inherited evaluation values remain below them.
    const mergedFileEnv = mergeProviderEnv(
      { id: resolvedFilePath, config: fileContent.config },
      env,
      fileContent.env,
      callerEnv,
      options.env,
    );

    return cliState.withEnv(mergedFileEnv, () =>
      createApiProvider(
        fileProviderId,
        {
          basePath,
          env: mergedFileEnv,
          options: {
            ...fileContent,
            prompts: options.prompts ?? fileContent.prompts,
            env: mergedFileEnv,
          },
        },
        fileTemplateEnv,
      ),
    );
  }

  for (const factory of await getProviderFactories(renderedProviderPath)) {
    if (factory.test(renderedProviderPath)) {
      const ret = await cliState.withEnv(mergedEnv, () =>
        factory.create(renderedProviderPath, providerOptions, { ...context, env: mergedEnv }),
      );
      registerProviderDeclaration(ret, ids, renderedConfig ?? {}, mergedEnv);
      ret.transform = options.transform;
      ret.delay = options.delay;
      ret.inputs = options.inputs;
      ret.label ||= renderTemplate(options.label || '');
      ret.prompts = options.prompts;
      return ret;
    }
  }

  const errorMessage = dedent`
    Could not identify provider: ${chalk.bold(providerPath)}.

    ${chalk.white(dedent`
      Please check your configuration and ensure the provider is correctly specified.

      For more information on supported providers, visit: `)} ${chalk.cyan('https://promptfoo.dev/docs/providers/')}
  `;
  logger.error(errorMessage);
  throw new Error(errorMessage);
}

/**
 * Helper function to resolve provider from various formats (string, object, function).
 * Checks the resolved provider cache first and falls back to loadApiProvider for uncached providers.
 */
export async function resolveProvider(
  provider: any,
  resolvedProviders: Record<string, ApiProvider>,
  context: { env?: any; basePath?: string } = {},
): Promise<ApiProvider> {
  // Guard clause for null or undefined provider values
  if (provider == null) {
    throw new Error('Provider cannot be null or undefined');
  }

  if (typeof provider === 'string') {
    if (resolvedProviders[provider]) {
      return resolvedProviders[provider];
    }
    return await loadApiProvider(provider, context);
  } else if (typeof provider === 'object') {
    const descriptor = normalizeProviderRef(provider);
    invariant(
      descriptor.kind === 'options' || descriptor.kind === 'map',
      `Provider object must have an 'id' field or be a ProviderOptionsMap (e.g. { "openai:responses:gpt-5.4": { config: ... } }). Got: ${describeInvalidProvider(provider)}`,
    );
    return await loadApiProvider(descriptor.loadProviderPath, {
      ...context,
      options: descriptor.loadOptions,
    });
  } else if (typeof provider === 'function') {
    const descriptor = normalizeProviderRef(provider);
    return createProviderFromFunction(
      provider as ProviderFunctionWithMetadata,
      descriptor.id,
      context.env ?? cliState.env,
    );
  } else {
    throw new Error(
      `Invalid provider type. Expected a string (provider id), an object with an 'id' field, a ProviderOptionsMap, or a function. Got: ${typeof provider}`,
    );
  }
}

/**
 * Resolves raw provider configurations, loading file:// references.
 * Preserves non-file providers (strings, functions) in their original form
 * so they can be properly handled by loadApiProviders.
 *
 * This is used to:
 * 1. Enable --filter-providers to match resolved provider ids/labels from files
 * 2. Pass resolved options to loadApiProviders without re-reading files
 */
export function resolveProviderConfigs(
  providerPaths: TestSuiteConfig['providers'],
  options?: { basePath?: string },
): TestSuiteConfig['providers'];
export function resolveProviderConfigs(
  providerPaths: ProvidersConfig,
  options?: { basePath?: string },
): ProvidersConfig;
export function resolveProviderConfigs(
  providerPaths: ProvidersConfig,
  options: { basePath?: string } = {},
): ProvidersConfig {
  const { basePath } = options;

  if (typeof providerPaths === 'string') {
    if (isProviderConfigFileReference(providerPaths)) {
      return loadProviderConfigsFromFile(providerPaths, basePath);
    }
    // Keep non-file strings as-is for loadApiProviders to handle
    return providerPaths;
  }

  if (typeof providerPaths === 'function') {
    // Keep functions as-is for loadApiProviders to handle
    return providerPaths;
  }

  if (isApiProvider(providerPaths)) {
    return providerPaths;
  }

  if (!Array.isArray(providerPaths)) {
    return providerPaths;
  }

  const results: ProviderConfig[] = [];

  for (const provider of providerPaths) {
    const descriptor = normalizeProviderRef(provider);
    if (descriptor.kind === 'file') {
      // Resolve file:// references to ProviderOptions[]
      results.push(...loadProviderConfigsFromFile(descriptor.loadProviderPath, basePath));
    } else if (descriptor.kind === 'named') {
      // Keep non-file strings as-is
      results.push(descriptor.loadProviderPath);
    } else {
      // Keep functions, ProviderOptions, ProviderOptionsMap, and unrecognized objects as-is
      // for downstream validation by loadApiProviders
      results.push(provider);
    }
  }

  return results;
}

/**
 * Helper function to load providers from a file path.
 * Uses loadProviderConfigsFromFile to read configs, then instantiates them.
 */
async function loadProvidersFromFile(
  filePath: string,
  options: {
    basePath?: string;
    env?: EnvOverrides;
  } = {},
): Promise<ApiProvider[]> {
  const { basePath, env } = options;
  const configs = loadProviderConfigsFromFile(filePath, basePath);
  const relativePath = filePath.slice('file://'.length);

  return Promise.all(
    configs.map((config) => {
      invariant(config.id, `Provider config in ${relativePath} must have an id`);
      return loadApiProvider(config.id, { options: config, basePath, env });
    }),
  );
}

export async function loadApiProviders(
  providerPaths: ProvidersConfig,
  options: {
    basePath?: string;
    env?: EnvOverrides;
  } = {},
): Promise<ApiProvider[]> {
  const env = options.env ?? cliState.env;
  const basePath = options.basePath ?? cliState.basePath;
  return cliState.withBasePath(basePath, () =>
    cliState.withEnv(env, () => loadApiProvidersWithEnv(providerPaths, basePath, env)),
  );
}

async function loadApiProvidersWithEnv(
  providerPaths: ProvidersConfig,
  basePath: string | undefined,
  env: EnvOverrides | undefined,
): Promise<ApiProvider[]> {
  if (typeof providerPaths === 'string') {
    // Check if the string path points to a file
    if (isProviderConfigFileReference(providerPaths)) {
      return loadProvidersFromFile(providerPaths, { basePath, env });
    }
    return [await loadApiProvider(providerPaths, { basePath, env })];
  } else if (typeof providerPaths === 'function') {
    // Reuse `normalizeProviderRef` so a function with `.label = 'foo'` gets a
    // label-derived id here too, matching the array-element branch below.
    const descriptor = normalizeProviderRef(providerPaths);
    return [
      createProviderFromFunction(providerPaths as ProviderFunctionWithMetadata, descriptor.id, env),
    ];
  } else if (isApiProvider(providerPaths)) {
    return [providerPaths];
  } else if (Array.isArray(providerPaths)) {
    const providersArrays = await Promise.all(
      providerPaths.map(async (provider, idx) => {
        if (isApiProvider(provider)) {
          return [provider];
        }
        const descriptor = normalizeProviderRef(provider, { index: idx });
        switch (descriptor.kind) {
          case 'file':
            return loadProvidersFromFile(descriptor.loadProviderPath, { basePath, env });
          case 'named':
            return [await loadApiProvider(descriptor.loadProviderPath, { basePath, env })];
          case 'function':
            // Use the descriptor-derived id (which honors `.label`) instead of a
            // hardcoded `custom-function-${idx}` fallback so this branch stays
            // symmetric with the single-function branch above and with the
            // `getProviderIds` array branch below.
            return [
              createProviderFromFunction(
                provider as ProviderFunctionWithMetadata,
                descriptor.id,
                env,
              ),
            ];
          case 'options':
          case 'map':
            return [
              await loadApiProvider(descriptor.loadProviderPath, {
                options: descriptor.loadOptions,
                basePath,
                env,
              }),
            ];
          case 'unknown':
            throw new Error(
              `Invalid provider at index ${idx}: expected a provider id string, ProviderOptions with an 'id' field, or a ProviderOptionsMap (e.g. { "openai:responses:gpt-5.4": { config: ... } }). Got: ${describeInvalidProvider(provider)}`,
            );
        }
      }),
    );
    return providersArrays.flat();
  }
  throw new Error('Invalid providers list');
}

/**
 * Reads a provider config file and returns the IDs of all providers defined in it.
 * Requires every provider entry to have an `id` field.
 */
function getProviderIdsFromFile(providerPath: string): string[] {
  const basePath = cliState.basePath || process.cwd();
  const configs = loadProviderConfigsFromFile(providerPath, basePath);
  const relativePath = providerPath.slice('file://'.length);
  return configs.map((config) => {
    invariant(config.id, `Provider config in ${relativePath} must have an id`);
    return config.id;
  });
}

/**
 * Extracts provider IDs from a provider paths configuration without instantiating providers.
 * Handles strings, functions, and arrays of mixed provider types.
 * For file:// references, reads the config file to extract IDs.
 */
export function getProviderIds(providerPaths: ProvidersConfig): string[] {
  if (typeof providerPaths === 'string') {
    if (isProviderConfigFileReference(providerPaths)) {
      return getProviderIdsFromFile(providerPaths);
    }
    return [providerPaths];
  } else if (typeof providerPaths === 'function') {
    return [normalizeProviderRef(providerPaths).id];
  } else if (isApiProvider(providerPaths)) {
    return [providerPaths.id()];
  } else if (Array.isArray(providerPaths)) {
    return providerPaths.flatMap((provider, idx) => {
      if (isApiProvider(provider)) {
        return provider.id();
      }
      const descriptor = normalizeProviderRef(provider, { index: idx });
      if (descriptor.kind === 'file') {
        return getProviderIdsFromFile(descriptor.loadProviderPath);
      }
      if (descriptor.kind === 'unknown') {
        throw new Error(
          `Invalid provider at index ${idx}: expected a provider id string, ProviderOptions with an 'id' field, or a ProviderOptionsMap. Got: ${describeInvalidProvider(provider)}`,
        );
      }
      return descriptor.id;
    });
  }
  throw new Error('Invalid providers list');
}

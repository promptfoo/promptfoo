import {
  type ApiProvider,
  isApiProvider,
  type ProviderOptions,
  type ProviderTypeMap,
} from '../types/providers';

// The adapter path comes first, followed by the other names declared for this instance.
export const providerDeclarations = new WeakMap<
  ApiProvider,
  {
    ids: string[];
    defaultApiKeyEnvar?: string;
    defaultHeaders: ReadonlyMap<string, string>;
    scopedApiKey?: string;
  }
>();

// Only registered catalog wrappers may substitute a public reference for their runtime settings.
export const publicCatalogReferences = new WeakMap<ApiProvider, () => ProviderOptions>();

type ProviderTypeValue = NonNullable<ProviderTypeMap[keyof ProviderTypeMap]>;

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

// Resolve runtime IDs first, then labels, then declared paths such as model shorthand.
export function buildConfiguredProviderMap(providers: ApiProvider[]): Record<string, ApiProvider> {
  const providerMap: Record<string, ApiProvider> = Object.create(null);
  for (const provider of providers) {
    providerMap[provider.id()] = provider;
  }
  for (const provider of providers) {
    if (provider.label) {
      providerMap[provider.label] ??= provider;
    }
  }
  for (const provider of providers) {
    for (const id of providerDeclarations.get(provider)?.ids ?? []) {
      providerMap[id] ??= provider;
    }
  }
  return providerMap;
}

function getConfiguredProvider(
  id: string,
  providerMap: Record<string, ApiProvider>,
): ApiProvider | undefined {
  return Object.prototype.hasOwnProperty.call(providerMap, id) ? providerMap[id] : undefined;
}

function resolveTypedProviderValue(
  provider: ProviderTypeValue,
  providerMap: Record<string, ApiProvider>,
): ProviderTypeValue {
  if (typeof provider === 'string') {
    return getConfiguredProvider(provider, providerMap) ?? provider;
  }
  if (isApiProvider(provider)) {
    return provider;
  }

  // An id-only typed entry is a reference; entries with options stay inline.
  const configuredProvider =
    Object.keys(provider).length === 1 && typeof provider.id === 'string'
      ? getConfiguredProvider(provider.id, providerMap)
      : undefined;
  if (configuredProvider) {
    return configuredProvider;
  }

  return provider;
}

// Unconfigured typed entries stay lazy and inherit the evaluation scope when loaded.
export function resolveConfiguredProviderReference<T>(
  provider: T,
  providerMap: Record<string, ApiProvider>,
): T | ApiProvider {
  if (typeof provider === 'string') {
    return getConfiguredProvider(provider, providerMap) ?? provider;
  }
  if (!isProviderTypeMap(provider)) {
    return provider;
  }

  let resolvedTypeMap: ProviderTypeMap | undefined;
  for (const providerType of GRADING_PROVIDER_TYPE_KEYS) {
    const nestedProvider = provider[providerType];
    if (!nestedProvider) {
      continue;
    }

    const resolvedProvider = resolveTypedProviderValue(nestedProvider, providerMap);
    if (resolvedProvider !== nestedProvider) {
      resolvedTypeMap ??= { ...provider };
      resolvedTypeMap[providerType] = resolvedProvider;
    }
  }

  return (resolvedTypeMap ?? provider) as T | ApiProvider;
}

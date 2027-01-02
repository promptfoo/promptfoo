import path from 'path';

import { isApiProvider, isProviderOptions, type TestCase } from '../types';
import { excludedProviderIdentities } from './eval/filterProviders';
import { localFilePath, parsePromptScriptPath } from './functions/loadFunction';
import { providerDeclarations } from './gradingProvider';
import { relativeFilePath } from './pathUtils';
import { createReferenceMatcher } from './promptMatching';
import { canonicalizeProviderId, normalizeProviderRef } from './providerRef';
import { REDACTED, sanitizeUrlForLogging } from './sanitizer';

import type { ApiProvider } from '../types/providers';

export function providerToIdentifier(
  provider: TestCase['provider'] | { id?: string; label?: string } | undefined,
): string | undefined {
  if (!provider) {
    return undefined;
  }

  if (typeof provider === 'string') {
    return canonicalizeProviderId(provider);
  }

  // Check for label first on any provider type
  const { label } = normalizeProviderRef(provider);
  if (label) {
    return label;
  }

  if (isApiProvider(provider)) {
    return canonicalizeProviderId(provider.id());
  }

  if (isProviderOptions(provider)) {
    if (provider.id) {
      return canonicalizeProviderId(provider.id);
    }
    return undefined;
  }

  // Handle any other object with id property
  if (typeof provider === 'object' && 'id' in provider && typeof provider.id === 'string') {
    return canonicalizeProviderId(provider.id);
  }

  return undefined;
}

/**
 * Gets the identifier string for a provider (label or id).
 */
export function getProviderIdentifier(provider: ApiProvider): string {
  return provider.label || provider.id();
}

/**
 * Gets a descriptive identifier string for a provider, showing both label and ID when both exist.
 * Useful for error messages to help users debug provider reference issues.
 */
export function getProviderDescription(provider: ApiProvider): string {
  const label = provider.label;
  const id = provider.id();
  if (label && label !== id) {
    return `${label} (${id})`;
  }
  return id;
}

export function sanitizeProviderIdForLog(providerId: string): string {
  if (!providerId.includes('://') && !providerId.startsWith('/')) {
    return providerId;
  }
  // Sanitize the complete URL first: parentheses may be part of a password or query.
  const safe = sanitizeUrlForLogging(providerId);
  // URLSearchParams serializes spaces as "+" when redacting a query parameter.
  const [prefix, description, extra] = safe.split(/(?:[\s+]|%20)(?:\(|%28)/, 3);
  if (description === undefined) {
    return safe;
  }
  // An earlier literal "+(" can hide the real boundary. Avoid guessing which part is safe.
  if (extra !== undefined) {
    return REDACTED;
  }
  // A description can disguise an opaque credential in the path or query.
  const masked = sanitizeUrlForLogging(prefix);
  return masked === prefix ? safe : masked;
}

function normalizeWildcardPath(raw: string, canonical: string): string {
  // An exec ID can contain a command and arguments. Resolving the whole string as
  // a path can remove the executable when an argument contains a parent segment.
  if (raw.startsWith('exec:') && /\s/.test(raw)) {
    const script = raw.slice('exec:'.length);
    const command = /^\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/.exec(script);
    const executable = command?.[1] || command?.[2] || command?.[3];
    if (!command || !executable || !/[\\/]/.test(executable)) {
      return raw;
    }
    const args = script.slice(command[0].length);
    if (args && !/^\s/.test(args)) {
      return raw;
    }
    return canonicalizeProviderId('exec:' + executable) + args;
  }
  // The shared canonicalizer preserves absolute file IDs for exact matching.
  return canonical.startsWith('file://')
    ? `file://${path.normalize(canonical.slice('file://'.length))}`
    : canonical;
}

function matchesBasenameScriptWildcard(ref: string, id: string, basePath: unknown): boolean {
  const script = /^(python|golang):([^:]+)(:[^:]*)?$/.exec(id);
  if (
    !script ||
    [script[2], script[3]].some((part) => part?.includes('/') || part?.includes(path.win32.sep)) ||
    !script[2].toLowerCase().endsWith(script[1] === 'python' ? '.py' : '.go') ||
    !ref.startsWith(script[1] + ':')
  ) {
    return false;
  }

  // These constructors omit './' for scripts directly inside their base directory.
  const directory = typeof basePath === 'string' ? basePath : process.cwd();
  const refPath = ref.slice(script[1].length + 1);
  const resolvedRef = path.resolve(directory, refPath);
  const resolvedId = path.resolve(directory, script[2] + (script[3] ?? ''));
  return resolvedId.startsWith(resolvedRef.slice(0, -1));
}

// Filtering can remove a raw declaration before its constructor assigns a relative
// script ID. Derive the same ID without loading or inspecting excluded files.
function excludedScriptId(id: string, basePath = ''): string | undefined {
  if (!id.startsWith('python:') && !id.startsWith('golang:') && !id.startsWith('file://')) {
    return undefined;
  }
  const script = localFilePath(id.replace(/^(?:python|golang):/, ''));
  const { filePath, functionName } = parsePromptScriptPath(script);
  const language = filePath.endsWith('.py')
    ? 'python'
    : filePath.endsWith('.go')
      ? 'golang'
      : undefined;
  if (!language || (!id.startsWith('file://') && !id.startsWith(language + ':'))) {
    return undefined;
  }
  const relative = relativeFilePath(basePath, path.resolve(basePath, filePath));
  return `${language}:${relative}:${functionName || 'default'}`;
}

function createProviderIdentityMatcher(ref: string) {
  const matches = createReferenceMatcher(ref);
  const canonicalRef = canonicalizeProviderId(ref);
  // Normalize before removing the wildcard to preserve directory boundaries.
  const wildcard = ref.endsWith('*')
    ? createReferenceMatcher(normalizeWildcardPath(ref, canonicalRef))
    : undefined;
  return (id: string, label?: string, basePath?: unknown) => {
    if (matches(label || undefined) || matches(id)) {
      return true;
    }
    const canonicalId = canonicalizeProviderId(id);
    if (!wildcard) {
      return matches(canonicalId, canonicalRef);
    }
    const normalized = normalizeWildcardPath(id, canonicalId);
    return (
      matches(normalized) ||
      wildcard(normalized) ||
      matchesBasenameScriptWildcard(ref, id, basePath)
    );
  };
}

/** Labels, configured IDs and runtime IDs support exact, wildcard and namespace matches. */
export function doesProviderRefMatch(
  ref: string,
  provider: ApiProvider,
  includeAliases = true,
): boolean {
  const matches = createProviderIdentityMatcher(ref);
  return (
    matches(provider.id(), provider.label, provider.config?.basePath) ||
    (includeAliases &&
      !!providerDeclarations
        .get(provider)
        ?.ids.some((id) => matches(id, undefined, provider.config?.basePath)))
  );
}

/**
 * Checks if a provider is allowed based on a list of allowed references.
 */
export function isProviderAllowed(
  provider: ApiProvider,
  allowedProviders: string[] | undefined,
  matches: (ref: string, provider: ApiProvider) => boolean = doesProviderRefMatch,
): boolean {
  return !Array.isArray(allowedProviders) || allowedProviders.some((ref) => matches(ref, provider));
}

/**
 * Resolve each selector across the entire suite before applying prompt filters.
 * A declared adapter path is a fallback. It must never add another recipient to
 * a selector that already matched a label or result ID, including wildcards.
 */
export function createTestProviderFilter(
  providers: ApiProvider[],
  allowAliases: boolean,
  originalProviders = providers,
) {
  const excluded = excludedProviderIdentities.get(originalProviders);
  const selections = new Map<string, Set<ApiProvider>>();
  function matches(ref: string, provider: ApiProvider) {
    let selected = selections.get(ref);
    if (!selected) {
      const matchesIdentity = createProviderIdentityMatcher(ref);
      selected = new Set(
        providers.filter((p) => matchesIdentity(p.id(), p.label, p.config?.basePath)),
      );
      if (
        !selected.size &&
        !excluded?.some(({ id, label, basePath, implicitId }) => {
          if (matchesIdentity(id, label, basePath)) {
            return true;
          }
          // Object declarations and instantiated providers already have an ID.
          if (!implicitId) {
            return false;
          }
          const script = excludedScriptId(id, typeof basePath === 'string' ? basePath : undefined);
          return script !== undefined && matchesIdentity(script, undefined, basePath);
        })
      ) {
        selected = new Set(
          providers.filter((p) =>
            providerDeclarations
              .get(p)
              ?.ids.some((id) => matchesIdentity(id, undefined, p.config?.basePath)),
          ),
        );
        if (!allowAliases && selected.size > 0) {
          throw new Error(
            'Cannot resume evaluation because a provider selector only matches a declared alias. Start a new evaluation to use this selection.',
          );
        }
      }
      selections.set(ref, selected);
    }
    return selected.has(provider);
  }
  return (provider: ApiProvider, refs: string[] | undefined) =>
    isProviderAllowed(provider, refs, matches);
}

/**
 * Detects if a provider uses OpenAI models.
 * This includes direct OpenAI providers and Azure OpenAI.
 */
export function isOpenAiProvider(providerId: string): boolean {
  const lowerProviderId = providerId.toLowerCase();

  // Direct OpenAI provider
  if (lowerProviderId.startsWith('openai:')) {
    return true;
  }

  // Azure OpenAI (azureopenai: is always OpenAI)
  if (lowerProviderId.startsWith('azureopenai:')) {
    return true;
  }

  // Azure with OpenAI model name indicators
  if (lowerProviderId.startsWith('azure:')) {
    const openAiModelIndicators = [
      'gpt',
      'openai',
      'davinci',
      'curie',
      'babbage',
      'ada',
      'text-embedding',
      'whisper',
      'dall-e',
      'tts',
    ];
    if (openAiModelIndicators.some((indicator) => lowerProviderId.includes(indicator))) {
      return true;
    }
  }

  return false;
}

/**
 * Detects if a provider uses Anthropic/Claude models.
 * This includes direct Anthropic providers, Bedrock with Claude, and Vertex with Claude.
 */
export function isAnthropicProvider(providerId: string): boolean {
  const lowerProviderId = providerId.toLowerCase();

  // Direct Anthropic provider
  if (lowerProviderId.startsWith('anthropic:')) {
    return true;
  }

  // Bedrock with Claude models
  // Model names contain 'anthropic.claude' or just 'claude'
  if (lowerProviderId.startsWith('bedrock:')) {
    if (lowerProviderId.includes('claude') || lowerProviderId.includes('anthropic')) {
      return true;
    }
  }

  // Vertex with Claude models
  if (lowerProviderId.startsWith('vertex:')) {
    if (lowerProviderId.includes('claude')) {
      return true;
    }
  }

  return false;
}

const KNOWN_ENV_VARS: Record<string, string> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  google: 'GOOGLE_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  cohere: 'COHERE_API_KEY',
  replicate: 'REPLICATE_API_TOKEN',
  voyage: 'VOYAGE_API_KEY',
  ai21: 'AI21_API_KEY',
  xai: 'XAI_API_KEY',
  groq: 'GROQ_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  // Meta's Model API documents MODEL_API_KEY as its official env var.
  meta: 'MODEL_API_KEY',
  moonshot: 'MOONSHOT_API_KEY',
  perplexity: 'PERPLEXITY_API_KEY',
  hyperbolic: 'HYPERBOLIC_API_KEY',
  cerebras: 'CEREBRAS_API_KEY',
  togetherai: 'TOGETHER_API_KEY',
  fal: 'FAL_KEY',
  huggingface: 'HF_TOKEN',
  'cloudflare-ai': 'CLOUDFLARE_API_KEY',
};

function getDefaultEnvVar(providerId: string): string {
  const prefix = providerId.split(':')[0];
  return KNOWN_ENV_VARS[prefix] || `${prefix.toUpperCase()}_API_KEY`;
}

/**
 * Pre-checks providers for missing API keys before evaluation starts.
 * Assumes getApiKey() is side-effect free (no network calls or token refresh).
 * Returns stable provider IDs by default; descriptions are for user-facing diagnostics only.
 */
export function checkProviderApiKeys(
  providers: ApiProvider[],
  options: { useDescriptions?: boolean } = {},
): Map<string, string[]> {
  const missingApiKeys = new Map<string, string[]>();

  for (const provider of providers) {
    const p = provider as any;
    if (typeof p.getApiKey !== 'function') {
      continue;
    }

    // Azure providers support Azure AD token auth without an API key
    if (provider.id().startsWith('azure:')) {
      continue;
    }

    // Defaults to true — opt out via requiresApiKey() or config.apiKeyRequired = false
    const requiresKey =
      typeof p.requiresApiKey === 'function'
        ? p.requiresApiKey()
        : p.config?.apiKeyRequired !== false;

    if (!requiresKey) {
      continue;
    }
    try {
      if (p.getApiKey()) {
        continue;
      }
    } catch {
      // Providers may throw instead of returning an empty key.
    }

    const envVar = p.config?.apiKeyEnvar || getDefaultEnvVar(provider.id());
    const missing = missingApiKeys.get(envVar) ?? [];
    missing.push(options.useDescriptions ? getProviderDescription(provider) : provider.id());
    missingApiKeys.set(envVar, missing);
  }

  return missingApiKeys;
}

/**
 * Detects if a provider uses Google models.
 * This includes direct Google/Vertex providers with Gemini and other Google models.
 * Note: Vertex with Claude models is NOT counted as Google (it's Anthropic).
 */
export function isGoogleProvider(providerId: string): boolean {
  const lowerProviderId = providerId.toLowerCase();

  // Direct Google AI Studio provider
  if (lowerProviderId.startsWith('google:')) {
    return true;
  }

  // Vertex AI - but NOT if it's running Claude models
  if (lowerProviderId.startsWith('vertex:')) {
    // Exclude Claude models on Vertex (those are Anthropic)
    if (!lowerProviderId.includes('claude')) {
      return true;
    }
  }

  return false;
}

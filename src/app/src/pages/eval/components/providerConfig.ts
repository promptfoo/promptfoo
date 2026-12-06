/**
 * Utilities for matching provider configs and extracting displayable information.
 *
 * The problem: CompletedPrompt.provider is just a string (e.g., "google:gemini-3-flash-preview"),
 * but config.providers[] contains full provider configurations with fields like:
 * - reasoning_effort (OpenAI/Azure/xAI)
 * - generationConfig.thinkingConfig (Google)
 * - temperature, max_tokens, etc.
 *
 * This module provides:
 * 1. Reliable matching of provider strings to full configs (not just by index)
 * 2. Provider display names that respect custom labels
 */

import type { ProviderOptions } from '@promptfoo/types';

// Provider definitions can be strings, ProviderOptions objects, or record-style
export type ProviderDef = string | ProviderOptions | Record<string, unknown>;

export interface ProviderConfigMatch {
  config: ProviderOptions | undefined;
  matchType: 'id' | 'label' | 'record-key' | 'index' | 'none';
}

interface NormalizedProvider {
  config: ProviderOptions;
  recordKey?: string;
}

/**
 * Provider config fields that are considered "structural" rather than configuration.
 * Used to distinguish ProviderOptions objects from record-style definitions.
 */
const PROVIDER_OPTIONS_FIELDS = new Set([
  'id',
  'label',
  'config',
  'prompts',
  'transform',
  'delay',
  'env',
]);

/**
 * Normalize a provider definition to a consistent structure.
 * Handles the various formats providers can be specified in.
 */
function normalizeProviderDef(provider: ProviderDef): NormalizedProvider | undefined {
  if (typeof provider === 'string') {
    return { config: { id: provider } };
  }
  if (!provider || typeof provider !== 'object') {
    return undefined;
  }

  const keys = Object.keys(provider);
  const key = keys[0];
  if (keys.length !== 1 || PROVIDER_OPTIONS_FIELDS.has(key)) {
    return { config: provider };
  }

  // A provider map stores the load path as its key. Its nested ID identifies the result column.
  const value = (provider as Record<string, unknown>)[key];
  const options = value && typeof value === 'object' ? (value as ProviderOptions) : undefined;
  return {
    recordKey: key,
    config: {
      ...provider,
      id: typeof options?.id === 'string' && options.id ? options.id : key,
      label: typeof options?.label === 'string' ? options.label : undefined,
      config: options?.config ?? options,
    },
  };
}

/**
 * Find the provider config that matches a prompt's provider string.
 *
 * The providers array can contain:
 * - Strings: "openai:gpt-4o"
 * - Objects: { id: "openai:gpt-4o", label: "My GPT", config: {...} }
 * - Records: { "openai:gpt-4o": { config: {...} } }
 *
 * @param providerString - The provider string from CompletedPrompt (e.g., "google:gemini-3-flash-preview")
 * @param providersArray - The config.providers array
 * @param fallbackIndex - Index to fall back to if no match found (for backwards compatibility)
 */
export function findProviderConfig(
  providerString: string,
  providersArray: ProviderDef[] | undefined,
  fallbackIndex?: number,
): ProviderConfigMatch {
  if (!providersArray || !Array.isArray(providersArray)) {
    return { config: undefined, matchType: 'none' };
  }

  let keyMatch: ProviderConfigMatch | undefined;
  let indexMatch: ProviderConfigMatch | undefined;
  for (const [index, provider] of providersArray.entries()) {
    const normalized = normalizeProviderDef(provider);
    if (!normalized) {
      continue;
    }
    const { config, recordKey } = normalized;
    if (config.id === providerString) {
      return { config, matchType: 'id' };
    }
    if (config.label === providerString) {
      return { config, matchType: 'label' };
    }
    if (recordKey === providerString) {
      keyMatch ??= { config, matchType: 'record-key' };
    }
    if (index === fallbackIndex) {
      indexMatch = { config, matchType: 'index' };
    }
  }
  return keyMatch ?? indexMatch ?? { config: undefined, matchType: 'none' };
}

/**
 * Get the display name for a provider.
 * Returns the label if set, otherwise formats the provider ID.
 *
 * @param providerString - The string used to match/identify this provider
 * @param providerConfig - The full provider configuration object
 * @param matchType - How the provider was matched (affects display logic)
 */
export function getProviderDisplayName(
  providerString: string,
  providerConfig: ProviderOptions | undefined,
  matchType?: ProviderConfigMatch['matchType'],
): { prefix: string; name: string; label?: string } {
  // When matched by label, the providerString IS the label.
  // Return it directly to avoid incorrect prefix:name splitting.
  // Example: label="My GPT" would incorrectly split to prefix="My GPT", name="My GPT"
  if (matchType === 'label' && providerString) {
    return { prefix: '', name: providerString, label: providerString };
  }

  const parts = providerString.split(':');
  const prefix = parts[0];
  const name = parts.slice(1).join(':') || prefix;

  // Check for custom label in config (for id/record-key matches that have a label)
  const label = providerConfig?.label;
  if (label && typeof label === 'string' && label !== providerString) {
    return { prefix, name, label };
  }

  return { prefix, name };
}

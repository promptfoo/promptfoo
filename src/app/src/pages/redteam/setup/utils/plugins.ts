import {
  categoryAliases,
  displayNameOverrides,
  type Plugin,
  UNAVAILABLE_PLUGIN_MESSAGES,
} from '@promptfoo/redteam/constants';
import { determinePolicyTypeFromId } from '@promptfoo/redteam/plugins/policy/utils';
import { requiresPluginConfig } from '../constants';

import type { Config, LocalPluginConfig } from '../types';

export function getPluginId(plugin: Config['plugins'][number]): string {
  return typeof plugin === 'string' ? plugin : plugin.id;
}

export function getPluginSelection(plugins: Config['plugins']) {
  const removedId = plugins.map(getPluginId).find((id) => UNAVAILABLE_PLUGIN_MESSAGES.has(id));
  const activePlugins = removedId
    ? plugins.filter((plugin) => !UNAVAILABLE_PLUGIN_MESSAGES.has(getPluginId(plugin)))
    : plugins;
  const editIndex = new Map<Plugin, number>();
  const pluginConfig: LocalPluginConfig = Object.create(null);
  // Edit the first incomplete instance, otherwise the last supplied config.
  // Store the index because YAML aliases can share the exact same config.
  plugins.forEach((entry, index) => {
    const id = getPluginId(entry) as Plugin;
    if (id === 'policy' || id === 'intent' || UNAVAILABLE_PLUGIN_MESSAGES.has(id)) {
      return;
    }
    const options = typeof entry === 'object' ? entry.config : undefined;
    if (
      editIndex.has(id) &&
      (!isPluginConfigured(id, pluginConfig) || (!options && !requiresPluginConfig(id)))
    ) {
      return;
    }
    editIndex.set(id, index);
    pluginConfig[id] = options ?? {};
  });
  const selectedPlugins = new Set(editIndex.keys());
  const customIntentsCount = countSelectedCustomIntents({ plugins });
  // The wizard, direct Review links and YAML export must use the same checks.
  function selectionError() {
    if (removedId) {
      return `Remove ${removedId} in Plugins or choose another plugin.`;
    }
    const missing = [...selectedPlugins]
      .filter((id) => !isPluginConfigured(id, pluginConfig))
      .map((id) => displayNameOverrides[id] || categoryAliases[id] || id);
    if (missing.length) {
      return `Use the settings button in Plugins to configure ${missing.join(', ')}.`;
    }
    if (selectedPlugins.size || customIntentsCount) {
      return;
    }
    const hasPolicy = plugins.some((p) => {
      const policy = typeof p === 'object' && p.id === 'policy' && p.config?.policy;
      if (
        isRecord(policy) &&
        typeof policy.id === 'string' &&
        determinePolicyTypeFromId(policy.id) === 'reusable'
      ) {
        return true;
      }
      const text = isRecord(policy) ? policy.text : policy;
      return typeof text === 'string' && text.trim().length > 0;
    });
    if (!hasPolicy) {
      return 'Add a plugin before running a scan or exporting YAML.';
    }
  }
  return {
    activePlugins,
    pluginError: selectionError(),
    removedId,
    selectedPlugins,
    pluginConfig,
    editIndex,
    customIntentsCount,
  };
}

export function isPluginConfigured(id: string, configs: LocalPluginConfig): boolean {
  if (!requiresPluginConfig(id)) {
    return true;
  }
  const field = id === 'prompt-extraction' ? 'systemPrompt' : 'indirectInjectionVar';
  const value = configs[id]?.[field];
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Counts the number of custom policies defined in the config.
 */
export function countSelectedCustomPolicies(config: Pick<Config, 'plugins'>): number {
  return config.plugins.filter((p) => isRecord(p) && p.id === 'policy').length;
}

type IntentPluginLike = {
  id: 'intent';
  config?: {
    intent?: unknown;
  };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isIntentPlugin(plugin: unknown): plugin is IntentPluginLike {
  return (
    isRecord(plugin) &&
    plugin.id === 'intent' &&
    (!('config' in plugin) || plugin.config === undefined || isRecord(plugin.config))
  );
}

function hasIntentContent(intent: unknown): boolean {
  if (typeof intent === 'string') {
    return intent.trim().length > 0;
  }
  if (Array.isArray(intent)) {
    return intent.some((step) => typeof step === 'string' && step.trim().length > 0);
  }
  return false;
}

function countIntentEntries(intent: unknown): number {
  const entries = Array.isArray(intent) ? intent : [intent];
  return entries.filter(hasIntentContent).length;
}

/**
 * Counts the number of custom intents defined in the config.
 *
 * Approximates IntentPlugin's runtime semantics for in-browser configs: each
 * top-level array entry is one intent (multi-step sequences count as a single
 * intent), and a bare string is one. Unlike the plugin runtime, this does NOT
 * resolve `file://` (or other external) references — those are counted as 1
 * here because the frontend cannot read local files. Pre-generation totals
 * shown in the UI for file-backed intent lists are therefore a lower bound;
 * the CLI/server resolves them and produces the actual count.
 */
export function countSelectedCustomIntents(config: Pick<Config, 'plugins'>): number {
  return config.plugins.reduce((count, plugin) => {
    if (!isIntentPlugin(plugin)) {
      return count;
    }

    return count + countIntentEntries(plugin.config?.intent);
  }, 0);
}

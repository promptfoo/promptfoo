import { categoryAliases, displayNameOverrides, type Plugin } from '@promptfoo/redteam/constants';
import { requiresPluginConfig } from '../constants';

import type { LocalPluginConfig } from '../types';

export function isRegularPlugin(id: string) {
  return id !== 'policy' && id !== 'intent';
}

export function pluginDisplayName(plugin: Plugin) {
  return displayNameOverrides[plugin] || categoryAliases[plugin] || plugin;
}

export function needsPluginConfiguration(plugin: Plugin, configs: LocalPluginConfig): boolean {
  if (!requiresPluginConfig(plugin)) {
    return false;
  }
  const config = configs[plugin];
  if (!config || Object.keys(config).length === 0) {
    return true;
  }
  for (const key in config) {
    const value = config[key as keyof typeof config];
    if (
      (Array.isArray(value) && value.length === 0) ||
      (typeof value === 'string' && !value.trim())
    ) {
      return true;
    }
  }
  return false;
}

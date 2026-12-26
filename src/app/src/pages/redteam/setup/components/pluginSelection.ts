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
  const field = plugin === 'indirect-prompt-injection' ? 'indirectInjectionVar' : 'systemPrompt';
  const value = configs[plugin]?.[field];
  return typeof value !== 'string' || !value.trim();
}
